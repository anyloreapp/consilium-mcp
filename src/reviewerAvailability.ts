import type { ProviderStatusReport, ReviewerSelection } from "./types.js";

export function providerStatusLabel(report: ProviderStatusReport) {
  if (report.provider === "antigravity" && report.availabilityStatus === "network_blocked" &&
      /not (?:currently )?available in your (?:location|region|country)/i.test(report.statusMessage)) {
    return "regionalRestriction";
  }
  return report.availabilityStatus;
}

export function isSelectionBlocked(report: ProviderStatusReport): boolean {
  const label = providerStatusLabel(report);
  return label === "authentication_required" || label === "regionalRestriction";
}

// Сохранённый состав не меняем из-за временной потери доступа к провайдеру.
export function selectableReviewers(reviewers: ReviewerSelection[], reports: ProviderStatusReport[]) {
  return reviewers.filter((reviewer) => reports.some((report) =>
    report.provider === reviewer.provider && !isSelectionBlocked(report)));
}
