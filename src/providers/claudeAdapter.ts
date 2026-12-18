import { readTokenUsage } from "./reviewUsage.js";
import os from "node:os";
import path from "node:path";
import { translateWindowsPathToWslPath } from "../security/pathGuard.js";
import { runIsolatedProcess } from "../security/processRunner.js";
import type {
  ModelDescriptor,
  ReviewerSelection,
  ReviewTokenUsage,
  ProviderStatusReport,
  SingleReviewResult,
} from "../types.js";
import {
  buildWslBridgeEnvironment,
  discoverExecutableInWsl,
  isExecutableFile,
  locateNativeExecutableInPath,
  type DiscoveredExecutable,
  type ProviderReviewExecutionInput,
  type ReviewerProviderAdapter,
} from "./providerInterface.js";

const CLAUDE_SUPPORTED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const CLAUDE_MODELS_CATALOG: ModelDescriptor[] = [
  {
    slug: "opus",
    displayName: "Claude Opus (Latest)",
    description: "Deepest Anthropic reasoning model for architecture, security, and subtle bugs.",
    defaultEffort: "high",
    supportedEfforts: CLAUDE_SUPPORTED_EFFORTS,
  },
  {
    slug: "sonnet",
    displayName: "Claude Sonnet (Latest)",
    description: "Balanced frontier coding and peer-review model.",
    defaultEffort: "medium",
    supportedEfforts: CLAUDE_SUPPORTED_EFFORTS,
  },
  {
    slug: "haiku",
    displayName: "Claude Haiku (Latest)",
    description: "Fast, lightweight sanity-check model.",
    defaultEffort: "low",
    supportedEfforts: CLAUDE_SUPPORTED_EFFORTS,
  },
];

async function discoverClaudeExecutable(abortSignal?: AbortSignal): Promise<DiscoveredExecutable | null> {
  const inPath = locateNativeExecutableInPath("claude");
  if (inPath) {
    return { executablePath: inPath, executionBridge: "native", wslDistributionName: null };
  }

  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] ?? "";
    const windowsCandidates = [
      path.join(os.homedir(), ".local", "bin", "claude.exe"),
      path.join(localAppData, "Programs", "claude", "claude.exe"),
      path.join(localAppData, "AnthropicClaude", "claude.exe"),
    ];
    for (const candidate of windowsCandidates) {
      if (isExecutableFile(candidate)) {
        return { executablePath: candidate, executionBridge: "native", wslDistributionName: null };
      }
    }
  } else {
    const posixCandidates = [
      path.join(os.homedir(), ".local", "bin", "claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
    ];
    for (const candidate of posixCandidates) {
      if (isExecutableFile(candidate)) {
        return { executablePath: candidate, executionBridge: "native", wslDistributionName: null };
      }
    }
  }

  return discoverExecutableInWsl("claude", abortSignal);
}

function parseClaudeJsonOutput(rawOutput: string): {
  responseText: string;
  isError: boolean;
  tokenUsage?: ReviewTokenUsage;
  reportedModel?: string;
} {
  const trimmed = rawOutput.trim();
  if (trimmed.length === 0) {
    return { responseText: "", isError: true };
  }

  try {
    const parsed = JSON.parse(trimmed) as {
      result?: string;
      is_error?: boolean;
      usage?: unknown;
      modelUsage?: Record<string, unknown>;
      error?: string;
    };
    if (typeof parsed.result === "string") {
      const models = Object.keys(parsed.modelUsage ?? {});
      return {
        responseText: parsed.result.trim(),
        tokenUsage: readTokenUsage(parsed.usage),
        reportedModel: models.length === 1 ? models[0] : undefined,
        isError: Boolean(parsed.is_error),
      };
    }
    if (typeof parsed.error === "string") {
      return {
        responseText: parsed.error.trim(),
        isError: true,
      };
    }
  } catch {
    // Если CLI вернул обычный текст вместо JSON-обёртки, используем его напрямую
  }

  return { responseText: trimmed, isError: false };
}

export class ClaudeProviderAdapter implements ReviewerProviderAdapter {
  public readonly provider = "claude" as const;
  public readonly displayName = "Anthropic Claude Code";

  public localCatalog() {
    return { models: CLAUDE_MODELS_CATALOG, configuredDefaultModel: "sonnet" };
  }

  public resolveSelection(selection: ReviewerSelection): ReviewerSelection {
    const requested = selection.model.toLowerCase();
    const descriptor = CLAUDE_MODELS_CATALOG.find((model) =>
      model.slug === requested || model.displayName.toLowerCase() === requested,
    );
    const effort = selection.effort || descriptor?.defaultEffort || "medium";
    if (!CLAUDE_SUPPORTED_EFFORTS.includes(effort)) {
      throw new Error(`Unsupported Claude effort '${effort}'.`);
    }
    return { provider: this.provider, model: descriptor?.slug || selection.model || "sonnet", effort };
  }

  public async detectStatus(): Promise<ProviderStatusReport> {
    const discovered = await discoverClaudeExecutable();
    if (!discovered) {
      return {
        provider: this.provider,
        displayName: this.displayName,
        availabilityStatus: "not_installed",
        executablePath: null,
        executionBridge: "unavailable",
        wslDistributionName: null,
        versionText: null,
        configuredDefaultModel: "sonnet",
        statusMessage: "Claude Code CLI (`claude`) was not found natively or in WSL.",
        installHintCommand: "pnpm add -g @anthropic-ai/claude-code",
        models: CLAUDE_MODELS_CATALOG,
      };
    }

    let versionText: string | null = null;
    let isLoggedIn = (process.env["ANTHROPIC_API_KEY"] ?? "").trim().length > 0;

    try {
      const versionResult =
        discovered.executionBridge === "wsl" && discovered.wslDistributionName
          ? await runIsolatedProcess({
              executablePath: "wsl.exe",
              argumentsList: [
                "-d",
                discovered.wslDistributionName,
                "--exec",
                discovered.executablePath,
                "--version",
              ],
              workingDirectoryPath: os.tmpdir(),
              timeoutSeconds: 8,
            })
          : await runIsolatedProcess({
              executablePath: discovered.executablePath,
              argumentsList: ["--version"],
              workingDirectoryPath: os.tmpdir(),
              timeoutSeconds: 8,
            });
      versionText = versionResult.standardOutput.trim().split(/\r?\n/)[0]?.trim() || null;

      if (!isLoggedIn) {
        const authResult =
          discovered.executionBridge === "wsl" && discovered.wslDistributionName
            ? await runIsolatedProcess({
                executablePath: "wsl.exe",
                argumentsList: [
                  "-d",
                  discovered.wslDistributionName,
                  "--exec",
                  discovered.executablePath,
                  "auth",
                  "status",
                ],
                workingDirectoryPath: os.tmpdir(),
                timeoutSeconds: 8,
              })
            : await runIsolatedProcess({
                executablePath: discovered.executablePath,
                argumentsList: ["auth", "status"],
                workingDirectoryPath: os.tmpdir(),
                timeoutSeconds: 8,
              });

        let parsedAuthJsonSuccessfully = false;
        try {
          const authJson = JSON.parse(authResult.standardOutput.trim()) as {
            loggedIn?: boolean;
          };
          if (typeof authJson.loggedIn === "boolean") {
            isLoggedIn = authJson.loggedIn;
            parsedAuthJsonSuccessfully = true;
          }
        } catch {
          if (authResult.exitCode === 0) {
            isLoggedIn = !authResult.standardOutput.toLowerCase().includes("not logged in");
            parsedAuthJsonSuccessfully = true;
          }
        }

        // Только если CLI не вернул структурированный JSON статуса, проверяем наличие .credentials.json
        if (!parsedAuthJsonSuccessfully && !isLoggedIn) {
          if (discovered.executionBridge === "wsl" && discovered.wslDistributionName) {
            const credentialCheck = await runIsolatedProcess({
              executablePath: "wsl.exe",
              argumentsList: ["-d", discovered.wslDistributionName, "--", "sh", "-s"],
              workingDirectoryPath: os.tmpdir(),
              standardInputText: 'test -s "$HOME/.claude/.credentials.json" && printf "OK"\n',
              timeoutSeconds: 5,
            });
            isLoggedIn = credentialCheck.standardOutput.trim() === "OK";
          } else {
            const credentialsPath = path.join(os.homedir(), ".claude", ".credentials.json");
            try {
              const fsModule = await import("node:fs");
              isLoggedIn =
                fsModule.existsSync(credentialsPath) &&
                fsModule.statSync(credentialsPath).size > 10;
            } catch {
              isLoggedIn = false;
            }
          }
        }
      }
    } catch {
      // Оставляем статус по найденным данным
    }

    const bridgeNote =
      discovered.executionBridge === "wsl"
        ? `WSL (${discovered.wslDistributionName})`
        : "native";

    return {
      provider: this.provider,
      displayName: this.displayName,
      availabilityStatus: isLoggedIn ? "ready" : "authentication_required",
      executablePath: discovered.executablePath,
      executionBridge: discovered.executionBridge,
      wslDistributionName: discovered.wslDistributionName,
      versionText,
      configuredDefaultModel: "sonnet",
      statusMessage: isLoggedIn
        ? `Ready (${versionText ?? "claude"}, ${bridgeNote})`
        : `Claude Code found (${bridgeNote}), but sign-in is required (run \`claude auth login\`).`,
      installHintCommand: "claude auth login",
      models: CLAUDE_MODELS_CATALOG,
    };
  }

  public async executeReview(input: ProviderReviewExecutionInput): Promise<SingleReviewResult> {
    const startedAt = Date.now();
    const discovered = await discoverClaudeExecutable(input.abortSignal);

    if (!discovered) {
      return {
        provider: this.provider,
        requestedModel: input.requestedModel,
        resolvedModel: input.requestedModel || "sonnet",
        effort: input.requestedEffort,
        mode: input.mode,
        succeeded: false,
        durationMilliseconds: Date.now() - startedAt,
        redactedSecretsCount: input.redactedSecretsCount,
        responseText: "",
        diagnosticNotice: null,
        errorMessage: "Claude Code CLI (`claude`) is not installed natively or in WSL.",
      };
    }

    const { requestedModel: resolvedModel, requestedEffort: effectiveEffort, promptText } = input;

    // Жёсткая изоляция read-only: --safe-mode сохраняет OAuth claude.ai, но отключает хуки/MCP/плагины;
    // --restricted и --tools Read,Grep,Glob физически убирают инструменты записи и выполнения команд.
    const claudeArguments: string[] = [
      "-p",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--safe-mode",
      "--restricted",
      "--permission-mode",
      "plan",
      "--permission-prompts",
      "none",
      "--tools",
      "Read,Grep,Glob",
      "--disallowed-tools",
      "Edit,Write,MultiEdit,NotebookEdit,Bash",
      "--model",
      resolvedModel,
    ];

    if (effectiveEffort.length > 0) {
      claudeArguments.push("--effort", effectiveEffort);
    }

    let executionResult;
    if (discovered.executionBridge === "wsl" && discovered.wslDistributionName) {
      const wslDirectoryPath = translateWindowsPathToWslPath(
        input.workingDirectoryPath,
        discovered.wslDistributionName,
      );
      executionResult = await runIsolatedProcess({
        executablePath: "wsl.exe",
        argumentsList: [
          "-d",
          discovered.wslDistributionName,
          "--cd",
          wslDirectoryPath,
          "--exec",
          discovered.executablePath,
          ...claudeArguments,
        ],
        workingDirectoryPath: input.workingDirectoryPath,
        standardInputText: promptText,
        environmentOverrides: buildWslBridgeEnvironment(input.childRecursionEnvironment),
        timeoutSeconds: input.timeoutSeconds,
        abortSignal: input.abortSignal,
      });
    } else {
      executionResult = await runIsolatedProcess({
        executablePath: discovered.executablePath,
        provider: this.provider,
        argumentsList: claudeArguments,
        workingDirectoryPath: input.workingDirectoryPath,
        standardInputText: promptText,
        environmentOverrides: input.childRecursionEnvironment,
        timeoutSeconds: input.timeoutSeconds,
        abortSignal: input.abortSignal,
      });
    }

    if (executionResult.timedOut) {
      return {
        provider: this.provider,
        requestedModel: input.requestedModel,
        resolvedModel,
        effort: effectiveEffort,
        mode: input.mode,
        succeeded: false,
        durationMilliseconds: executionResult.durationMilliseconds,
        redactedSecretsCount: input.redactedSecretsCount,
        responseText: "",
        diagnosticNotice: null,
        errorMessage: `Claude review timed out after ${input.timeoutSeconds}s (model: ${resolvedModel}).`,
      };
    }

    if (executionResult.outputTruncated) throw new Error("Claude output truncated.");
    const parsedOutput = parseClaudeJsonOutput(executionResult.standardOutput);

    if (executionResult.exitCode !== 0 || parsedOutput.isError) {
      return {
        provider: this.provider,
        requestedModel: input.requestedModel,
        resolvedModel,
        effort: effectiveEffort,
        mode: input.mode,
        succeeded: false,
        durationMilliseconds: executionResult.durationMilliseconds,
        redactedSecretsCount: input.redactedSecretsCount,
        responseText: "",
        diagnosticNotice: null,
        tokenUsage: parsedOutput.tokenUsage,
        reportedModel: parsedOutput.reportedModel,
        errorMessage:
          parsedOutput.responseText ||
          executionResult.standardError.trim() ||
          `Claude exited with code ${executionResult.exitCode}.`,
      };
    }

    if (parsedOutput.responseText.length === 0) {
      return {
        provider: this.provider,
        requestedModel: input.requestedModel,
        resolvedModel,
        effort: effectiveEffort,
        mode: input.mode,
        succeeded: false,
        durationMilliseconds: executionResult.durationMilliseconds,
        redactedSecretsCount: input.redactedSecretsCount,
        responseText: "",
        diagnosticNotice: null,
        errorMessage: "Claude exited 0 but returned an empty review response.",
      };
    }

    return {
      provider: this.provider,
      requestedModel: input.requestedModel,
      resolvedModel,
      effort: effectiveEffort,
      mode: input.mode,
      succeeded: true,
      tokenUsage: parsedOutput.tokenUsage,
      reportedModel: parsedOutput.reportedModel,
      durationMilliseconds: executionResult.durationMilliseconds,
      redactedSecretsCount: input.redactedSecretsCount,
      responseText: parsedOutput.responseText,
      diagnosticNotice: executionResult.standardError.trim() || null,
      errorMessage: null,
    };
  }
}
