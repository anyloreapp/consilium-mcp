import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  PersistedConsiliumState,
  PersistedReviewHistoryEntry,
} from "../types.js";

const MAXIMUM_HISTORY_ENTRIES = 25;

export function resolveConsiliumHomeDirectory(): string {
  const configuredHome = (process.env["CONSILIUM_HOME"] ?? "").trim();
  if (configuredHome.length > 0) {
    return path.resolve(configuredHome);
  }
  return path.join(os.homedir(), ".consilium");
}

export function createDefaultConsiliumState(): PersistedConsiliumState {
  return {
    selectionMode: "single",
    activeReviewer: {
      provider: "codex",
      model: "",
      effort: "medium",
    },
    councilReviewers: [
      { provider: "codex", model: "", effort: "medium" },
      { provider: "claude", model: "sonnet", effort: "medium" },
    ],
    preferredReviewMode: "verify_conclusions",
    redactSecrets: true,
    maximumRecursionDepth: 2,
    defaultTimeoutSeconds: 300,
    recentHistory: [],
  };
}

/**
 * Хранилище общих настроек, выбранной модели-ревьюера и краткой истории запусков.
 * Использует атомарную запись через временный файл, чтобы одновременный доступ
 * из Antigravity, Codex, Claude и веб-панели не повреждал state.json.
 */
export class ConsiliumStateStore {
  private readonly stateFilePath: string;

  public constructor(customDirectoryPath?: string) {
    const baseDirectory = customDirectoryPath
      ? path.resolve(customDirectoryPath)
      : resolveConsiliumHomeDirectory();
    this.stateFilePath = path.join(baseDirectory, "state.json");
  }

  public getStateFilePath(): string {
    return this.stateFilePath;
  }

  public loadState(): PersistedConsiliumState {
    const defaults = createDefaultConsiliumState();
    if (!fs.existsSync(this.stateFilePath)) {
      return defaults;
    }

    try {
      const rawJson = fs.readFileSync(this.stateFilePath, "utf8");
      const parsed = JSON.parse(rawJson) as Partial<PersistedConsiliumState>;
      return {
        ...defaults,
        ...parsed,
        activeReviewer: {
          ...defaults.activeReviewer,
          ...(parsed.activeReviewer ?? {}),
        },
        councilReviewers: Array.isArray(parsed.councilReviewers) && parsed.councilReviewers.length > 0
          ? parsed.councilReviewers
          : defaults.councilReviewers,
        recentHistory: Array.isArray(parsed.recentHistory)
          ? parsed.recentHistory.slice(0, MAXIMUM_HISTORY_ENTRIES)
          : [],
      };
    } catch {
      return defaults;
    }
  }

  public saveState(nextState: PersistedConsiliumState): PersistedConsiliumState {
    const directoryPath = path.dirname(this.stateFilePath);
    fs.mkdirSync(directoryPath, { recursive: true });

    const normalizedState: PersistedConsiliumState = {
      ...nextState,
      recentHistory: nextState.recentHistory.slice(0, MAXIMUM_HISTORY_ENTRIES),
    };

    const temporaryFilePath = path.join(
      directoryPath,
      `.state.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    fs.writeFileSync(temporaryFilePath, JSON.stringify(normalizedState, null, 2), "utf8");
    fs.renameSync(temporaryFilePath, this.stateFilePath);
    return normalizedState;
  }

  public updateState(
    updater: (currentState: PersistedConsiliumState) => PersistedConsiliumState,
  ): PersistedConsiliumState {
    const currentState = this.loadState();
    const updatedState = updater(currentState);
    return this.saveState(updatedState);
  }

  public appendHistoryEntry(
    entryWithoutIdentifier: Omit<PersistedReviewHistoryEntry, "identifier" | "createdAtIso">,
  ): PersistedConsiliumState {
    const entry: PersistedReviewHistoryEntry = {
      identifier: crypto.randomUUID(),
      createdAtIso: new Date().toISOString(),
      ...entryWithoutIdentifier,
    };

    return this.updateState((currentState) => ({
      ...currentState,
      recentHistory: [entry, ...currentState.recentHistory].slice(0, MAXIMUM_HISTORY_ENTRIES),
    }));
  }
}
