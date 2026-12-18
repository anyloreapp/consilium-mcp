import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";

const bundle = path.resolve("dist/index.js");

it.skipIf(!fs.existsSync(bundle))("installs a standalone runtime and removes only managed files", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "consilium-package-"));
  const home = fs.realpathSync.native(directory);
  const codex = path.join(home, ".codex");
  const runtime = path.join(home, ".consilium", "runtime", "index.js");
  const desktop = path.join(home, process.platform === "win32" ? "AppData"
    : process.platform === "darwin" ? "Library/Application Support" : ".config", "Claude", "claude_desktop_config.json");
  const claude = path.join(home, ".claude.json");
  const environment = {
    HOME: home, USERPROFILE: home, CODEX_HOME: codex, CONSILIUM_HOME: path.join(home, ".consilium"),
    APPDATA: path.join(home, "AppData"), SystemRoot: process.env.SystemRoot ?? "", PATH: path.dirname(process.execPath),
  };
  const run = (command: string) => spawnSync(process.execPath, [bundle, command], {
    cwd: home, env: environment, encoding: "utf8", windowsHide: true,
  });
  const configuration = path.join(codex, "config.toml");
  const original = "[other] # keep\nvalue = 1\n[[sample]]\nvalue = 2\n";
  try {
    fs.mkdirSync(codex);
    fs.mkdirSync(path.dirname(desktop), { recursive: true });
    fs.writeFileSync(configuration, original);
    fs.writeFileSync(desktop, '{"mcpServers":{"other":{"command":"node"}}}');
    fs.writeFileSync(claude, '{"malformed":}');
    expect(run("init").status).not.toBe(0);
    expect(fs.readFileSync(configuration, "utf8")).toBe(original);
    expect(fs.readFileSync(claude, "utf8")).toBe('{"malformed":}');
    fs.writeFileSync(claude, '{"preserved":true}');
    for (const command of ["init", "init"]) {
      const result = run(command);
      expect(result.status, result.stderr).toBe(0);
    }
    const client = new Client({ name: "test", version: "1" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [runtime, "serve"], env: environment, cwd: home,
      }));
      expect((await client.listTools()).tools).toHaveLength(7);
      const panel = await client.readResource({ uri: "ui://consilium/panel.html" });
      const panelContent = panel.contents[0];
      const markup = panelContent && "text" in panelContent ? panelContent.text : "";
      expect(markup.match(/<table\b/g)).toHaveLength(1);
      expect(markup).toContain('id="reviewers"');
      expect(markup).toContain('id="tab-single"');
      expect(markup).toContain('id="tab-council"');
      const blocked = await client.callTool({
        name: "run_cross_review", arguments: { brief: "test", workingDirectoryPath: codex },
      });
      expect(blocked.isError).toBe(true);
      expect(JSON.stringify(blocked.content)).toContain("elicitation");
    } finally { await client.close(); }
    const skill = path.join(codex, "skills", "consilium-review", "SKILL.md");
    fs.writeFileSync(skill, "user edits");
    expect(run("uninstall").status).toBe(0);
    expect(fs.readFileSync(configuration + ".consilium.bak", "utf8")).toBe(original);
    expect(fs.readFileSync(configuration, "utf8")).toBe(original);
    expect(fs.readFileSync(skill, "utf8")).toBe("user edits");
    expect(JSON.parse(fs.readFileSync(claude, "utf8")).preserved).toBe(true);
    expect(Object.keys(JSON.parse(fs.readFileSync(desktop, "utf8")).mcpServers)).toEqual(["other"]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}, 30_000);
