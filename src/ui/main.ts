import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import type {
  CouncilReviewResult, PersistedConsiliumState, ProviderStatusReport,
  ReviewerSelection, ReviewMode, SingleReviewResult,
} from "../types.js";
import { formatReviewSummary } from "../reviewSummary.js";
import { shareReviewerPreferences } from "../reviewerPreferences.js";
import { isSelectionBlocked, providerStatusLabel, selectableReviewers } from "../reviewerAvailability.js";
import { translate, setLanguage } from "./translations.js";

interface DashboardPayload {
  error?: string;
  interfaces?: string[];
  providers?: ProviderStatusReport[];
  state?: PersistedConsiliumState;
  result?: SingleReviewResult;
  councilResult?: CouncilReviewResult;
}

const element = <ElementType extends HTMLElement = HTMLElement>(identifier: string) =>
  document.getElementById(identifier) as ElementType;
const select = (identifier: string) => element<HTMLSelectElement>(identifier);
const providerNames = { codex: "OpenAI Codex", claude: "Claude Code", antigravity: "Antigravity" };
const application = window.parent !== window ? new App({ name: "Consilium MCP", version: "0.1.0" }, {}) : null;
let providers: ProviderStatusReport[] = [];
let state: PersistedConsiliumState | undefined;
let supportsReviewerPreferences = false;
let results: SingleReviewResult[] = [];
let selectedResult = 0;
let revision = 0;
let pendingSave = Promise.resolve();
let saveStatus = "scanning";
let networkSaving = false;

function selectedTargets(): ReviewerSelection[] {
  if (!state) return [];
  return selectableReviewers(state.selectionMode === "council" ? state.councilReviewers : [state.activeReviewer], providers);
}

function selectionNotice(): string {
  if (!state || !providers.length) return "";
  const available = providers.filter((report) => !isSelectionBlocked(report)).length;
  if (!available) return "noneAvailable";
  const count = selectedTargets().length;
  if (state.selectionMode === "single") return count ? "" : "needSingle";
  if (available < 2) return "insufficient";
  return count < 2 ? "needCouncil" : "";
}

function status(key: string): void {
  saveStatus = key;
  const indicator = element("save-indicator");
  indicator.textContent = translate(key);
  indicator.classList.toggle("error", ["failed", "saveFailed", "minimum", "vpnBlocked"].includes(key));
  element<HTMLButtonElement>("refresh-button").disabled = !state || networkSaving || ["saving", "scanning", "saveFailed"].includes(key);
  select("vpn-interface").disabled = networkSaving || key === "scanning";
  const notice = selectionNotice();
  element("selection-notice").hidden = !notice;
  element("selection-notice").textContent = translate(notice);
  for (const identifier of ["run-now-button", "attach-pill-button"]) {
    element<HTMLButtonElement>(identifier).disabled = !state || !providers.length || Boolean(notice)
      || networkSaving || ["saving", "saveFailed", "scanning", "failed", "vpnBlocked"].includes(key);
  }
}

function createText(tag: string, text: string, className = ""): HTMLElement {
  const item = document.createElement(tag);
  item.textContent = text;
  item.className = className;
  return item;
}

async function request(action: "state" | "save" | "refresh" | "network", selection?: Record<string, unknown>): Promise<DashboardPayload> {
  if (application) {
    const response = await application.callServerTool({
      name: action === "save" ? "app_save_selection" : "app_get_dashboard_state",
      arguments: selection ?? { checkOnline: action === "refresh" },
    });
    const payload = response.structuredContent as DashboardPayload | undefined;
    if (payload?.error === "vpnBlocked") throw new Error("vpnBlocked");
    if (response.isError || !payload?.state) throw new Error("Missing state");
    return payload;
  }
  const response = await fetch("/api/" + action, {
    method: action === "state" ? "GET" : "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Consilium-Session": document.querySelector<HTMLMetaElement>('meta[name="consilium-session"]')?.content ?? "",
    },
    body: selection ? JSON.stringify(selection) : undefined,
  });
  if (!response.ok) throw new Error(action === "refresh" && response.status === 409 ? "vpnBlocked" : "HTTP request failed");
  const payload = await response.json() as DashboardPayload;
  if (!payload.state) throw new Error("Missing state");
  return payload;
}

function save(): void {
  if (!state) return;
  const currentRevision = ++revision;
  const { selectionMode, activeReviewer, councilReviewers, preferredReviewMode, redactSecrets } = state;
  const selection = structuredClone({
    selectionMode, activeReviewer, councilReviewers, preferredReviewMode, redactSecrets,
    ...(supportsReviewerPreferences ? { reviewerPreferences: state.reviewerPreferences } : {}),
  });
  status("saving");
  // Последовательная отправка защищает файл, а номер версии защищает индикатор от поздних ответов.
  pendingSave = pendingSave.then(async () => {
    if (revision !== currentRevision) return;
    try {
      await request("save", selection);
      if (revision === currentRevision) status("saved");
    } catch {
      if (revision === currentRevision) status("saveFailed");
    }
  });
}

function fillSelection(
  reviewer: ReviewerSelection, modelSelect: HTMLSelectElement, effortSelect: HTMLSelectElement,
  changed: () => void,
): void {
  const report = providers.find((candidate) => candidate.provider === reviewer.provider);
  const models = report?.models ?? [];
  const fallback = report?.configuredDefaultModel || models[0]?.slug;
  const descriptor = models.find((model) => model.slug === (reviewer.model || fallback));
  const name = providerNames[reviewer.provider];
  modelSelect.setAttribute("aria-label", name + " · " + translate("model"));
  effortSelect.setAttribute("aria-label", name + " · " + translate("effort"));
  const options = models.map((model) => new Option(model.displayName, model.slug));
  if (reviewer.model && !models.some((model) => model.slug === reviewer.model)) {
    options.push(new Option(reviewer.model, reviewer.model));
  }
  if (reviewer.provider !== "antigravity") {
    // Пустое значение сохраняет автоматический выбор, а в списке модель показываем один раз.
    const automatic = new Option(reviewer.model ? translate("default")
      : descriptor?.displayName || fallback || translate("default"), "");
    automatic.hidden = !reviewer.model && Boolean(descriptor);
    options.unshift(automatic);
  } else if (!reviewer.model) {
    reviewer.model = fallback ?? "";
  }
  modelSelect.replaceChildren(...options);
  modelSelect.value = reviewer.model;
  modelSelect.title = modelSelect.selectedOptions[0]?.textContent ?? "";
  const efforts = descriptor?.supportedEfforts ?? [];
  effortSelect.replaceChildren(...efforts.map((effort) => new Option(translate(effort), effort)));
  effortSelect.disabled = efforts.length === 0;
  if (!efforts.length) effortSelect.add(new Option(translate("builtIn"), ""));
  effortSelect.value = efforts.includes(reviewer.effort) ? reviewer.effort : descriptor?.defaultEffort || efforts[0] || "";
  modelSelect.onchange = () => {
    reviewer.model = modelSelect.value;
    reviewer.effort = "";
    fillSelection(reviewer, modelSelect, effortSelect, changed);
    reviewer.effort = effortSelect.value;
    changed();
  };
  effortSelect.onchange = () => {
    reviewer.effort = effortSelect.value;
    changed();
  };
}

function updateReviewerCount(): void {
  if (!state) return;
  element("tab-council").title = translate("selected")
    .replace("{selected}", String(selectableReviewers(state.councilReviewers, providers).length))
    .replace("{total}", String(Object.keys(providerNames).length));
}

function renderSelectors(): void {
  if (!state) return;
  const council = state.selectionMode === "council";
  element("reviewers").setAttribute("aria-labelledby", "tab-" + state.selectionMode);
  element("tab-council").setAttribute("aria-pressed", String(council));
  element("tab-single").setAttribute("aria-pressed", String(!council));
  updateReviewerCount();
  select("mode-select").value = state.preferredReviewMode;
  element<HTMLInputElement>("redact-checkbox").checked = state.redactSecrets;
  renderProviders();
}

function synchronizeReviewerFields(): void {
  // Смена радиокнопки не вызывает change у предыдущего участника.
  for (const row of element("provider-rows").querySelectorAll(".provider")) {
    const selected = row.querySelector("input:enabled:checked");
    const [model, effort] = row.querySelectorAll("select");
    if (!model || !effort) continue;
    model.disabled = !selected;
    effort.disabled = !selected || !effort.value;
  }
}

function appendReviewerControls(
  row: HTMLTableRowElement, provider: HTMLTableCellElement, report: ProviderStatusReport,
): void {
  if (!state) return;
  const council = state.selectionMode === "council";
  let reviewer = state.reviewerPreferences.find((item) => item.provider === report.provider);
  if (!reviewer) {
    reviewer = { provider: report.provider, model: "", effort: "" };
    state.reviewerPreferences.push(reviewer);
  }
  const label = document.createElement("label");
  const choice = document.createElement("input");
  choice.type = council ? "checkbox" : "radio";
  choice.name = "reviewer";
  choice.value = report.provider;
  choice.disabled = isSelectionBlocked(report);
  choice.checked = selectedTargets().some((item) => item.provider === report.provider);
  if (choice.disabled) label.title = translate(providerStatusLabel(report));
  choice.setAttribute("aria-describedby", "status-" + report.provider);
  label.append(choice, providerNames[report.provider]);
  const model = document.createElement("select");
  const effort = document.createElement("select");
  fillSelection(reviewer, model, effort, save);
  choice.onchange = () => {
    if (!state || choice.disabled) return;
    if (council && !choice.checked && selectedTargets().length <= 2) {
      choice.checked = true;
      status("minimum");
      return;
    }
    if (choice.checked) {
      if (council) {
        const next = [...selectedTargets(), reviewer];
        if (next.length >= 2) state.councilReviewers = next;
        else state.councilReviewers.push(reviewer);
      } else state.activeReviewer = reviewer;
    } else {
      state.councilReviewers = state.councilReviewers.filter((target) => target.provider !== report.provider);
    }
    synchronizeReviewerFields();
    updateReviewerCount();
    save();
  };
  provider.append(label);
  for (const [field, control] of [["model", model], ["effort", effort]] as const) {
    const fieldLabel = document.createElement("label");
    fieldLabel.append(createText("span", translate(field)), control);
    row.insertCell().append(fieldLabel);
  }
}

function renderProviders(): void {
  const container = element<HTMLTableSectionElement>("provider-rows");
  container.replaceChildren();
  for (const report of providers) {
    const row = document.createElement("tr");
    row.className = "provider";
    const availability = report.availabilityStatus;
    const label = providerStatusLabel(report);
    const name = providerNames[report.provider];
    const heading = document.createElement("th");
    heading.scope = "row";
    row.append(heading);
    const connection = report.executionBridge === "unavailable" ? "—"
      : report.wslDistributionName ? "WSL · " + report.wslDistributionName : translate("native");
    appendReviewerControls(row, heading, report);
    const statusCell = row.insertCell();
    statusCell.id = "status-" + report.provider;
    const tone = availability === "ready" || availability === "error" || availability === "unchecked" ? availability : "warn";
    statusCell.append(createText("span", translate(label), "status " + tone));
    const action = row.insertCell();
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "details-toggle";
    toggle.title = translate("details") + " · " + name;
    toggle.setAttribute("aria-label", toggle.title);
    toggle.setAttribute("aria-expanded", "false");
    action.append(toggle);
    const expansion = document.createElement("tr");
    expansion.id = "details-" + report.provider;
    expansion.hidden = true;
    expansion.className = "provider-details";
    toggle.setAttribute("aria-controls", expansion.id);
    toggle.onclick = () => {
      expansion.hidden = !expansion.hidden;
      toggle.setAttribute("aria-expanded", String(!expansion.hidden));
    };
    const information = expansion.insertCell();
    information.colSpan = row.cells.length;
    if (report.executionBridge !== "unavailable") information.append(createText("p", translate("connection") + " · " + connection));
    if (availability === "unchecked") {
      information.append(createText("p", translate("offlineCatalog")));
    } else if (label === "regionalRestriction") {
      information.append(createText("p", translate("regionalExplanation")));
      if (report.executionBridge !== "unavailable") {
        const details = document.createElement("details");
        details.append(createText("summary", translate("original")), createText("p", report.statusMessage));
        information.append(details);
      }
    } else {
      information.append(createText("p", availability === "ready" && report.versionText
        ? report.versionText : availability === "authentication_required" ? translate("login") : report.statusMessage));
    }
    if (availability !== "ready" && report.installHintCommand) {
      if (label === "regionalRestriction") information.append(createText("span", translate("retryCommand")));
      information.append(createText("code", report.installHintCommand));
    }
    container.append(row, expansion);
  }
  synchronizeReviewerFields();
}

function renderResults(): void {
  const banner = element("result-banner");
  const result = results[selectedResult];
  banner.hidden = !result;
  if (!result) return;
  banner.replaceChildren(createText("strong", translate("result")));
  if (results.length > 1) {
    const tabs = createText("div", "", "result-tabs");
    results.forEach((review, index) => {
      const button = document.createElement("button");
      button.textContent = (review.succeeded ? "✓ " : "× ") + review.resolvedModel;
      button.setAttribute("aria-pressed", String(index === selectedResult));
      button.onclick = () => { selectedResult = index; renderResults(); };
      tabs.append(button);
    });
    banner.append(tabs);
  }
  banner.append(createText("p", formatReviewSummary(result, document.documentElement.lang), "usage"),
    createText("pre", result.responseText || result.errorMessage || translate("failed")));
}

function renderNetwork(interfaces?: string[]): void {
  if (!state) return;
  const required = state.requiredVpnInterface || "";
  element("network-summary").textContent = required ? "VPN · " + required : translate("optionalVpn");
  element("network-local").hidden = !application;
  if (application || !interfaces) return;
  const control = select("vpn-interface");
  const devices = new Set(interfaces);
  if (required) devices.add(required);
  control.replaceChildren(new Option(translate("optionalVpn"), ""),
    ...Array.from(devices, (device) => new Option(device, device)));
  control.value = required;
  element("network-selector").hidden = false;
}

async function changeNetwork(): Promise<void> {
  if (application || !state || networkSaving) return;
  const control = select("vpn-interface");
  networkSaving = true;
  status("saving");
  try {
    await pendingSave;
    const payload = await request("network", { requiredVpnInterface: control.value });
    state.requiredVpnInterface = payload.state!.requiredVpnInterface;
    renderNetwork();
    status("saved");
  } catch {
    control.value = state.requiredVpnInterface;
    status("saveFailed");
  } finally {
    networkSaving = false;
    status(saveStatus);
  }
}

function render(payload?: DashboardPayload): void {
  if (payload?.providers?.length) providers = payload.providers;
  if (payload?.state) {
    supportsReviewerPreferences = Array.isArray(payload.state.reviewerPreferences);
    state = shareReviewerPreferences(payload.state);
  }
  if (payload?.result || payload?.councilResult) {
    results = payload.result ? [payload.result] : payload.councilResult!.results;
    selectedResult = 0;
  }
  renderSelectors();
  renderNetwork(payload?.interfaces);
  renderResults();
  const history = element("history-list");
  history.replaceChildren();
  const entries = state?.recentHistory.slice(0, 5) ?? [];
  element("history-section").hidden = !entries.length;
  for (const entry of entries) {
    const row = createText("div", "", "history");
    const usage = entry.tokenUsage;
    const amount = usage ? (usage.source === "estimated" ? "≈" : "") +
      (usage.inputTokens + usage.outputTokens) + " " + translate("tokens") + " · " : "";
    row.append(createText("span", (entry.succeeded ? "✓ " : "× ") + providerNames[entry.provider] + " · " + entry.resolvedModel),
      createText("small", amount + (entry.durationMilliseconds / 1000).toFixed(1) + " " + translate("seconds")));
    history.append(row);
  }
  status(saveStatus);
}

async function refresh(initial = false): Promise<void> {
  const previous = revision;
  status("scanning");
  try {
    await pendingSave;
    const payload = await request(initial ? "state" : "refresh");
    if (previous !== revision) return;
    if (results.length && state && payload.state) payload.state.recentHistory = state.recentHistory;
    render(payload);
    status("synced");
  } catch (error) {
    if (previous === revision) status(error instanceof Error && error.message === "vpnBlocked" ? "vpnBlocked" : "failed");
  }
}

function buildChatInstruction(): string {
  if (!state) throw new Error("Missing selection");
  const targets = selectedTargets();
  if (!targets.length || selectionNotice()) throw new Error("Missing available reviewers");
  const reviewers = targets.map((target) => ({
    provider: target.provider, model: target.model || undefined, effort: target.effort || undefined,
  }));
  const single = state.selectionMode === "single";
  const parameters = { mode: state.preferredReviewMode, ...(single ? reviewers[0] : { targets: reviewers }) };
  const tool = single ? "run_cross_review" : "run_council_review";
  const instruction = document.documentElement.lang === "ru"
    ? "Запроси ревью текущей работы. Дождись ручного подтверждения, покажи получателей, модели и расход токенов по каждому, затем проверь выводы."
    : "Request a review of the current work. Wait for manual approval, show each recipient, model and token usage, then verify the findings.";
  return instruction + " " + tool + " " + JSON.stringify(parameters);
}

async function bootstrap(): Promise<void> {
  setLanguage();
  document.documentElement.classList.toggle("light", matchMedia("(prefers-color-scheme: light)").matches);
  element("refresh-button").onclick = () => void refresh();
  select("vpn-interface").onchange = () => void changeNetwork();
  for (const mode of ["single", "council"] as const) {
    element("tab-" + mode).onclick = () => {
      if (!state) return;
      state.selectionMode = mode;
      renderSelectors();
      save();
    };
  }
  select("mode-select").onchange = () => {
    if (!state) return;
    state.preferredReviewMode = select("mode-select").value as ReviewMode;
    save();
  };
  element<HTMLInputElement>("redact-checkbox").onchange = () => {
    if (!state) return;
    state.redactSecrets = element<HTMLInputElement>("redact-checkbox").checked;
    save();
  };
  if (!application) {
    element("host-badge").textContent = translate("local");
    await refresh(true);
    return;
  }
  application.ontoolresult = (result) => {
    if (result.structuredContent) {
      render(result.structuredContent as DashboardPayload);
      status("synced");
      if (!providers.length) void refresh(true);
    }
  };
  const updateContext = (context: Partial<NonNullable<ReturnType<App["getHostContext"]>>>) => {
    if (context.theme) {
      applyDocumentTheme(context.theme);
      document.documentElement.classList.toggle("light", context.theme === "light");
    }
    if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
    if (context.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
    if (context.locale) { setLanguage(context.locale); render(); }
  };
  application.onhostcontextchanged = updateContext;
  await application.connect();
  updateContext(application.getHostContext() ?? {});
  element("host-badge").textContent = application.getHostVersion()?.name ?? "MCP App";
  const capabilities = application.getHostCapabilities();
  element("attach-pill-button").hidden = !capabilities?.updateModelContext;
  element("clear-pill-button").hidden = !capabilities?.updateModelContext;
  element("run-now-button").hidden = !capabilities?.message;
  element("attach-pill-button").onclick = async () => {
    try {
      await application.updateModelContext({ content: [{ type: "text", text: buildChatInstruction(),
        _meta: { "com.google.antigravity/ui": { label: "Consilium MCP" } } }] });
      status("attached");
    } catch { status("failed"); }
  };
  element("clear-pill-button").onclick = async () => {
    try { await application.updateModelContext({ content: [] }); status("detached"); }
    catch { status("failed"); }
  };
  element("run-now-button").onclick = async () => {
    try { await application.sendMessage({ role: "user", content: [{ type: "text", text: buildChatInstruction() }] }); }
    catch { status("failed"); }
  };
  if (!state) await refresh(true);
}

void bootstrap().catch(() => status("failed"));
