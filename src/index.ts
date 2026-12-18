import { runConsiliumDoctor } from "./cli/doctor.js";
import { runConsiliumInstaller, runConsiliumUninstaller } from "./cli/installer.js";
import { startConsiliumStdioServer } from "./server/mcpServer.js";
import { startLocalWebControlPanel } from "./server/webFallback.js";

function printCliUsage(): void {
  process.stdout.write(
    [
      "Consilium MCP (consilium-mcp) — Universal Cross-Model Peer Review MCP & MCP App",
      "",
      "Usage:",
      "  consilium-mcp serve          Start the MCP stdio server (default when no command is given)",
      "  consilium-mcp init           Auto-configure Antigravity, Codex/ChatGPT, and Claude",
      "  consilium-mcp doctor         Read local catalogs only. Add --online to check provider access",
      "  consilium-mcp ui [--port N]  Launch local web selector panel on 127.0.0.1 for terminal CLIs",
      "  consilium-mcp uninstall      Remove Consilium registrations from detected AI clients",
      "  consilium-mcp --help         Show this help message",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const commandArguments = process.argv.slice(2);
  const subcommand = commandArguments[0] ?? "serve";

  if (subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    printCliUsage();
    return;
  }

  if (subcommand === "--version" || subcommand === "-v") {
    process.stdout.write("0.1.0\n");
    return;
  }

  if (subcommand === "serve") {
    await startConsiliumStdioServer();
    return;
  }

  if (subcommand === "doctor") {
    const exitCode = await runConsiliumDoctor(commandArguments.includes("--online"));
    process.exitCode = exitCode;
    return;
  }

  if (subcommand === "init") {
    const reports = runConsiliumInstaller();
    process.stdout.write("Consilium MCP — Client Integration Summary\n");
    process.stdout.write("==========================================\n");
    for (const report of reports) {
      process.stdout.write(
        `[${report.action.toUpperCase()}] ${report.clientName}\n  Path: ${report.targetLocation}\n  Note: ${report.details}\n\n`,
      );
    }
    return;
  }

  if (subcommand === "uninstall") {
    const reports = runConsiliumUninstaller();
    process.stdout.write("Consilium MCP — Uninstall Summary\n");
    for (const report of reports) {
      process.stdout.write(`[${report.action.toUpperCase()}] ${report.clientName} (${report.targetLocation})\n`);
    }
    if (reports.length === 0) {
      process.stdout.write("No active Consilium MCP registrations found.\n");
    }
    return;
  }

  if (subcommand === "ui") {
    const portFlagIndex = commandArguments.indexOf("--port");
    const portValue =
      portFlagIndex >= 0 && commandArguments[portFlagIndex + 1]
        ? Number.parseInt(commandArguments[portFlagIndex + 1]!, 10)
        : 4747;
    const { url } = await startLocalWebControlPanel(
      Number.isFinite(portValue) ? portValue : 4747,
    );
    process.stdout.write(`Consilium MCP Control Panel listening on ${url}\n`);
    process.stdout.write("Press Ctrl+C to stop.\n");
    return;
  }

  process.stderr.write(`Unknown command '${subcommand}'. Run 'consilium-mcp --help'.\n`);
  process.exitCode = 1;
}

void main();
