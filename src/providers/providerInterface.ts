import fs from "node:fs";
import path from "node:path";
import { runIsolatedProcess } from "../security/processRunner.js";
import type {
  ModelDescriptor,
  ProviderIdentifier,
  ProviderStatusReport,
  ReviewMode,
  ReviewerSelection,
  SingleReviewResult,
} from "../types.js";

export interface ProviderReviewExecutionInput {
  requestedModel: string;
  requestedEffort: string;
  mode: ReviewMode;
  promptText: string;
  redactedSecretsCount: number;
  workingDirectoryPath: string;
  timeoutSeconds: number;
  childRecursionEnvironment: Record<string, string>;
  abortSignal?: AbortSignal;
}

export interface ReviewerProviderAdapter {
  readonly provider: ProviderIdentifier;
  readonly displayName: string;
  resolveSelection(selection: ReviewerSelection): ReviewerSelection;
  localCatalog?(): { models: ModelDescriptor[]; configuredDefaultModel: string | null };
  detectStatus(): Promise<ProviderStatusReport>;
  executeReview(input: ProviderReviewExecutionInput): Promise<SingleReviewResult>;
}

export interface DiscoveredExecutable {
  executablePath: string;
  executionBridge: "native" | "wsl";
  wslDistributionName: string | null;
}

/**
 * Ищет нативный исполняемый файл в системном PATH.
 * На Windows намеренно ищет только .exe (игнорируя .ps1/.cmd шимы, которые ломают прямой spawn без шелла).
 */
export function locateNativeExecutableInPath(binaryBaseName: string): string | null {
  const pathVariable = process.env["PATH"] ?? "";
  const pathDelimiter = process.platform === "win32" ? ";" : ":";
  const candidateFileNames =
    process.platform === "win32" ? [`${binaryBaseName}.exe`] : [binaryBaseName];

  for (const directoryEntry of pathVariable.split(pathDelimiter)) {
    const trimmedDirectory = directoryEntry.trim().replace(/^"+|"+$/g, "");
    if (trimmedDirectory.length === 0) continue;

    for (const fileName of candidateFileNames) {
      const fullCandidatePath = path.join(trimmedDirectory, fileName);
      if (isExecutableFile(fullCandidatePath)) {
        return fullCandidatePath;
      }
    }
  }
  return null;
}

export function isExecutableFile(candidateFilePath: string): boolean {
  try {
    if (!fs.existsSync(candidateFilePath)) return false;
    const statistics = fs.statSync(candidateFilePath);
    if (!statistics.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(candidateFilePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Если процесс запущен на Windows, но нужный агент (например, Claude Code) установлен внутри WSL,
 * автоматически обнаруживает дистрибутив WSL по умолчанию и путь к бинарнику внутри Linux.
 */
export async function discoverExecutableInWsl(
  binaryBaseName: string,
  abortSignal?: AbortSignal,
): Promise<DiscoveredExecutable | null> {
  if (process.platform !== "win32") {
    return null;
  }

  const systemRoot = process.env["SystemRoot"] ?? "C:\\Windows";
  const wslExecutable = path.join(systemRoot, "System32", "wsl.exe");
  if (!isExecutableFile(wslExecutable)) {
    return null;
  }

  try {
    // Определяем список дистрибутивов WSL (wsl -l -q выводит UTF-16LE, поэтому убираем нулевые байты)
    const listResult = await runIsolatedProcess({
      executablePath: wslExecutable,
      abortSignal,
      argumentsList: ["-l", "-q"],
      workingDirectoryPath: systemRoot,
      timeoutSeconds: 5,
    });
    const distributions = listResult.standardOutput
      .replace(/\0/g, "")
      .split(/\r?\n/)
      .map((name) => name.replace(/^[^\x20-\x7E]+/g, "").replace(/[^\x20-\x7E]+$/g, "").trim())
      .filter((name) => name.length > 0 && !name.toLowerCase().startsWith("docker-desktop"));

    const preferredDistribution =
      distributions.find((name) => name.toLowerCase().startsWith("ubuntu")) ??
      distributions[0] ??
      null;

    if (!preferredDistribution) {
      return null;
    }

    const lookupScript = [
      `for candidate in "$HOME/.local/bin/${binaryBaseName}" "/usr/local/bin/${binaryBaseName}" "/usr/bin/${binaryBaseName}"; do`,
      '  if [ -x "$candidate" ]; then printf "%s" "$candidate"; exit 0; fi',
      "done",
      `command -v ${binaryBaseName} 2>/dev/null || exit 1`,
      "",
    ].join("\n");

    const probeResult = await runIsolatedProcess({
      executablePath: wslExecutable,
      abortSignal,
      argumentsList: ["-d", preferredDistribution, "--exec", "sh", "-s"],
      workingDirectoryPath: systemRoot,
      standardInputText: lookupScript,
      timeoutSeconds: 6,
    });

    const foundPosixPath = probeResult.standardOutput.trim().split(/\r?\n/)[0]?.trim() ?? "";
    if (probeResult.exitCode === 0 && foundPosixPath.startsWith("/")) {
      return {
        executablePath: foundPosixPath,
        executionBridge: "wsl",
        wslDistributionName: preferredDistribution,
      };
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Добавляет переменные окружения анти-рекурсии в WSLENV, чтобы при вызове wsl.exe из Windows
 * дочерний процесс внутри Linux гарантированно получил цепочку CONSILIUM_REVIEW_CHAIN.
 */
export function buildWslBridgeEnvironment(
  overrides: Record<string, string>,
): Record<string, string> {
  const existingWslEnv = (process.env["WSLENV"] ?? "").trim();
  const variableNames = Object.keys(overrides);
  const existingEntries = existingWslEnv
    .split(":")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  for (const variableName of variableNames) {
    if (!existingEntries.some((entry) => entry.split("/")[0] === variableName)) {
      existingEntries.push(variableName);
    }
  }

  return {
    ...overrides,
    WSLENV: existingEntries.join(":"),
  };
}

/**
 * Формирует единый строгий промпт ревьюера для всех моделей.
 * Требует отвечать на языке входного брифа, ссылаться на точные пути/строки и запрещает рекурсию.
 */
export function composeUnifiedReviewPrompt(input: {
  mode: ReviewMode;
  sanitizedBrief: string;
  filePaths: string[];
}): string {
  const modeInstruction =
    input.mode === "independent_opinion"
      ? "MODE: INDEPENDENT FIRST OPINION. Analyze the problem and referenced files from scratch and propose a concrete, verified solution with trade-offs."
      : input.mode === "git_diff"
        ? "MODE: GIT DIFF PEER REVIEW. Inspect the repository changes and review brief for bugs, regressions, security flaws, missing edge cases, and simpler alternatives."
        : "MODE: PEER CROSS-REVIEW. Critically verify the author's conclusions, plan, or code changes against the actual workspace files. Confirm what holds up, expose false assumptions, bugs, edge cases, or regressions, and suggest concrete fixes.";

  const filesSection =
    input.filePaths.length > 0
      ? `\nPRIORITY FILES TO INSPECT:\n${input.filePaths.map((item) => `- ${item}`).join("\n")}\n`
      : "";

  return [
    "[CONSILIUM MCP — STRICT READ-ONLY CROSS-REVIEW]",
    "1. Work STRICTLY READ-ONLY. Do NOT modify, create, or delete any files.",
    "2. ANTI-RECURSION: Do NOT invoke any external review CLI or MCP cross-review tool (consilium-mcp, codex, claude, agy) during this turn. Respond directly.",
    "3. Respond in the SAME human language as the review brief below (default to concise technical English if only a raw git diff is provided).",
    "4. Be concrete and concise: classify findings by severity (Critical / High / Medium / Low) and cite exact file paths and line numbers.",
    "",
    modeInstruction,
    filesSection,
    "--- REVIEW BRIEF ---",
    input.sanitizedBrief,
  ].join("\n");
}
