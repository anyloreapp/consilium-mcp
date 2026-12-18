import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export class NetworkGuardError extends Error {
  constructor() {
    super("VPN route not confirmed. Check the selected interface and split tunneling. Provider access blocked.");
  }
}

interface Route {
  destination: string;
  device: string;
  metric: number;
}

const execute = promisify(execFile);
const protectedOperation = new AsyncLocalStorage<{ device: string; signal: AbortSignal }>();

export function availableNetworkInterfaces(): string[] {
  return Object.entries(os.networkInterfaces())
    .filter(([, addresses]) => addresses?.some((address) => !address.internal))
    .map(([device]) => device);
}

// Допускаем локальные сети, но отклоняем более специфичные публичные маршруты
// вне выбранного туннеля. Для одного префикса сравниваем суммарные метрики.
function localDestination(destination: string): boolean {
  const [address = "", prefix] = destination.split("/");
  const length = Number(prefix ?? (address.includes(":") ? 128 : 32));
  if (address.includes(":")) {
    return (address === "::1" && length === 128) || (/^f[cd]/i.test(address) && length >= 7)
      || (/^fe[89ab]/i.test(address) && length >= 10) || (/^ff/i.test(address) && length >= 8);
  }
  return (/^(10|127)\./.test(address) && length >= 8)
    || (/^172\.(1[6-9]|2\d|3[01])\./.test(address) && length >= 12)
    || (/^(192\.168|169\.254)\./.test(address) && length >= 16)
    || (/^(22[4-9]|23\d)\./.test(address) && length >= 4) || destination === "255.255.255.255/32";
}

export function verifyTunnelRoutes(device: string, routes: Route[]): void {
  const preferred = new Map<string, Route>();
  for (const route of routes) {
    if (!route.device || !Number.isFinite(route.metric) || !route.destination) throw new NetworkGuardError();
    const previous = preferred.get(route.destination);
    if (!previous || route.metric < previous.metric ||
        (route.metric === previous.metric && route.device !== device)) {
      preferred.set(route.destination, route);
    }
  }
  // Два маршрута /1 перекрывают /0 независимо от его метрики. Обе половины
  // должны вести в выбранный интерфейс. Более узкие исключения проверяем ниже.
  const usesTunnel = (destination: string) => preferred.get(destination)?.device === device;
  const coversIpv4 = usesTunnel("0.0.0.0/1") && usesTunnel("128.0.0.0/1");
  const coversIpv6 = usesTunnel("::/1") && usesTunnel("8000::/1");
  if (!coversIpv4 && !usesTunnel("0.0.0.0/0")) throw new NetworkGuardError();
  for (const route of preferred.values()) {
    if (coversIpv4 && route.destination === "0.0.0.0/0") continue;
    if (coversIpv6 && route.destination === "::/0") continue;
    if (route.device !== device && !localDestination(route.destination)) throw new NetworkGuardError();
  }
}

async function systemOutput(executable: string, parameters: string[]): Promise<string> {
  const { stdout } = await execute(executable, parameters, {
    timeout: 8000, windowsHide: true, cwd: os.tmpdir(), maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
  });
  return stdout;
}

async function windowsRoutes(device: string): Promise<Route[]> {
  // Имя интерфейса не подставляется в командную строку PowerShell.
  const executable = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  const script = [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
    "$physical=@(Get-NetAdapter -Physical | Select-Object -ExpandProperty Name)",
    "$routes=@(Get-NetRoute -PolicyStore ActiveStore | Where-Object State -eq Alive | ForEach-Object {",
    "  @{destination=$_.DestinationPrefix;device=$_.InterfaceAlias;metric=([int]$_.RouteMetric+[int]$_.InterfaceMetric)}",
    "})",
    "@{routes=$routes;physical=$physical} | ConvertTo-Json -Depth 4 -Compress",
  ].join("\n");
  const output = await systemOutput(executable, ["-NoProfile", "-NonInteractive", "-Command", script]);
  const result = JSON.parse(output.trim()) as { routes: Route[]; physical: string[] };
  if (result.physical.includes(device)) throw new NetworkGuardError();
  return result.routes;
}

async function linuxRoutes(device: string): Promise<Route[]> {
  if (fs.existsSync(path.join("/sys/class/net", device, "device"))) throw new NetworkGuardError();
  const executable = ["/usr/sbin/ip", "/sbin/ip", "/usr/bin/ip", "/bin/ip"].find((file) => fs.existsSync(file));
  if (!executable) throw new NetworkGuardError();
  const routes: Route[] = [];
  for (const family of ["-4", "-6"]) {
    const output = await systemOutput(executable, ["-j", family, "route", "show", "table", "all"]);
    for (const route of JSON.parse(output)) {
      if (route.table === "local" || ["blackhole", "unreachable", "prohibit"].includes(route.type)) continue;
      if (route.table && route.table !== "main") throw new NetworkGuardError();
      routes.push({
        destination: route.dst === "default" ? (family === "-4" ? "0.0.0.0/0" : "::/0") : route.dst,
        device: route.dev, metric: route.metric ?? 0,
      });
    }
  }
  return routes;
}

async function macRoutes(device: string): Promise<Route[]> {
  const interfaces = await systemOutput("/sbin/ifconfig", ["-a"]);
  const description = interfaces.split("\n").find((line) => line.startsWith(device + ": "));
  if (!description || !/\bPOINTOPOINT\b/.test(description)) throw new NetworkGuardError();
  const routes: Route[] = [];
  for (const family of ["inet", "inet6"]) {
    const output = await systemOutput("/usr/sbin/netstat", ["-rn", "-f", family]);
    for (const line of output.split("\n")) {
      const [destination, , flags, network] = line.trim().split(/\s+/);
      if (!destination || !flags?.includes("U") || !network || network === "lo0") continue;
      if (destination === "default") {
        routes.push({ destination: family === "inet" ? "0.0.0.0/0" : "::/0", device: network, metric: 0 });
      } else {
        const address = destination.replace(/%[^/]+/, "");
        const [host = "", prefix] = address.split("/");
        const parts = host.split(".");
        const normalized = isIP(host) ? address : parts.concat(Array(4 - parts.length).fill("0")).join(".")
          + "/" + (prefix ?? parts.length * 8);
        routes.push({ destination: normalized, device: network, metric: 0 });
      }
    }
  }
  return routes;
}

async function checkRoutes(device: string): Promise<void> {
  try {
    if (!availableNetworkInterfaces().includes(device)) throw new NetworkGuardError();
    const routes = process.platform === "win32" ? await windowsRoutes(device)
      : process.platform === "linux" ? await linuxRoutes(device)
      : process.platform === "darwin" ? await macRoutes(device) : [];
    verifyTunnelRoutes(device, routes);
  } catch {
    throw new NetworkGuardError();
  }
}

export function guardedProcessSignal(executable: string, signal?: AbortSignal): AbortSignal | undefined {
  const guard = protectedOperation.getStore();
  if (!guard) return signal;
  // У WSL отдельная таблица маршрутов. Не переносим на неё доверие к Windows.
  if (/^wsl(?:\.exe)?$/i.test(path.basename(executable)) || !availableNetworkInterfaces().includes(guard.device)) {
    throw new NetworkGuardError();
  }
  guard.signal.throwIfAborted();
  return signal ? AbortSignal.any([signal, guard.signal]) : guard.signal;
}

export async function guardNetworkOperation<Result>(
  device: string, operation: () => Promise<Result>,
): Promise<Result> {
  if (!device) return operation();
  await checkRoutes(device);
  const controller = new AbortController();
  let checking = false;
  let lastCheck = Date.now();
  const monitor = setInterval(async () => {
    try {
      if (!availableNetworkInterfaces().includes(device)) throw new NetworkGuardError();
      if (checking || Date.now() - lastCheck < 3000) return;
      checking = true;
      try { await checkRoutes(device); }
      finally { checking = false; lastCheck = Date.now(); }
    } catch { controller.abort(new NetworkGuardError()); }
  }, 500);
  try {
    const result = await protectedOperation.run({ device, signal: controller.signal }, operation);
    controller.signal.throwIfAborted();
    return result;
  } finally { clearInterval(monitor); }
}
