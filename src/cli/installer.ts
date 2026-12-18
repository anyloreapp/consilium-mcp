import { parseTOML } from "toml-eslint-parser";
import { z } from "zod";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveConsiliumRuntimePaths } from "../runtimePaths.js";
import { resolveConsiliumHomeDirectory } from "../server/stateStore.js";

export interface ClientInstallationReport {
  clientName: string;
  action: "installed" | "updated" | "skipped" | "removed";
  targetLocation: string;
  details: string;
}

const UNIVERSAL_SKILL_MARKDOWN = `---
name: consilium-review
description: >-
  Use when the user asks to cross-check, double-check, verify, run a council/panel
  review, choose a reviewer model, or get a second opinion from ChatGPT/Codex,
  Claude, or Antigravity (or have another model analyze first and verify locally).
---

# Consilium MCP — Universal Cross-Model Peer Review

Use the connected **Consilium MCP** tools instead of ad-hoc shell scripts:

1. **Choose / inspect models visually:** Call \`open_review_panel\` when the user wants to pick or switch the target provider, model, or reasoning effort in the interactive UI widget (or \`list_reviewers\` / \`set_default_reviewer\` in terminal-only sessions).
2. **Single cross-review (\`run_cross_review\`):**
   - **Verify my work (\`mode: "verify_conclusions"\`):** Form your own conclusions/changes first, then pass a structured \`brief\`, \`workingDirectoryPath\` (exact project root, never user home), and any explicit \`provider\`, \`model\`, and \`effort\` requested by the user.
   - **Independent opinion first (\`mode: "independent_opinion"\`):** Ask the target reviewer first, then verify every claim directly against workspace files.
   - **Git diff review (\`mode: "git_diff"\`):** Review uncommitted or branch changes.
3. **Parallel council (\`run_council_review\`):** Query 2+ models simultaneously when the user asks for a panel/consilium verdict.
4. **Manual approval and reporting:** Never approve on behalf of the user or retry a declined review. Show each recipient, model, effort and token count in chat. Label estimates and unavailable totals.
5. **Verification & iteration rules:**
   - Critically verify every external remark against actual project files — never blindly accept or dismiss feedback.
   - Maximum **2 follow-up rounds (3 total rounds)**.
   - Report which provider, exact model, and effort level ran, agreements, verified issues fixed, and evidence-backed disagreements.
`;

const ANTIGRAVITY_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <rect x="14" y="14" width="100" height="100" rx="24" fill="#182032" stroke="#5B8CFF" stroke-width="6"/>
  <circle cx="46" cy="52" r="11" fill="#5B8CFF"/>
  <circle cx="82" cy="52" r="11" fill="#3CCF91"/>
  <circle cx="64" cy="82" r="11" fill="#F5B942"/>
  <path d="M46 52 L82 52 L64 82 Z" fill="none" stroke="#EEF0F6" stroke-width="4" stroke-linejoin="round"/>
</svg>
`;

function readTextFileIfPresent(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (readError) {
    if ((readError as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw readError;
  }
}

function writeTextFileAtomically(filePath: string, content: string): void {
  const parentDirectory = path.dirname(filePath);
  fs.mkdirSync(parentDirectory, { recursive: true, mode: 0o700 });
  const temporaryFilePath = path.join(
    parentDirectory,
    `.consilium.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  fs.writeFileSync(temporaryFilePath, content, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  fs.renameSync(temporaryFilePath, filePath);
}

export function removeCodexTomlMcpSection(existingToml: string): string {
  let result = existingToml;
  // Диапазоны синтаксического дерева сохраняют посторонние таблицы, комментарии и многострочные строки.
  const nodes = parseTOML(existingToml).body[0].body;
  for (const node of [...nodes].reverse()) {
    if (node.type !== "TOMLTable" || node.resolvedKey[0] !== "mcp_servers" ||
        node.resolvedKey[1] !== "consilium") continue;
    const [start, end] = node.range;
    result = result.slice(0, start) + result.slice(end).replace(/^\r?\n/, "");
  }
  parseTOML(result);
  return result;
}

export function upsertCodexTomlMcpSection(
  existingToml: string, nodeCommandPath: string, entryScriptPath: string,
): string {
  const cleaned = removeCodexTomlMcpSection(existingToml);
  const newline = existingToml.includes("\r\n") ? "\r\n" : "\n";
  const prefix = cleaned && !cleaned.endsWith("\n") ? cleaned + newline : cleaned;
  const updated = prefix + [
    "[mcp_servers.consilium]",
    `command = ${JSON.stringify(nodeCommandPath)}`,
    `args = [${JSON.stringify(entryScriptPath)}, "serve"]`, "",
  ].join(newline);
  parseTOML(updated);
  return updated;
}

const jsonObject = z.record(z.string(), z.unknown());
function updateClaudeDocument(content: string | null, entryScriptPath: string | null): string | null {
  const document = jsonObject.parse(content === null ? {} : JSON.parse(content));
  const servers = document.mcpServers === undefined ? {} : jsonObject.parse(document.mcpServers);
  if (!entryScriptPath) {
    if (!Object.hasOwn(servers, "consilium")) return content;
    delete servers.consilium;
  } else {
    servers.consilium = { command: process.execPath, args: [entryScriptPath, "serve"] };
  }
  return JSON.stringify({ ...document, mcpServers: servers }, null, 2);
}

interface FileChange {
  location: string;
  previous: string | null;
  next: string | null;
  backup: boolean;
}

function applyChanges(changes: FileChange[]): void {
  const written: FileChange[] = [];
  try {
    for (const change of changes) {
      const { location, previous, next } = change;
      if (readTextFileIfPresent(location) !== previous) throw new Error(`File changed during installation: ${location}`);
      if (change.backup && previous !== null) {
        const original = location + ".consilium.bak";
        const backup = fs.existsSync(original) ? original + "." + crypto.randomUUID() : original;
        fs.writeFileSync(backup, previous, { mode: 0o600, flag: "wx" });
      }
      if (next === null) fs.unlinkSync(location);
      else writeTextFileAtomically(location, next);
      written.push(change);
    }
  } catch (error) {
    for (const change of written.reverse()) {
      if (readTextFileIfPresent(change.location) !== change.next) continue;
      if (change.previous === null) fs.unlinkSync(change.location);
      else writeTextFileAtomically(change.location, change.previous);
    }
    throw error;
  }
}

function synchronizeClients(install: boolean): ClientInstallationReport[] {
  const home = os.homedir();
  const codex = path.resolve(process.env.CODEX_HOME?.trim() || path.join(home, ".codex"));
  const gemini = path.join(home, ".gemini");
  const claude = path.join(home, ".claude");
  const desktop = process.platform === "win32" ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude")
    : process.platform === "darwin" ? path.join(home, "Library", "Application Support", "Claude")
      : path.join(home, ".config", "Claude");
  const directory = resolveConsiliumHomeDirectory();
  const entry = path.join(directory, "runtime", "index.js");
  const manifestPath = path.join(directory, "managed-files.json");
  const hashes = z.record(z.string(), z.string()).parse(JSON.parse(readTextFileIfPresent(manifestPath) ?? "{}"));
  const digest = (content: string) => crypto.createHash("sha256").update(content).digest("hex");
  const changes: FileChange[] = [];
  const reports: ClientInstallationReport[] = [];

  function plan(location: string, transform: (previous: string | null) => string | null, backup = false): boolean {
    const previous = readTextFileIfPresent(location);
    const next = transform(previous);
    if (previous === next) return false;
    changes.push({ location, previous, next, backup });
    return true;
  }

  function managed(location: string, content: string): void {
    plan(location, (previous) => {
      if (previous !== null && hashes[location] !== digest(previous)) {
        reports.push({ clientName: "Consilium MCP", action: "skipped", targetLocation: location,
          details: "Preserved an untracked or locally modified file." });
        return previous;
      }
      if (install) hashes[location] = digest(content);
      else delete hashes[location];
      return install ? content : null;
    });
  }

  function registration(clientName: string, targetLocation: string, toml = false): void {
    const existed = fs.existsSync(targetLocation);
    const changed = plan(targetLocation, (previous) => {
      if (!toml) return updateClaudeDocument(previous, install ? entry : null);
      if (install) return upsertCodexTomlMcpSection(previous ?? "", process.execPath, entry);
      return previous && removeCodexTomlMcpSection(previous);
    }, true);
    reports.push({
      clientName, targetLocation, action: !changed ? "skipped" : !install ? "removed" : existed ? "updated" : "installed",
      details: changed ? "Synchronized Consilium MCP registration." : "No registration changes.",
    });
  }

  const skill = (base: string) => managed(path.join(base, "skills", "consilium-review", "SKILL.md"), UNIVERSAL_SKILL_MARKDOWN);
  if (fs.existsSync(codex)) {
    registration("OpenAI Codex", path.join(codex, "config.toml"), true);
    skill(codex);
  }
  const claudeDocument = path.join(home, ".claude.json");
  if (fs.existsSync(claude) || fs.existsSync(claudeDocument)) {
    registration("Claude Code", claudeDocument);
    skill(claude);
  }
  if (fs.existsSync(desktop)) registration("Claude Desktop", path.join(desktop, "claude_desktop_config.json"));
  if (fs.existsSync(gemini)) {
    const plugin = path.join(gemini, "config", "plugins", "consilium");
    const previousCount = changes.length;
    managed(path.join(plugin, "plugin.json"), JSON.stringify({
      name: "consilium", displayName: "Consilium MCP", version: "0.1.0", logo: "assets/logo.svg",
      description: "Cross-model peer review with manual approval.",
      suggestedPrompts: ["Open the Consilium MCP panel", "Request a parallel council review"],
    }, null, 2));
    managed(path.join(plugin, "mcp_config.json"), JSON.stringify({
      mcpServers: { consilium: { command: process.execPath, args: [entry, "serve"] } },
    }, null, 2));
    managed(path.join(plugin, "assets", "logo.svg"), ANTIGRAVITY_LOGO_SVG);
    skill(plugin);
    reports.push({ clientName: "Google Antigravity", targetLocation: plugin,
      action: changes.length === previousCount ? "skipped" : install ? "installed" : "removed",
      details: "Processed managed plugin files only." });
  }
  if (install && reports.length) {
    const source = resolveConsiliumRuntimePaths(import.meta.url);
    const server = fs.readFileSync(source.entryScriptFilePath, "utf8");
    const panel = fs.readFileSync(source.bundledUiHtmlFilePath, "utf8");
    plan(entry, () => server, true);
    plan(path.join(directory, "runtime", "ui", "index.html"), () => panel, true);
  }
  if (changes.length) plan(manifestPath, () => JSON.stringify(hashes, null, 2));
  applyChanges(changes);
  return reports;
}

export function runConsiliumInstaller(): ClientInstallationReport[] {
  return synchronizeClients(true);
}

export function runConsiliumUninstaller(): ClientInstallationReport[] {
  return synchronizeClients(false);
}
