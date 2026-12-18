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

/**
 * Собирает git status и git diff на стороне сервера перед отправкой провайдерам.
 * Это гарантирует одинаковую работу режима git_diff во всех адаптерах, включая
 * Claude (--restricted без Bash) и Antigravity (permissions.deny command(*)).
 */
export async function collectRepositoryGitDiff(input: {
  workingDirectoryPath: string;
  gitBaseBranch?: string;
}): Promise<string> {
  const gitExecutable = locateNativeExecutableInPath("git") ?? "git";
  const safeBaseBranch = validateSafeGitReference(input.gitBaseBranch ?? "");

  const statusResult = await runIsolatedProcess({
    executablePath: gitExecutable,
    argumentsList: ["--no-pager", "status", "--short"],
    workingDirectoryPath: input.workingDirectoryPath,
    timeoutSeconds: 15,
  });

  if (statusResult.exitCode !== 0) {
    throw new Error(
      `Failed to collect git status in '${input.workingDirectoryPath}': ${statusResult.standardError.trim() || "not a git repository"}`,
    );
  }

  const diffArguments =
    safeBaseBranch.length > 0
      ? ["--no-pager", "diff", `${safeBaseBranch}...HEAD`, "--"]
      : ["--no-pager", "diff", "HEAD", "--"];

  let diffResult = await runIsolatedProcess({
    executablePath: gitExecutable,
    argumentsList: diffArguments,
    workingDirectoryPath: input.workingDirectoryPath,
    timeoutSeconds: 20,
  });

  // Если в новом репозитории ещё нет коммита HEAD, снимаем обычный индексный и рабочий дифф
  if (diffResult.exitCode !== 0 && safeBaseBranch.length === 0) {
    const unstaged = await runIsolatedProcess({
      executablePath: gitExecutable,
      argumentsList: ["--no-pager", "diff", "--"],
      workingDirectoryPath: input.workingDirectoryPath,
      timeoutSeconds: 20,
    });
    const staged = await runIsolatedProcess({
      executablePath: gitExecutable,
      argumentsList: ["--no-pager", "diff", "--cached", "--"],
      workingDirectoryPath: input.workingDirectoryPath,
      timeoutSeconds: 20,
    });
    diffResult = {
      ...unstaged,
      exitCode: 0,
      standardOutput: `${staged.standardOutput}\n${unstaged.standardOutput}`.trim(),
    };
  }

  const statusText = statusResult.standardOutput.trim() || "(clean working tree)";
  let rawDiffText = diffResult.standardOutput.trim();
  let truncationNotice = "";

  if (rawDiffText.length > MAXIMUM_CAPTURED_DIFF_CHARACTERS) {
    rawDiffText = rawDiffText.slice(0, MAXIMUM_CAPTURED_DIFF_CHARACTERS);
    truncationNotice = `\n\n[Diff truncated at ${MAXIMUM_CAPTURED_DIFF_CHARACTERS} characters]`;
  }

  return [
    `GIT STATUS (${safeBaseBranch ? `base: ${safeBaseBranch}` : "working tree vs HEAD"}):`,
    statusText,
    "",
    "GIT DIFF:",
    rawDiffText.length > 0 ? `${rawDiffText}${truncationNotice}` : "(no tracked file diffs found)",
  ].join("\n");
}
