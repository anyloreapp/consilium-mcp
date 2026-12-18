import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

# AI Consilium — Universal Cross-Model Peer Review

Use the connected **Consilium MCP** tools instead of ad-hoc shell scripts:

1. **Choose / inspect models visually:** Call \`open_review_panel\` when the user wants to pick or switch the target provider, model, or reasoning effort in the interactive UI widget (or \`list_reviewers\` / \`set_default_reviewer\` in terminal-only sessions).
2. **Single cross-review (\`run_cross_review\`):**
   - **Verify my work (\`mode: "verify_conclusions"\`):** Form your own conclusions/changes first, then pass a structured \`brief\`, \`workingDirectoryPath\` (exact project root, never user home), and any explicit \`provider\`, \`model\`, and \`effort\` requested by the user.
   - **Independent opinion first (\`mode: "independent_opinion"\`):** Ask the target reviewer first, then verify every claim directly against workspace files.
   - **Git diff review (\`mode: "git_diff"\`):** Review uncommitted or branch changes.
3. **Parallel council (\`run_council_review\`):** Query 2+ models simultaneously when the user asks for a panel/consilium verdict.
4. **Verification & iteration rules:**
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

function resolveRuntimeEntryFiles(): {
  sourceEntryJsPath: string;
  sourceUiHtmlPath: string;
} {
  const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
  const candidateEntries = [
    path.resolve(currentDirectory, "index.js"),
    path.resolve(currentDirectory, "..", "dist", "index.js"),
  ];
  const sourceEntryJsPath =
    candidateEntries.find((item) => fs.existsSync(item)) ?? candidateEntries[0]!;

  const candidateUi = [
    path.resolve(path.dirname(sourceEntryJsPath), "ui", "index.html"),
    path.resolve(currentDirectory, "..", "dist", "ui", "index.html"),
  ];
  const sourceUiHtmlPath =
    candidateUi.find((item) => fs.existsSync(item)) ?? candidateUi[0]!;

  return { sourceEntryJsPath, sourceUiHtmlPath };
}

/**
 * Если исходный бандл лежит на сетевом/WSL UNC-пути (\\wsl.localhost\...),
 * копирует автономный runtime в локальный ~/.consilium/runtime/, чтобы клиенты Windows
 * мгновенно стартовали MCP-сервер даже до пробуждения WSL.
 */
function materializeStableRuntimeEntry(): {
  nodeCommandPath: string;
  entryScriptPath: string;
} {
  const { sourceEntryJsPath, sourceUiHtmlPath } = resolveRuntimeEntryFiles();
  const isUncPath =
    sourceEntryJsPath.startsWith("\\\\") || sourceEntryJsPath.startsWith("//");

  if (!isUncPath) {
    return {
      nodeCommandPath: process.execPath,
      entryScriptPath: sourceEntryJsPath,
    };
  }

  const runtimeDirectory = path.join(resolveConsiliumHomeDirectory(), "runtime");
  const runtimeUiDirectory = path.join(runtimeDirectory, "ui");
  fs.mkdirSync(runtimeUiDirectory, { recursive: true });

  const targetEntryPath = path.join(runtimeDirectory, "index.js");
  const targetUiPath = path.join(runtimeUiDirectory, "index.html");

  fs.copyFileSync(sourceEntryJsPath, targetEntryPath);
  if (fs.existsSync(sourceUiHtmlPath)) {
    fs.copyFileSync(sourceUiHtmlPath, targetUiPath);
  }

  return {
    nodeCommandPath: process.execPath,
    entryScriptPath: targetEntryPath,
  };
}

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
  fs.mkdirSync(parentDirectory, { recursive: true });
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

function writeBackupFromSnapshot(filePath: string, previousContent: string | null): void {
  if (previousContent !== null) {
    writeTextFileAtomically(`${filePath}.consilium.bak`, previousContent);
  }
}

function escapeTomlSingleQuoted(rawValue: string): string {
  return `'${rawValue.replace(/'/g, "''")}'`;
}

export function upsertCodexTomlMcpSection(
  existingToml: string,
  nodeCommandPath: string,
  entryScriptPath: string,
): string {
  const cleanedToml = removeCodexTomlMcpSection(existingToml).trimEnd();
  const useSingleQuotes =
    !nodeCommandPath.includes("'") && !entryScriptPath.includes("'");

  const formattedCommand = useSingleQuotes
    ? escapeTomlSingleQuoted(nodeCommandPath)
    : JSON.stringify(nodeCommandPath);
  const formattedEntry = useSingleQuotes
    ? escapeTomlSingleQuoted(entryScriptPath)
    : JSON.stringify(entryScriptPath);

  const sectionBlock = [
    "[mcp_servers.consilium]",
    `command = ${formattedCommand}`,
    `args = [${formattedEntry}, "serve"]`,
  ].join("\n");

  return cleanedToml.length > 0 ? `${cleanedToml}\n\n${sectionBlock}\n` : `${sectionBlock}\n`;
}

export function removeCodexTomlMcpSection(existingToml: string): string {
  const lines = existingToml.split(/\r?\n/);
  const outputLines: string[] = [];
  let skippingConsiliumSection = false;

  for (const line of lines) {
    const sectionHeaderMatch = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (sectionHeaderMatch?.[1]) {
      const sectionName = sectionHeaderMatch[1].trim();
      skippingConsiliumSection =
        sectionName === "mcp_servers.consilium" ||
        sectionName.startsWith("mcp_servers.consilium.");
    }
    if (!skippingConsiliumSection) {
      outputLines.push(line);
    }
  }

  return outputLines.join("\n").replace(/\n{3,}/g, "\n\n");
}

function installIntoAntigravity(
  nodeCommandPath: string,
  entryScriptPath: string,
  removeLegacySkills: boolean,
): ClientInstallationReport {
  const geminiConfigDirectory = path.join(os.homedir(), ".gemini", "config");
  if (!fs.existsSync(geminiConfigDirectory) && !fs.existsSync(path.join(os.homedir(), ".gemini"))) {
    return {
      clientName: "Google Antigravity",
      action: "skipped",
      targetLocation: geminiConfigDirectory,
      details: "~/.gemini directory not present on this OS profile.",
    };
  }

  const pluginRoot = path.join(geminiConfigDirectory, "plugins", "consilium");
  const assetsDirectory = path.join(pluginRoot, "assets");
  const skillDirectory = path.join(pluginRoot, "skills", "consilium-review");
  const existed = fs.existsSync(pluginRoot);

  fs.mkdirSync(assetsDirectory, { recursive: true });
  fs.mkdirSync(skillDirectory, { recursive: true });

  const pluginManifest = {
    name: "consilium",
    displayName: "AI Consilium",
    version: "0.1.0",
    description:
      "Universal read-only peer review & parallel council MCP App across Codex/ChatGPT, Claude, and Antigravity.",
    logo: "assets/logo.svg",
    suggestedPrompts: [
      "Open the AI Consilium panel to choose a cross-review model",
      "Cross-review my conclusions with GPT-6.3-Astra",
      "Run a parallel council review across Codex and Claude",
    ],
  };

  const mcpConfiguration = {
    mcpServers: {
      hub: {
        command: nodeCommandPath,
        args: [entryScriptPath, "serve"],
      },
    },
  };

  fs.writeFileSync(
    path.join(pluginRoot, "plugin.json"),
    JSON.stringify(pluginManifest, null, 2),
    "utf8",
  );
  fs.writeFileSync(
    path.join(pluginRoot, "mcp_config.json"),
    JSON.stringify(mcpConfiguration, null, 2),
    "utf8",
  );
  fs.writeFileSync(path.join(assetsDirectory, "logo.svg"), ANTIGRAVITY_LOGO_SVG, "utf8");
  fs.writeFileSync(path.join(skillDirectory, "SKILL.md"), UNIVERSAL_SKILL_MARKDOWN, "utf8");

  if (removeLegacySkills) {
    const legacySkillDirectory = path.join(geminiConfigDirectory, "skills", "cross-review-codex");
    if (fs.existsSync(legacySkillDirectory)) {
      fs.rmSync(legacySkillDirectory, { recursive: true, force: true });
    }
  }

  return {
    clientName: "Google Antigravity",
    action: existed ? "updated" : "installed",
    targetLocation: pluginRoot,
    details: "Installed plugin bundle (MCP server 'consilium_hub' + MCP App side-pane + skill).",
  };
}

function installIntoCodex(
  nodeCommandPath: string,
  entryScriptPath: string,
  removeLegacySkills: boolean,
): ClientInstallationReport {
  const codexHome = (process.env["CODEX_HOME"] ?? "").trim() || path.join(os.homedir(), ".codex");
  if (!fs.existsSync(codexHome)) {
    return {
      clientName: "OpenAI Codex / ChatGPT",
      action: "skipped",
      targetLocation: codexHome,
      details: "~/.codex directory not present on this OS profile.",
    };
  }

  const configTomlPath = path.join(codexHome, "config.toml");
  const existingSnapshot = readTextFileIfPresent(configTomlPath);
  const existingToml = existingSnapshot ?? "";
  const hadConsilium = existingToml.includes("[mcp_servers.consilium]");

  writeBackupFromSnapshot(configTomlPath, existingSnapshot);
  const updatedToml = upsertCodexTomlMcpSection(existingToml, nodeCommandPath, entryScriptPath);
  writeTextFileAtomically(configTomlPath, updatedToml);

  const skillDirectory = path.join(codexHome, "skills", "consilium-review");
  fs.mkdirSync(skillDirectory, { recursive: true });
  fs.writeFileSync(path.join(skillDirectory, "SKILL.md"), UNIVERSAL_SKILL_MARKDOWN, "utf8");

  if (removeLegacySkills) {
    const legacySkillDirectory = path.join(codexHome, "skills", "cross-review-antigravity");
    if (fs.existsSync(legacySkillDirectory)) {
      fs.rmSync(legacySkillDirectory, { recursive: true, force: true });
    }
  }

  return {
    clientName: "OpenAI Codex / ChatGPT",
    action: hadConsilium ? "updated" : "installed",
    targetLocation: configTomlPath,
    details: "Registered [mcp_servers.consilium] + global skill 'consilium-review'.",
  };
}

function upsertJsonMcpConfigFile(
  jsonFilePath: string,
  nodeCommandPath: string,
  entryScriptPath: string,
): "installed" | "updated" {
  let rootObject: Record<string, unknown> = {};
  const existingJsonSnapshot = readTextFileIfPresent(jsonFilePath);
  if (existingJsonSnapshot !== null) {
    writeBackupFromSnapshot(jsonFilePath, existingJsonSnapshot);
    try {
      rootObject = JSON.parse(existingJsonSnapshot) as Record<string, unknown>;
    } catch {
      rootObject = {};
    }
  }

  const mcpServers =
    typeof rootObject["mcpServers"] === "object" && rootObject["mcpServers"] !== null
      ? (rootObject["mcpServers"] as Record<string, unknown>)
      : {};
  const existed = Boolean(mcpServers["consilium"]);

  mcpServers["consilium"] = {
    command: nodeCommandPath,
    args: [entryScriptPath, "serve"],
  };
  rootObject["mcpServers"] = mcpServers;

  writeTextFileAtomically(jsonFilePath, JSON.stringify(rootObject, null, 2));
  return existed ? "updated" : "installed";
}

function installIntoClaude(
  nodeCommandPath: string,
  entryScriptPath: string,
): ClientInstallationReport[] {
  const reports: ClientInstallationReport[] = [];
  const claudeDotDirectory = path.join(os.homedir(), ".claude");
  const claudeCodeJsonPath = path.join(os.homedir(), ".claude.json");

  if (fs.existsSync(claudeDotDirectory) || fs.existsSync(claudeCodeJsonPath)) {
    const action = upsertJsonMcpConfigFile(claudeCodeJsonPath, nodeCommandPath, entryScriptPath);
    const skillDirectory = path.join(claudeDotDirectory, "skills", "consilium-review");
    fs.mkdirSync(skillDirectory, { recursive: true });
    fs.writeFileSync(path.join(skillDirectory, "SKILL.md"), UNIVERSAL_SKILL_MARKDOWN, "utf8");

    reports.push({
      clientName: "Anthropic Claude Code",
      action,
      targetLocation: claudeCodeJsonPath,
      details: "Registered mcpServers.consilium + skill ~/.claude/skills/consilium-review.",
    });
  } else {
    reports.push({
      clientName: "Anthropic Claude Code",
      action: "skipped",
      targetLocation: claudeDotDirectory,
      details: "~/.claude not present on this OS profile.",
    });
  }

  const claudeDesktopConfigPath =
    process.platform === "win32"
      ? path.join(process.env["APPDATA"] ?? "", "Claude", "claude_desktop_config.json")
      : process.platform === "darwin"
        ? path.join(
            os.homedir(),
            "Library",
            "Application Support",
            "Claude",
            "claude_desktop_config.json",
          )
        : path.join(os.homedir(), ".config", "Claude", "claude_desktop_config.json");

  if (fs.existsSync(path.dirname(claudeDesktopConfigPath))) {
    const action = upsertJsonMcpConfigFile(
      claudeDesktopConfigPath,
      nodeCommandPath,
      entryScriptPath,
    );
    reports.push({
      clientName: "Anthropic Claude Desktop",
      action,
      targetLocation: claudeDesktopConfigPath,
      details: "Registered mcpServers.consilium for Claude Desktop MCP Apps.",
    });
  }

  return reports;
}

export function runConsiliumInstaller(options?: {
  removeLegacySkills?: boolean;
}): ClientInstallationReport[] {
  const removeLegacySkills = options?.removeLegacySkills ?? true;
  const { nodeCommandPath, entryScriptPath } = materializeStableRuntimeEntry();

  const reports: ClientInstallationReport[] = [
    installIntoAntigravity(nodeCommandPath, entryScriptPath, removeLegacySkills),
    installIntoCodex(nodeCommandPath, entryScriptPath, removeLegacySkills),
    ...installIntoClaude(nodeCommandPath, entryScriptPath),
  ];

  return reports;
}

export function runConsiliumUninstaller(): ClientInstallationReport[] {
  const reports: ClientInstallationReport[] = [];

  const antigravityPlugin = path.join(os.homedir(), ".gemini", "config", "plugins", "consilium");
  if (fs.existsSync(antigravityPlugin)) {
    fs.rmSync(antigravityPlugin, { recursive: true, force: true });
    reports.push({
      clientName: "Google Antigravity",
      action: "removed",
      targetLocation: antigravityPlugin,
      details: "Removed plugin directory.",
    });
  }

  const codexHome = (process.env["CODEX_HOME"] ?? "").trim() || path.join(os.homedir(), ".codex");
  const codexToml = path.join(codexHome, "config.toml");
  const currentCodexToml = readTextFileIfPresent(codexToml);
  if (currentCodexToml !== null && currentCodexToml.includes("[mcp_servers.consilium]")) {
    writeBackupFromSnapshot(codexToml, currentCodexToml);
    writeTextFileAtomically(codexToml, removeCodexTomlMcpSection(currentCodexToml));
    reports.push({
      clientName: "OpenAI Codex / ChatGPT",
      action: "removed",
      targetLocation: codexToml,
      details: "Removed [mcp_servers.consilium] section.",
    });
  }
  const codexSkill = path.join(codexHome, "skills", "consilium-review");
  fs.rmSync(codexSkill, { recursive: true, force: true });

  const claudeJson = path.join(os.homedir(), ".claude.json");
  const currentClaudeJson = readTextFileIfPresent(claudeJson);
  if (currentClaudeJson !== null) {
    try {
      const parsed = JSON.parse(currentClaudeJson) as Record<string, unknown>;
      const servers = parsed["mcpServers"] as Record<string, unknown> | undefined;
      if (servers && servers["consilium"]) {
        writeBackupFromSnapshot(claudeJson, currentClaudeJson);
        delete servers["consilium"];
        writeTextFileAtomically(claudeJson, JSON.stringify(parsed, null, 2));
        reports.push({
          clientName: "Anthropic Claude Code",
          action: "removed",
          targetLocation: claudeJson,
          details: "Removed mcpServers.consilium entry.",
        });
      }
    } catch {
      // Игнорируем битый JSON
    }
  }
  const claudeSkill = path.join(os.homedir(), ".claude", "skills", "consilium-review");
  fs.rmSync(claudeSkill, { recursive: true, force: true });

  return reports;
}
