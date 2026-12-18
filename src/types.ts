// Доменные типы универсального сервера кросс-ревью Consilium MCP (consilium-mcp)

export type ProviderIdentifier = "codex" | "claude" | "antigravity";

export type ProviderAvailabilityStatus =
  | "unchecked"
  | "regionalRestriction"
  | "ready"
  | "authentication_required"
  | "network_blocked"
  | "not_installed"
  | "error";

export type ReviewMode =
  | "verify_conclusions"
  | "independent_opinion"
  | "git_diff";

export interface ModelDescriptor {
  slug: string;
  displayName: string;
  description: string;
  defaultEffort: string;
  supportedEfforts: string[];
}

export interface ProviderStatusReport {
  provider: ProviderIdentifier;
  displayName: string;
  availabilityStatus: ProviderAvailabilityStatus;
  executablePath: string | null;
  executionBridge: "native" | "wsl" | "unavailable";
  wslDistributionName: string | null;
  versionText: string | null;
  configuredDefaultModel: string | null;
  statusMessage: string;
  installHintCommand: string;
  models: ModelDescriptor[];
}

export interface ReviewerSelection {
  provider: ProviderIdentifier;
  model: string;
  effort: string;
}

export interface PersistedReviewHistoryEntry {
  identifier: string;
  createdAtIso: string;
  mode: ReviewMode;
  provider: ProviderIdentifier;
  requestedModel: string;
  resolvedModel: string;
  effort: string;
  durationMilliseconds: number;
  succeeded: boolean;
  tokenUsage?: ReviewTokenUsage;
}

export interface PersistedConsiliumState {
  selectionMode: "single" | "council";
  activeReviewer: ReviewerSelection;
  councilReviewers: ReviewerSelection[];
  reviewerPreferences: ReviewerSelection[];
  requiredVpnInterface: string;
  providerRestrictions: Partial<Record<ProviderIdentifier, "authentication_required" | "regionalRestriction">>;
  preferredReviewMode: ReviewMode;
  redactSecrets: boolean;
  maximumRecursionDepth: number;
  defaultTimeoutSeconds: number;
  recentHistory: PersistedReviewHistoryEntry[];
}

export interface ReviewExecutionRequest {
  provider?: ProviderIdentifier;
  model?: string;
  effort?: string;
  mode: ReviewMode;
  brief: string;
  filePaths?: string[];
  gitBaseBranch?: string;
  workingDirectoryPath: string;
  timeoutSeconds?: number;
}

export interface ReviewTokenUsage {
  inputTokens: number;
  outputTokens: number;
  source: "estimated" | "cli";
}

export interface SingleReviewResult {
  tokenUsage?: ReviewTokenUsage;
  reportedModel?: string;
  provider: ProviderIdentifier;
  requestedModel: string;
  resolvedModel: string;
  effort: string;
  mode: ReviewMode;
  succeeded: boolean;
  durationMilliseconds: number;
  redactedSecretsCount: number;
  responseText: string;
  diagnosticNotice: string | null;
  errorMessage: string | null;
}

export interface CouncilReviewResult {
  mode: ReviewMode;
  workingDirectoryPath: string;
  totalDurationMilliseconds: number;
  redactedSecretsCount: number;
  results: SingleReviewResult[];
}
