import path from "node:path";
import { translateWindowsPathToWslPath, windowsSubsystemDistribution } from "./pathGuard.js";
import { locateNativeExecutableInPath } from "../providers/providerInterface.js";
import { runIsolatedProcess } from "./processRunner.js";

const MAXIMUM_CAPTURED_DIFF_CHARACTERS = 120_000;
const SAFE_GIT_REFERENCE_PATTERN = /^[A-Za-z0-9._/-]{1,120}$/;

export function validateSafeGitReference(gitBaseBranch: string): string {
  const trimmed = gitBaseBranch.trim();
  if (trimmed.length === 0) {
    return "";
  }
  // Запрещаем ведущий дефис и спецсимволы, чтобы исключить инъекцию флагов git (option injection)
  if (trimmed.startsWith("-") || trimmed.includes("..") || !SAFE_GIT_REFERENCE_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid gitBaseBranch '${trimmed}'. Only alphanumeric branch/tag names without leading '-' or '..' are allowed.`,
    );
  }
  return trimmed;
}

export async function collectRepositoryGitDiff(input: {
  workingDirectoryPath: string;
  gitBaseBranch?: string;
  abortSignal?: AbortSignal;
}): Promise<string> {
  const distribution = windowsSubsystemDistribution(input.workingDirectoryPath);
  const systemDirectory = process.env.SystemRoot ?? "C:\\Windows";
  const executablePath = distribution
    ? path.join(systemDirectory, "System32", "wsl.exe") : locateNativeExecutableInPath("git");
  const bridge = distribution ? [
    "--distribution", distribution, "--cd", translateWindowsPathToWslPath(input.workingDirectoryPath, distribution),
    "--exec", "git",
  ] : [];
  if (!executablePath) throw new Error("Git is unavailable.");
  const base = validateSafeGitReference(input.gitBaseBranch ?? "");
  const git = async (argumentsList: string[], allowMissing = false): Promise<string | null> => {
    const result = await runIsolatedProcess({
      executablePath,
      argumentsList: [
        ...bridge, "--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false",
        "-c", "core.hooksPath=" + (process.platform === "win32" && !distribution ? "NUL" : "/dev/null"),
        ...argumentsList,
      ],
      workingDirectoryPath: distribution ? systemDirectory : input.workingDirectoryPath,
      timeoutSeconds: 20,
      abortSignal: input.abortSignal,
      maximumOutputBytes: MAXIMUM_CAPTURED_DIFF_CHARACTERS * 4,
    });
    input.abortSignal?.throwIfAborted();
    if (result.timedOut) throw new Error("Git timed out. Review was not sent.");
    if (result.outputTruncated) throw new Error("Git output too large. Narrow the review directory.");
    if (allowMissing && result.exitCode === 1) return null;
    if (result.exitCode !== 0) throw new Error(`Git ${argumentsList[0]} failed. Check the repository and base branch. Review was not sent.`);
    return result.standardOutput.trimEnd();
  };

  const status = await git(["status", "--short", "--", "."]);
  const options = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--relative"];
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], true);
  let changes: string | null;
  let comparison: string;
  if (base || head) {
    comparison = base ? `${base}...HEAD (commits only)` : "working tree vs HEAD";
    changes = await git([...options, base ? `${base}...HEAD` : "HEAD", "--", "."]);
  } else {
    // Только ещё не созданная ветка допускает сравнение без HEAD.
    const reference = await git(["symbolic-ref", "HEAD"]);
    if (!reference?.startsWith("refs/heads/") ||
        await git(["show-ref", "--verify", "--quiet", reference], true) !== null) {
      throw new Error("Cannot resolve HEAD.");
    }
    comparison = "initial staged and unstaged changes";
    changes = [await git([...options, "--cached", "--", "."]), await git([...options, "--", "."])]
      .filter(Boolean).join("\n");
  }
  if ((changes?.length ?? 0) + (status?.length ?? 0) > MAXIMUM_CAPTURED_DIFF_CHARACTERS) {
    throw new Error("Git changes exceed 120000 characters. Narrow the review directory.");
  }
  return [
    `GIT STATUS (${comparison}, untracked content excluded):`, status || "(clean working tree)",
    "", "GIT DIFF:", changes || "(no tracked file diffs found)",
  ].join("\n");
}
