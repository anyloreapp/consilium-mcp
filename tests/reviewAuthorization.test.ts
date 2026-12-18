import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";
import { createConsiliumMcpServer } from "../src/server/mcpServer.js";
import { ConsiliumStateStore } from "../src/server/stateStore.js";
import { ConsiliumProviderRegistry } from "../src/providers/providerRegistry.js";
import { parseCodexEvents, readTokenUsage } from "../src/providers/reviewUsage.js";
import type { ReviewerProviderAdapter } from "../src/providers/providerInterface.js";
import type { ProviderIdentifier } from "../src/types.js";

async function setup(supportsForms = true) {
  const workingDirectoryPath = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "consilium-approval-")));
  const state = new ConsiliumStateStore(workingDirectoryPath);
  const prompts: string[] = [];
  const executions: string[] = [];
  const decisions: Array<"accept" | "decline" | "cancel" | "unchecked"> = [];
  const adapter = (provider: ProviderIdentifier): ReviewerProviderAdapter => ({
    provider,
    displayName: "Test " + provider,
    resolveSelection: (selection) => ({ ...selection, model: selection.model || provider + "-default" }),
    async detectStatus() { throw new Error("Unrelated diagnostic failure"); },
    async executeReview(input) {
      executions.push(input.requestedModel);
      expect(input.promptText).not.toContain("TEST_INPUT_1234");
      return {
        provider, succeeded: true, mode: input.mode, requestedModel: input.requestedModel,
        resolvedModel: input.requestedModel, durationMilliseconds: 10, redactedSecretsCount: input.redactedSecretsCount,
        responseText: "sample result DATABASE_PASSWORD=TEST_OUTPUT_1234", diagnosticNotice: null,
        errorMessage: null, effort: input.requestedEffort,
        tokenUsage: provider === "claude" ? { source: "cli", inputTokens: 42, outputTokens: 9 } : undefined,
      };
    },
  });
  const registry = new ConsiliumProviderRegistry(state, [adapter("codex"), adapter("claude")]);
  const server = createConsiliumMcpServer(registry);
  const client = new Client({ name: "test", version: "1" }, {
    capabilities: { roots: {}, ...(supportsForms ? { elicitation: { form: {} } } : {}) },
  });
  client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: pathToFileURL(workingDirectoryPath).href }] }));
  if (supportsForms) client.setRequestHandler(ElicitRequestSchema, (request) => {
    prompts.push(request.params.message);
    const decision = decisions.shift();
    return decision === "decline" || decision === "cancel" ? { action: decision }
      : { action: "accept", content: { sendReview: decision === "accept" } };
  });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(left), server.connect(right)]);
  const call = (name = "run_cross_review", parameters = {}) => client.callTool({
    name, arguments: { workingDirectoryPath, brief: "DATABASE_PASSWORD=TEST_INPUT_1234", ...parameters },
  });
  const close = async () => {
    await client.close();
    await server.close();
    fs.rmSync(workingDirectoryPath, { recursive: true, force: true });
  };
  return { client, prompts, executions, decisions, state, registry, call, close, workingDirectoryPath };
}

it("shares model and effort between panel saves and the default reviewer tool", async () => {
  const session = await setup();
  try {
    const { activeReviewer, councilReviewers, preferredReviewMode, reviewerPreferences } = session.state.loadState();
    const chosen = { provider: "codex", model: "custom", effort: "high" };
    const saved = await session.client.callTool({
      name: "app_save_selection",
      arguments: {
        selectionMode: "council", activeReviewer, councilReviewers: [chosen, councilReviewers[1]],
        preferredReviewMode, reviewerPreferences,
      },
    });
    expect(saved.isError).not.toBe(true);
    expect(session.state.loadState().activeReviewer).toEqual(chosen);
    const changed = await session.client.callTool({
      name: "set_default_reviewer", arguments: { provider: "codex", effort: "low" },
    });
    expect(changed.isError).not.toBe(true);
    expect(session.state.loadState().councilReviewers[0]).toEqual({ ...chosen, effort: "low" });
    expect(session.executions).toHaveLength(0);
  } finally { await session.close(); }
});

it("blocks review on a client without manual confirmation", async () => {
  const session = await setup(false);
  try {
    expect((await session.call()).isError).toBe(true);
    expect(session.executions).toHaveLength(0);
  } finally { await session.close(); }
});

it("requires a fresh checked form and ignores approval in tool arguments", async () => {
  const session = await setup();
  try {
    session.decisions.push("unchecked", "decline", "cancel", "accept", "decline");
    for (const name of ["run_cross_review", "run_council_review", "run_cross_review"]) {
      expect((await session.call(name, { sendReview: true })).isError).toBe(true);
    }
    expect(session.executions).toHaveLength(0);
    expect(session.state.loadState(session.workingDirectoryPath).recentHistory).toHaveLength(0);
    const approved = await session.call();
    expect(approved.isError).toBe(false);
    expect(JSON.stringify(approved)).not.toContain("TEST_OUTPUT_1234");
    expect((await session.call()).isError).toBe(true);
    expect(session.executions).toEqual(["codex-default"]);
    expect(session.prompts).toHaveLength(5);
    expect(session.prompts[0]).toContain("codex-default");
    expect(session.prompts[0]).toContain("≈");
    expect(session.state.loadState().recentHistory).toHaveLength(0);
    expect(session.state.loadState(session.workingDirectoryPath).recentHistory).toHaveLength(1);
    expect(JSON.stringify(await session.client.callTool({ name: "list_reviewers", arguments: {} }))).not.toContain("recentHistory");
  } finally { await session.close(); }
});

it("shows both council recipients before launch and distinguishes measured usage from estimates", async () => {
  const session = await setup();
  try {
    session.decisions.push("accept");
    const result = await session.call("run_council_review");
    expect(result.isError).toBe(false);
    expect(session.prompts).toHaveLength(1);
    expect(session.prompts[0]).toContain("sonnet");
    expect(session.prompts[0]).toContain("codex-default");
    expect(session.executions).toEqual(["codex-default", "sonnet"]);
    expect(JSON.stringify(result.content)).toContain("51 токенов");
    expect(JSON.stringify(result.content)).toContain("оценка");
    expect(session.state.loadState(session.workingDirectoryPath).recentHistory).toHaveLength(2);
  } finally { await session.close(); }
});

it("rejects invalid councils before asking and isolates failed diagnostics and history", async () => {
  const session = await setup();
  try {
    for (const count of [0, 1, 2, 4]) {
      const targets = Array.from({ length: count }, () => ({ provider: "codex" }));
      expect((await session.call("run_council_review", { targets })).isError).toBe(true);
    }
    expect(session.prompts).toHaveLength(0);
    const reports = await session.registry.listProviderStatuses(true);
    expect(reports.every((report) => report.availabilityStatus === "error")).toBe(true);
    vi.spyOn(session.state, "appendHistoryEntry").mockRejectedValue(new Error("Local disk failure"));
    await session.state.updateState((state) => ({
      ...state, activeReviewer: { provider: "codex", model: "custom", effort: "ultra" },
    }));
    session.decisions.push("accept");
    const result = await session.call("run_cross_review", { provider: "claude" });
    expect(result.isError).toBe(false);
    expect(session.executions).toEqual(["claude-default"]);
    expect(session.prompts[0]).not.toContain("ultra");
  } finally { await session.close(); }
});

it("counts cache tokens only once and keeps tool events out of the reply", () => {
  expect(readTokenUsage({ input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 6,
    cache_creation_input_tokens: 3 })).toEqual({ inputTokens: 13, outputTokens: 2, source: "cli" });
  expect(readTokenUsage({ input_tokens: 10, output_tokens: 3, thinking_tokens: 2,
    cache_read_tokens: 5 })?.inputTokens).toBe(10);
  expect(readTokenUsage({ input_tokens: -1, output_tokens: 3 })).toBeUndefined();
  const events = parseCodexEvents([
    '{"type":"item.completed","item":{"type":"command_execution","text":"internal"}}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"report"}}',
    '{"type":"turn.completed","usage":{"input_tokens":20,"cached_input_tokens":9,"output_tokens":5}}',
  ].join("\n"));
  expect(events).toEqual({ responseText: "report", tokenUsage: { inputTokens: 20, outputTokens: 5, source: "cli" } });
});
