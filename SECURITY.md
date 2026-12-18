# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `0.1.x` (`main`) | ✅ Supported |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues or pull requests.**

Instead, report vulnerabilities privately through **GitHub Private Vulnerability Reporting**:

- **Submit a private advisory:** [https://github.com/anyloreapp/consilium-mcp/security/advisories/new](https://github.com/anyloreapp/consilium-mcp/security/advisories/new)

Please include:
1. Affected version / commit hash and host operating system (`Windows`, `macOS`, `Linux`, or `WSL2`).
2. Which AI client and reviewer adapter (`codex`, `claude`, `antigravity`, or `webFallback`) is involved.
3. Minimal reproduction steps or proof-of-concept payload.
4. Impact assessment (for example: read-only sandbox escape, recursion guard bypass, command injection, secret redaction bypass, or cross-origin access to the local `127.0.0.1` fallback UI).

We aim to acknowledge new reports within **48 hours** and publish a coordinated fix and GitHub Security Advisory once verified.

## Security Architecture & Invariants

`consilium-mcp` orchestrates external coding-agent CLIs on the developer's workstation. Every change must preserve these four security invariants:

1. **Engine-Enforced Read-Only Execution:** Reviewer adapters must enforce read-only isolation through native CLI flags/policies (`codex exec --sandbox read-only`, `claude --safe-mode --restricted --tools Read,Grep,Glob`, `agy --settings` with explicit `permissions.deny` for `write_file(*)`, `command(*)`, and `mcp(*)`), never relying solely on natural-language prompt instructions.
2. **Process-Level Cycle & Depth Protection:** `CONSILIUM_REVIEW_CHAIN` and `CONSILIUM_REVIEW_DEPTH` (forwarded across Windows ↔ WSL via `WSLENV`) prevent cyclic ping-pong execution between agents.
3. **Working Directory Boundary Checks:** `pathGuard` rejects filesystem roots, OS system directories, and bare user home directories as review workspaces.
4. **Pre-Flight Secret Redaction & Loopback Isolation:** `redactor` masks common API keys, tokens, PEM private keys, and `.env` assignments before dispatching briefs, and the optional `consilium-mcp ui` server binds exclusively to `127.0.0.1`.
