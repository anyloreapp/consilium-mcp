import { createReviewAuthorization, reviewLanguage } from "./reviewAuthorization.js";
import {
  modelSchema, effortSchema, reviewModeSchema, providerIdentifierSchema, councilSchema, selectionSchema,
} from "../reviewSchemas.js";
import { formatReviewSummary } from "../reviewSummary.js";
import fs from "node:fs";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ConsiliumProviderRegistry } from "../providers/providerRegistry.js";
import { resolveConsiliumRuntimePaths } from "../runtimePaths.js";
import type {
  CouncilReviewResult,
  ProviderIdentifier,
  ProviderStatusReport,
  ReviewMode,
  SingleReviewResult,
} from "../types.js";
import { ConsiliumStateStore } from "./stateStore.js";
import { NetworkGuardError } from "../security/networkGuard.js";

export const CONSILIUM_PANEL_RESOURCE_URI = "ui://consilium/panel.html";

export function loadBundledUiHtmlContent(): string {
  const { bundledUiHtmlFilePath } = resolveConsiliumRuntimePaths(import.meta.url);
  try {
    return fs.readFileSync(bundledUiHtmlFilePath, "utf8");
  } catch {
    return "<!doctype html><html><body><p>Consilium MCP UI bundle not built yet. Run <code>pnpm run build</code>.</p></body></html>";
  }
}

function formatSingleReviewMarkdown(result: SingleReviewResult, language: string): string {
  const lines = [
    `### ${formatReviewSummary(result, language)}`,
    `${result.mode} · ${(result.durationMilliseconds / 1000).toFixed(1)} s`,
  ];
  if (result.reportedModel && result.resolvedModel !== result.reportedModel) {
    lines.push(`${language === "ru" ? "Запрошенная модель" : "Requested model"} · ${result.resolvedModel}`);
  }
  if (result.redactedSecretsCount > 0) {
    lines.push(language === "ru" ? `Скрыто значений · ${result.redactedSecretsCount}` : `Masked values · ${result.redactedSecretsCount}`);
  }
  if (result.diagnosticNotice) {
    lines.push(`${language === "ru" ? "Диагностика" : "Diagnostics"} · ${result.diagnosticNotice}`);
  }
  lines.push("");

  if (result.succeeded) {
    lines.push(result.responseText);
  } else {
    lines.push(`${language === "ru" ? "Ошибка" : "Error"} · ${result.errorMessage ?? "Unknown review execution error."}`);
  }
  return lines.join("\n");
}

function formatCouncilReviewMarkdown(council: CouncilReviewResult, language: string): string {
  const totalSeconds = (council.totalDurationMilliseconds / 1000).toFixed(1);
  const counted = council.results.filter((item) => item.tokenUsage);
  const total = counted.reduce((sum, item) => sum + item.tokenUsage!.inputTokens + item.tokenUsage!.outputTokens, 0);
  const approximate = counted.some((item) => item.tokenUsage?.source === "estimated");
  const sections: string[] = [
    `## Consilium MCP · ${council.results.length} · ${totalSeconds} s`,
    language === "en" ? (counted.length ? `Total for ${counted.length}/${council.results.length} · ${approximate ? "≈" : ""}${total} tokens` : "Usage unknown") :
    counted.length ? `Сумма по ${counted.length} из ${council.results.length} · ${approximate ? "≈" : ""}${total} токенов` : "Расход неизвестен",
    "",
  ];
  for (const singleResult of council.results) {
    sections.push(formatSingleReviewMarkdown(singleResult, language));
    sections.push("\n---\n");
  }
  return sections.join("\n");
}

function formatProviderOverviewText(
  providers: ProviderStatusReport[],
  activeSummary: string,
): string {
  const lines = [
    "Consilium MCP Cross-Review Panel",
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

  const loadReviewState = (directory: string) => {
    try {
      return stateStore.loadState(directory.trim());
    } catch {
      // Сбой повторного чтения файла не должен превращать полученный ответ в ошибку.
      return undefined;
    }
  };

  const server = new McpServer({
    name: "consilium-mcp",
    version: "0.1.0",
  }, { instructions: "Always show review recipients, model, effort and token counts per reviewer in chat. Distinguish CLI usage from estimates. Never approve on behalf of the user or retry a declined review." });

  // Единый HTML-ресурс MCP App, одинаково работающий в Antigravity, Codex/ChatGPT и Claude Desktop
  server.registerResource(
    "consilium-panel",
    CONSILIUM_PANEL_RESOURCE_URI,
    {
      title: "Consilium MCP Peer-Review Panel",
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
      title: "Consilium MCP Panel",
      description:
        "Open the interactive Consilium MCP panel to choose which provider (Codex/ChatGPT, Claude, Antigravity), model, and reasoning effort to address cross-reviews to.",
      inputSchema: {
        refresh: z
          .boolean()
          .optional()
          .describe("Local catalogs only. Use the panel button to check providers online."),
      },
      _meta: {
        ui: {
          resourceUri: CONSILIUM_PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Consilium MCP" },
            { type: "global", title: "Consilium MCP" },
          ],
        },
      },
    },
    async (argumentsObject) => {
      const providers = await registry.listProviderStatuses();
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
        "Send conclusions, an architecture plan, or code changes to another AI coding agent (Codex/ChatGPT, Claude, or Antigravity) for independent verification after mandatory manual confirmation. Report the recipient, model and token counts from the result in chat. If provider/model/effort are omitted, uses the user's active selection from the Consilium MCP panel.",
      inputSchema: {
        brief: z
          .string()
          .default("")
          .describe(
            "Structured review brief: user goal, your findings/plan/diff, and concrete questions to verify. When mode='git_diff', the server automatically captures and attaches git status + git diff (brief may be empty or hold extra focus instructions).",
          ),
        workingDirectoryPath: z
          .string()
          .describe("Absolute path to the specific project directory to inspect (never pass home or drive root)."),
        provider: providerIdentifierSchema
          .optional()
          .describe("Target review provider ('codex', 'claude', or 'antigravity'). Omit to use panel selection."),
        model: modelSchema
          .optional()
          .describe("Explicit model slug or display name (e.g., 'gpt-6.3-astra', 'opus', 'gemini-4-neon-xhigh')."),
        effort: effortSchema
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
        await createReviewAuthorization(server, extra),
      );

      const providers = await registry.listProviderStatuses();
      const state = loadReviewState(argumentsObject.workingDirectoryPath);

      return {
        isError: !result.succeeded,
        content: [
          {
            type: "text",
            text: formatSingleReviewMarkdown(result, reviewLanguage(extra._meta)),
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
        "Fan out a review brief in parallel to multiple AI reviewers (for example, Codex GPT-6.3-Astra + Claude Opus simultaneously) after one mandatory manual confirmation of all recipients. Report each recipient, model and token count in chat.",
      inputSchema: {
        brief: z
          .string()
          .default("")
          .describe("Structured review brief or problem description (optional when mode='git_diff')."),
        workingDirectoryPath: z
          .string()
          .describe("Absolute path to the specific project directory."),
        targets: councilSchema.optional()
          .describe("List of reviewers to query in parallel. Omit to use saved Council selection."),
        mode: reviewModeSchema.optional(),
        filePaths: z.array(z.string()).optional(),
        gitBaseBranch: z.string().optional(),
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
          gitBaseBranch: argumentsObject.gitBaseBranch,
          workingDirectoryPath: argumentsObject.workingDirectoryPath,
          timeoutSeconds: argumentsObject.timeoutSeconds,
        },
        await createReviewAuthorization(server, extra),
      );

      const providers = await registry.listProviderStatuses();
      const state = loadReviewState(argumentsObject.workingDirectoryPath);
      const allFailed = councilResult.results.every((item) => !item.succeeded);

      return {
        isError: allFailed,
        content: [
          {
            type: "text",
            text: formatCouncilReviewMarkdown(councilResult, reviewLanguage(extra._meta)),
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
      const providers = await registry.listProviderStatuses();
      const state = stateStore.loadState();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              activeReviewer: state.activeReviewer, councilReviewers: state.councilReviewers,
              reviewerPreferences: state.reviewerPreferences,
              selectionMode: state.selectionMode, preferredReviewMode: state.preferredReviewMode,
              providers: providers.map(({ executablePath, ...report }) => report),
            }, null, 2),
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
        "Save the default target provider, model, reasoning effort, or review mode used across Consilium MCP.",
      inputSchema: {
        provider: providerIdentifierSchema,
        model: modelSchema.optional(),
        effort: effortSchema.optional(),
        mode: reviewModeSchema.optional(),
      },
    },
    async (argumentsObject) => {
      await registry.checkReviewerAccess(argumentsObject.provider);
      const updated = await stateStore.updateState((current) => {
        const { provider } = argumentsObject;
        const saved = current.reviewerPreferences.find((reviewer) => reviewer.provider === provider);
        const model = argumentsObject.model ?? saved?.model ?? "";
        const effort = argumentsObject.effort ?? (model === saved?.model ? saved.effort : "");
        return {
          ...current,
          selectionMode: "single",
          activeReviewer: { provider, model, effort },
          preferredReviewMode: argumentsObject.mode ?? current.preferredReviewMode,
        };
      });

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
        checkOnline: z.boolean().optional(),
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    async (argumentsObject) => {
      let providers;
      try {
        providers = await registry.listProviderStatuses(argumentsObject.checkOnline === true);
      } catch (error) {
        if (!(error instanceof NetworkGuardError)) throw error;
        return {
          isError: true, content: [{ type: "text", text: error.message }],
          structuredContent: { error: "vpnBlocked" },
        };
      }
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
      inputSchema: selectionSchema,
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    async (argumentsObject) => {
      const updatedState = await registry.savePanelSelection(argumentsObject);
      const providers = await registry.listProviderStatuses();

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
