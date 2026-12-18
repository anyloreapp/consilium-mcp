import { lock } from "proper-lockfile";
import { z } from "zod";
import { councilSchema, selectionSchema, reviewerSchema, reviewModeSchema } from "../reviewSchemas.js";
import { shareReviewerPreferences } from "../reviewerPreferences.js";
import { canonicalProjectPath } from "../security/pathGuard.js";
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
  return shareReviewerPreferences({
    selectionMode: "single",
    requiredVpnInterface: "",
    providerRestrictions: {},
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
  } satisfies Omit<PersistedConsiliumState, "reviewerPreferences">);
}

const settingsSchema = selectionSchema.extend({
  requiredVpnInterface: z.string().max(256),
  providerRestrictions: z.partialRecord(reviewerSchema.shape.provider, z.enum(["authentication_required", "regionalRestriction"])),
  redactSecrets: z.boolean(),
  maximumRecursionDepth: z.number().int().min(1).max(3),
  defaultTimeoutSeconds: z.number().int().min(15).max(1200),
}).strip();

const historySchema = z.array(z.object({
  identifier: z.string(), createdAtIso: z.string(), mode: reviewModeSchema,
  provider: reviewerSchema.shape.provider, requestedModel: z.string(), resolvedModel: z.string(),
  effort: z.string(), succeeded: z.boolean(), durationMilliseconds: z.number(),
  tokenUsage: z.object({ source: z.enum(["cli", "estimated"]), inputTokens: z.number(), outputTokens: z.number() }).optional(),
}));

function readDocument(filePath: string, fallback: unknown): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw new Error("Cannot read Consilium state. Check local configuration.");
  }
}

export class ConsiliumStateStore {
  private readonly directory: string;

  public constructor(customDirectoryPath?: string) {
    this.directory = customDirectoryPath ? path.resolve(customDirectoryPath) : resolveConsiliumHomeDirectory();
  }

  public getStateFilePath(): string {
    return path.join(this.directory, "state.json");
  }

  private historyPath(projectDirectory: string): string {
    const project = crypto.createHash("sha256").update(canonicalProjectPath(projectDirectory)).digest("hex");
    return path.join(this.directory, `history-${project}.json`);
  }

  public loadState(projectDirectory?: string): PersistedConsiliumState {
    const defaults = createDefaultConsiliumState();
    const stored = z.record(z.string(), z.unknown()).parse(readDocument(this.getStateFilePath(), {}));
    // Прежняя панель позволяла сохранить совет из одного участника. Сохраняем его выбор.
    const reviewers = stored.councilReviewers;
    if (Array.isArray(reviewers) && reviewers.length === 1) {
      const first = reviewerSchema.parse(reviewers[0]);
      const partner = defaults.councilReviewers.find((candidate) => candidate.provider !== first.provider);
      stored.councilReviewers = councilSchema.parse([first, partner]);
    }
    const settings = shareReviewerPreferences(settingsSchema.parse({ ...defaults, ...stored }));
    let recentHistory: PersistedReviewHistoryEntry[] = [];
    if (projectDirectory) {
      try {
        recentHistory = historySchema.parse(readDocument(this.historyPath(projectDirectory), []))
          .slice(0, MAXIMUM_HISTORY_ENTRIES);
      } catch {
        // Недоступная история не должна скрывать результат текущего ревью.
      }
    }
    return { ...settings, recentHistory };
  }

  private async writeDocument(filePath: string, build: () => unknown): Promise<void> {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    // Блокировка охватывает и чтение, и запись, в том числе из других процессов.
    const release = await lock(filePath, {
      realpath: false, retries: { retries: 20, minTimeout: 10, maxTimeout: 100 },
    });
    const temporary = path.join(this.directory, `.state.${crypto.randomUUID()}.tmp`);
    try {
      const content = JSON.stringify(build(), null, 2);
      fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, filePath);
    } finally {
      await release();
      fs.rmSync(temporary, { force: true });
    }
  }

  public async updateState(
    updater: (state: PersistedConsiliumState) => PersistedConsiliumState,
  ): Promise<PersistedConsiliumState> {
    await this.writeDocument(this.getStateFilePath(), () => {
      const settings = settingsSchema.parse(updater(this.loadState()));
      return shareReviewerPreferences(settings);
    });
    return this.loadState();
  }

  public async appendHistoryEntry(
    entry: Omit<PersistedReviewHistoryEntry, "identifier" | "createdAtIso"> & { workingDirectoryPath: string },
  ): Promise<void> {
    const filePath = this.historyPath(entry.workingDirectoryPath);
    await this.writeDocument(filePath, () => historySchema.parse([
      { ...entry, identifier: crypto.randomUUID(), createdAtIso: new Date().toISOString() },
      ...historySchema.parse(readDocument(filePath, [])),
    ]).slice(0, MAXIMUM_HISTORY_ENTRIES));
  }
}
