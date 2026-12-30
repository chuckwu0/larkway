# Larkway Security Model

> Larkway is a **thin bridge** between Feishu (Lark) and local coding-agent CLIs (`claude`, `codex`, `agy`, `pi`). It connects Feishu events to a local runtime — it is **not** a filesystem sandbox, a multi-tenant isolation layer, or an interactive permission proxy.

Read this before adding a Larkway bot to any shared group or running it on a machine with sensitive credentials.

---

## 1. Execution boundary

When a Feishu message triggers a bot, Larkway spawns the configured agent CLI as a child process **under the OS user running the bridge**.

- **Same OS user = same OS permissions.** The subprocess inherits the bridge host user's filesystem access, local network reachability, SSH agent / Git credential helpers, and environment (minus explicitly stripped billing keys — see [§4](#4-subscription-auth-boundary)).
- **Not a filesystem sandbox.** Workspace paths, per-topic session directories (`sessions/<key>/`), and repo pointers are logical organization, not chroot/container boundaries. Multiple topics for the same bot share one working directory (`cwd`) and OS user.
- **Not enforced by prompts or markdown.** `AGENTS.md`, `CLAUDE.md`, L2 memory (`bots/<id>.memory.md`), `permissions-request.md` / `permissions-granted.md`, `owner_open_id` (`sender_is_owner`), `read_only`, and repo pointers are **guidance, audit notes, or resource hints** — not OS-level access controls.
- **Prompt injection is real.** Every triggering message, quoted reply, thread history entry, attachment, or Feishu document the agent reads enters model context as untrusted input. A group member (or malicious content inside a linked doc/repo) can attempt to redirect a write-capable agent.
- **Trigger scope (`chats:` allowlist).** By default, a bot ships with `chats: []` (*open mode*): it responds to `@`-mentions in **any** group it is added to. For any bot with write or shell capability, explicitly restrict `chats: [oc_<chat_id>, ...]` in `~/.larkway/bots/<id>.yaml` so messages from unlisted chats are dropped before reaching the agent.
- **Shared host secrets.** `~/.larkway/.env` (file mode `0600`) is loaded into the bridge process environment and shared across bots on that bridge instance. Any agent subprocess with shell/file access as the host OS user can read files accessible to that OS user. Do not co-locate a low-trust open-group bot and high-value credentials on the same OS user or host.
- **Local control plane.** `larkway ui` binds exclusively to `127.0.0.1` with a per-session bearer token (never `0.0.0.0`), and bridge logs redact `tenant_access_token` and secret patterns. That protects against remote network access to the dashboard, not against an unrestricted local subprocess running as the same OS user.

---

## 2. Recommended isolation tiers & token scoping

Choose the host isolation tier that matches your bot's blast radius (lightest to strongest):

| Tier | Setup | What it isolates | Recommended for |
|---|---|---|---|
| **1. Dedicated OS user** *(lightest)* | Run `larkway` as a dedicated non-privileged OS account (e.g., `larkway`) with its own `$HOME` | Separates agent subprocesses from your personal `$HOME`, SSH keys, browser profiles, and personal CLI logins | Personal / small-team read-only Q&A bots and review-gated internal engineering bots |
| **2. Container** *(Docker / rootless Podman)* | Run the bridge + agent CLIs in a container mounting only intended workspace/repo directories, with dropped Linux capabilities and optional egress filtering | Confines filesystem view and host processes; prevents access to unrelated host paths | Write-capable bots, `pi` bots (no native permission layer), or hosts running multiple unrelated workloads |
| **3. Dedicated VM / disposable host** *(strongest)* | Run Larkway inside an isolated VM with dedicated network segmentation and separate credentials | Full kernel, filesystem, process, and network isolation | Bots exposed to large org groups, untrusted external inputs, or arbitrary build/test execution |

### Token and credential scoping

Treat **trigger scope (`chats:`) + credential scope** as your primary blast-radius boundary:

- **Git / forge tokens (`git_token_env` / `gh` / `glab`):** Issue a dedicated bot account or fine-grained PAT scoped strictly to the target repositories. Use read-only scopes for Q&A bots; for engineering bots, allow branch push + PR/MR creation against protected branches that require human review — never grant force-push to `main` or release/deploy credentials.
- **Separate trust zones:** Do not mix open-group bots and privileged bots in the same `~/.larkway/.env` or OS user. Run separate OS users, containers, or hosts per trust zone.
- **Keep production secrets off the bridge host:** Never leave production database credentials, cloud admin keys, or signing keys in the bridge user's environment or `$HOME`.

---

## 3. Feishu identity & least-privilege boundary

Larkway enforces a strict **app-identity-only** model on the Feishu side (see [principles.md](principles.md)):

- **Bot App identity only (`tenant_access_token`).** Every Feishu API call made by Larkway (WebSocket events, CardKit updates, reactions, `group_lobby` Group Announcements, optional deliverable docs, and task-handle sync) runs strictly under the bot's own Feishu App identity (`tenant_access_token`).
- **Never requests or injects human OAuth (`user_access_token`).** Larkway never runs a user OAuth / device-code flow on behalf of a bot and never injects a human `user_access_token` into agent subprocesses.
- **Identity = audit boundary.** Every message, comment, or document edit performed by an agent is attributed to that bot app in Feishu audit logs — never impersonating a human user (and never gaining access to a human's private chats, mail, or calendar). Capabilities that Feishu structurally reserves for human identities (for example, owning a tasklist or acting as a human approver) are handled through Feishu-native human collaboration in the thread or explicit app-editor roles (see [task-handle.md](task-handle.md)), never by handing user tokens to the bot.
- **Per-bot `lark-cli` config isolation.** By default (`lark_cli_isolated` unset or `true`), Larkway sets `LARKSUITE_CLI_CONFIG_DIR` to a per-bot directory (`~/.larkway/<botId>/lark-cli/`) seeded with only that bot's app profile, so agent subprocesses do not inherit the host operator's personal `~/.lark-cli` login. Explicit `lark_cli_isolated: false` restores legacy shared-config behavior. *Note: this is CLI credential-config isolation, not an OS sandbox — a full-access subprocess running as the same OS user can still read files that OS user can read.*
- **Least-privilege Feishu app scopes.** Enable only the Open Platform permissions each bot actually uses:
  - Baseline messaging & CardKit scopes for standard thread replies.
  - `im:chat.announcement:read` + `im:chat.announcement:write_only` only if using the `group_lobby` Group Announcement board (see [group-lobby.md](group-lobby.md)).
  - `docx:document`, `docx:document.block:convert`, and `drive:drive` only if enabling long-deliverable Feishu doc fallback.

---

## 4. Subscription auth boundary

Larkway reuses each CLI's existing local authentication instead of storing or injecting model API keys:

| Backend | Auth source | Environment variables stripped by Larkway | Notes |
|---|---|---|---|
| **Claude Code** (`claude`) | Local subscription login (`~/.claude/.credentials.json`) | `ANTHROPIC_API_KEY`, plus inherited parent-session vars (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_ENVIRONMENT_KIND`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_HOST_SESSION_ID`, `CLAUDE_CODE_MESSAGING_*`) | Prevents silent fallback to pay-per-token API billing and prevents child runs from inheriting a parent desktop/CLI session channel |
| **Codex** (`codex`) | Local `codex login`, or native file-managed `auth.json` / `config.toml` provider setup | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | Larkway reads only a private in-memory fingerprint of native auth state to drain old processes on account switch; credentials and fingerprints are never logged or injected into argv/env |
| **Antigravity** (`agy`) | Local Google sign-in via `agy` | `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `AGY_ADC_AUTH` | Uses the bridge user's existing `agy` login; verify your Google account's permitted headless CLI terms before enabling |
| **pi** (`pi`) — *explicit exception* | Provider API key in `~/.pi/agent/models.json` or provider env vars | **None** (bridge environment passed through unchanged) | `pi` is the bring-your-own-model backend and has no subscription login; provider keys *are* its auth. Larkway still injects no API keys of its own |

Across all backends, Larkway also sets non-interactive safety defaults (`npm_config_yes=false`, `GIT_TERMINAL_PROMPT=0`, unless explicitly overridden by the operator) so headless subprocesses fail fast instead of hanging on hidden TTY prompts.

---

## 5. Permission-mode translation (honest backend matrix)

The global permission mode is configured in `~/.larkway/config.json` under `permissions.mode`. The default is **`bypassPermissions`** (required for unattended headless execution, because interactive CLI approval prompts have no TTY attached and stall the turn).

Permission mode names follow Claude Code's vocabulary and are translated per backend as follows (matching [CONTRIBUTING.md](../CONTRIBUTING.md) and runner code):

| `permissions.mode` | `claude` | `codex` (`app-server`) | `antigravity` (`agy`) | `pi` |
|---|---|---|---|---|
| `bypassPermissions` *(default)* | `--permission-mode bypassPermissions` (unrestricted tools/shell as host user) | `sandbox: "danger-full-access"`, `approvalPolicy: "never"` (turn `dangerFullAccess`) | `--dangerously-skip-permissions` (automatic tool approval) | **Ignored — full host access** (`pi` has no permission system) |
| `acceptEdits` | `--permission-mode acceptEdits` (auto-accepts file edits; other actions follow Claude rules) | **Same as `bypassPermissions`**: `sandbox: "danger-full-access"`, `approvalPolicy: "never"` (**not** a tighter sandbox) | `--mode accept-edits` | **Ignored — full host access** |
| `ask` | `--permission-mode ask` (prompts on restricted actions) | `sandbox: "read-only"` (`networkAccess: false`), `approvalPolicy: "on-request"` | `--mode plan` | **Ignored — full host access** (`ask` cannot be honoured) |

### Important caveats (no false sandbox claims)

- **`acceptEdits` on Codex is full access.** Do not treat `acceptEdits` as a workspace-confined Codex sandbox; on Codex, anything other than `ask` maps to `danger-full-access` with `approvalPolicy: "never"`.
- **Interactive approval is not yet bridged to Feishu.** Under `ask` (or blocked actions in `acceptEdits`), a full Feishu approval / `requestUserInput` round-trip is not implemented — turns may stall or fail when the runtime waits for approval. Custom Feishu choice/confirmation cards (`choices` / `⏸ 等待确认`) are normal application-level turns, **not** native CLI permission approvals.
- **`pi` runtime specifics:**
  - `pi` has no built-in permission engine; treat every `pi` bot as full host-user access and isolate it at the OS user, container, or VM layer.
  - Larkway always passes `--approve` (project trust) to `pi` so non-interactive runs can discover workspace `.agents/skills/`. This also allows `pi` to load `.pi/extensions` and `.pi/settings.json` in the workspace or its parent directories: an agent that can write its own `cwd` could install extension code that runs on the next turn (no wider than shell access it already has, but worth accounting for).
  - With `warmProcess: true`, `pi` runs in RPC mode (`pi --mode rpc --approve`), where `pi-mcp-adapter` advertises `sampling` and `elicitation` client capabilities to MCP servers (cold print mode does not). Larkway automatically replies with cancel/decline to every extension UI prompt (`select`, `confirm`, `input`). To suppress capability advertisement altogether, set `settings.sampling: false` and `settings.elicitation: false` in pi's MCP config. See [native-runtime.md](native-runtime.md) for RPC details and `PI_OFFLINE=1`.

---

## 6. BYO workspace boundary

When a bot points at an existing local directory (`runtime: agent_workspace` with `workspace: /absolute/path/to/existing-workspace`):

- **Zero bridge provisioning writes & zero overwrite of user-authored config/hooks.** Larkway never creates the workspace directory, never writes or overwrites `AGENTS.md`, `CLAUDE.md`, `.agents/skills/`, `.claude/settings.local.json`, `.mcp.json`, or `runner.pid` inside `cwd`, never runs idle GC inside it, and **never modifies, overwrites, or deletes any user-authored or symlinked `.agents/hooks.json`**.
- **Explicit exception — temporary managed `.agents/hooks.json` for Antigravity live steering.** On the `antigravity` backend, when `.agents/hooks.json` is absent in `cwd`, Larkway temporarily writes a ref-counted, Larkway-marked `.agents/hooks.json` (mode `0600`, invoking `agy-hook-relay` over a token-protected loopback endpoint) while turns are active and removes it cleanly when the last active turn finishes. If a user-authored or symlinked `.agents/hooks.json` already exists — or is edited by the user mid-run — Larkway strictly leaves it untouched and falls back to normal serial queueing.
- **Bridge state stays outside the project.** Per-topic session artifacts (`transcript.md`, `summary.md`, `.larkway/state.json`) are stored under `~/.larkway/agents/<id>/sessions/<session-key>/` and passed via absolute paths.
- **No accidental dashboard overwrite.** The Web UI role editor is disabled for BYO workspaces; owners manage their native `AGENTS.md`, `CLAUDE.md`, skills, and hooks directly.
- **Workspace/backend-pinned session resume.** Persisted sessions record their `workspacePath` and `backend`. Changing either starts a fresh native session rather than resuming across mismatched directories or backends.
- **Distinction between bridge and agent.** "Zero overwrite" constrains the **Larkway bridge** only. Once triggered, the coding agent subprocess still acts on your BYO workspace according to its native runtime permissions and user prompts (see [agent-workspace.md](agent-workspace.md)).

---

## 7. Quick hardening checklist

Before inviting a write-capable bot into a team group:

1. Run Larkway under a dedicated OS user, container, or VM (not your daily-driver personal account).
2. Set an explicit `chats:` allowlist in `~/.larkway/bots/<id>.yaml`.
3. Scope Git/forge tokens (`git_token_env`) to specific repos with protected branches and mandatory human PR/MR review.
4. Keep `lark_cli_isolated` enabled (default) and verify the Feishu app only holds required `tenant_access_token` scopes.
5. Keep production secrets out of `~/.larkway/.env` and the host environment, and never mix low-trust open-group bots with privileged bots on the same host user.
