import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isSelectionBlocked, selectableReviewers } from "../src/reviewerAvailability.js";
import {
  removeCodexTomlMcpSection,
  upsertCodexTomlMcpSection,
} from "../src/cli/installer.js";
import type {
  ProviderReviewExecutionInput,
  ReviewerProviderAdapter,
} from "../src/providers/providerInterface.js";
import { ConsiliumProviderRegistry } from "../src/providers/providerRegistry.js";
import { ConsiliumStateStore } from "../src/server/stateStore.js";
import type {
  ProviderIdentifier,
  ProviderStatusReport,
  SingleReviewResult,
} from "../src/types.js";

function createMockAdapter(provider: ProviderIdentifier): ReviewerProviderAdapter {
  return {
    provider,
    displayName: `Mock ${provider}`,
    resolveSelection: (selection) => selection,
    async detectStatus(): Promise<ProviderStatusReport> {
      return {
        provider,
        displayName: `Mock ${provider}`,
        availabilityStatus: "ready",
        executablePath: `/mock/${provider}`,
        executionBridge: "native",
        wslDistributionName: null,
        versionText: "1.0.0",
        configuredDefaultModel: `${provider}-default`,
        statusMessage: "Ready",
        installHintCommand: "",
        models: [
          {
            slug: `${provider}-pro`,
            displayName: `${provider.toUpperCase()} Pro`,
            description: "Mock model",
            defaultEffort: "high",
            supportedEfforts: ["low", "medium", "high"],
          },
        ],
      };
    },
    async executeReview(input: ProviderReviewExecutionInput): Promise<SingleReviewResult> {
      return {
        provider,
        requestedModel: input.requestedModel,
        resolvedModel: input.requestedModel || `${provider}-default`,
        effort: input.requestedEffort || "medium",
        mode: input.mode,
        succeeded: true,
        durationMilliseconds: 12,
        redactedSecretsCount: input.redactedSecretsCount,
        responseText: `[${provider}] Verified brief: ${input.promptText}`,
        diagnosticNotice: null,
        errorMessage: null,
      };
    },
  };
}

describe("TOML configuration merger", () => {
  it("upserts and removes [mcp_servers.consilium] while preserving existing sections", () => {
    const originalToml = [
      'model = "gpt-6.3-astra"',
      "",
      "[desktop]",
      'followUpQueueMode = "steer"',
      "",
      "[mcp_servers.blender]",
      'command = "python.exe"',
    ].join("\n");

    const withConsilium = upsertCodexTomlMcpSection(
      originalToml,
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Users\\user\\.consilium\\runtime\\index.js",
    );
    expect(withConsilium).toContain("[mcp_servers.consilium]");
    expect(withConsilium).toContain("[mcp_servers.blender]");

    const updatedAgain = upsertCodexTomlMcpSection(
      withConsilium,
      "/usr/bin/node",
      "/opt/consilium/dist/index.js",
    );
    expect(updatedAgain.match(/\[mcp_servers\.consilium\]/g)?.length).toBe(1);
    expect(updatedAgain).toContain("/opt/consilium/dist/index.js");

    const cleaned = removeCodexTomlMcpSection(updatedAgain);
    expect(cleaned).not.toContain("[mcp_servers.consilium]");
    expect(cleaned).toContain("[mcp_servers.blender]");
    expect(cleaned).toContain('model = "gpt-6.3-astra"');
  });
});

describe("ConsiliumProviderRegistry & StateStore", () => {
  it("blocks sign-in and regional restrictions without treating a timeout as a region ban", async () => {
    const codex = await createMockAdapter("codex").detectStatus();
    const claude = await createMockAdapter("claude").detectStatus();
    const antigravity = await createMockAdapter("antigravity").detectStatus();
    claude.availabilityStatus = "authentication_required";
    antigravity.availabilityStatus = "network_blocked";
    antigravity.statusMessage = "Connection timeout";
    expect(isSelectionBlocked(antigravity)).toBe(false);
    antigravity.statusMessage = "Antigravity is not currently available in your location.";
    const reports = [codex, claude, antigravity];
    const reviewers = reports.map(({ provider }) => ({ provider, model: "", effort: "" }));
    expect(selectableReviewers(reviewers, reports)).toEqual([reviewers[0]]);
    expect(selectableReviewers(reviewers.slice(1), reports)).toEqual([]);
    claude.availabilityStatus = "ready";
    expect(selectableReviewers(reviewers, reports)).toEqual(reviewers.slice(0, 2));
  });

  it("rejects blocked additions and stops the entire review before confirmation", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "consilium-availability-"));
    try {
      const store = new ConsiliumStateStore(directory);
      const claude = createMockAdapter("claude");
      const antigravity = createMockAdapter("antigravity");
      const login = await claude.detectStatus();
      const region = await antigravity.detectStatus();
      login.availabilityStatus = "authentication_required";
      region.availabilityStatus = "network_blocked";
      region.statusMessage = "Not available in your region";
      claude.detectStatus = async () => login;
      antigravity.detectStatus = async () => region;
      const registry = new ConsiliumProviderRegistry(store, [createMockAdapter("codex"), claude, antigravity]);
      const confirm = vi.fn(async () => true);
      const authorization = { allowedRoots: [directory], confirm, language: "en" as const };
      const request = { brief: "Local test", workingDirectoryPath: directory };
      await registry.listProviderStatuses(true);
      const secondProcess = new ConsiliumProviderRegistry(new ConsiliumStateStore(directory), [claude, antigravity]);
      await expect(secondProcess.checkReviewerAccess("antigravity")).rejects.toThrow("Region restricted");
      await expect(registry.executeCouncilReview(request, authorization)).rejects.toThrow("Sign in required");
      await expect(registry.executeSingleReview({
        ...request, provider: "antigravity", mode: "verify_conclusions",
      }, authorization)).rejects.toThrow("Region restricted");
      expect(confirm).not.toHaveBeenCalled();
      const { selectionMode, activeReviewer, councilReviewers, preferredReviewMode } = store.loadState();
      const selection = { selectionMode, activeReviewer, councilReviewers, preferredReviewMode };
      await registry.savePanelSelection({ ...selection, preferredReviewMode: "git_diff" });
      await expect(registry.savePanelSelection({
        ...selection, activeReviewer: { provider: "claude", model: "sonnet", effort: "medium" },
      })).rejects.toThrow("Sign in required");
      await expect(registry.savePanelSelection({
        ...selection, councilReviewers: [activeReviewer, { provider: "antigravity", model: "gemini", effort: "" }],
      })).rejects.toThrow("Region restricted");
      expect(store.loadState().preferredReviewMode).toBe("git_diff");
      login.availabilityStatus = "ready";
      await registry.listProviderStatuses(true);
      await registry.checkReviewerAccess("claude");
      await secondProcess.checkReviewerAccess("claude");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("executes single and parallel council reviews, masks secrets, and persists history", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "consilium_state_test_"));
    const tempProject = fs.mkdtempSync(path.join(os.tmpdir(), "consilium_project_test_"));

    try {
      const stateStore = new ConsiliumStateStore(tempHome);
      const registry = new ConsiliumProviderRegistry(stateStore, [
        createMockAdapter("codex"),
        createMockAdapter("claude"),
        createMockAdapter("antigravity"),
      ]);

      const authorization = { allowedRoots: [tempProject], confirm: async () => true };
      const singleResult = await registry.executeSingleReview({
        provider: "codex",
        model: "codex-pro",
        effort: "high",
        mode: "verify_conclusions",
        brief: "Check token sk-proj-1234567890ABCDEFGHIJKLMN in handler",
        workingDirectoryPath: tempProject,
      }, authorization);

      expect(singleResult.succeeded).toBe(true);
      expect(singleResult.redactedSecretsCount).toBe(1);
      expect(singleResult.responseText).toContain("[REDACTED_API_KEY]");

      const councilResult = await registry.executeCouncilReview({
        targets: [
          { provider: "codex", model: "codex-pro", effort: "medium" },
          { provider: "claude", model: "claude-pro", effort: "high" },
        ],
        brief: "Compare architecture trade-offs",
        workingDirectoryPath: tempProject,
      }, authorization);

      expect(councilResult.results).toHaveLength(2);
      expect(councilResult.results.every((item) => item.succeeded)).toBe(true);

      const savedState = stateStore.loadState(fs.realpathSync.native(tempProject));
      expect(savedState.recentHistory).toHaveLength(3);
    } finally {
      fs.rmSync(tempHome, { recursive: true, force: true });
      fs.rmSync(tempProject, { recursive: true, force: true });
    }
  });
});
