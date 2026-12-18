# Consilium MCP (`consilium-mcp`)

Universal peer-review and second-opinion **MCP Server & MCP App UI (`SEP-1865`)** connecting **Google Antigravity**, **OpenAI Codex / ChatGPT**, and **Anthropic Claude** — powered directly by your existing subscriptions (`codex`, `claude`, `agy` CLIs) with zero duplicate API billing.

Part of the [anylore.app](https://anylore.app) open-source ecosystem.

---

## Key Capabilities

- **Identical UI across every MCP Apps client:** Ships a self-contained `@modelcontextprotocol/ext-apps` widget (`ui://consilium/panel.html`, `text/html;profile=mcp-app`) that renders natively inside **Antigravity** (inline + side pane + composer pill), **Codex / ChatGPT Desktop**, and **Claude Desktop**, plus a `127.0.0.1` web fallback for terminal TUI sessions.
- **Pick the exact reviewer model & reasoning effort:** Dynamically reads your installed CLIs (`gpt-6.3-astra`, `gpt-6.2-sol`, `opus`, `sonnet`, `gemini-4-neon-xhigh`, `gemini-4-carbon-high`, etc.) and validates effort levels (`low` through `ultra` / `persistent`).
- **Parallel Council Mode:** Fan out any architecture plan, bug hypothesis, or server-captured `git diff` to **2+ models simultaneously** and compare independent verdicts side by side.
- **Server-Side `git_diff` Collection:** In `git_diff` mode, `consilium-mcp` captures and sanitizes `git status` + `git diff` directly on the server before dispatching, so even strictly locked-down reviewers without shell execution (`claude --restricted`, `agy` with `command(*)` denied) review the exact diff cleanly.
- **Transparent Windows ↔ WSL Bridge:** Running Antigravity or Codex Desktop on Windows while Claude Code lives in WSL2? `consilium-mcp` automatically discovers WSL binaries, translates Windows/UNC paths (`D:\...` and `\\wsl.localhost\...`), and forwards anti-recursion guards via `WSLENV`.
- **Engine-Enforced Read-Only & Cycle Protection:**
  - **Codex CLI:** `codex exec --sandbox read-only --ephemeral --ignore-user-config`
  - **Claude Code CLI:** `claude -p --safe-mode --restricted --permission-mode plan --tools Read,Grep,Glob`
  - **Antigravity CLI:** `agy --mode plan --disable-slash-commands --settings` with explicit `permissions.deny: ["write_file(*)", "command(*)", "mcp(*)"]`
  - **Cycle Guard:** `CONSILIUM_REVIEW_CHAIN` blocks `A -> B -> A` ping-pong loops at the process level while allowing intentional multi-hop chains (`Antigravity -> Codex -> Claude`).
  - **Secret Redaction:** Masks API keys, tokens, PEM blocks, and `.env` secrets before sending review briefs or diffs.

---

## Quick Start

```bash
# Diagnose detected CLIs and install into Antigravity, Codex, and Claude
pnpm dlx consilium-mcp doctor
pnpm dlx consilium-mcp init
# (or: npx consilium-mcp init)
```

Build from source (requires Node.js 20+ and `pnpm`):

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
| `consilium-mcp doctor` | Check installed CLIs, auth status, WSL bridges, and available models |
| `consilium-mcp ui [--port 4747]` | Open the same selector UI on `http://127.0.0.1:4747` for terminal CLIs |
| `consilium-mcp uninstall` | Cleanly remove registrations (restorable `.consilium.bak` backups are kept) |

---

## MCP Tools Exposed

- `open_review_panel` — Opens the interactive model/effort selector widget (also pinned in Antigravity's `+` side pane as **Consilium MCP**).
- `run_cross_review` — Runs a single read-only review (`verify_conclusions`, `independent_opinion`, or `git_diff`).
- `run_council_review` — Queries 2–3 models in parallel and returns all verdicts.
- `list_reviewers` / `set_default_reviewer` — Inspect and switch models via plain text or voice in terminal CLIs.

---

## License

MIT © [anylore.app](https://anylore.app)
