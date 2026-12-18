const labels = {
  refresh: ["Check online", "Проверить онлайн"],
  network: ["Network", "Сеть"],
  vpnInterface: ["VPN interface", "Интерфейс VPN"],
  optionalVpn: ["VPN optional", "VPN не требуется"],
  networkHelp: ["Only manual checks and approved reviews contact providers. Choose your VPN interface to require a full tunnel route. System routes can miss per-app exclusions. Use a kill switch for continuous protection.", "Связь с провайдерами возможна только при ручной проверке и подтверждённом ревью. Если выбрать интерфейс VPN, Consilium проверит маршруты перед запуском. Исключения для отдельных приложений могут остаться незамеченными. Для непрерывной защиты включите Kill Switch в VPN."],
  localNetwork: ["Configure this in the local panel with consilium-mcp ui.", "Настройка доступна в локальной панели consilium-mcp ui."],
  vpnBlocked: ["VPN route not confirmed. Check the tunnel and split tunneling settings.", "Маршрут через VPN не подтверждён. Проверьте подключение и раздельное туннелирование."],
  unchecked: ["Not checked", "Не проверен"],
  offlineCatalog: ["Local catalog. Use Check online to check access.", "Показан локальный список моделей. Для проверки доступа нажмите «Проверить онлайн»."],
  single: ["Single reviewer", "Один эксперт"],
  council: ["Multiple reviewers", "Несколько экспертов"],
  provider: ["Provider", "Провайдер"],
  model: ["Model", "Модель"],
  effort: ["Reasoning effort", "Глубина анализа"],
  workflow: ["Review mode", "Режим ревью"],
  verify: ["Verify conclusions", "Проверка выводов"],
  independent: ["Independent opinion", "Независимое мнение"],
  diff: ["Local Git changes", "Локальные изменения Git"],
  redact: ["Mask secrets and API keys", "Скрывать секреты и ключи API"],
  approval: ["You confirm the recipients and estimated input tokens before each review.", "Перед каждой отправкой вы подтверждаете получателей и видите оценку входных токенов."],
  attach: ["Attach to next message", "К сообщению"],
  clear: ["Detach", "Открепить"],
  run: ["Request review in chat", "Запросить ревью в чате"],
  connection: ["Connection", "Подключение"],
  status: ["Status", "Статус"],
  regionalRestriction: ["Region restricted", "Регион недоступен"],
  regionalExplanation: ["Antigravity reports that this account cannot use the service in the current region.", "По данным Antigravity, сервис недоступен для этого аккаунта в текущем регионе."],
  original: ["Original CLI message", "Исходное сообщение CLI"],
  retryCommand: ["Check again", "Проверить повторно"],
  history: ["Recent project reviews", "Последние ревью проекта"],
  ready: ["Ready", "Готов"],
  network_blocked: ["Unavailable", "Недоступен"],
  authentication_required: ["Sign in", "Нужен вход"],
  not_installed: ["Not installed", "Не установлен"],
  error: ["Error", "Ошибка"],
  details: ["Details", "Подробнее"],
  native: ["Local CLI", "Локальный CLI"],
  local: ["Local panel", "Локальная панель"],
  default: ["Default", "По умолчанию"],
  builtIn: ["Built-in", "Встроено"],
  saving: ["Saving…", "Сохранение…"],
  saved: ["Saved", "Сохранено"],
  synced: ["Synced", "Синхронизировано"],
  saveFailed: ["Save failed. Refresh to retry.", "Ошибка сохранения. Обновите панель."],
  failed: ["Request failed", "Ошибка запроса"],
  scanning: ["Checking…", "Проверка…"],
  minimum: ["Select at least two reviewers", "Выберите минимум двух экспертов"],
  needSingle: ["Choose an available reviewer.", "Выберите доступного эксперта."],
  needCouncil: ["Select at least two available reviewers.", "Выберите минимум двух доступных экспертов."],
  insufficient: ["This mode requires at least two available reviewers.", "Для этого режима нужны хотя бы два доступных эксперта."],
  noneAvailable: ["No reviewers available. Check the details and refresh.", "Нет доступных экспертов. Проверьте подключение и обновите список."],
  attached: ["Attached", "Прикреплено"],
  detached: ["Detached", "Откреплено"],
  result: ["Review result", "Результат ревью"],
  seconds: ["s", "с"],
  low: ["Low", "Низкая"],
  medium: ["Medium", "Средняя"],
  high: ["High", "Высокая"],
  xhigh: ["Extra high", "Повышенная"],
  max: ["Maximum", "Максимум"],
  ultra: ["Ultra", "Ультра"],
  persistent: ["Persistent", "Длительная"],
  tokens: ["tokens", "ток."],
  selected: ["{selected} of {total} selected", "Выбрано {selected} из {total}"],
  login: ["CLI sign-in required", "Войдите в CLI"],
  unavailable: ["Check network or region", "Проверьте сеть или регион"],
};

let russian = false;

export function translate(key: string): string {
  return labels[key as keyof typeof labels]?.[russian ? 1 : 0] ?? key;
}

export function setLanguage(locale?: string): void {
  russian = /^ru(?:$|[-_])/i.test(locale || navigator.language);
  document.documentElement.lang = russian ? "ru" : "en";
  for (const element of document.querySelectorAll<HTMLElement>("[data-label]")) {
    element.textContent = translate(element.dataset.label!);
  }
  document.getElementById("refresh-button")?.setAttribute("aria-label", translate("refresh"));
}
