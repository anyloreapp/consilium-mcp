# Consilium MCP (`consilium-mcp`)

MCP server and interactive panel for peer review through the installed Codex, Claude Code and Antigravity CLIs. Each CLI uses its own credentials, quota and billing rules.

Part of the [anylore.app](https://anylore.app) open-source ecosystem.

---

## Key Capabilities

- **Manual approval for every review.** The server presents one [MCP form](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation) per request, including every council member, model, effort, directory, masking status and estimated input size. The checkbox starts unchecked. Declining, cancelling, timing out or using a host without form elicitation blocks dispatch. Only use a trusted client that presents the form to a person. Do not configure automatic approval hooks.
- **Usage in chat.** Each result includes the selected recipient and model, and the CLI's input and output token counts when available. Estimates use UTF-8 bytes divided by three for the visible prompt and response. They exclude additional file reads, hidden prompts, reasoning and tool calls. Failed runs without counters have unknown usage. These figures are not invoices.
- **Model selection.** Codex uses local configuration and cached models. Claude and Antigravity have built-in catalogs. An explicit online check can update the Antigravity list. A provider may resolve an alias internally.
- **Panel.** The embedded MCP App uses the host locale. Browser language is the fallback, with Russian and English translations. Optional host capabilities control chat actions. A local web panel manages preferences only. It cannot approve or launch a review.
- **Scope.** The server uses MCP filesystem roots when advertised. Otherwise set `CONSILIUM_ALLOWED_ROOTS` to absolute project directories separated by the platform path delimiter, or start the server in the intended project. The server rejects the home directory and filesystem roots. Only review trusted worktrees. CLI read-only modes limit changes but do not prevent every read.
- **Git.** Local mode compares tracked files against HEAD inside the review directory. An explicit base compares committed changes from the merge base to HEAD. Untracked names can appear in status. Failed or oversized comparisons stop the review.
- **Privacy.** Settings live under `CONSILIUM_HOME` (default `~/.consilium`). History is stored per project, without prompts, responses or absolute paths. Old previews are ignored and dropped on the next settings save. Masking is best effort. Never submit sensitive workspaces solely on the strength of a pattern filter.
- **Council.** Select two or three distinct reviewers. A single shared snapshot is approved before dispatch. Retry and follow-up requests require fresh confirmation. The server limits concurrent review processes to three per registry.

---

## Quick Start

```bash
# Read local catalogs and install into Antigravity, Codex, and Claude
pnpm dlx consilium-mcp doctor
pnpm dlx consilium-mcp init
# (or: npx consilium-mcp init)
```

Build and test with Node.js 24 and pnpm 12.29.0. The packaged server supports Node.js 20.19+, 22.13+ and 24+ as specified in package.json.

```bash
pnpm install
pnpm run build
node ./dist/index.js doctor
node ./dist/index.js init
```

---

## CLI Commands

| Command | Purpose |
| :--- | :--- |
| `consilium-mcp serve` | Start the MCP stdio server (default) |
| `consilium-mcp init` | Auto-register `consilium` MCP server & skill in Antigravity, Codex, and Claude |
| `consilium-mcp doctor` | Show local catalogs and saved restrictions without starting provider CLIs |
| `consilium-mcp doctor --online` | Manually check installed CLIs, sign-in, WSL bridges and models. May contact providers. |
| `consilium-mcp ui [--port 4747]` | Open the same selector UI on `http://127.0.0.1:4747` for terminal CLIs |
| `consilium-mcp uninstall` | Remove registrations and unchanged managed files. Keep backups, modified files and runtime data |

---

The installer validates client documents before applying changes. It keeps the initial `.consilium.bak` and uses unique names for subsequent backups. Restart the client after updating the runtime. Older plugin files without ownership records are preserved.

## Network preferences

Opening the panel, changing reviewers, and listing models use local data. **Check online** and `doctor --online` explicitly run diagnostics, which may contact all three services. Reviews have their own mandatory approval. Sign-in and region restrictions persist until a successful manual check.

VPN is optional by default. To require a tunnel, run `consilium-mcp ui`, open the local address it prints, expand **Network** and select the VPN interface. Choose **VPN optional** to remove the requirement. The setting is shared by processes using the same `CONSILIUM_HOME`. Model-facing tools cannot change it.

Choose the interface your VPN uses. The list shows active network interfaces, which may include ordinary network adapters. Consilium reads system routes through Windows PowerShell, Linux `ip`, or macOS `ifconfig` and `netstat`. It does not read VPN client settings or query an external IP service.

Before diagnostics and after review approval, the selected interface must carry the preferred IPv4 default route or both halves of the address space (`0.0.0.0/1` and `128.0.0.0/1`). Two matching `/1` routes can also cover an IPv6 default route. A competing public route outside the tunnel blocks the launch. The Windows-to-WSL bridge is unavailable in this mode. Complex routing policies and some full tunnels can also be rejected.

Consilium periodically checks routes and requests termination of running CLI processes if the route changes or the interface disappears. A route check cannot establish whether the interface encrypts traffic. Application-specific split tunneling, DNS, proxies and background services may bypass the system routes. Use an operating-system firewall or a VPN kill switch for continuous enforcement, including between checks.

## MCP Tools Exposed

- `open_review_panel` — Opens the interactive model/effort selector widget (also pinned in Antigravity's `+` side pane as **Consilium MCP**).
- `run_cross_review` — Runs a single read-only review (`verify_conclusions`, `independent_opinion`, or `git_diff`).
- `run_council_review` — Queries 2–3 models in parallel and returns all verdicts.
- `list_reviewers` / `set_default_reviewer` — Inspect and switch models via plain text or voice in terminal CLIs.

---

## License

MIT © [anylore.app](https://anylore.app)
