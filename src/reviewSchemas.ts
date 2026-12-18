import { z } from "zod";

export const providerIdentifierSchema = z.enum(["codex", "claude", "antigravity"]);
export const reviewModeSchema = z.enum(["verify_conclusions", "independent_opinion", "git_diff"]);
export const modelSchema = z.string().trim().max(160).regex(/^(?!-)[\p{L}\p{N} ._:/()+-]*$/u);
export const effortSchema = z.string().trim().toLowerCase().max(32).regex(/^[a-z]*$/);
export const reviewerSchema = z.object({
  provider: providerIdentifierSchema,
  model: modelSchema.default(""),
  effort: effortSchema.default(""),
});

export const councilSchema = z.array(reviewerSchema).min(2).max(3).refine(
  (reviewers) => new Set(reviewers.map((reviewer) =>
    JSON.stringify([reviewer.provider, reviewer.model.toLowerCase(), reviewer.effort]),
  )).size === reviewers.length,
  "Choose distinct reviewers.",
);

export const selectionSchema = z.object({
  selectionMode: z.enum(["single", "council"]),
  activeReviewer: reviewerSchema,
  councilReviewers: councilSchema,
  reviewerPreferences: z.array(reviewerSchema).max(3).refine(
    (reviewers) => new Set(reviewers.map((reviewer) => reviewer.provider)).size === reviewers.length,
    "Only one preference per provider is allowed.",
  ).optional(),
  preferredReviewMode: reviewModeSchema,
  redactSecrets: z.boolean().optional(),
}).strict();

export type PanelSelection = z.infer<typeof selectionSchema>;
