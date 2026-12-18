import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ConsiliumRuntimePaths {
  entryScriptFilePath: string;
  bundledUiHtmlFilePath: string;
}

function firstExistingFilePath(candidatePaths: string[], fallbackPath: string): string {
  for (const candidatePath of candidatePaths) {
    try {
      const statistics = fs.statSync(candidatePath);
      if (statistics.isFile()) {
        return candidatePath;
      }
    } catch {
      // Переходим к следующему кандидату
    }
  }
  return fallbackPath;
}

/**
 * Единый источник правды для обнаружения скомпилированного серверного входа (dist/index.js)
 * и автономного HTML-бандла интерфейса (dist/ui/index.html) как из исходников, так и из бандла.
 */
export function resolveConsiliumRuntimePaths(importMetaUrl: string): ConsiliumRuntimePaths {
  const currentModuleDirectory = path.dirname(fileURLToPath(importMetaUrl));

  const entryCandidates = [
    path.resolve(currentModuleDirectory, "index.js"),
    path.resolve(currentModuleDirectory, "..", "index.js"),
    path.resolve(currentModuleDirectory, "..", "dist", "index.js"),
    path.resolve(currentModuleDirectory, "..", "..", "dist", "index.js"),
  ];
  const entryScriptFilePath = firstExistingFilePath(
    entryCandidates,
    entryCandidates[0] ?? path.resolve(currentModuleDirectory, "index.js"),
  );

  const entryDirectory = path.dirname(entryScriptFilePath);
  const uiCandidates = [
    path.resolve(entryDirectory, "ui", "index.html"),
    path.resolve(currentModuleDirectory, "ui", "index.html"),
    path.resolve(currentModuleDirectory, "..", "dist", "ui", "index.html"),
    path.resolve(currentModuleDirectory, "..", "..", "dist", "ui", "index.html"),
  ];
  const bundledUiHtmlFilePath = firstExistingFilePath(
    uiCandidates,
    path.resolve(entryDirectory, "ui", "index.html"),
  );

  return {
    entryScriptFilePath,
    bundledUiHtmlFilePath,
  };
}
