# Hythe Direct Doorbell for WS01 WSL Lanes (Exchange 2)

An outbound-only Node.js/TypeScript service that subscribes to Hythe's Message Hub WebSocket (`port 3004`) on behalf of allowlisted WSL lanes and wakes ONLY explicitly enabled, safe lanes using each tool's native queue where available — **never** using tmux typing on permission-bypassing lanes, **never** passing message bodies/previews, and **never** auto-resending unclear deliveries.

> **STATUS:** Build & isolated test artifact only (Draft PR #44). Do **NOT** install or enable the `systemd --user` service, and do **NOT** start or restart any WS01 lane without Tomas's explicit approval. **All lanes (including all 7 current WS01 lanes) are disabled (`enabled: false`) in the default config.**

---

## 1. CLI Delivery Mechanism Findings (Verified Read-Only on WS01 WSL)

| Tool & Version | Native Push / Queue Mechanism | Verification Status & Findings |
| --- | --- | --- |
| **Codex CLI `0.167.0`** (local app-server daemon `0.180.0` running at `~/.codex/app-server-control/app-server-control.sock`) | `codex queue --thread <THREAD> --message <TEXT>` (JSON-RPC `thread/queue/add`, **NEVER pass `--resume`**) | **Adapter implemented (`codex-queue`), tested via mock CLI.** Isolated probe with throwaway `CODEX_HOME` confirmed `thread/queue/add` fails closed (`code -32603: no rollout found`) for missing thread IDs. **Unverified without touching live lanes:** (a) reliable thread-UUID discovery from a running tmux pane (must pin explicit thread UUID/session name); (b) whether `thread/queue/add` without `--resume` silently persists messages for a stopped rollout or rejects when no live consumer is attached. |
| **Claude Code `2.1.357`** | Channels (research preview: `--channels` / `--dangerously-load-development-channels`) | **Neither `--channels` nor `--dangerously-load-development-channels` exists in `claude 2.1.357 --help`.** Existing Claude lanes (`claude-hythe`, `claude-portal`, `claude-ascend`) all run with `--dangerously-skip-permissions` and are left **disabled** (`claude-channel-unavailable`). **Restart proposal impact (proposal only, do NOT restart live lanes):** enabling future Channels or restricted flags would require stopping/restarting with `--resume <session-id>`/`--continue` (interrupting any in-flight tool calls or subagents, losing unsaved TUI draft/scrollback, changing permission mode, and adding new CLI/MCP flags). |
| **AGY `1.6.1`** | None for injecting into an already-running interactive tmux TUI | Inspected `agy --help`, `agy server --help`, `agy acp --help`, `agy conversations --help`: has `acp` (stdio JSON-RPC server), `server` (shared local CLI server), `--hub` (Web UI port 4400), `--remote-control`, and `-p --input-format stream-json`, but **no `queue` subcommand or tmux-TUI push channel**. Left **disabled** (`claude-channel-unavailable`). |
| **Hardened `tmux` typing fallback** | `tmux -L <socket> send-keys -l` + pre-`Enter` re-verify + `Enter` | **TOCTOU Race Verdict (Honest):** Even with approval-prompt detection and immediate pre-`Enter` re-verification of `pane_dead`, `pane_current_command`, `pane_in_mode`, and approval prompts, **the check-to-Enter kernel scheduling race CANNOT be 100% closed at the PTY boundary.** Therefore `tmux-fallback` is **forbidden by config validation on every permission-bypassing lane** and is permitted ONLY for the **dedicated enforced read-and-reply-only trial lane** (`doorbell-trial-claude`), where `--restricted --tools "" --permission-mode dontAsk` removes ALL shell/file/write tools and eliminates interactive approval prompts entirely. |

---

## 2. Dedicated Enforced Read-and-Reply-Only First Trial Lane (`doorbell-trial-claude`)

Because WS01 inspection confirmed that `claude-hythe`, `claude-portal`, `claude-ascend`, `codex-hythe`, `codex-portal`, and `agy-hythe` all run with permission-bypass flags (and only `codex-ascend` has no bypass flag), **NO current lane is safe for a first trial**. All 7 current lanes remain `enabled: false` in `config.example.json`.

The first trial uses a **NEW dedicated lane** (`doorbell-trial-claude`, templates under `trial-lane/`, NOT started on WS01) with **4 independent enforcement layers**:

1. **Claude Code `2.1.357` hard CLI flags** (`trial-lane/launch-trial-lane.example.sh`, every flag verified against local `claude --help`):
   - `--restricted` (strips command/code-running built-in tools, ignores user/project/local settings, refuses `bypassPermissions`)
   - `--tools ""` (removes **ALL** built-in tools: zero `Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep`, `WebFetch`, `Agent`)
   - `--permission-mode dontAsk` (auto-denies any non-allowlisted tool call with **zero interactive approval prompts**; refuses `bypassPermissions`)
   - `--disable-slash-commands`
   - `--strict-mcp-config --mcp-config <trial-mcp-config.json>` (loads **ONLY** the single Hythe MCP bridge)
   - `--settings <trial-settings.json>` + `--allowedTools` + `--disallowedTools`
2. **Locked `trial-lane/settings.json`:** `permissions.defaultMode: "dontAsk"`, explicit `allow` of ONLY 6 Hythe read+reply MCP tools (`get_ai_messages`, `get_message_detail`, `search_entities`, `get_entity_detail`, `get_current_observation`, `send_ai_message`), explicit `deny` of all shell, file, web, subagent, and Hythe write/admin tools.
3. **Isolated `trial-lane/mcp-config.example.json`:** Exposes ONLY `hythe` bound to `HYTHE_AGENT_ID=doorbell-trial-claude` and `HYTHE_EXPECTED_AGENT_ID=doorbell-trial-claude`.
4. **Hythe server-side credential scopes (authoritative backend lock):** Issue the `doorbell-trial-claude` credential ONLY with `agent:self`, `message:read`, `message:send`, `memory:read` (**no** `memory:write`, **no** `state:write`, **no** `admin`, **no** `*`).

---

## 3. Exchange 2 Reliability & Security Controls

1. **Zero preview / body leakage:** Drops `content.preview` on `message.new`; fetches exact `messageId` via `POST /mcp` (`get_message_detail` with `markAsRead: false`) and immediately discards `content`, `summary`, and full `metadata`.
2. **7-Point Pre-Delivery Recheck (fail-closed):** Checked on enqueue AND rechecked immediately before delivery:
   - `tenant` matches configured `tenantId` (verified via `/agent/whoami`, WS `tenantId`, or detail `tenantId`)
   - target lane allowlisted & enabled and `to === lane.agentId`
   - credential-proven allowed sender (`attributionSource === "credential"`, `authoredBy` in allowlist, agrees with `from`)
   - `messageType` is `"task"` or `"query"` (never `"response"` or `"info"`)
   - sent directly (`metadata.original.requestedTo === lane.agentId`, non-null, `!== "*"`, `requestedFrom === authoredBy`)
   - fresh (`now - sentAt <= maxMessageAgeMs`, not future-skewed)
   - still active (not superseded, not archived, cross-checked via `get_ai_messages(..., includeArchived: false, includeSuperseded: false, markAsRead: false)`)
3. **Mandatory `heartbeat.ack` + sleep/clock-jump detection + connect-time reconcile:**
   - Every `{"type":"heartbeat"}` requires `heartbeat.ack` within `heartbeatAckTimeoutMs` (catches Hub forgetting a client without closing the TCP socket).
   - Wall-clock jump `> sleepJumpThresholdMs` forces clean reconnect.
   - On **EVERY** connect: incoming WS events are buffered, ONE catch-up reconcile read (`get_ai_messages` unread, `markAsRead: false`) runs, and buffered events are drained through durable dedupe.
4. **Durable dedupe (`tenant + lane + messageId`) + `unclear` safety:**
   - Writes `in_progress` durably (`tmp` + `fsync` + `rename`, mode `0600`) **before** delivery.
   - Any mid-delivery interruption, timeout, or crash transitions to `unclear` (including `in_progress` -> `unclear` on startup recovery) and is **NEVER resent automatically**.
5. **Ring -> Reply verification:**
   - `"Delivered"` is NOT success. Delivered rings enter `awaiting_reply` and transition to `replied` only when the lane replies on Hythe citing `messageId`, or to `no_reply` after `replyTimeoutMs` **without resending** (persisted across restarts).

---

## 4. Build & Isolated Tests (ALL 20/20 PASS)

```bash
npx tsc -p clients/wsl-direct-doorbell/tsconfig.json
node clients/wsl-direct-doorbell/test/doorbell.test.mjs
```

Runs all 13 original cases (adapted) + 6 new Exchange 2 cases (`approval prompt on screen`, `interruption`, `stale message`, `computer sleep and reconnect`, `crash before the reply`, `pane reused by another program`) + dedicated trial-lane enforcement verification on a throwaway tmux socket (`NEVER devfleet`) with zero leftovers.

---

## 5. Install Steps (User-Level `systemd --user`, No `sudo` — Only After Tomas Approves)

1. Build from clean merged `main` checkout on WS01 WSL:
   ```bash
   cd ~/projects/hythe
   npm ci
   npx tsc -p clients/wsl-direct-doorbell/tsconfig.json
   ```
2. Prepare protected directories (`0700`) and trial lane configs (`0600`):
   ```bash
   install -d -m 0700 ~/.config/hythe ~/.config/hythe/doorbell-trial ~/.local/state/hythe-wsl-direct-doorbell ~/.config/systemd/user
   cp clients/wsl-direct-doorbell/config.example.json ~/.config/hythe/wsl-direct-doorbell.json
   chmod 0600 ~/.config/hythe/wsl-direct-doorbell.json
   cp clients/wsl-direct-doorbell/trial-lane/settings.json ~/.config/hythe/doorbell-trial/settings.json
   cp clients/wsl-direct-doorbell/trial-lane/mcp-config.example.json ~/.config/hythe/doorbell-trial/mcp-config.json
   chmod 0600 ~/.config/hythe/doorbell-trial/settings.json ~/.config/hythe/doorbell-trial/mcp-config.json
   ```
3. Issue a scoped Hythe credential for `doorbell-trial-claude` (`agent:self`, `message:read`, `message:send`, `memory:read` ONLY) during an approved Hythe window, place it at `~/.config/hythe/credentials/doorbell-trial-claude.key` (`0600` in `0700` dir), and verify `~/.neural_api_key` is `0400`/`0600` non-symlink.
4. Enable ONLY `doorbell-trial-claude` (`"enabled": true`) in `~/.config/hythe/wsl-direct-doorbell.json` (leaving all 7 existing lanes `"enabled": false`).
5. Start the dedicated trial tmux session (`doorbell-trial:0.0`) using `trial-lane/launch-trial-lane.example.sh`, install the user unit template (exact absolute paths in `WorkingDirectory` and `ExecStart`), and start with the off-switch **ON** first:
   ```bash
   touch ~/.local/state/hythe-wsl-direct-doorbell/OFF
   cp clients/wsl-direct-doorbell/systemd/hythe-wsl-direct-doorbell.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now hythe-wsl-direct-doorbell.service
   journalctl --user -u hythe-wsl-direct-doorbell -n 30 --no-pager
   # Once ws_registered and connect_reconcile_inbox_read succeed, clear OFF for 1 canary test:
   rm -f ~/.local/state/hythe-wsl-direct-doorbell/OFF
   ```

## 6. Emergency Off Switch & Rollback Steps (No `sudo`)

```bash
# Instant off switch (blocks all deliveries immediately):
touch ~/.local/state/hythe-wsl-direct-doorbell/OFF

# Full rollback (stop, disable, remove unit, config, and trial session):
systemctl --user disable --now hythe-wsl-direct-doorbell.service
rm -f ~/.config/systemd/user/hythe-wsl-direct-doorbell.service
systemctl --user daemon-reload
tmux -L devfleet kill-session -t doorbell-trial 2>/dev/null || true
rm -f ~/.config/hythe/wsl-direct-doorbell.json
rm -rf ~/.config/hythe/doorbell-trial ~/.local/state/hythe-wsl-direct-doorbell
```

## 7. Proposed Approval Sentence for Tomas

> "I approve installing and starting the `hythe-wsl-direct-doorbell` `systemd --user` service on WS01 WSL (no sudo) from merged commit `<COMMIT_SHA>` ONLY for the new dedicated read-and-reply-only trial lane `doorbell-trial-claude` (enforced via Claude Code `--restricted --tools "" --permission-mode dontAsk --strict-mcp-config`, locked `settings.json`, and Hythe credential scopes `agent:self`, `message:read`, `message:send`, `memory:read`), keeping all 7 existing WS01 lanes disabled and untouched."
