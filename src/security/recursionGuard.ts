import type { ProviderIdentifier } from "../types.js";

export const REVIEW_CHAIN_ENVIRONMENT_VARIABLE = "CONSILIUM_REVIEW_CHAIN";
export const REVIEW_DEPTH_ENVIRONMENT_VARIABLE = "CONSILIUM_REVIEW_DEPTH";
export const LEGACY_ACTIVE_ENVIRONMENT_VARIABLE = "CROSS_REVIEW_ACTIVE";

export interface RecursionValidationInput {
  targetProvider: ProviderIdentifier;
  currentEnvironment?: NodeJS.ProcessEnv;
  maximumDepth?: number;
}

export type RecursionChildEnvironment = Record<string, string> & {
  [REVIEW_CHAIN_ENVIRONMENT_VARIABLE]: string;
  [REVIEW_DEPTH_ENVIRONMENT_VARIABLE]: string;
  [LEGACY_ACTIVE_ENVIRONMENT_VARIABLE]: string;
};

/**
 * Программная защита от циклического вызова агентов друг другом.
 * Отслеживает цепочку пройденных провайдеров (например, "antigravity,codex"):
 * разрешает управляемые многошаговые цепочки в пределах maximumDepth, но жёстко
 * блокирует повторный вызов уже участвовавшего провайдера или превышение глубины.
 */
export function validateAndBuildChildRecursionEnvironment(
  input: RecursionValidationInput,
): RecursionChildEnvironment {
  const currentEnvironment = input.currentEnvironment ?? process.env;
  const maximumDepth = input.maximumDepth ?? 2;

  const rawChain = (currentEnvironment[REVIEW_CHAIN_ENVIRONMENT_VARIABLE] ?? "").trim();
  const visitedProviders = rawChain
    .split(",")
    .map((segment) => segment.trim().toLowerCase())
    .filter((segment) => segment.length > 0);

  const parsedDepth = Number.parseInt(
    currentEnvironment[REVIEW_DEPTH_ENVIRONMENT_VARIABLE] ?? "0",
    10,
  );
  const currentDepth = Number.isFinite(parsedDepth) && parsedDepth >= 0 ? parsedDepth : 0;

  // Обратная совместимость со старыми скриптами, выставлявшими только CROSS_REVIEW_ACTIVE=1
  if (
    currentEnvironment[LEGACY_ACTIVE_ENVIRONMENT_VARIABLE] === "1" &&
    visitedProviders.length === 0
  ) {
    throw new Error(
      "Recursion blocked: CROSS_REVIEW_ACTIVE=1 detected without chain context. Nested cross-review calls are prohibited.",
    );
  }

  if (visitedProviders.includes(input.targetProvider)) {
    throw new Error(
      `Recursion cycle blocked: provider '${input.targetProvider}' is already present in active review chain [${visitedProviders.join(" -> ")}].`,
    );
  }

  if (currentDepth >= maximumDepth) {
    throw new Error(
      `Recursion depth limit reached: current depth ${currentDepth} >= maximumDepth ${maximumDepth} (chain: [${visitedProviders.join(" -> ") || "root"}]).`,
    );
  }

  const nextChain = [...visitedProviders, input.targetProvider].join(",");
  const nextDepth = String(currentDepth + 1);

  return {
    [REVIEW_CHAIN_ENVIRONMENT_VARIABLE]: nextChain,
    [REVIEW_DEPTH_ENVIRONMENT_VARIABLE]: nextDepth,
    [LEGACY_ACTIVE_ENVIRONMENT_VARIABLE]: "1",
  };
}
