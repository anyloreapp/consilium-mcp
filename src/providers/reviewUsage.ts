import type { ReviewTokenUsage } from "../types.js";

// Это оценка видимого текста. Внутренние инструкции, инструменты и ход рассуждений недоступны.
export function estimateTextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 3);
}

export function readTokenUsage(usage: unknown): ReviewTokenUsage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const counts = usage as Record<string, unknown>;
  const input = counts.input_tokens;
  const output = counts.output_tokens;
  const cacheRead = counts.cache_read_input_tokens ?? 0;
  const cacheWrite = counts.cache_creation_input_tokens ?? 0;
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!valid(input) || !valid(output) || !valid(cacheRead) || !valid(cacheWrite)) return undefined;
  // Claude выделяет кэш отдельно. Codex и agy уже включают кэш в input_tokens.
  return { inputTokens: input + cacheRead + cacheWrite, outputTokens: output, source: "cli" };
}

export function parseCodexEvents(output: string): {
  responseText: string;
  tokenUsage?: ReviewTokenUsage;
} {
  let responseText = "";
  let tokenUsage: ReviewTokenUsage | undefined;
  for (const line of output.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event.type === "turn.completed") tokenUsage = readTokenUsage(event.usage);
      if (event.type === "item.completed" && event.item?.type === "agent_message" &&
          typeof event.item.text === "string") responseText = event.item.text.trim();
    } catch {
      // Не публикуем технический поток событий как ответ рецензента.
    }
  }
  return { responseText, tokenUsage };
}
