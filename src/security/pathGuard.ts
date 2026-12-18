import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FORBIDDEN_POSIX_DIRECTORIES = new Set([
  "/",
  "/bin",
  "/sbin",
  "/usr",
  "/etc",
  "/var",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/root",
  "/home",
  "/Users",
  "/mnt",
]);

function normalizeComparisonPath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function canonicalProjectPath(candidate: string): string {
  // На локальном диске Windows только native раскрывает имена 8.3, а для UNC WSL он может вернуть UNKNOWN.
  return windowsSubsystemDistribution(candidate) ? fs.realpathSync(candidate) : fs.realpathSync.native(candidate);
}

/**
 * Проверяет, что переданная рабочая директория существует и является конкретной папкой проекта,
 * а не корнем диска, системным каталогом ОС или всей домашней папкой пользователя.
 */
export function validateWorkingDirectoryPath(candidateDirectoryPath: string, allowedRoots?: string[]): string {
  const trimmedPath = candidateDirectoryPath.trim();
  if (trimmedPath.length === 0) {
    throw new Error("Working directory path must not be empty.");
  }

  if (!path.isAbsolute(trimmedPath) || /[\r\n\0]/.test(trimmedPath)) throw new Error("Expected an absolute project path.");
  const resolvedPath = canonicalProjectPath(trimmedPath);
  const statistics = fs.statSync(resolvedPath);
  if (!statistics.isDirectory()) {
    throw new Error(`Working directory path is not a directory: ${resolvedPath}`);
  }

  const normalizedResolved = normalizeComparisonPath(resolvedPath);
  const normalizedHome = normalizeComparisonPath(canonicalProjectPath(os.homedir()));

  if (normalizedResolved === normalizedHome) {
    throw new Error(
      `Refusing to use the bare user home directory as working directory (${resolvedPath}). Pass a specific project directory.`,
    );
  }

  // Блокировка корня Windows-дисков (C:, D:), корня UNC WSL и системных папок Windows
  if (/^[a-z]:$/i.test(normalizedResolved)) {
    throw new Error(`Refusing to use filesystem drive root as working directory: ${resolvedPath}`);
  }
  if (/^\/\/wsl(?:\.localhost|\$)\/[^/]+(?:\/home\/[^/]+)?$/i.test(normalizedResolved)) {
    throw new Error(
      `Refusing to use WSL root or bare WSL home directory as working directory: ${resolvedPath}`,
    );
  }
  if (
    /^[a-z]:\/windows(?:\/.*)?$/i.test(normalizedResolved) ||
    /^[a-z]:\/users$/i.test(normalizedResolved)
  ) {
    throw new Error(`Refusing to use Windows system directory as working directory: ${resolvedPath}`);
  }

  for (const forbiddenDirectory of FORBIDDEN_POSIX_DIRECTORIES) {
    const systemDirectory = normalizeComparisonPath(forbiddenDirectory);
    if (normalizedResolved === systemDirectory ||
        (!["/", "/home", "/Users", "/mnt", "/var"].includes(forbiddenDirectory) &&
          normalizedResolved.startsWith(systemDirectory + "/"))) {
      throw new Error(`Refusing to use system root directory as working directory: ${resolvedPath}`);
    }
  }

  if (allowedRoots && !allowedRoots.some((root) => {
    try {
      return isContained(validateWorkingDirectoryPath(root), resolvedPath);
    } catch { return false; }
  })) throw new Error("Project outside permitted roots. Check MCP roots or CONSILIUM_ALLOWED_ROOTS.");
  return resolvedPath;
}

function isContained(directory: string, candidate: string): boolean {
  const distribution = windowsSubsystemDistribution(directory);
  if (distribution) {
    if (windowsSubsystemDistribution(candidate)?.toLowerCase() !== distribution.toLowerCase()) return false;
    const root = translateWindowsPathToWslPath(directory, distribution);
    const target = translateWindowsPathToWslPath(candidate, distribution);
    return target === root || target.startsWith(root + "/");
  }
  const relative = path.relative(directory, candidate);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export function validateReviewFiles(directory: string, filePaths: string[]): string[] {
  return filePaths.map((filePath) => {
    if (!filePath.trim() || /[\r\n\0]/.test(filePath)) throw new Error("Invalid file path.");
    const resolved = canonicalProjectPath(path.resolve(directory, filePath));
    if (!isContained(directory, resolved)) throw new Error("File outside review directory.");
    return path.relative(directory, resolved);
  });
}

export function windowsSubsystemDistribution(directory: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  return directory.replace(/\\/g, "/").match(/^\/\/wsl(?:\.localhost|\$)\/([^/]+)\//i)?.[1];
}

/**
 * Преобразует путь Windows (D:\project или \\wsl.localhost\Ubuntu-24.04\home\user\project)
 * в POSIX-путь внутри целевого дистрибутива WSL. Это позволяет клиентам на Windows
 * прозрачно вызывать CLI-агентов (например, Claude Code), установленных внутри WSL.
 */
export function translateWindowsPathToWslPath(
  windowsPath: string,
  expectedDistributionName?: string,
): string {
  const trimmed = windowsPath.trim();

  // UNC-путь вида \\wsl.localhost\Ubuntu-24.04\home\... или //wsl$/Ubuntu-24.04/...
  const uncMatch = trimmed.match(
    /^(?:\\\\|\/\/)wsl(?:\.localhost|\$)[\\/]([^\\/]+)[\\/](.*)$/i,
  );
  if (uncMatch) {
    const distributionName = uncMatch[1] ?? "";
    const innerPath = (uncMatch[2] ?? "").replace(/\\/g, "/");
    if (
      expectedDistributionName &&
      distributionName.toLowerCase() !== expectedDistributionName.toLowerCase()
    ) {
      throw new Error(
        `Path belongs to WSL distribution '${distributionName}', which cannot be accessed directly from '${expectedDistributionName}'.`,
      );
    }
    return `/${innerPath.replace(/^\/+/, "")}`;
  }

  // Стандартный диск Windows вида C:\Users\... или D:\UE_5.9\...
  const driveMatch = trimmed.match(/^([A-Za-z]):[\\/](.*)$/);
  if (driveMatch) {
    const driveLetter = (driveMatch[1] ?? "c").toLowerCase();
    const relativePath = (driveMatch[2] ?? "").replace(/\\/g, "/");
    return relativePath.length > 0 ? `/mnt/${driveLetter}/${relativePath}` : `/mnt/${driveLetter}`;
  }

  if (trimmed.startsWith("/")) {
    return trimmed;
  }

  throw new Error(`Unable to translate path for WSL execution: ${windowsPath}`);
}
