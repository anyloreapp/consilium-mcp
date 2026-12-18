import { collectRepositoryGitDiff } from "../security/gitDiffCollector.js";
import { validateWorkingDirectoryPath } from "../security/pathGuard.js";
import { validateAndBuildChildRecursionEnvironment } from "../security/recursionGuard.js";
import { redactSensitiveSecrets } from "../security/redactor.js";
import { ConsiliumStateStore } from "../server/stateStore.js";
import type {
  CouncilReviewResult,
  ProviderIdentifier,
  ProviderStatusReport,
  ReviewExecutionRequest,
  ReviewerSelection,
  ReviewMode,
  SingleReviewResult,
} from "../types.js";
import { AntigravityProviderAdapter } from "./antigravityAdapter.js";
import { ClaudeProviderAdapter } from "./claudeAdapter.js";
import { CodexProviderAdapter } from "./codexAdapter.js";
import type { ReviewerProviderAdapter } from "./providerInterface.js";

const STATUS_CACHE_TIME_TO_LIVE_MILLISECONDS = 25_000;

async function buildEffectiveBriefText(input: {
  mode: ReviewMode;
  brief: string;
  workingDirectoryPath: string;
  gitBaseBranch?: string;
}): Promise<string> {
  const trimmedBrief = input.brief.trim();
  if (input.mode !== "git_diff") {
    if (trimmedBrief.length === 0) {
      throw new Error(`Review brief must not be empty when mode is '${input.mode}'.`);
    }
    return trimmedBrief;
  }

  const capturedGitDiff = await collectRepositoryGitDiff({
    workingDirectoryPath: input.workingDirectoryPath,
    gitBaseBranch: input.gitBaseBranch,
  });

  if (trimmedBrief.length === 0) {
    return capturedGitDiff;
  }

  return `${trimmedBrief}\n\n---\n${capturedGitDiff}`;
}

/**
 * Центральный координатор провайдеров кросс-ревью Consilium MCP:
 * кэширует диагностику доступности CLI, снимает серверный git diff для режима git_diff,
 * применяет общие политики безопасности и записывает историю в stateStore.
 */
export class ConsiliumProviderRegistry {
  private readonly adapters = new Map<ProviderIdentifier, ReviewerProviderAdapter>();
  private readonly stateStore: ConsiliumStateStore;
  private cachedStatuses: ProviderStatusReport[] | null = null;
  private cachedStatusesTimestamp = 0;

  public constructor(
    stateStore: ConsiliumStateStore,
    customAdapters?: ReviewerProviderAdapter[],
  ) {
    this.stateStore = stateStore;
    const adapterList = customAdapters ?? [
      new CodexProviderAdapter(),
      new ClaudeProviderAdapter(),
      new AntigravityProviderAdapter(),
    ];
    for (const adapter of adapterList) {
      this.adapters.set(adapter.provider, adapter);
    }
  }

  public getStateStore(): ConsiliumStateStore {
    return this.stateStore;
  }

  public getAdapter(provider: ProviderIdentifier): ReviewerProviderAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new Error(`Unknown review provider '${provider}'.`);
    }
    return adapter;
  }

  public async listProviderStatuses(forceRefresh = false): Promise<ProviderStatusReport[]> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedStatuses &&
      now - this.cachedStatusesTimestamp < STATUS_CACHE_TIME_TO_LIVE_MILLISECONDS
    ) {
      return this.cachedStatuses;
    }

    const adapterArray = Array.from(this.adapters.values());
    const reports = await Promise.all(adapterArray.map((adapter) => adapter.detectStatus()));
    this.cachedStatuses = reports;
    this.cachedStatusesTimestamp = Date.now();
    return reports;
  }

  public async executeSingleReview(
    request: ReviewExecutionRequest,
    abortSignal?: AbortSignal,
  ): Promise<SingleReviewResult> {
    const persistedState = this.stateStore.loadState();
    const targetProvider = request.provider ?? persistedState.activeReviewer.provider;
    const targetModel =
      request.model !== undefined ? request.model : persistedState.activeReviewer.model;
    const targetEffort =
      request.effort !== undefined ? request.effort : persistedState.activeReviewer.effort;
    const reviewMode: ReviewMode = request.mode ?? persistedState.preferredReviewMode;
    const timeoutSeconds = request.timeoutSeconds ?? persistedState.defaultTimeoutSeconds;

    const validatedWorkingDirectory = validateWorkingDirectoryPath(request.workingDirectoryPath);
    const childRecursionEnvironment = validateAndBuildChildRecursionEnvironment({
      targetProvider,
      maximumDepth: persistedState.maximumRecursionDepth,
    });

    const effectiveBrief = await buildEffectiveBriefText({
      mode: reviewMode,
      brief: request.brief,
      workingDirectoryPath: validatedWorkingDirectory,
      gitBaseBranch: request.gitBaseBranch,
    });

    const redaction = persistedState.redactSecrets
      ? redactSensitiveSecrets(effectiveBrief)
      : { redactedText: effectiveBrief, redactionCount: 0 };

    const adapter = this.getAdapter(targetProvider);
    const result = await adapter.executeReview({
      requestedModel: targetModel,
      requestedEffort: targetEffort,
      mode: reviewMode,
      sanitizedBrief: redaction.redactedText,
      redactedSecretsCount: redaction.redactionCount,
      filePaths: request.filePaths ?? [],
      gitBaseBranch: request.gitBaseBranch,
      workingDirectoryPath: validatedWorkingDirectory,
      timeoutSeconds,
      childRecursionEnvironment,
      abortSignal,
    });

    this.stateStore.appendHistoryEntry({
      mode: reviewMode,
      workingDirectoryPath: validatedWorkingDirectory,
      provider: result.provider,
      requestedModel: targetModel || "(default)",
      resolvedModel: result.resolvedModel,
      effort: result.effort,
      durationMilliseconds: result.durationMilliseconds,
      succeeded: result.succeeded,
      summaryPreview: (result.responseText || result.errorMessage || "").slice(0, 240),
    });

    return result;
  }

  public async executeCouncilReview(
    input: {
      targets?: ReviewerSelection[];
      mode?: ReviewMode;
      brief: string;
      filePaths?: string[];
      gitBaseBranch?: string;
      workingDirectoryPath: string;
      timeoutSeconds?: number;
    },
    abortSignal?: AbortSignal,
  ): Promise<CouncilReviewResult> {
    const startedAt = Date.now();
    const persistedState = this.stateStore.loadState();
    const targets =
      input.targets && input.targets.length > 0
        ? input.targets
        : persistedState.councilReviewers;

    if (targets.length === 0) {
      throw new Error("Council review requires at least one target reviewer.");
    }

    const validatedWorkingDirectory = validateWorkingDirectoryPath(input.workingDirectoryPath);
    const reviewMode: ReviewMode = input.mode ?? persistedState.preferredReviewMode;
    const timeoutSeconds = input.timeoutSeconds ?? persistedState.defaultTimeoutSeconds;

    const effectiveBrief = await buildEffectiveBriefText({
      mode: reviewMode,
      brief: input.brief,
      workingDirectoryPath: validatedWorkingDirectory,
      gitBaseBranch: input.gitBaseBranch,
    });

    const redaction = persistedState.redactSecrets
      ? redactSensitiveSecrets(effectiveBrief)
      : { redactedText: effectiveBrief, redactionCount: 0 };

    const tasks = targets.map(async (target): Promise<SingleReviewResult> => {
      try {
        const childRecursionEnvironment = validateAndBuildChildRecursionEnvironment({
          targetProvider: target.provider,
          maximumDepth: persistedState.maximumRecursionDepth,
        });
        const adapter = this.getAdapter(target.provider);
        const singleResult = await adapter.executeReview({
          requestedModel: target.model,
          requestedEffort: target.effort,
          mode: reviewMode,
          sanitizedBrief: redaction.redactedText,
          redactedSecretsCount: redaction.redactionCount,
          filePaths: input.filePaths ?? [],
          gitBaseBranch: input.gitBaseBranch,
          workingDirectoryPath: validatedWorkingDirectory,
          timeoutSeconds,
          childRecursionEnvironment,
          abortSignal,
        });

        this.stateStore.appendHistoryEntry({
          mode: reviewMode,
          workingDirectoryPath: validatedWorkingDirectory,
          provider: singleResult.provider,
          requestedModel: target.model || "(default)",
          resolvedModel: singleResult.resolvedModel,
          effort: singleResult.effort,
          durationMilliseconds: singleResult.durationMilliseconds,
          succeeded: singleResult.succeeded,
          summaryPreview: (singleResult.responseText || singleResult.errorMessage || "").slice(
            0,
            240,
          ),
        });

        return singleResult;
      } catch (executionError) {
        const message =
          executionError instanceof Error ? executionError.message : String(executionError);
        return {
          provider: target.provider,
          requestedModel: target.model,
          resolvedModel: target.model || "unknown",
          effort: target.effort,
          mode: reviewMode,
          succeeded: false,
          durationMilliseconds: Date.now() - startedAt,
          redactedSecretsCount: redaction.redactionCount,
          responseText: "",
          diagnosticNotice: null,
          errorMessage: message,
        };
      }
    });

    const results = await Promise.all(tasks);
    return {
      mode: reviewMode,
      workingDirectoryPath: validatedWorkingDirectory,
      totalDurationMilliseconds: Date.now() - startedAt,
      redactedSecretsCount: redaction.redactionCount,
      results,
    };
  }
}
