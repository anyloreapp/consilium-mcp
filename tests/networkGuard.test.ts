import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ConsiliumProviderRegistry } from "../src/providers/providerRegistry.js";
import { ConsiliumStateStore } from "../src/server/stateStore.js";
import { createConsiliumMcpServer } from "../src/server/mcpServer.js";
import { startLocalWebControlPanel } from "../src/server/webFallback.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { guardNetworkOperation, NetworkGuardError, verifyTunnelRoutes } from "../src/security/networkGuard.js";
import type { ReviewerProviderAdapter } from "../src/providers/providerInterface.js";

const temporaryDirectories: string[] = [];

function setup() {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "consilium-network-")));
  temporaryDirectories.push(directory);
  const store = new ConsiliumStateStore(directory);
  const adapter: ReviewerProviderAdapter = {
    provider: "codex",
    displayName: "Local mock",
    resolveSelection: (reviewer) => reviewer,
    detectStatus: vi.fn(async () => { throw new Error("Offline test"); }),
    executeReview: vi.fn(async () => { throw new Error("Must not start"); }),
  };
  const registry = new ConsiliumProviderRegistry(store, [adapter]);
  return { directory, store, registry, adapter };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

it("keeps all model-facing panel, list and selection calls offline, including legacy refresh flags", async () => {
  const { registry, adapter } = setup();
  const server = createConsiliumMcpServer(registry);
  const client = new Client({ name: "test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(left), server.connect(right)]);
  try {
    for (const name of ["open_review_panel", "list_reviewers", "app_get_dashboard_state"]) {
      const result = await client.callTool({ name, arguments: { refresh: true } });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result)).toContain("unchecked");
    }
    await client.callTool({ name: "set_default_reviewer", arguments: { provider: "codex" } });
    expect(adapter.detectStatus).not.toHaveBeenCalled();
    await client.callTool({ name: "app_get_dashboard_state", arguments: { checkOnline: true } });
    expect(adapter.detectStatus).toHaveBeenCalledTimes(1);
    await registry.listProviderStatuses();
    await registry.checkReviewerAccess("codex");
    expect(adapter.detectStatus).toHaveBeenCalledTimes(1);
  } finally { await client.close(); await server.close(); }
});

it("does not call providers for a declined review, or after the VPN disappears during confirmation", async () => {
  const { directory, store, registry, adapter } = setup();
  const request = { mode: "verify_conclusions" as const, workingDirectoryPath: directory, brief: "Example" };
  const onDispatch = vi.fn(async () => {});
  const authorization = { allowedRoots: [directory], language: "en" as const, onDispatch };
  await expect(registry.executeSingleReview(request, {
    ...authorization, confirm: async () => false,
  })).rejects.toThrow("Review cancelled");
  await expect(registry.executeSingleReview(request, {
    ...authorization, confirm: async () => {
      await store.updateState((state) => ({ ...state, requiredVpnInterface: "missing-test-tunnel" }));
      return true;
    },
  })).rejects.toThrow(NetworkGuardError);
  await expect(registry.listProviderStatuses(true)).rejects.toThrow(NetworkGuardError);
  expect((await registry.listProviderStatuses())[0]?.availabilityStatus).toBe("unchecked");
  expect(onDispatch).not.toHaveBeenCalled();
  expect(adapter.executeReview).not.toHaveBeenCalled();
  expect(adapter.detectStatus).not.toHaveBeenCalled();
});

it("keeps VPN optional by default and rejects ambiguous, split and IPv6 bypass routes", async () => {
  const { store } = setup();
  expect(store.loadState().requiredVpnInterface).toBe("");
  await expect(guardNetworkOperation("", async () => "local")).resolves.toBe("local");
  const tunnel = { destination: "0.0.0.0/0", device: "tun0", metric: 5 };
  const ethernet = { destination: "0.0.0.0/0", device: "Ethernet", metric: 30 };
  expect(() => verifyTunnelRoutes("tun0", [ethernet, tunnel, { ...tunnel, destination: "::/0" },
    { ...ethernet, destination: "192.168.10.0/24" }])).not.toThrow();
  for (const conflict of [
    { ...ethernet, metric: 1 }, { ...ethernet, metric: 5 }, { ...ethernet, destination: "203.0.113.0/24" },
    { ...ethernet, destination: "::/0" }, { ...ethernet, destination: "2001:db8::/32" },
  ]) expect(() => verifyTunnelRoutes("tun0", [tunnel, conflict])).toThrow(NetworkGuardError);
  expect(() => verifyTunnelRoutes("tun0", [])).toThrow(NetworkGuardError);
});

it("accepts full routes through an arbitrary interface name and checks both halves of each address family", () => {
  const device = "Рабочая сеть 7";
  const viaTunnel = (destination: string) => ({ destination, device, metric: 50 });
  const viaUplink = (destination: string) => ({ destination, device: "Wi-Fi", metric: 1 });
  const defaults = [viaUplink("0.0.0.0/0"), viaUplink("::/0")];
  const ipv4 = [viaTunnel("0.0.0.0/1"), viaTunnel("128.0.0.0/1")];
  const ipv6 = [viaTunnel("::/1"), viaTunnel("8000::/1")];
  const full = [...defaults, ...ipv4, ...ipv6];
  expect(() => verifyTunnelRoutes(device, full)).not.toThrow();
  expect(() => verifyTunnelRoutes(device, ipv4)).not.toThrow();
  for (const half of [...ipv4, ...ipv6]) {
    expect(() => verifyTunnelRoutes(device, full.filter((route) => route !== half))).toThrow(NetworkGuardError);
    expect(() => verifyTunnelRoutes(device, [...full, { ...half, device: "other" }])).toThrow(NetworkGuardError);
  }
  for (const exception of ["203.0.113.1/32", "2001:db8::1/128"]) {
    expect(() => verifyTunnelRoutes(device, [...full, viaUplink(exception)])).toThrow(NetworkGuardError);
  }
});

it("reads the local web panel offline and only accepts a session-authorized network setting", async () => {
  const { directory, store } = setup();
  vi.stubEnv("CONSILIUM_HOME", directory);
  const { server, url } = await startLocalWebControlPanel(0);
  try {
    const markup = await (await fetch(url)).text();
    const session = markup.match(/name="consilium-session" content="([^"]+)"/)?.[1];
    if (!session) throw new Error("Missing session");
    const headers = { origin: url, "content-type": "application/json", "x-consilium-session": session };
    const state = await (await fetch(url + "/api/state", { headers })).json();
    expect(state.providers.map((report: { availabilityStatus: string }) => report.availabilityStatus))
      .toEqual(["unchecked", "unchecked", "unchecked"]);
    const save = (device: string, token = session) => fetch(url + "/api/network", {
      method: "POST", headers: { ...headers, "x-consilium-session": token },
      body: JSON.stringify({ requiredVpnInterface: device }),
    });
    expect((await save("", "invalid")).status).toBe(403);
    expect((await save("unknown-interface")).status).toBe(400);
    await store.updateState((current) => ({ ...current, requiredVpnInterface: "missing-test-tunnel" }));
    expect((await fetch(url + "/api/refresh", { method: "POST", headers })).status).toBe(409);
    expect((await save("")).status).toBe(200);
    expect(store.loadState().requiredVpnInterface).toBe("");
  } finally { server.close(); }
});
