import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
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
        responseText: `[${provider}] Verified brief: ${input.sanitizedBrief}`,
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

      const singleResult = await registry.executeSingleReview({
        provider: "codex",
        model: "codex-pro",
        effort: "high",
        mode: "verify_conclusions",
        brief: "Check token sk-proj-1234567890ABCDEFGHIJKLMN in handler",
        workingDirectoryPath: tempProject,
      });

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
      });

      expect(councilResult.results).toHaveLength(2);
      expect(councilResult.results.every((item) => item.succeeded)).toBe(true);

      const savedState = stateStore.loadState();
      expect(savedState.recentHistory).toHaveLength(3);
    } finally {
      fs.rmSync(tempHome, { recursive: true, force: true });
      fs.rmSync(tempProject, { recursive: true, force: true });
    }
  });
});
