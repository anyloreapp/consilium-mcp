export interface SecretRedactionResult {
  redactedText: string;
  redactionCount: number;
}

interface SecretPatternRule {
  pattern: RegExp;
  replacement: string | ((substring: string, ...groups: string[]) => string);
}

// Набор правил маскирования секретов перед отправкой текста/диффа во внешнюю модель
const SECRET_PATTERN_RULES: SecretPatternRule[] = [
  {
    // Приватные ключи PEM (RSA, EC, OPENSSH, PRIVATE KEY)
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    // Ключи OpenAI и Anthropic (sk-..., sk-proj-..., sk-ant-...)
    pattern: /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    // Ключи Google Gemini / Cloud (AIza...)
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: "[REDACTED_GOOGLE_API_KEY]",
  },
  {
    // Токены GitHub
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    // Ключи AWS IAM
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_AWS_KEY]",
  },
  {
    // Токены Slack
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{15,}\b/g,
    replacement: "[REDACTED_SLACK_TOKEN]",
  },
  {
    // Bearer JWT токены в заголовках и логах
    pattern: /\bBearer\s+eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "Bearer [REDACTED_JWT]",
  },
  {
    // Присваивания чувствительных переменных в .env и конфигах
    pattern:
      /\b([A-Z0-9_]*(?:API_KEY|SECRET|PASSWORD|PASSWD|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET))\s*([=:])\s*(["']?)([^\s"'#]{8,})\3/gi,
    replacement: (_fullMatch: string, keyName: string, separator: string, quote: string) =>
      `${keyName}${separator}${quote}[REDACTED_SECRET]${quote}`,
  },
];

/**
 * Удаляет токены, ключи API, приватные сертификаты и пароли из текста ревью-брифа,
 * чтобы секреты из незакоммиченных диффов не утекали в сторонние LLM-провайдеры.
 */
export function redactSensitiveSecrets(inputText: string): SecretRedactionResult {
  let currentText = inputText;
  let totalRedactions = 0;

  for (const rule of SECRET_PATTERN_RULES) {
    currentText = currentText.replace(rule.pattern, (substring: string, ...argumentsList: unknown[]) => {
      totalRedactions += 1;
      if (typeof rule.replacement === "function") {
        const stringGroups = argumentsList.filter((item): item is string => typeof item === "string");
        return rule.replacement(substring, ...stringGroups);
      }
      return rule.replacement;
    });
  }

  return {
    redactedText: currentText,
    redactionCount: totalRedactions,
  };
}
