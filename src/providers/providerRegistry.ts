import { councilSchema, reviewerSchema, type PanelSelection } from "../reviewSchemas.js";
import { isSelectionBlocked, providerStatusLabel } from "../reviewerAvailability.js";
import { collectRepositoryGitDiff } from "../security/gitDiffCollector.js";
import { validateWorkingDirectoryPath, validateReviewFiles } from "../security/pathGuard.js";
import { validateAndBuildChildRecursionEnvironment } from "../security/recursionGuard.js";
import { redactSensitiveSecrets } from "../security/redactor.js";
import { ConsiliumStateStore } from "../server/stateStore.js";
import type {
  CouncilReviewResult, ProviderIdentifier, ProviderStatusReport, ReviewExecutionRequest,
  ReviewerSelection, SingleReviewResult,
} from "../types.js";
import { AntigravityProviderAdapter } from "./antigravityAdapter.js";
import { ClaudeProviderAdapter } from "./claudeAdapter.js";
import { CodexProviderAdapter } from "./codexAdapter.js";
import { composeUnifiedReviewPrompt, type ReviewerProviderAdapter } from "./providerInterface.js";
import { estimateTextTokens } from "./reviewUsage.js";
import { guardNetworkOperation } from "../security/networkGuard.js";

type CouncilRequest = Omit<ReviewExecutionRequest, "mode" | "provider" | "model" | "effort"> & {
  targets?: ReviewerSelection[];
  mode?: ReviewExecutionRequest["mode"];
};

export interface ReviewAuthorization {
  language?: "en" | "ru";
  allowedRoots: string[];
  initiatingProvider?: ProviderIdentifier;
  signal?: AbortSignal;
  confirm: (message: string, signal: AbortSignal) => Promise<boolean>;
  onDispatch?: (message: string) => Promise<void>;
}

function clean(text: string): string {
  return redactSensitiveSecrets(text).redactedText;
}

export class ReviewerUnavailableError extends Error {}

function throwUnavailable(
  name: string, restriction: "regionalRestriction" | "authentication_required", language: "en" | "ru" = "en",
): never {
  const regional = restriction === "regionalRestriction";
  const reason = language === "ru"
    ? (regional ? "Регион недоступен" : "Нужен вход")
    : (regional ? "Region restricted" : "Sign in required");
  throw new ReviewerUnavailableError(name + " · " + reason);
}

export class ConsiliumProviderRegistry {
  private readonly adapters = new Map<ProviderIdentifier, ReviewerProviderAdapter>();
  private cachedStatuses: ProviderStatusReport[] = [];
  private refresh?: Promise<ProviderStatusReport[]>;
  private activeReviews = 0;

  public constructor(
    private readonly stateStore: ConsiliumStateStore,
    customAdapters?: ReviewerProviderAdapter[],
  ) {
    for (const adapter of customAdapters ?? [
      new CodexProviderAdapter(), new ClaudeProviderAdapter(), new AntigravityProviderAdapter(),
    ]) this.adapters.set(adapter.provider, adapter);
  }

  public getStateStore(): ConsiliumStateStore {
    return this.stateStore;
  }

  private async checkProvider(adapter: ReviewerProviderAdapter): Promise<ProviderStatusReport> {
    try {
      const report = await adapter.detectStatus();
      return { ...report, statusMessage: clean(report.statusMessage) };
    } catch {
      return {
        provider: adapter.provider, displayName: adapter.displayName, availabilityStatus: "error",
        executablePath: null, executionBridge: "unavailable", wslDistributionName: null,
        versionText: null, configuredDefaultModel: null, statusMessage: "CLI diagnostics failed.",
        installHintCommand: "", models: [],
      };
    }
  }

  public async listProviderStatuses(checkOnline = false): Promise<ProviderStatusReport[]> {
    const settings = this.stateStore.loadState();
    // Открытие панели и запросы модели читают только кэш и локальные каталоги.
    if (!checkOnline) {
      return Array.from(this.adapters.values(), (adapter) => {
        const restricted = settings.providerRestrictions[adapter.provider];
        const cached = this.cachedStatuses.find((report) => report.provider === adapter.provider);
        if (cached && (isSelectionBlocked(cached) ? providerStatusLabel(cached) : undefined) === restricted) return cached;
        return {
          provider: adapter.provider, displayName: adapter.displayName, availabilityStatus: restricted ?? "unchecked",
          executablePath: null, executionBridge: "unavailable", wslDistributionName: null,
          versionText: null, statusMessage: restricted ? "Last check indicated restricted access." : "No online check yet.",
          installHintCommand: "", ...(adapter.localCatalog?.() ?? { models: [], configuredDefaultModel: null }),
        };
      });
    }
    if (this.refresh) return this.refresh;
    this.refresh = guardNetworkOperation(settings.requiredVpnInterface, () =>
      Promise.all(Array.from(this.adapters.values(), (adapter) => this.checkProvider(adapter)))
    ).then(async (reports) => {
      // Локальная панель и MCP работают в разных процессах. Не записываем ответы CLI и данные аккаунта.
      await this.stateStore.updateState((current) => {
        for (const report of reports) {
          const label = providerStatusLabel(report);
          if (label === "authentication_required" || label === "regionalRestriction") {
            current.providerRestrictions[report.provider] = label;
          } else if (label === "ready") delete current.providerRestrictions[report.provider];
        }
        return current;
      });
      this.cachedStatuses = reports;
      return this.listProviderStatuses();
    }).finally(() => { this.refresh = undefined; });
    return this.refresh;
  }

  public async savePanelSelection(selection: PanelSelection) {
    return this.stateStore.updateState((current) => {
      // Не мешаем сохранять другие настройки, если доступ потерял уже выбранный участник.
      for (const adapter of this.adapters.values()) {
        const restriction = current.providerRestrictions[adapter.provider];
        if (!restriction) continue;
        const matches = (reviewer: ReviewerSelection) => reviewer.provider === adapter.provider;
        if ((matches(selection.activeReviewer) && !matches(current.activeReviewer)) ||
            (selection.councilReviewers.some(matches) && !current.councilReviewers.some(matches))) {
          throwUnavailable(adapter.displayName, restriction);
        }
      }
      return { ...current, ...selection };
    });
  }

  public async checkReviewerAccess(provider: ProviderIdentifier, language: "en" | "ru" = "en"): Promise<void> {
    const adapter = this.adapters.get(provider);
    if (!adapter) throw new Error("Unknown review provider.");
    if (this.refresh) await this.refresh;
    const restriction = this.stateStore.loadState().providerRestrictions[provider];
    if (restriction) throwUnavailable(adapter.displayName, restriction, language);
  }

  public async executeSingleReview(
    request: ReviewExecutionRequest, authorization: ReviewAuthorization,
  ): Promise<SingleReviewResult> {
    const active = this.stateStore.loadState().activeReviewer;
    const provider = request.provider ?? active.provider;
    const sameProvider = provider === active.provider;
    const selection = reviewerSchema.parse({
      provider,
      model: request.model ?? (sameProvider ? active.model : ""),
      effort: request.effort ?? (sameProvider && (!request.model || request.model === active.model) ? active.effort : ""),
    });
    const batch = await this.executeReviews(request, [selection], authorization);
    return batch.results[0]!;
  }

  public async executeCouncilReview(
    request: CouncilRequest, authorization: ReviewAuthorization,
  ): Promise<CouncilReviewResult> {
    const targets = councilSchema.parse(request.targets ?? this.stateStore.loadState().councilReviewers);
    return this.executeReviews(request, targets, authorization);
  }

  private async executeReviews(
    request: CouncilRequest, targets: ReviewerSelection[], authorization: ReviewAuthorization,
  ): Promise<CouncilReviewResult> {
    const startedAt = Date.now();
    const settings = this.stateStore.loadState();
    const mode = request.mode ?? settings.preferredReviewMode;
    const timeoutSeconds = request.timeoutSeconds ?? settings.defaultTimeoutSeconds;
    const deadline = AbortSignal.timeout(timeoutSeconds * 1000);
    const signal = authorization.signal ? AbortSignal.any([deadline, authorization.signal]) : deadline;
    signal.throwIfAborted();
    const workingDirectoryPath = validateWorkingDirectoryPath(request.workingDirectoryPath, authorization.allowedRoots);
    const filePaths = validateReviewFiles(workingDirectoryPath, request.filePaths ?? []);
    const prepared = targets.map((target) => {
      const adapter = this.adapters.get(target.provider);
      if (!adapter) throw new Error("Unknown review provider.");
      const selection = reviewerSchema.parse(adapter.resolveSelection(target));
      const childRecursionEnvironment = validateAndBuildChildRecursionEnvironment({
        initiatingProvider: authorization.initiatingProvider,
        targetProvider: target.provider, maximumDepth: settings.maximumRecursionDepth,
      });
      return { adapter, target, selection, childRecursionEnvironment };
    });
    if (targets.length > 1) councilSchema.parse(prepared.map((review) => review.selection));
    const recipientsToCheck = new Set(targets.map((target) => target.provider));
    await Promise.all(Array.from(recipientsToCheck, (provider) =>
      this.checkReviewerAccess(provider, authorization.language ?? "ru")));
    signal.throwIfAborted();

    let brief = request.brief.trim();
    if (mode === "git_diff") {
      const changes = await collectRepositoryGitDiff({
        workingDirectoryPath, gitBaseBranch: request.gitBaseBranch, abortSignal: signal,
      });
      brief = [brief, changes].filter(Boolean).join("\n\n---\n");
    }
    if (!brief) throw new Error("Review brief must not be empty.");
    const prompt = composeUnifiedReviewPrompt({ mode, sanitizedBrief: brief, filePaths });
    const { redactedText: promptText, redactionCount } = settings.redactSecrets
      ? redactSensitiveSecrets(prompt) : { redactedText: prompt, redactionCount: 0 };
    const inputTokens = estimateTextTokens(promptText);
    const russian = authorization.language !== "en";
    const recipients = prepared.map(({ adapter, selection }) =>
      `• ${adapter.displayName} · ${selection.model} · ${selection.effort || (russian ? "встроенный режим" : "built-in")} · ≈${inputTokens} ${russian ? "входных токенов" : "input tokens"}`,
    ).join("\n");
    const message = (russian ? [
      "Отправить задание на ревью всем указанным получателям?",
      recipients,
      `Каталог: ${JSON.stringify(workingDirectoryPath)} · ${mode}`,
      mode === "git_diff" ? `Сравнение: ${request.gitBaseBranch?.trim() || "рабочие изменения"}` : "",
      settings.redactSecrets ? `Замаскировано значений: ${redactionCount}` : "Внимание! Маскирование отключено.",
      `Всего ≈${inputTokens * targets.length} входных токенов. CLI могут дополнительно читать файлы. Ответ и внутренние шаги в оценку не входят.`,
    ] : [
      "Send this review to all listed recipients?",
      recipients,
      `Directory: ${JSON.stringify(workingDirectoryPath)} · ${mode}`,
      mode === "git_diff" ? `Comparison: ${request.gitBaseBranch?.trim() || "working tree"}` : "",
      settings.redactSecrets ? `Masked values: ${redactionCount}` : "Warning! Secret masking is off.",
      `≈${inputTokens * targets.length} input tokens total. CLIs can read additional files. Output and internal steps are excluded.`,
    ]).filter(Boolean).join("\n");
    signal.throwIfAborted();
    if (!(await authorization.confirm(message, signal))) {
      throw new Error(russian ? "Ревью отменено. Задание никому не отправлено." : "Review cancelled. Nothing was sent.");
    }
    signal.throwIfAborted();
    if (this.activeReviews + targets.length > 3) throw new Error("Review capacity reached. Try again later.");
    this.activeReviews += targets.length;
    try {
      const current = this.stateStore.loadState();
      if (settings.requiredVpnInterface && current.requiredVpnInterface !== settings.requiredVpnInterface) {
        throw new Error("VPN setting changed during approval. Request a new review.");
      }
      return await guardNetworkOperation(current.requiredVpnInterface, async () => {
        await Promise.all(Array.from(recipientsToCheck, (provider) =>
          this.checkReviewerAccess(provider, authorization.language ?? "ru")));
        signal.throwIfAborted();
        await authorization.onDispatch?.(`${russian ? "Запускаю ревью" : "Starting review"}\n${recipients}`).catch(() => undefined);
        signal.throwIfAborted();
        const results = await Promise.all(prepared.map(async ({
          adapter, target, selection, childRecursionEnvironment,
        }): Promise<SingleReviewResult> => {
          let result: SingleReviewResult;
          try {
            result = await adapter.executeReview({
              requestedModel: selection.model, requestedEffort: selection.effort, mode,
              promptText, redactedSecretsCount: redactionCount, workingDirectoryPath,
              timeoutSeconds, childRecursionEnvironment, abortSignal: signal,
            });
          } catch (error) {
            result = {
              provider: target.provider, requestedModel: target.model, resolvedModel: selection.model,
              effort: selection.effort, mode, succeeded: false, durationMilliseconds: Date.now() - startedAt,
              redactedSecretsCount: redactionCount, responseText: "", diagnosticNotice: null,
              errorMessage: error instanceof Error ? error.message : "CLI execution failed.",
            };
          }
          result.requestedModel = target.model;
          if (signal.aborted) {
            result.succeeded = false;
            result.responseText = "";
            result.errorMessage = deadline.aborted ? "Review timed out." : "Review cancelled.";
          }
          if (result.succeeded && !result.tokenUsage) {
            result.tokenUsage = { inputTokens, outputTokens: estimateTextTokens(result.responseText), source: "estimated" };
          }
          result.responseText = clean(result.responseText);
          if (result.errorMessage) result.errorMessage = clean(result.errorMessage).slice(0, 2048);
          if (result.diagnosticNotice) result.diagnosticNotice = clean(result.diagnosticNotice).slice(0, 512);
          try {
            await this.stateStore.appendHistoryEntry({
              mode, workingDirectoryPath, provider: result.provider, requestedModel: target.model,
              resolvedModel: result.reportedModel ?? result.resolvedModel, effort: result.effort,
              durationMilliseconds: result.durationMilliseconds, succeeded: result.succeeded,
              tokenUsage: result.tokenUsage,
            });
          } catch {
            result.diagnosticNotice = "Review history could not be saved.";
          }
          return result;
        }));
        return {
          mode, workingDirectoryPath, totalDurationMilliseconds: Date.now() - startedAt,
          redactedSecretsCount: redactionCount, results,
        };
      });
    } finally {
      this.activeReviews -= targets.length;
    }
  }
}
