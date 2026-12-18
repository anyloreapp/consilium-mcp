import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { collectRepositoryGitDiff } from "../src/security/gitDiffCollector.js";
import { validateReviewFiles, validateWorkingDirectoryPath } from "../src/security/pathGuard.js";
import { removeCodexTomlMcpSection, upsertCodexTomlMcpSection } from "../src/cli/installer.js";
import { ConsiliumStateStore } from "../src/server/stateStore.js";
import { startLocalWebControlPanel } from "../src/server/webFallback.js";

it("preserves unrelated TOML tables and multiline strings and rejects broken documents", () => {
  const unrelated = '[other] # keep\nvalue = """\n[mcp_servers.consilium]\n"""\n[[sample]]\nvalue = 1\n';
  const original = '[mcp_servers.consilium] # owned\ncommand = "old"\n' + unrelated;
  const installed = upsertCodexTomlMcpSection(original, "node", "index.js");
  expect(removeCodexTomlMcpSection(installed)).toBe(unrelated);
  expect(upsertCodexTomlMcpSection(installed, "node", "index.js")).toBe(installed);
  expect(() => upsertCodexTomlMcpSection("[unclosed", "node", "index.js")).toThrow();
});

it("limits Git to the requested directory and distinguishes an unborn branch from errors", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "consilium-git-"));
  const git = (...argumentsList: string[]) => execFileSync("git", argumentsList, { cwd: directory });
  try {
    const workingDirectoryPath = path.join(directory, "module");
    fs.mkdirSync(workingDirectoryPath);
    git("init", "-q");
    const inside = path.join(workingDirectoryPath, "inside.txt");
    const outside = path.join(directory, "outside.txt");
    fs.writeFileSync(inside, "included");
    fs.writeFileSync(outside, "unrelated");
    git("add", ".");
    const initial = await collectRepositoryGitDiff({ workingDirectoryPath });
    expect(initial).toContain("+included");
    expect(initial).not.toContain("outside.txt");
    git("-c", "user.name=Demo", "-c", "user.email=demo@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    fs.writeFileSync(inside, "included change");
    fs.writeFileSync(outside, "unrelated change");
    const collected = await collectRepositoryGitDiff({ workingDirectoryPath });
    expect(collected).toContain("+included change");
    expect(collected).not.toContain("unrelated");
    expect(collected).not.toContain("outside.txt");
    await expect(collectRepositoryGitDiff({ workingDirectoryPath, gitBaseBranch: "missing" })).rejects.toThrow("Git diff");
    await expect(collectRepositoryGitDiff({ workingDirectoryPath, abortSignal: AbortSignal.abort() })).rejects.toThrow();
    expect(() => validateReviewFiles(workingDirectoryPath, [outside])).toThrow();
    expect(() => validateWorkingDirectoryPath(directory, [workingDirectoryPath])).toThrow();
    expect(() => validateWorkingDirectoryPath(".")).toThrow();
    if (process.platform !== "win32") {
      const link = path.join(workingDirectoryPath, "link");
      fs.symlinkSync(directory, link);
      expect(() => validateWorkingDirectoryPath(link, [workingDirectoryPath])).toThrow();
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

it("preserves concurrent changes and never returns legacy previews", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "consilium-state-"));
  try {
    const first = new ConsiliumStateStore(directory);
    const second = new ConsiliumStateStore(directory);
    fs.writeFileSync(first.getStateFilePath(), JSON.stringify({
      councilReviewers: [{ provider: "claude", model: "sonnet", effort: "medium" }],
      recentHistory: [{ summaryPreview: "private" }],
    }));
    await Promise.all([
      first.updateState((state) => ({ ...state, preferredReviewMode: "git_diff" })),
      second.updateState((state) => ({ ...state, defaultTimeoutSeconds: 80 })),
    ]);
    const result = first.loadState();
    expect(result.preferredReviewMode).toBe("git_diff");
    expect(result.defaultTimeoutSeconds).toBe(80);
    expect(result.councilReviewers).toHaveLength(2);
    expect(fs.readFileSync(first.getStateFilePath(), "utf8")).not.toContain("private");
    if (process.platform !== "win32") expect(fs.statSync(first.getStateFilePath()).mode & 0o777).toBe(0o600);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

it("requires a local session and validates web settings before saving", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "consilium-web-"));
  vi.stubEnv("CONSILIUM_HOME", directory);
  const { url, server } = await startLocalWebControlPanel(0);
  try {
    const panel = await fetch(url);
    const session = (await panel.text()).match(/name="consilium-session" content="([^"]+)"/)?.[1];
    if (!session) throw new Error("Missing session");
    const headers = { origin: url, "content-type": "application/json", "x-consilium-session": session };
    const save = (extra: Record<string, string>) => fetch(url + "/api/save", {
      method: "POST", body: "{}", headers: { ...headers, ...extra },
    });
    expect((await fetch(url + "/api/state")).status).toBe(403);
    expect((await save({ origin: "https://example.org" })).status).toBe(403);
    expect((await save({ "x-consilium-session": "" })).status).toBe(403);
    expect((await save({ "content-type": "text/plain" })).status).toBe(415);
    expect((await save({})).status).toBe(400);
    expect(fs.existsSync(path.join(directory, "state.json"))).toBe(false);
  } finally {
    server.close();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
