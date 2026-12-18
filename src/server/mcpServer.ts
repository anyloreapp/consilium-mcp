import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ConsiliumProviderRegistry } from "../providers/providerRegistry.js";
import type {
  CouncilReviewResult,
  ProviderIdentifier,
  ProviderStatusReport,
  ReviewMode,
  SingleReviewResult,
} from "../types.js";
import { ConsiliumStateStore } from "./stateStore.js";

export const CONSILIUM_PANEL_RESOURCE_URI = "ui://consilium/panel.html";

const providerIdentifierSchema = z.enum(["codex", "claude", "antigravity"]);
const reviewModeSchema = z.enum([
  "verify_conclusions",
  "independent_opinion",
  "git_diff",
]);

function resolveBundledUiHtmlFilePath(): string {
  const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDirectory, "ui", "index.html"),
    path.resolve(currentDirectory, "..", "dist", "ui", "index.html"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0] ?? path.resolve(currentDirectory, "ui", "index.html");
}

export function loadBundledUiHtmlContent(): string {
  const htmlFilePath = resolveBundledUiHtmlFilePath();
  if (!fs.existsSync(htmlFilePath)) {
    return "<!doctype html><html><body><p>AI Consilium UI bundle not built yet. Run <code>pnpm run build</code>.</p></body></html>";
  }
  return fs.readFileSync(htmlFilePath, "utf8");
}

function formatSingleReviewMarkdown(result: SingleReviewResult): string {
  const statusHeading = result.succeeded ? "COMPLETED" : "FAILED";
  const durationSeconds = (result.durationMilliseconds / 1000).toFixed(1);
  const lines: string[] = [
    `### AI Consilium Review — ${result.provider.toUpperCase()} (${statusHeading})`,
    `- **Model:** \`${result.resolvedModel}\` (requested: \`${result.requestedModel || "default"}\`)`,
    `- **Effort:** \`${result.effort || "default"}\` | **Mode:** \`${result.mode}\` | **Duration:** ${durationSeconds}s`,
  ];

  if (result.redactedSecretsCount > 0) {
    lines.push(`- **Security:** masked ${result.redactedSecretsCount} secret value(s) before sending.`);
  }
  if (result.diagnosticNotice) {
    lines.push(`- **Diagnostics:** ${result.diagnosticNotice}`);
  }
  lines.push("");

  if (result.succeeded) {
    lines.push(result.responseText);
  } else {
    lines.push(`**Error:** ${result.errorMessage ?? "Unknown review execution error."}`);
  }
  return lines.join("\n");
}

function formatCouncilReviewMarkdown(council: CouncilReviewResult): string {
  const totalSeconds = (council.totalDurationMilliseconds / 1000).toFixed(1);
  const sections: string[] = [
    `## AI Consilium Parallel Council (${council.results.length} Reviewers, ${totalSeconds}s total)`,
    "",
  ];
  for (const singleResult of council.results) {
    sections.push(formatSingleReviewMarkdown(singleResult));
    sections.push("\n---\n");
  }
  return sections.join("\n");
}

function formatProviderOverviewText(
  providers: ProviderStatusReport[],
  activeSummary: string,
): string {
  const lines = [
    "AI Consilium Cross-Review Panel",
    `Active configuration: ${activeSummary}`,
    "",
    "Detected providers:",
  ];
  for (const report of providers) {
    const modelNames = report.models.map((item) => item.slug).join(", ");
    lines.push(
      `- ${report.displayName} [${report.provider}]: ${report.availabilityStatus} — ${report.statusMessage} (models: ${modelNames})`,
    );
  }
  return lines.join("\n");
}

export function createConsiliumMcpServer(
  customRegistry?: ConsiliumProviderRegistry,
): McpServer {
  const stateStore = customRegistry?.getStateStore() ?? new ConsiliumStateStore();
  const registry = customRegistry ?? new ConsiliumProviderRegistry(stateStore);

  const server = new McpServer({
    name: "consilium-mcp",
    version: "0.1.0",
  });

  // Единый HTML-ресурс MCP App, одинаково работающий в Antigravity, Codex/ChatGPT и Claude Desktop
  server.registerResource(
    "consilium-panel",
    CONSILIUM_PANEL_RESOURCE_URI,
    {
      title: "AI Consilium Peer-Review Panel",
      description:
        "Interactive cross-model peer-review selector and report viewer for Claude, Codex/ChatGPT, and Antigravity.",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
        "com.google.antigravity/ui": {
          scrollable: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: CONSILIUM_PANEL_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadBundledUiHtmlContent(),
        },
      ],
    }),
  );

  // 1. Открытие визуальной панели выбора модели (в чате любого клиента или в боковой панели Antigravity)
  server.registerTool(
    "open_review_panel",
    {
      title: "AI Consilium Panel",
      description:
        "Open the interactive AI Consilium panel to choose which provider (Codex/ChatGPT, Claude, Antigravity), model, and reasoning effort to address cross-reviews to.",
      inputSchema: {
        refresh: z
          .boolean()
          .optional()
          .describe("Force refresh of installed CLI provider statuses and model lists."),
      },
      _meta: {
        ui: {
          resourceUri: CONSILIUM_PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "AI Consilium" },
            { type: "global", title: "AI Consilium" },
          ],
        },
      },
    },
    async (argumentsObject) => {
      const providers = await registry.listProviderStatuses(Boolean(argumentsObject.refresh));
      const state = stateStore.loadState();
      const activeSummary =
        state.selectionMode === "council"
          ? `Council (${state.councilReviewers.map((item) => `${item.provider}:${item.model || "default"}`).join(", ")})`
          : `${state.activeReviewer.provider} / ${state.activeReviewer.model || "default"} (${state.activeReviewer.effort || "default"})`;

      return {
        content: [
          {
            type: "text",
            text: formatProviderOverviewText(providers, activeSummary),
          },
        ],
        structuredContent: {
          viewType: "panel",
          providers,
          state,
        },
      };
    },
  );

  // 2. Запуск одиночного кросс-ревью выбранной моделью
  server.registerTool(
    "run_cross_review",
    {
      title: "Run Cross-Review",
      description:
        "Send conclusions, an architecture plan, or code changes to another AI coding agent (Codex/ChatGPT, Claude, or Antigravity) in strictly enforced read-only mode for independent verification. If provider/model/effort are omitted, uses the user's active selection from the AI Consilium panel.",
      inputSchema: {
        brief: z
          .string()
          .describe(
            "Structured review brief: user goal, your findings/plan/diff, and concrete questions to verify. For pure git diff review in Codex without custom prompt, pass an empty string with mode='git_diff'.",
          ),
        workingDirectoryPath: z
          .string()
          .describe("Absolute path to the specific project directory to inspect (never pass home or drive root)."),
        provider: providerIdentifierSchema
          .optional()
          .describe("Target review provider ('codex', 'claude', or 'antigravity'). Omit to use panel selection."),
        model: z
          .string()
          .optional()
          .describe("Explicit model slug or display name (e.g., 'gpt-6.3-astra', 'opus', 'gemini-4-neon-xhigh')."),
        effort: z
          .string()
          .optional()
          .describe("Reasoning effort level (e.g., 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')."),
        mode: reviewModeSchema
          .optional()
          .describe("Review mode: 'verify_conclusions' (default), 'independent_opinion', or 'git_diff'."),
        filePaths: z
          .array(z.string())
          .optional()
          .describe("Priority relative or absolute file paths the reviewer should inspect."),
        gitBaseBranch: z
          .string()
          .optional()
          .describe("Optional base branch when mode is 'git_diff'."),
        timeoutSeconds: z
          .number()
          .int()
          .min(15)
          .max(1200)
          .optional()
          .describe("Execution timeout in seconds (default 300)."),
      },
      _meta: {
        ui: {
          resourceUri: CONSILIUM_PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (argumentsObject, extra) => {
      const result = await registry.executeSingleReview(
        {
          provider: argumentsObject.provider as ProviderIdentifier | undefined,
          model: argumentsObject.model,
          effort: argumentsObject.effort,
          mode: (argumentsObject.mode as ReviewMode | undefined) ?? stateStore.loadState().preferredReviewMode,
          brief: argumentsObject.brief,
          filePaths: argumentsObject.filePaths,
          gitBaseBranch: argumentsObject.gitBaseBranch,
          workingDirectoryPath: argumentsObject.workingDirectoryPath,
          timeoutSeconds: argumentsObject.timeoutSeconds,
        },
        extra.signal,
      );

      const providers = await registry.listProviderStatuses(false);
      const state = stateStore.loadState();

      return {
        isError: !result.succeeded,
        content: [
          {
            type: "text",
            text: formatSingleReviewMarkdown(result),
          },
        ],
        structuredContent: {
          viewType: "single_result",
          result,
          providers,
          state,
        },
      };
    },
  );

  // 3. Параллельный консилиум из 2–3 моделей одновременно
  server.registerTool(
    "run_council_review",
    {
      title: "Run Parallel Council Review",
      description:
        "Fan out a review brief in parallel to multiple AI reviewers (for example, Codex GPT-6.3-Astra + Claude Opus simultaneously) in read-only mode and return all independent verdicts.",
      inputSchema: {
        brief: z.string().min(1).describe("Structured review brief or problem description."),
        workingDirectoryPath: z
          .string()
          .describe("Absolute path to the specific project directory."),
        targets: z
          .array(
            z.object({
              provider: providerIdentifierSchema,
              model: z.string().default(""),
              effort: z.string().default("medium"),
            }),
          )
          .optional()
          .describe("List of reviewers to query in parallel. Omit to use saved Council selection."),
        mode: reviewModeSchema.optional(),
        filePaths: z.array(z.string()).optional(),
        timeoutSeconds: z.number().int().min(15).max(1200).optional(),
      },
      _meta: {
        ui: {
          resourceUri: CONSILIUM_PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (argumentsObject, extra) => {
      const councilResult = await registry.executeCouncilReview(
        {
          targets: argumentsObject.targets,
          mode: argumentsObject.mode as ReviewMode | undefined,
          brief: argumentsObject.brief,
          filePaths: argumentsObject.filePaths,
          workingDirectoryPath: argumentsObject.workingDirectoryPath,
          timeoutSeconds: argumentsObject.timeoutSeconds,
        },
        extra.signal,
      );

      const providers = await registry.listProviderStatuses(false);
      const state = stateStore.loadState();
      const allFailed = councilResult.results.every((item) => !item.succeeded);

      return {
        isError: allFailed,
        content: [
          {
            type: "text",
            text: formatCouncilReviewMarkdown(councilResult),
          },
        ],
        structuredContent: {
          viewType: "council_result",
          councilResult,
          providers,
          state,
        },
      };
    },
  );

  // 4. Текстовый список провайдеров и моделей (для TUI/CLI без HTML)
  server.registerTool(
    "list_reviewers",
    {
      title: "List Available Reviewers & Models",
      description:
        "List detected AI review providers (Codex, Claude, Antigravity), their health status, available models, supported effort levels, and the active default reviewer.",
      inputSchema: {
        refresh: z.boolean().optional(),
      },
    },
    async (argumentsObject) => {
      const providers = await registry.listProviderStatuses(Boolean(argumentsObject.refresh));
      const state = stateStore.loadState();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ activeState: state, providers }, null, 2),
          },
        ],
      };
    },
  );

  // 5. Текстовое переключение активного ревьюера голосом/командой в чате
  server.registerTool(
    "set_default_reviewer",
    {
      title: "Set Default Reviewer Model",
      description:
        "Save the default target provider, model, reasoning effort, or review mode used across AI Consilium.",
      inputSchema: {
        provider: providerIdentifierSchema,
        model: z.string().default(""),
        effort: z.string().default("medium"),
        mode: reviewModeSchema.optional(),
      },
    },
    async (argumentsObject) => {
      const updated = stateStore.updateState((current) => ({
        ...current,
        selectionMode: "single",
        activeReviewer: {
          provider: argumentsObject.provider,
          model: argumentsObject.model,
          effort: argumentsObject.effort,
        },
        preferredReviewMode: argumentsObject.mode ?? current.preferredReviewMode,
      }));

      return {
        content: [
          {
            type: "text",
            text: `Default reviewer updated to ${updated.activeReviewer.provider} / ${updated.activeReviewer.model || "(provider default)"} (effort: ${updated.activeReviewer.effort || "default"}, mode: ${updated.preferredReviewMode}).`,
          },
        ],
      };
    },
  );

  // 6. Скрытые сервисные инструменты только для UI-виджета (visibility: ["app"])
  server.registerTool(
    "app_get_dashboard_state",
    {
      title: "Get Dashboard State",
      inputSchema: {
        refresh: z.boolean().optional(),
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    async (argumentsObject) => {
      const providers = await registry.listProviderStatuses(Boolean(argumentsObject.refresh));
      const state = stateStore.loadState();
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { viewType: "panel", providers, state },
      };
    },
  );

  server.registerTool(
    "app_save_selection",
    {
      title: "Save UI Selection",
      inputSchema: {
        selectionMode: z.enum(["single", "council"]),
        activeReviewer: z.object({
          provider: providerIdentifierSchema,
          model: z.string(),
          effort: z.string(),
        }),
        councilReviewers: z.array(
          z.object({
            provider: providerIdentifierSchema,
            model: z.string(),
            effort: z.string(),
          }),
        ),
        preferredReviewMode: reviewModeSchema,
        redactSecrets: z.boolean().optional(),
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    async (argumentsObject) => {
      const updatedState = stateStore.updateState((current) => ({
        ...current,
        selectionMode: argumentsObject.selectionMode,
        activeReviewer: argumentsObject.activeReviewer,
        councilReviewers:
          argumentsObject.councilReviewers.length > 0
            ? argumentsObject.councilReviewers
            : current.councilReviewers,
        preferredReviewMode: argumentsObject.preferredReviewMode,
        redactSecrets:
          argumentsObject.redactSecrets !== undefined
            ? argumentsObject.redactSecrets
            : current.redactSecrets,
      }));
      const providers = await registry.listProviderStatuses(false);

      return {
        content: [{ type: "text", text: "saved" }],
        structuredContent: {
          viewType: "panel",
          providers,
          state: updatedState,
        },
      };
    },
  );

  return server;
}

export async function startConsiliumStdioServer(): Promise<void> {
  const server = createConsiliumMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
