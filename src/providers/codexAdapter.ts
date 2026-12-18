import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { translateWindowsPathToWslPath } from "../security/pathGuard.js";
import { runIsolatedProcess } from "../security/processRunner.js";
import type {
  ModelDescriptor,
  ProviderStatusReport,
  SingleReviewResult,
} from "../types.js";
import {
  buildWslBridgeEnvironment,
  composeUnifiedReviewPrompt,
  discoverExecutableInWsl,
  isExecutableFile,
  locateNativeExecutableInPath,
  type DiscoveredExecutable,
  type ProviderReviewExecutionInput,
  type ReviewerProviderAdapter,
} from "./providerInterface.js";

interface CodexCachedModelEntry {
  slug?: string;
  display_name?: string;
  description?: string;
  visibility?: string;
  default_reasoning_level?: string;
  supported_reasoning_levels?: Array<{ effort?: string }>;
}

const FALLBACK_CODEX_MODELS: ModelDescriptor[] = [
  {
    slug: "gpt-6.3-astra",
    displayName: "GPT-6.3-Astra",
    description: "Flagship OpenAI reasoning model for architecture and deep bug review.",
    defaultEffort: "medium",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  },
  {
    slug: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol",
    description: "Fast, everyday coding and sanity-check model.",
    defaultEffort: "low",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
];

function resolveCodexHomeDirectory(): string {
  const configuredHome = (process.env["CODEX_HOME"] ?? "").trim();
  if (configuredHome.length > 0) {
    return path.resolve(configuredHome);
  }
  return path.join(os.homedir(), ".codex");
}

function readConfiguredCodexModelAndCliPath(codexHome: string): {
  configuredModel: string | null;
  configuredCliPath: string | null;
} {
  const configurationFilePath = path.join(codexHome, "config.toml");
  if (!fs.existsSync(configurationFilePath)) {
    return { configuredModel: null, configuredCliPath: null };
  }

  try {
    const content = fs.readFileSync(configurationFilePath, "utf8");
    let configuredModel: string | null = null;
    for (const line of content.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break;
      const modelMatch = line.match(/^\s*model\s*=\s*["']([^"']+)["']/);
      if (modelMatch?.[1]) {
        configuredModel = modelMatch[1].trim();
        break;
      }
    }

    const cliMatch = content.match(/CODEX_CLI_PATH\s*=\s*["']([^"']+)["']/);
    const configuredCliPath = cliMatch?.[1]?.trim() ?? null;
    return { configuredModel, configuredCliPath };
  } catch {
    return { configuredModel: null, configuredCliPath: null };
  }
}

function loadCodexModelsFromCache(codexHome: string): ModelDescriptor[] {
  const cacheFilePath = path.join(codexHome, "models_cache.json");
  if (!fs.existsSync(cacheFilePath)) {
    return FALLBACK_CODEX_MODELS;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFilePath, "utf8")) as {
      models?: CodexCachedModelEntry[];
    };
    if (!Array.isArray(parsed.models)) {
      return FALLBACK_CODEX_MODELS;
    }

    const visibleModels = parsed.models
      .filter((entry) => entry.visibility === "list" && typeof entry.slug === "string")
      .map((entry): ModelDescriptor => {
        const supportedEfforts = Array.isArray(entry.supported_reasoning_levels)
          ? entry.supported_reasoning_levels
              .map((level) => (level.effort ?? "").trim().toLowerCase())
              .filter((level) => level.length > 0)
          : ["low", "medium", "high", "xhigh"];

        return {
          slug: entry.slug ?? "",
          displayName: entry.display_name ?? entry.slug ?? "",
          description: entry.description ?? "OpenAI Codex model",
          defaultEffort: (entry.default_reasoning_level ?? "medium").toLowerCase(),
          supportedEfforts,
        };
      });

    return visibleModels.length > 0 ? visibleModels : FALLBACK_CODEX_MODELS;
  } catch {
    return FALLBACK_CODEX_MODELS;
  }
}

async function discoverCodexExecutable(codexHome: string): Promise<DiscoveredExecutable | null> {
  const inPath = locateNativeExecutableInPath("codex");
  if (inPath) {
    return { executablePath: inPath, executionBridge: "native", wslDistributionName: null };
  }

  const { configuredCliPath } = readConfiguredCodexModelAndCliPath(codexHome);
  if (configuredCliPath && isExecutableFile(configuredCliPath)) {
    return {
      executablePath: configuredCliPath,
      executionBridge: "native",
      wslDistributionName: null,
    };
  }

  if (process.platform === "win32") {
    const windowsAppsRoot = "C:\\Program Files\\WindowsApps";
    if (fs.existsSync(windowsAppsRoot)) {
      try {
        const candidates = fs
          .readdirSync(windowsAppsRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && entry.name.startsWith("OpenAI.Codex_"))
          .map((entry) => path.join(windowsAppsRoot, entry.name, "app", "resources", "codex.exe"))
          .filter((candidate) => isExecutableFile(candidate))
          .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);

        if (candidates[0]) {
          return {
            executablePath: candidates[0],
            executionBridge: "native",
            wslDistributionName: null,
          };
        }
      } catch {
        // Доступ к списку WindowsApps может быть ограничен политиками ОС — продолжаем поиск
      }
    }
  } else {
    const posixCandidates = [
      path.join(os.homedir(), ".local", "bin", "codex"),
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
    ];
    for (const candidate of posixCandidates) {
      if (isExecutableFile(candidate)) {
        return { executablePath: candidate, executionBridge: "native", wslDistributionName: null };
      }
    }
  }

  const sandboxBinary = path.join(
    codexHome,
    ".sandbox-bin",
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  if (isExecutableFile(sandboxBinary)) {
    return { executablePath: sandboxBinary, executionBridge: "native", wslDistributionName: null };
  }

  return discoverExecutableInWsl("codex");
}

function resolveRequestedCodexModel(
  requestedModel: string,
  models: ModelDescriptor[],
  configuredDefaultModel: string | null,
): { resolvedSlug: string; matchedDescriptor: ModelDescriptor | null } {
  const trimmed = requestedModel.trim();
  if (trimmed.length > 0) {
    const normalizedInput = trimmed.replace(/[\s_-]+/g, "").toLowerCase();
    const matched = models.find(
      (item) =>
        item.slug.toLowerCase() === trimmed.toLowerCase() ||
        item.displayName.toLowerCase() === trimmed.toLowerCase() ||
        item.slug.replace(/[\s_-]+/g, "").toLowerCase() === normalizedInput ||
        item.displayName.replace(/[\s_-]+/g, "").toLowerCase() === normalizedInput,
    );
    if (matched) {
      return { resolvedSlug: matched.slug, matchedDescriptor: matched };
    }
    // Не подменяем явно указанную модель: передаём как есть на проверку самому CLI
    return { resolvedSlug: trimmed, matchedDescriptor: null };
  }

  if (configuredDefaultModel) {
    const matchedConfigured =
      models.find((item) => item.slug.toLowerCase() === configuredDefaultModel.toLowerCase()) ??
      null;
    return { resolvedSlug: configuredDefaultModel, matchedDescriptor: matchedConfigured };
  }

  const firstModel = models[0];
  if (firstModel) {
    return { resolvedSlug: firstModel.slug, matchedDescriptor: firstModel };
  }

  return { resolvedSlug: "gpt-6.3-astra", matchedDescriptor: null };
}

export class CodexProviderAdapter implements ReviewerProviderAdapter {
  public readonly provider = "codex" as const;
  public readonly displayName = "OpenAI Codex / ChatGPT";

  public async detectStatus(): Promise<ProviderStatusReport> {
    const codexHome = resolveCodexHomeDirectory();
    const { configuredModel } = readConfiguredCodexModelAndCliPath(codexHome);
    const models = loadCodexModelsFromCache(codexHome);
    const discovered = await discoverCodexExecutable(codexHome);

    if (!discovered) {
      return {
        provider: this.provider,
        displayName: this.displayName,
        availabilityStatus: "not_installed",
        executablePath: null,
        executionBridge: "unavailable",
        wslDistributionName: null,
        versionText: null,
        configuredDefaultModel: configuredModel,
        statusMessage: "Codex CLI was not found on this machine.",
        installHintCommand: "npm install -g @openai/codex",
        models,
      };
    }

    let versionText: string | null = null;
    try {
      const versionResult =
        discovered.executionBridge === "wsl" && discovered.wslDistributionName
          ? await runIsolatedProcess({
              executablePath: "wsl.exe",
              argumentsList: [
                "-d",
                discovered.wslDistributionName,
                "--",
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
    } catch {
      versionText = null;
    }

    const hasAuthFile = fs.existsSync(path.join(codexHome, "auth.json"));
    const hasOpenAiKey = (process.env["OPENAI_API_KEY"] ?? "").trim().length > 0;
    const isAuthenticated = hasAuthFile || hasOpenAiKey || discovered.executionBridge === "wsl";

    return {
      provider: this.provider,
      displayName: this.displayName,
      availabilityStatus: isAuthenticated ? "ready" : "authentication_required",
      executablePath: discovered.executablePath,
      executionBridge: discovered.executionBridge,
      wslDistributionName: discovered.wslDistributionName,
      versionText,
      configuredDefaultModel: configuredModel ?? models[0]?.slug ?? null,
      statusMessage: isAuthenticated
        ? `Ready (${versionText ?? "codex-cli"}, ${discovered.executionBridge})`
        : "Codex CLI is installed, but authentication is required (run `codex login`).",
      installHintCommand: "codex login",
      models,
    };
  }

  public async executeReview(input: ProviderReviewExecutionInput): Promise<SingleReviewResult> {
    const startedAt = Date.now();
    const codexHome = resolveCodexHomeDirectory();
    const { configuredModel } = readConfiguredCodexModelAndCliPath(codexHome);
    const models = loadCodexModelsFromCache(codexHome);
    const discovered = await discoverCodexExecutable(codexHome);

    if (!discovered) {
      return {
        provider: this.provider,
        requestedModel: input.requestedModel,
        resolvedModel: input.requestedModel || "unknown",
        effort: input.requestedEffort,
        mode: input.mode,
        succeeded: false,
        durationMilliseconds: Date.now() - startedAt,
        redactedSecretsCount: input.redactedSecretsCount,
        responseText: "",
        diagnosticNotice: null,
        errorMessage: "Codex CLI executable not found. Install Codex Desktop or `@openai/codex`.",
      };
    }

    const { resolvedSlug, matchedDescriptor } = resolveRequestedCodexModel(
      input.requestedModel,
      models,
      configuredModel,
    );

    const normalizedEffort = input.requestedEffort.trim().toLowerCase();
    if (
      normalizedEffort.length > 0 &&
      matchedDescriptor &&
      matchedDescriptor.supportedEfforts.length > 0 &&
      !matchedDescriptor.supportedEfforts.includes(normalizedEffort)
    ) {
      return {
        provider: this.provider,
        requestedModel: input.requestedModel,
        resolvedModel: resolvedSlug,
        effort: normalizedEffort,
        mode: input.mode,
        succeeded: false,
        durationMilliseconds: Date.now() - startedAt,
        redactedSecretsCount: input.redactedSecretsCount,
        responseText: "",
        diagnosticNotice: null,
        errorMessage: `Effort '${normalizedEffort}' is not supported by Codex model '${resolvedSlug}'. Supported efforts: ${matchedDescriptor.supportedEfforts.join(", ")}.`,
      };
    }

    const effectiveEffort =
      normalizedEffort || matchedDescriptor?.defaultEffort || "medium";

    const useBuiltInGitReview =
      input.mode === "git_diff" && input.sanitizedBrief.trim().length === 0;

    const promptText = useBuiltInGitReview
      ? ""
      : composeUnifiedReviewPrompt({
          mode: input.mode,
          sanitizedBrief: input.sanitizedBrief,
          filePaths: input.filePaths,
        });

    const privateTemporaryDirectoryPath = fs.mkdtempSync(
      path.join(os.tmpdir(), "consilium-codex-"),
    );
    const hostOutputFilePath = path.join(privateTemporaryDirectoryPath, "last_message.txt");

    try {
      const targetWorkingDirectory =
        discovered.executionBridge === "wsl" && discovered.wslDistributionName
          ? translateWindowsPathToWslPath(
              input.workingDirectoryPath,
              discovered.wslDistributionName,
            )
          : input.workingDirectoryPath;

      const targetOutputFilePath =
        discovered.executionBridge === "wsl" && discovered.wslDistributionName
          ? translateWindowsPathToWslPath(hostOutputFilePath, discovered.wslDistributionName)
          : hostOutputFilePath;

      const codexArguments: string[] = [
        "exec",
        "--sandbox",
        "read-only",
        "--ephemeral",
        "--skip-git-repo-check",
        "--color",
        "never",
        "--ignore-user-config",
        "-C",
        targetWorkingDirectory,
        "-m",
        resolvedSlug,
        "-o",
        targetOutputFilePath,
      ];

      if (process.platform === "win32" && discovered.executionBridge === "native") {
        // Сохраняет работоспособность read-only песочницы на Windows без загрузки тяжёлых пользовательских MCP
        codexArguments.push("-c", 'windows.sandbox="elevated"');
      }
      if (effectiveEffort.length > 0) {
        codexArguments.push("-c", `model_reasoning_effort="${effectiveEffort}"`);
      }

      if (useBuiltInGitReview) {
        codexArguments.push("review");
        if (input.gitBaseBranch && input.gitBaseBranch.trim().length > 0) {
          codexArguments.push("--base", input.gitBaseBranch.trim());
        } else {
          codexArguments.push("--uncommitted");
        }
      } else {
        codexArguments.push("-");
      }

      const executionResult =
        discovered.executionBridge === "wsl" && discovered.wslDistributionName
          ? await runIsolatedProcess({
              executablePath: "wsl.exe",
              argumentsList: [
                "-d",
                discovered.wslDistributionName,
                "--",
                discovered.executablePath,
                ...codexArguments,
              ],
              workingDirectoryPath: input.workingDirectoryPath,
              standardInputText: useBuiltInGitReview ? undefined : promptText,
              environmentOverrides: buildWslBridgeEnvironment(input.childRecursionEnvironment),
              timeoutSeconds: input.timeoutSeconds,
              abortSignal: input.abortSignal,
            })
          : await runIsolatedProcess({
              executablePath: discovered.executablePath,
              argumentsList: codexArguments,
              workingDirectoryPath: input.workingDirectoryPath,
              standardInputText: useBuiltInGitReview ? undefined : promptText,
              environmentOverrides: input.childRecursionEnvironment,
              timeoutSeconds: input.timeoutSeconds,
              abortSignal: input.abortSignal,
            });

      if (executionResult.timedOut) {
        return {
          provider: this.provider,
          requestedModel: input.requestedModel,
          resolvedModel: resolvedSlug,
          effort: effectiveEffort,
          mode: input.mode,
          succeeded: false,
          durationMilliseconds: executionResult.durationMilliseconds,
          redactedSecretsCount: input.redactedSecretsCount,
          responseText: "",
          diagnosticNotice: null,
          errorMessage: `Codex review timed out after ${input.timeoutSeconds}s (model: ${resolvedSlug}).`,
        };
      }

      if (executionResult.exitCode !== 0) {
        return {
          provider: this.provider,
          requestedModel: input.requestedModel,
          resolvedModel: resolvedSlug,
          effort: effectiveEffort,
          mode: input.mode,
          succeeded: false,
          durationMilliseconds: executionResult.durationMilliseconds,
          redactedSecretsCount: input.redactedSecretsCount,
          responseText: "",
          diagnosticNotice: null,
          errorMessage:
            executionResult.standardError.trim() ||
            executionResult.standardOutput.trim() ||
            `Codex exited with code ${executionResult.exitCode}.`,
        };
      }

      const capturedFileText = fs.existsSync(hostOutputFilePath)
        ? fs.readFileSync(hostOutputFilePath, "utf8").trim()
        : "";
      const responseText = capturedFileText || executionResult.standardOutput.trim();

      if (responseText.length === 0) {
        return {
          provider: this.provider,
          requestedModel: input.requestedModel,
          resolvedModel: resolvedSlug,
          effort: effectiveEffort,
          mode: input.mode,
          succeeded: false,
          durationMilliseconds: executionResult.durationMilliseconds,
          redactedSecretsCount: input.redactedSecretsCount,
          responseText: "",
          diagnosticNotice: null,
          errorMessage: "Codex exited 0 but returned an empty review output.",
        };
      }

      return {
        provider: this.provider,
        requestedModel: input.requestedModel,
        resolvedModel: resolvedSlug,
        effort: effectiveEffort,
        mode: input.mode,
        succeeded: true,
        durationMilliseconds: executionResult.durationMilliseconds,
        redactedSecretsCount: input.redactedSecretsCount,
        responseText,
        diagnosticNotice: null,
        errorMessage: null,
      };
    } finally {
      try {
        fs.rmSync(privateTemporaryDirectoryPath, { recursive: true, force: true });
      } catch {
        // Игнорируем ошибку очистки временной директории
      }
    }
  }
}
