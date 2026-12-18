import { ConsiliumProviderRegistry } from "../providers/providerRegistry.js";
import { ConsiliumStateStore } from "../server/stateStore.js";

/**
 * Диагностика окружения (`consilium-mcp doctor`): проверяет установленные CLI,
 * мосты Windows<->WSL, статус авторизации, доступные модели и путь к state.json.
 */
export async function runConsiliumDoctor(checkOnline = false): Promise<number> {
  const stateStore = new ConsiliumStateStore();
  const registry = new ConsiliumProviderRegistry(stateStore);
  const state = stateStore.loadState();
  const reports = await registry.listProviderStatuses(checkOnline);

  process.stdout.write("Consilium MCP — Environment & Provider Diagnostics\n");
  process.stdout.write("==================================================\n");
  process.stdout.write(`Platform:   ${process.platform} (${process.arch}), Node ${process.version}\n`);
  process.stdout.write(`State file: ${stateStore.getStateFilePath()}\n`);
  process.stdout.write(`VPN interface required: ${state.requiredVpnInterface || "off"}\n`);
  process.stdout.write(
    `Default:    ${state.selectionMode === "council" ? "Council Mode" : `${state.activeReviewer.provider} / ${state.activeReviewer.model || "(provider default)"} (${state.activeReviewer.effort || "default"})`}\n\n`,
  );

  let readyCount = 0;

  for (const report of reports) {
    if (report.availabilityStatus === "ready") {
      readyCount += 1;
    }

    const icon =
      report.availabilityStatus === "ready"
        ? "[READY]"
        : report.availabilityStatus === "not_installed"
          ? "[MISSING]"
          : "[WARN]";

    process.stdout.write(`${icon} ${report.displayName} (${report.provider})\n`);
    process.stdout.write(`  Status:     ${report.availabilityStatus} — ${report.statusMessage}\n`);
    process.stdout.write(
      `  Executable: ${report.executablePath ?? "not found"} (bridge: ${report.executionBridge}${report.wslDistributionName ? `:${report.wslDistributionName}` : ""})\n`,
    );
    process.stdout.write(
      `  Models:     ${report.models.map((item) => item.slug).join(", ")}\n`,
    );
    if (report.availabilityStatus !== "ready" && report.installHintCommand) {
      process.stdout.write(`  Hint:       ${report.installHintCommand}\n`);
    }
    process.stdout.write("\n");
  }

  if (!checkOnline) {
    process.stdout.write("Local catalogs only. Use doctor --online to check providers.\n");
    return 0;
  }
  process.stdout.write(`Summary: ${readyCount}/${reports.length} review provider(s) ready.\n`);
  return readyCount > 0 ? 0 : 1;
}
