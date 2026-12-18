import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type {
  CouncilReviewResult,
  ModelDescriptor,
  PersistedConsiliumState,
  ProviderIdentifier,
  ProviderStatusReport,
  ReviewerSelection,
  ReviewMode,
  SingleReviewResult,
} from "../types.js";

interface DashboardPayload {
  viewType: "panel" | "single_result" | "council_result";
  providers?: ProviderStatusReport[];
  state?: PersistedConsiliumState;
  result?: SingleReviewResult;
  councilResult?: CouncilReviewResult;
}

const isEmbeddedInMcpHost = window.parent !== window;
let mcpApplication: App | null = null;
let supportsUpdateModelContext = false;
let supportsSendMessage = false;

let currentProviders: ProviderStatusReport[] = [];
let currentState: PersistedConsiliumState | null = null;
let activeCouncilTabIndex = 0;

function getElement<ElementType extends HTMLElement>(identifier: string): ElementType {
  const found = document.getElementById(identifier);
  if (!found) {
    throw new Error(`Missing UI element #${identifier}`);
  }
  return found as ElementType;
}

function setSaveStatus(text: string): void {
  getElement<HTMLSpanElement>("save-indicator").textContent = text;
}

function statusBadgeClass(status: ProviderStatusReport["availabilityStatus"]): string {
  if (status === "ready") return "pill-badge ready";
  if (status === "authentication_required" || status === "network_blocked") return "pill-badge warn";
  return "pill-badge error";
}

function statusBadgeLabel(status: ProviderStatusReport["availabilityStatus"]): string {
  switch (status) {
    case "ready":
      return "● Ready";
    case "authentication_required":
      return "◐ Sign-in Needed";
    case "network_blocked":
      return "◐ Network / Location";
    case "not_installed":
      return "○ Not Installed";
    default:
      return "✕ Error";
  }
}

function findProviderReport(provider: ProviderIdentifier): ProviderStatusReport | undefined {
  return currentProviders.find((item) => item.provider === provider);
}

function findModelDescriptor(
  providerReport: ProviderStatusReport | undefined,
  modelSlug: string,
): ModelDescriptor | undefined {
  if (!providerReport) return undefined;
  return (
    providerReport.models.find((item) => item.slug === modelSlug) ?? providerReport.models[0]
  );
}

function renderSingleSelectors(): void {
  if (!currentState) return;
  const providerSelect = getElement<HTMLSelectElement>("provider-select");
  const modelSelect = getElement<HTMLSelectElement>("model-select");
  const effortSelect = getElement<HTMLSelectElement>("effort-select");
  const healthHint = getElement<HTMLDivElement>("provider-health-hint");

  providerSelect.innerHTML = "";
  for (const report of currentProviders) {
    const option = document.createElement("option");
    option.value = report.provider;
    const prefix = report.availabilityStatus === "ready" ? "●" : "○";
    option.textContent = `${prefix} ${report.displayName}`;
    providerSelect.appendChild(option);
  }

  const selectedProvider = currentState.activeReviewer.provider;
  providerSelect.value = selectedProvider;
  const providerReport = findProviderReport(selectedProvider) ?? currentProviders[0];
  healthHint.textContent = providerReport ? providerReport.statusMessage : "";

  modelSelect.innerHTML = "";
  const defaultOption = document.createElement("option");
  defaultOption.value = "";
  defaultOption.textContent = providerReport?.configuredDefaultModel
    ? `Default (${providerReport.configuredDefaultModel})`
    : "Provider Default";
  modelSelect.appendChild(defaultOption);

  for (const model of providerReport?.models ?? []) {
    const option = document.createElement("option");
    option.value = model.slug;
    option.textContent = `${model.displayName} (${model.slug})`;
    modelSelect.appendChild(option);
  }
  modelSelect.value = currentState.activeReviewer.model;

  const effectiveModelSlug =
    currentState.activeReviewer.model || providerReport?.configuredDefaultModel || "";
  const descriptor = findModelDescriptor(providerReport, effectiveModelSlug);
  const supportedEfforts = descriptor?.supportedEfforts ?? [];

  effortSelect.innerHTML = "";
  if (supportedEfforts.length === 0) {
    const fixedOption = document.createElement("option");
    fixedOption.value = "";
    fixedOption.textContent = "Pre-configured by model";
    effortSelect.appendChild(fixedOption);
    effortSelect.disabled = true;
  } else {
    effortSelect.disabled = false;
    for (const effort of supportedEfforts) {
      const option = document.createElement("option");
      option.value = effort;
      option.textContent = effort.toUpperCase();
      effortSelect.appendChild(option);
    }
    const desiredEffort = supportedEfforts.includes(currentState.activeReviewer.effort)
      ? currentState.activeReviewer.effort
      : descriptor?.defaultEffort || supportedEfforts[0] || "";
    effortSelect.value = desiredEffort;
  }
}

function renderCouncilSelectors(): void {
  if (!currentState) return;
  const container = getElement<HTMLDivElement>("council-selector-panel");
  container.innerHTML = "";

  for (const report of currentProviders) {
    const existingTarget = currentState.councilReviewers.find(
      (item) => item.provider === report.provider,
    );
    const isChecked = Boolean(existingTarget);
    const currentModel = existingTarget?.model ?? report.configuredDefaultModel ?? "";
    const currentEffort = existingTarget?.effort ?? "medium";

    const row = document.createElement("div");
    row.className = "council-row";

    const checkLabel = document.createElement("label");
    checkLabel.className = "council-check";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = isChecked;
    const titleSpan = document.createElement("span");
    titleSpan.textContent = report.displayName.replace("OpenAI ", "").replace("Anthropic ", "").replace("Google ", "");
    checkLabel.append(checkbox, titleSpan);

    const modelSelect = document.createElement("select");
    for (const model of report.models) {
      const option = document.createElement("option");
      option.value = model.slug;
      option.textContent = model.displayName;
      modelSelect.appendChild(option);
    }
    if (currentModel && report.models.some((item) => item.slug === currentModel)) {
      modelSelect.value = currentModel;
    }

    const effortSelect = document.createElement("select");
    const descriptor = findModelDescriptor(report, modelSelect.value);
    const efforts = descriptor?.supportedEfforts ?? [];
    if (efforts.length === 0) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "Built-in";
      effortSelect.appendChild(option);
      effortSelect.disabled = true;
    } else {
      for (const effort of efforts) {
        const option = document.createElement("option");
        option.value = effort;
        option.textContent = effort.toUpperCase();
        effortSelect.appendChild(option);
      }
      effortSelect.value = efforts.includes(currentEffort) ? currentEffort : efforts[0] ?? "medium";
    }

    const syncCouncilChange = (): void => {
      if (!currentState) return;
      const updatedTargets: ReviewerSelection[] = [];
      const allRows = container.querySelectorAll<HTMLDivElement>(".council-row");
      allRows.forEach((rowElement, rowIndex) => {
        const providerReport = currentProviders[rowIndex];
        if (!providerReport) return;
        const rowCheckbox = rowElement.querySelector<HTMLInputElement>('input[type="checkbox"]');
        const selects = rowElement.querySelectorAll<HTMLSelectElement>("select");
        if (rowCheckbox?.checked) {
          updatedTargets.push({
            provider: providerReport.provider,
            model: selects[0]?.value ?? "",
            effort: selects[1]?.value ?? "",
          });
        }
      });
      if (updatedTargets.length === 0) {
        checkbox.checked = true;
        return;
      }
      currentState.councilReviewers = updatedTargets;
      void persistSelectionToServer();
    };

    checkbox.addEventListener("change", syncCouncilChange);
    modelSelect.addEventListener("change", () => {
      syncCouncilChange();
      renderCouncilSelectors();
    });
    effortSelect.addEventListener("change", syncCouncilChange);

    row.append(checkLabel, modelSelect, effortSelect);
    container.appendChild(row);
  }
}

function renderProvidersCards(): void {
  const grid = getElement<HTMLDivElement>("providers-cards");
  grid.innerHTML = "";

  for (const report of currentProviders) {
    const card = document.createElement("div");
    card.className = "provider-card";

    const header = document.createElement("div");
    header.className = "provider-card-header";
    const nameSpan = document.createElement("span");
    nameSpan.textContent = report.displayName;
    const badge = document.createElement("span");
    badge.className = statusBadgeClass(report.availabilityStatus);
    badge.textContent = statusBadgeLabel(report.availabilityStatus);
    header.append(nameSpan, badge);

    const meta = document.createElement("div");
    meta.className = "provider-meta";
    meta.textContent = report.statusMessage;

    card.append(header, meta);

    if (report.availabilityStatus !== "ready" && report.installHintCommand) {
      const codeBlock = document.createElement("div");
      codeBlock.className = "provider-code";
      codeBlock.textContent = report.installHintCommand;
      card.appendChild(codeBlock);
    }

    grid.appendChild(card);
  }
}

function renderHistory(): void {
  const section = getElement<HTMLElement>("history-section");
  const list = getElement<HTMLDivElement>("history-list");
  const entries = currentState?.recentHistory ?? [];
  if (entries.length === 0) {
    section.classList.add("hidden");
    return;
  }

  section.classList.remove("hidden");
  list.innerHTML = "";

  for (const entry of entries.slice(0, 5)) {
    const row = document.createElement("div");
    row.className = "history-item";

    const left = document.createElement("span");
    const icon = entry.succeeded ? "✓" : "✕";
    left.textContent = `${icon} ${entry.provider.toUpperCase()} · ${entry.resolvedModel} (${entry.effort || "default"})`;

    const right = document.createElement("span");
    right.className = "provider-meta";
    right.textContent = `${(entry.durationMilliseconds / 1000).toFixed(1)}s`;

    row.append(left, right);
    list.appendChild(row);
  }
}

function renderResultBanner(payload: DashboardPayload): void {
  const banner = getElement<HTMLElement>("result-banner");
  if (payload.viewType === "single_result" && payload.result) {
    banner.classList.remove("hidden");
    banner.innerHTML = "";

    const header = document.createElement("div");
    header.className = "result-header";

    const title = document.createElement("div");
    title.className = "result-title";
    title.textContent = `${payload.result.provider.toUpperCase()} · ${payload.result.resolvedModel} (${payload.result.effort || "default"})`;

    const badge = document.createElement("span");
    badge.className = payload.result.succeeded ? "pill-badge ready" : "pill-badge error";
    badge.textContent = payload.result.succeeded
      ? `Completed in ${(payload.result.durationMilliseconds / 1000).toFixed(1)}s`
      : "Failed";

    header.append(title, badge);

    const body = document.createElement("div");
    body.className = "result-body";
    body.textContent = payload.result.succeeded
      ? payload.result.responseText
      : payload.result.errorMessage ?? "Review failed.";

    banner.append(header, body);
    return;
  }

  if (payload.viewType === "council_result" && payload.councilResult) {
    const results = payload.councilResult.results;
    banner.classList.remove("hidden");
    banner.innerHTML = "";

    const header = document.createElement("div");
    header.className = "result-header";
    const title = document.createElement("div");
    title.className = "result-title";
    title.textContent = `Parallel Council Verdict (${results.length} models · ${(payload.councilResult.totalDurationMilliseconds / 1000).toFixed(1)}s)`;
    header.appendChild(title);

    const tabs = document.createElement("div");
    tabs.className = "council-tabs";
    results.forEach((single, index) => {
      const tabButton = document.createElement("button");
      tabButton.type = "button";
      tabButton.className =
        index === activeCouncilTabIndex ? "secondary-button" : "ghost-button";
      tabButton.textContent = `${single.succeeded ? "✓" : "✕"} ${single.provider}: ${single.resolvedModel}`;
      tabButton.addEventListener("click", () => {
        activeCouncilTabIndex = index;
        renderResultBanner(payload);
      });
      tabs.appendChild(tabButton);
    });

    const selected = results[activeCouncilTabIndex] ?? results[0];
    const body = document.createElement("div");
    body.className = "result-body";
    body.textContent = selected
      ? selected.succeeded
        ? selected.responseText
        : selected.errorMessage ?? "Failed"
      : "";

    banner.append(header, tabs, body);
    return;
  }
}

function renderAll(payload?: DashboardPayload): void {
  if (payload?.providers) currentProviders = payload.providers;
  if (payload?.state) currentState = payload.state;
  if (!currentState) return;

  const isCouncil = currentState.selectionMode === "council";
  getElement<HTMLButtonElement>("tab-single").classList.toggle("active", !isCouncil);
  getElement<HTMLButtonElement>("tab-council").classList.toggle("active", isCouncil);
  getElement<HTMLDivElement>("single-selector-panel").classList.toggle("hidden", isCouncil);
  getElement<HTMLDivElement>("council-selector-panel").classList.toggle("hidden", !isCouncil);

  getElement<HTMLSelectElement>("mode-select").value = currentState.preferredReviewMode;
  getElement<HTMLInputElement>("redact-checkbox").checked = currentState.redactSecrets;

  renderSingleSelectors();
  renderCouncilSelectors();
  renderProvidersCards();
  renderHistory();
  if (payload) {
    renderResultBanner(payload);
  }
}

function buildCurrentSummaryLabel(): string {
  if (!currentState) return "Consilium MCP";
  if (currentState.selectionMode === "council") {
    const items = currentState.councilReviewers.map(
      (item) => `${item.provider}:${item.model || "default"}`,
    );
    return `Consilium MCP Council (${items.join(" + ")})`;
  }
  const providerReport = findProviderReport(currentState.activeReviewer.provider);
  const modelLabel =
    currentState.activeReviewer.model || providerReport?.configuredDefaultModel || "default";
  const effortSuffix = currentState.activeReviewer.effort
    ? ` · ${currentState.activeReviewer.effort}`
    : "";
  return `Review: ${modelLabel}${effortSuffix}`;
}

async function persistSelectionToServer(): Promise<void> {
  if (!currentState) return;
  setSaveStatus("Saving…");

  const selectionPayload = {
    selectionMode: currentState.selectionMode,
    activeReviewer: currentState.activeReviewer,
    councilReviewers: currentState.councilReviewers,
    preferredReviewMode: currentState.preferredReviewMode,
    redactSecrets: currentState.redactSecrets,
  };

  try {
    if (mcpApplication) {
      const toolResult = await mcpApplication.callServerTool({
        name: "app_save_selection",
        arguments: selectionPayload,
      });
      const structured = toolResult.structuredContent as DashboardPayload | undefined;
      if (structured?.state) {
        currentState = structured.state;
      }
    } else {
      const response = await fetch("/api/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(selectionPayload),
      });
      const json = (await response.json()) as DashboardPayload;
      if (json.state) currentState = json.state;
    }
    setSaveStatus("Saved ✓");
  } catch {
    setSaveStatus("Save failed");
  }
}

async function refreshProviders(): Promise<void> {
  setSaveStatus("Scanning…");
  try {
    if (mcpApplication) {
      const toolResult = await mcpApplication.callServerTool({
        name: "app_get_dashboard_state",
        arguments: { refresh: true },
      });
      renderAll(toolResult.structuredContent as DashboardPayload);
    } else {
      const response = await fetch("/api/refresh", { method: "POST" });
      const json = (await response.json()) as DashboardPayload;
      renderAll(json);
    }
    setSaveStatus("Synced");
  } catch {
    setSaveStatus("Refresh error");
  }
}

function bindUserControls(): void {
  getElement<HTMLButtonElement>("refresh-button").addEventListener("click", () => {
    void refreshProviders();
  });

  for (const buttonId of ["tab-single", "tab-council"]) {
    getElement<HTMLButtonElement>(buttonId).addEventListener("click", (event) => {
      if (!currentState) return;
      const target = event.currentTarget as HTMLButtonElement;
      const nextMode = target.dataset["mode"] === "council" ? "council" : "single";
      currentState.selectionMode = nextMode;
      renderAll();
      void persistSelectionToServer();
    });
  }

  getElement<HTMLSelectElement>("provider-select").addEventListener("change", (event) => {
    if (!currentState) return;
    const provider = (event.currentTarget as HTMLSelectElement).value as ProviderIdentifier;
    const report = findProviderReport(provider);
    currentState.activeReviewer.provider = provider;
    currentState.activeReviewer.model = report?.configuredDefaultModel ?? "";
    const descriptor = findModelDescriptor(report, currentState.activeReviewer.model);
    currentState.activeReviewer.effort =
      descriptor?.defaultEffort || descriptor?.supportedEfforts[0] || "";
    renderSingleSelectors();
    void persistSelectionToServer();
  });

  getElement<HTMLSelectElement>("model-select").addEventListener("change", (event) => {
    if (!currentState) return;
    const selectedModel = (event.currentTarget as HTMLSelectElement).value;
    currentState.activeReviewer.model = selectedModel;
    const report = findProviderReport(currentState.activeReviewer.provider);
    const descriptor = findModelDescriptor(
      report,
      selectedModel || report?.configuredDefaultModel || "",
    );
    currentState.activeReviewer.effort =
      descriptor?.defaultEffort || descriptor?.supportedEfforts[0] || "";
    renderSingleSelectors();
    void persistSelectionToServer();
  });

  getElement<HTMLSelectElement>("effort-select").addEventListener("change", (event) => {
    if (!currentState) return;
    currentState.activeReviewer.effort = (event.currentTarget as HTMLSelectElement).value;
    void persistSelectionToServer();
  });

  getElement<HTMLSelectElement>("mode-select").addEventListener("change", (event) => {
    if (!currentState) return;
    currentState.preferredReviewMode = (event.currentTarget as HTMLSelectElement)
      .value as ReviewMode;
    void persistSelectionToServer();
  });

  getElement<HTMLInputElement>("redact-checkbox").addEventListener("change", (event) => {
    if (!currentState) return;
    currentState.redactSecrets = (event.currentTarget as HTMLInputElement).checked;
    void persistSelectionToServer();
  });

  // Вешает наглядную плашку (pill) выбранного ревьюера прямо на следующее сообщение в поле ввода (Antigravity)
  getElement<HTMLButtonElement>("attach-pill-button").addEventListener("click", async () => {
    if (!mcpApplication || !supportsUpdateModelContext || !currentState) return;
    const pillLabel = buildCurrentSummaryLabel();
    const instruction =
      currentState.selectionMode === "council"
        ? `[Consilium MCP Active Target] After completing your analysis, run MCP tool 'run_council_review' (mode='${currentState.preferredReviewMode}') and verify the council's findings against the codebase.`
        : `[Consilium MCP Active Target] Target reviewer: provider='${currentState.activeReviewer.provider}', model='${currentState.activeReviewer.model || "default"}', effort='${currentState.activeReviewer.effort || "default"}', mode='${currentState.preferredReviewMode}'. Invoke MCP tool 'run_cross_review' with these parameters and critically verify every finding.`;

    await mcpApplication.updateModelContext({
      content: [
        {
          type: "text",
          text: instruction,
          _meta: {
            "com.google.antigravity/ui": {
              label: pillLabel,
            },
          },
        },
      ],
    });
    setSaveStatus(`Pill attached: ${pillLabel}`);
  });

  getElement<HTMLButtonElement>("clear-pill-button").addEventListener("click", async () => {
    if (!mcpApplication || !supportsUpdateModelContext) return;
    await mcpApplication.updateModelContext({ content: [] });
    setSaveStatus("Pill cleared");
  });

  // Прямой запуск кросс-ревью в текущем чате одним кликом
  getElement<HTMLButtonElement>("run-now-button").addEventListener("click", async () => {
    if (!mcpApplication || !supportsSendMessage || !currentState) return;
    const summary = buildCurrentSummaryLabel();
    const promptMessage =
      currentState.selectionMode === "council"
        ? `Run a parallel cross-review using Consilium MCP ('run_council_review', mode='${currentState.preferredReviewMode}') on our current work, then verify and synthesize the findings.`
        : `Run a Consilium MCP cross-review ('run_cross_review') with provider='${currentState.activeReviewer.provider}', model='${currentState.activeReviewer.model || "default"}', effort='${currentState.activeReviewer.effort || "default"}', mode='${currentState.preferredReviewMode}' on our current work, and verify every remark against the codebase. (${summary})`;

    await mcpApplication.sendMessage({
      role: "user",
      content: [{ type: "text", text: promptMessage }],
    });
  });
}

async function bootstrapApplication(): Promise<void> {
  bindUserControls();
  const hostBadge = getElement<HTMLSpanElement>("host-badge");

  if (isEmbeddedInMcpHost) {
    const app = new App({ name: "Consilium MCP", version: "0.1.0" }, {});
    mcpApplication = app;

    // Регистрируем обработчики ДО connect(), чтобы не пропустить стартовый ontoolresult от хоста
    app.ontoolresult = (toolResult) => {
      const structured = toolResult.structuredContent as DashboardPayload | undefined;
      if (structured) {
        renderAll(structured);
      }
    };

    app.onhostcontextchanged = (hostContext) => {
      if (hostContext.theme) applyDocumentTheme(hostContext.theme);
      if (hostContext.styles?.variables) applyHostStyleVariables(hostContext.styles.variables);
      if (hostContext.styles?.css?.fonts) applyHostFonts(hostContext.styles.css.fonts);
    };

    await app.connect();

    const hostContext = app.getHostContext();
    if (hostContext?.theme) applyDocumentTheme(hostContext.theme);
    if (hostContext?.styles?.variables) applyHostStyleVariables(hostContext.styles.variables);
    if (hostContext?.styles?.css?.fonts) applyHostFonts(hostContext.styles.css.fonts);

    const hostVersion = app.getHostVersion();
    hostBadge.textContent = hostVersion?.name ? hostVersion.name : "MCP App";

    const capabilities = app.getHostCapabilities();
    supportsUpdateModelContext = Boolean(capabilities?.updateModelContext);
    supportsSendMessage = Boolean(capabilities?.message);

    getElement<HTMLButtonElement>("attach-pill-button").classList.toggle(
      "hidden",
      !supportsUpdateModelContext,
    );
    getElement<HTMLButtonElement>("clear-pill-button").classList.toggle(
      "hidden",
      !supportsUpdateModelContext,
    );
    getElement<HTMLButtonElement>("run-now-button").classList.toggle(
      "hidden",
      !supportsSendMessage,
    );

    if (!currentState) {
      const initial = await app.callServerTool({
        name: "app_get_dashboard_state",
        arguments: { refresh: false },
      });
      renderAll(initial.structuredContent as DashboardPayload);
    }
  } else {
    hostBadge.textContent = "Local Web Panel";
    const response = await fetch("/api/state");
    const payload = (await response.json()) as DashboardPayload;
    renderAll(payload);
  }
}

void bootstrapApplication();
