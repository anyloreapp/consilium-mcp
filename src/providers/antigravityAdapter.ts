import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { translateWindowsPathToWslPath } from "../security/pathGuard.js";
import { runIsolatedProcess } from "../security/processRunner.js";
import type {
  ModelDescriptor,
  ProviderAvailabilityStatus,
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

const ANTIGRAVITY_SUPPORTED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const REFERENCE_ANTIGRAVITY_MODELS: ModelDescriptor[] = [
  {
    slug: "gemini-4-neon-xhigh",
    displayName: "Gemini 4 Neon (XHigh)",
    description: "Flagship Google DeepMind reasoning model at Extra High depth.",
    defaultEffort: "",
    supportedEfforts: [],
  },
  {
    slug: "gemini-4-neon-high",
    displayName: "Gemini 4 Neon (High)",
    description: "Flagship Google DeepMind reasoning model at High depth.",
    defaultEffort: "",
    supportedEfforts: [],
  },
  {
    slug: "gemini-4-carbon-high",
    displayName: "Gemini 4 Carbon (High)",
    description: "Frontier Gemini reasoning model for complex engineering reviews.",
    defaultEffort: "",
    supportedEfforts: [],
  },
  {
    slug: "gemini-4-hydrogen-medium",
    displayName: "Gemini 4 Hydrogen (Medium)",
    description: "Fast Gemini model available across all Antigravity plans.",
    defaultEffort: "",
    supportedEfforts: [],
  },
  {
    slug: "gemini-pro-orchestrator-neon",
    displayName: "Orchestrator (Neon)",
    description: "Paired planner + executor mode (effort is pre-configured).",
    defaultEffort: "",
    supportedEfforts: [],
  },
];

async function discoverAntigravityExecutable(): Promise<DiscoveredExecutable | null> {
  const inPath = locateNativeExecutableInPath("agy");
  if (inPath) {
    return { executablePath: inPath, executionBridge: "native", wslDistributionName: null };
  }

  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] ?? "";
    const windowsCandidates = [
      path.join(localAppData, "agy", "bin", "agy.exe"),
      path.join(localAppData, "antigravity-cli", "agy.exe"),
      path.join(localAppData, "Programs", "agy", "agy.exe"),
      path.join(os.homedir(), ".local", "bin", "agy.exe"),
    ];
    for (const candidate of windowsCandidates) {
      if (isExecutableFile(candidate)) {
        return { executablePath: candidate, executionBridge: "native", wslDistributionName: null };
      }
    }
  } else {
    const posixCandidates = [
      path.join(os.homedir(), ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    ];
    for (const candidate of posixCandidates) {
      if (isExecutableFile(candidate)) {
        return { executablePath: candidate, executionBridge: "native", wslDistributionName: null };
      }
    }
  }

  return discoverExecutableInWsl("agy");
}

function parseAntigravityModelsList(rawOutput: string): ModelDescriptor[] {
  const parsedModels: ModelDescriptor[] = [];
  for (const rawLine of rawOutput.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("Fetching")) continue;
    const match = trimmed.match(/^([a-z0-9._-]+)\s{2,}(.+)$/i);
    if (!match?.[1] || !match[2]) continue;

    const slug = match[1].trim();
    const displayName = match[2].trim();
    const hasEmbeddedEffort = /-(low|medium|high|xhigh|max)$/i.test(slug);
    const isOrchestrator = /orchestrator/i.test(slug);

    parsedModels.push({
      slug,
      displayName,
      description: displayName,
      defaultEffort: "",
      supportedEfforts:
        hasEmbeddedEffort || isOrchestrator ? [] : ANTIGRAVITY_SUPPORTED_EFFORTS,
    });
  }
  return parsedModels;
}

export class AntigravityProviderAdapter implements ReviewerProviderAdapter {
  public readonly provider = "antigravity" as const;
  public readonly displayName = "Google Antigravity";

  public async detectStatus(): Promise<ProviderStatusReport> {
    const discovered = await discoverAntigravityExecutable();
    const installHint =
      process.platform === "win32"
        ? "irm https://antigravity.google/cli/install.ps1 | iex"
        : "curl -fsSL https://antigravity.google/cli/install.sh | bash";

    if (!discovered) {
      return {
        provider: this.provider,
        displayName: this.displayName,
        availabilityStatus: "not_installed",
        executablePath: null,
        executionBridge: "unavailable",
        wslDistributionName: null,
        versionText: null,
        configuredDefaultModel: "gemini-4-neon-high",
        statusMessage: "Antigravity CLI (`agy`) is not installed.",
        installHintCommand: installHint,
        models: REFERENCE_ANTIGRAVITY_MODELS,
      };
    }

    const executeAgyCommand = async (argumentsList: string[], timeoutSeconds = 10) => {
      if (discovered.executionBridge === "wsl" && discovered.wslDistributionName) {
        return runIsolatedProcess({
          executablePath: "wsl.exe",
          argumentsList: [
            "-d",
            discovered.wslDistributionName,
            "--",
            discovered.executablePath,
            ...argumentsList,
          ],
          workingDirectoryPath: os.tmpdir(),
          timeoutSeconds,
        });
      }
      return runIsolatedProcess({
        executablePath: discovered.executablePath,
        argumentsList,
        workingDirectoryPath: os.tmpdir(),
        timeoutSeconds,
      });
    };

    let versionText: string | null = null;
    try {
      const versionResult = await executeAgyCommand(["--version"], 6);
      versionText = versionResult.standardOutput.trim().split(/\r?\n/)[0]?.trim() || null;
    } catch {
      versionText = null;
    }

    const hasGeminiKey = (process.env["GEMINI_API_KEY"] ?? "").trim().length > 0;
    const loginResult = await executeAgyCommand(["login", "--status"], 8);
    const isSignedIn = loginResult.exitCode === 0 || hasGeminiKey;

    if (!isSignedIn) {
      return {
        provider: this.provider,
        displayName: this.displayName,
        availabilityStatus: "authentication_required",
        executablePath: discovered.executablePath,
        executionBridge: discovered.executionBridge,
        wslDistributionName: discovered.wslDistributionName,
        versionText,
        configuredDefaultModel: "gemini-4-neon-high",
        statusMessage: "Antigravity CLI is installed, but sign-in is required (run `agy login`).",
        installHintCommand: "agy login",
        models: REFERENCE_ANTIGRAVITY_MODELS,
      };
    }

    const modelsResult = await executeAgyCommand(["models"], 10);
    if (modelsResult.exitCode !== 0) {
      const combinedError = `${modelsResult.standardError}\n${modelsResult.standardOutput}`.trim();
      const isLocationOrNetworkError =
        /not currently available in your location|eligibility|network|connect|proxy|timeout/i.test(
          combinedError,
        );
      const status: ProviderAvailabilityStatus = isLocationOrNetworkError
        ? "network_blocked"
        : "error";

      return {
        provider: this.provider,
        displayName: this.displayName,
        availabilityStatus: status,
        executablePath: discovered.executablePath,
        executionBridge: discovered.executionBridge,
        wslDistributionName: discovered.wslDistributionName,
        versionText,
        configuredDefaultModel: "gemini-4-neon-high",
        statusMessage:
          combinedError.split(/\r?\n/).find((line) => line.toLowerCase().includes("error")) ??
          combinedError.slice(0, 220) ??
          "Failed to query `agy models`.",
        installHintCommand: "agy models",
        models: REFERENCE_ANTIGRAVITY_MODELS,
      };
    }

    const discoveredModels = parseAntigravityModelsList(modelsResult.standardOutput);
    const models = discoveredModels.length > 0 ? discoveredModels : REFERENCE_ANTIGRAVITY_MODELS;

    return {
      provider: this.provider,
      displayName: this.displayName,
      availabilityStatus: "ready",
      executablePath: discovered.executablePath,
      executionBridge: discovered.executionBridge,
      wslDistributionName: discovered.wslDistributionName,
      versionText,
      configuredDefaultModel: models[0]?.slug ?? "gemini-4-neon-high",
      statusMessage: `Ready (agy ${versionText ?? ""}, ${discovered.executionBridge})`,
      installHintCommand: "agy models",
      models,
    };
  }

  public async executeReview(input: ProviderReviewExecutionInput): Promise<SingleReviewResult> {
    const startedAt = Date.now();
    const discovered = await discoverAntigravityExecutable();

    if (!discovered) {
      return {
        provider: this.provider,
        requestedModel: input.requestedModel,
        resolvedModel: input.requestedModel || "default",
        effort: input.requestedEffort,
        mode: input.mode,
        succeeded: false,
        durationMilliseconds: Date.now() - startedAt,
        redactedSecretsCount: input.redactedSecretsCount,
        responseText: "",
        diagnosticNotice: null,
        errorMessage: "Antigravity CLI (`agy`) is not installed.",
      };
    }

    const resolvedModel = input.requestedModel.trim();
    const normalizedEffort = input.requestedEffort.trim().toLowerCase();

    if (normalizedEffort.length > 0) {
      if (!ANTIGRAVITY_SUPPORTED_EFFORTS.includes(normalizedEffort)) {
        return {
          provider: this.provider,
          requestedModel: input.requestedModel,
          resolvedModel: resolvedModel || "default",
          effort: normalizedEffort,
          mode: input.mode,
          succeeded: false,
          durationMilliseconds: Date.now() - startedAt,
          redactedSecretsCount: input.redactedSecretsCount,
          responseText: "",
          diagnosticNotice: null,
          errorMessage: `Invalid Antigravity effort '${normalizedEffort}'. Valid levels: ${ANTIGRAVITY_SUPPORTED_EFFORTS.join(", ")}.`,
        };
      }
      if (/orchestrator/i.test(resolvedModel)) {
        return {
          provider: this.provider,
          requestedModel: input.requestedModel,
          resolvedModel,
          effort: normalizedEffort,
          mode: input.mode,
          succeeded: false,
          durationMilliseconds: Date.now() - startedAt,
          redactedSecretsCount: input.redactedSecretsCount,
          responseText: "",
          diagnosticNotice: null,
          errorMessage: `Effort override '${normalizedEffort}' cannot be combined with Orchestrator model '${resolvedModel}'. Omit effort.`,
        };
      }
    }

    const shouldPassEffortFlag =
      normalizedEffort.length > 0 &&
      !/-(low|medium|high|xhigh|max)$/i.test(resolvedModel);

    // Создаём изолированную временную директорию с правами 0700 (mkdtempSync) и файл с флагом wx (0600),
    // чтобы исключить атаки через симлинки во временном каталоге ОС
    const privateTemporaryDirectoryPath = fs.mkdtempSync(
      path.join(os.tmpdir(), "consilium-agy-"),
    );
    const hostSettingsFilePath = path.join(privateTemporaryDirectoryPath, "settings.json");
    const readOnlySettings = {
      agentMode: "plan",
      toolPermission: "request-review",
      disableSlashCommands: true,
      permissions: {
        deny: ["write_file(*)", "command(*)", "mcp(*)"],
      },
    };
    fs.writeFileSync(hostSettingsFilePath, JSON.stringify(readOnlySettings, null, 2), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });

    try {
      const targetSettingsPath =
        discovered.executionBridge === "wsl" && discovered.wslDistributionName
          ? translateWindowsPathToWslPath(hostSettingsFilePath, discovered.wslDistributionName)
          : hostSettingsFilePath;

      const agyArguments: string[] = [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--mode",
        "plan",
        "--disable-slash-commands",
        "--settings",
        targetSettingsPath,
        "--print-timeout",
        `${input.timeoutSeconds}s`,
      ];

      if (resolvedModel.length > 0) {
        agyArguments.push("--model", resolvedModel);
      }
      if (shouldPassEffortFlag) {
        agyArguments.push("--effort", normalizedEffort);
      }

      const promptText = composeUnifiedReviewPrompt({
        mode: input.mode,
        sanitizedBrief: input.sanitizedBrief,
        filePaths: input.filePaths,
      });

      const streamJsonInputLine = `${JSON.stringify({
        event: "user",
        message: { content: promptText },
      })}\n`;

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
            "--",
            discovered.executablePath,
            ...agyArguments,
          ],
          workingDirectoryPath: input.workingDirectoryPath,
          standardInputText: streamJsonInputLine,
          environmentOverrides: buildWslBridgeEnvironment(input.childRecursionEnvironment),
          timeoutSeconds: input.timeoutSeconds + 15,
          abortSignal: input.abortSignal,
        });
      } else {
        executionResult = await runIsolatedProcess({
          executablePath: discovered.executablePath,
          argumentsList: agyArguments,
          workingDirectoryPath: input.workingDirectoryPath,
          standardInputText: streamJsonInputLine,
          environmentOverrides: input.childRecursionEnvironment,
          timeoutSeconds: input.timeoutSeconds + 15,
          abortSignal: input.abortSignal,
        });
      }

      if (executionResult.timedOut) {
        return {
          provider: this.provider,
          requestedModel: input.requestedModel,
          resolvedModel: resolvedModel || "default",
          effort: normalizedEffort,
          mode: input.mode,
          succeeded: false,
          durationMilliseconds: executionResult.durationMilliseconds,
          redactedSecretsCount: input.redactedSecretsCount,
          responseText: "",
          diagnosticNotice: null,
          errorMessage: `Antigravity CLI timed out after ${input.timeoutSeconds}s.`,
        };
      }

      let terminalResult: { status?: string; response?: string; error?: string } | null = null;
      for (const rawLine of executionResult.standardOutput.split(/\r?\n/)) {
        const trimmedLine = rawLine.trim();
        if (trimmedLine.length === 0) continue;
        try {
          const parsedEvent = JSON.parse(trimmedLine) as {
            event?: string;
            result?: { status?: string; response?: string; error?: string };
          };
          if (parsedEvent.event === "result" && parsedEvent.result) {
            terminalResult = parsedEvent.result;
          }
        } catch {
          // Пропускаем не-JSON диагностические строки
        }
      }

      const diagnosticNotice = executionResult.standardError.trim() || null;

      if (terminalResult) {
        if (terminalResult.status === "SUCCESS" && (terminalResult.response ?? "").trim().length > 0) {
          return {
            provider: this.provider,
            requestedModel: input.requestedModel,
            resolvedModel: resolvedModel || "default",
            effort: normalizedEffort,
            mode: input.mode,
            succeeded: true,
            durationMilliseconds: executionResult.durationMilliseconds,
            redactedSecretsCount: input.redactedSecretsCount,
            responseText: (terminalResult.response ?? "").trim(),
            diagnosticNotice,
            errorMessage: null,
          };
        }

        return {
          provider: this.provider,
          requestedModel: input.requestedModel,
          resolvedModel: resolvedModel || "default",
          effort: normalizedEffort,
          mode: input.mode,
          succeeded: false,
          durationMilliseconds: executionResult.durationMilliseconds,
          redactedSecretsCount: input.redactedSecretsCount,
          responseText: "",
          diagnosticNotice,
          errorMessage:
            terminalResult.error ??
            `Antigravity review failed with status ${terminalResult.status ?? "UNKNOWN"}.`,
        };
      }

      return {
        provider: this.provider,
        requestedModel: input.requestedModel,
        resolvedModel: resolvedModel || "default",
        effort: normalizedEffort,
        mode: input.mode,
        succeeded: false,
        durationMilliseconds: executionResult.durationMilliseconds,
        redactedSecretsCount: input.redactedSecretsCount,
        responseText: "",
        diagnosticNotice,
        errorMessage:
          executionResult.standardError.trim() ||
          executionResult.standardOutput.trim() ||
          `Antigravity CLI exited with code ${executionResult.exitCode}.`,
      };
    } finally {
      try {
        fs.rmSync(privateTemporaryDirectoryPath, { recursive: true, force: true });
      } catch {
        // Игнорируем ошибку удаления временной директории
      }
    }
  }
}
