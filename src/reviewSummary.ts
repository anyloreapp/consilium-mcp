import type { SingleReviewResult } from "./types.js";

export function formatReviewSummary(result: SingleReviewResult, language = "ru"): string {
  const providerNames = {
    codex: "OpenAI Codex", claude: "Anthropic Claude", antigravity: "Google Antigravity",
  };
  const usage = result.tokenUsage;
  const model = result.reportedModel || result.resolvedModel;
  if (language !== "ru") {
    const heading = `${result.succeeded ? "Received" : "Incomplete"} · ${providerNames[result.provider]} · ${model} · ${result.effort || "built-in"}`;
    if (!usage) return heading + " · token usage unavailable";
    return `${heading} · ${usage.source === "cli" ? "CLI" : "estimate ≈"} ${usage.inputTokens + usage.outputTokens} tokens (${usage.inputTokens} in, ${usage.outputTokens} out)`;
  }
  const recipient = `${providerNames[result.provider]} · ${model} · ${result.effort || "встроенный режим"}`;
  const status = result.succeeded ? "Ответ получен" : "Ревью не завершено";
  if (!usage) return `${status} · ${recipient} · расход неизвестен`;
  const label = usage.source === "cli" ? "по данным CLI" : "оценка видимого текста";
  const prefix = usage.source === "cli" ? "" : "≈";
  return `${status} · ${recipient} · ${prefix}${usage.inputTokens + usage.outputTokens} токенов (${label}, вход ${usage.inputTokens}, выход ${usage.outputTokens})`;
}
