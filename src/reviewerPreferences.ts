import type { PersistedConsiliumState, ReviewerSelection } from "./types.js";

type Selection = Pick<PersistedConsiliumState, "selectionMode" | "activeReviewer" | "councilReviewers"> & {
  reviewerPreferences?: ReviewerSelection[];
};

// После JSON у одного провайдера снова разные объекты. При конфликте старых
// настроек приоритет у активного режима, включая явный выбор автоматической модели.
export function shareReviewerPreferences<Settings extends Selection>(settings: Settings) {
  const { activeReviewer, councilReviewers, selectionMode } = settings;
  const preferences = new Map(settings.reviewerPreferences?.map((reviewer) => [reviewer.provider, reviewer]));
  preferences.set(activeReviewer.provider, activeReviewer);
  for (const reviewer of councilReviewers) preferences.set(reviewer.provider, reviewer);
  if (selectionMode === "single") preferences.set(activeReviewer.provider, activeReviewer);
  return {
    ...settings,
    reviewerPreferences: Array.from(preferences.values()),
    activeReviewer: preferences.get(activeReviewer.provider)!,
    councilReviewers: councilReviewers.map((reviewer) => {
      // В старых конфигурациях встречаются несколько явных моделей одного провайдера.
      // Не заменяем их одинаковыми целями при загрузке.
      const multiple = councilReviewers.some((other) => other !== reviewer && other.provider === reviewer.provider);
      return multiple ? reviewer : preferences.get(reviewer.provider)!;
    }),
  };
}
