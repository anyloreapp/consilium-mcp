import os from "node:os";
import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { guardNetworkOperation, guardedProcessSignal, NetworkGuardError } from "../src/security/networkGuard.js";

// Имитируем только системную таблицу маршрутов. Не создаём туннель и не меняем сеть тестовой машины.
vi.mock("node:child_process", async (original) => {
  const implementation = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = vi.fn();
  Object.assign(execFile, {
    [promisify.custom]: async (executable: string, parameters: string[]) => {
      const windows = { routes: [{ device: "work9", destination: "0.0.0.0/0", metric: 1 }], physical: [] };
      if (process.platform === "win32") return { stdout: JSON.stringify(windows) };
      if (executable === "/sbin/ifconfig") return { stdout: "work9: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST>" };
      if (process.platform === "darwin") return { stdout: "default link#1 UGS work9" };
      return { stdout: parameters.includes("-4") ? '[{"dst":"default","dev":"work9"}]' : "[]" };
    },
  });
  return { ...implementation, execFile };
});

it("aborts running provider processes on tunnel loss and refuses a Windows to WSL bridge", async () => {
  vi.useFakeTimers();
  const interfaces = vi.spyOn(os, "networkInterfaces").mockReturnValue({
    work9: [{ internal: false } as os.NetworkInterfaceInfo],
  });
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) => file === "/usr/sbin/ip" || exists(file));
  try {
    await expect(guardNetworkOperation("work9", async () => "connected")).resolves.toBe("connected");
    const operation = guardNetworkOperation("work9", async () => {
      const signal = guardedProcessSignal("codex");
      expect(signal?.aborted).toBe(false);
      expect(() => guardedProcessSignal("wsl.exe")).toThrow(NetworkGuardError);
      interfaces.mockReturnValue({});
      await vi.advanceTimersByTimeAsync(500);
      expect(signal?.aborted).toBe(true);
      expect(() => guardedProcessSignal("claude")).toThrow(NetworkGuardError);
      return "completed";
    });
    await expect(operation).rejects.toThrow(NetworkGuardError);
    expect(guardedProcessSignal("codex")).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});
