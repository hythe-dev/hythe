# Hythe Direct Doorbell for WS01 WSL Lanes (Rev 3)

An outbound-only Node.js/TypeScript service that subscribes to Hythe's Message Hub WebSocket (`port 3004`) on behalf of allowlisted WSL lanes and delivers fixed `[HYTHE RING]` wake notifications ONLY over native push/queue mechanisms — **with tmux typing delivery completely removed**, **never** passing message bodies/previews, **never** auto-resending `unclear` deliveries, and **all 8 lanes disabled (`enabled: false`) by default**.

> **STATUS:** Build & isolated test artifact only (Draft PR #44). Do **NOT** install or enable the `systemd --user` service, and do **NOT** start or restart any WS01 lane without Tomas's explicit approval.

---

## 1. CLI Delivery Mechanism Findings (Verified Read-Only on WS01 WSL)

| Tool & Version | Native Push / Queue Mechanism | Verification Status & Honest Limits |
| --- | --- | --- |
| **Claude Code `2.1.357`** (`/home/tomcat65/.local/share/claude/versions/2.1.357`) | **MCP Channels** (`--channels` and `--dangerously-load-development-channels`, `notifications/claude/channel`) | **Both `--channels` and `--dangerously-load-development-channels` ARE present in the installed `2.1.357` binary** (confirmed via read-only literal check; Anthropic documents that both flags are hidden from `--help` during the research preview). Native push is **available in principle without a CLI upgrade**, but **unverified at runtime for Tomas's account/org/session policy** (no Claude session was started). **Adapter + MCP channel server implemented (`claude-channel`, `src/claude-channel-server.ts`) and tested with a mock MCP stdio host.** Existing permission-bypassing Claude lanes (`claude-hythe`, `claude-portal`, `claude-ascend`) remain `unavailable` and `enabled: false`. |
| **Codex CLI `0.167.0`** (local app-server daemon `0.180.0` at `~/.codex/app-server-control/app-server-control.sock`) | `codex queue --thread <THREAD> --message <TEXT>` (JSON-RPC `thread/queue/add`, **NEVER passes `--resume`**) | **Adapter implemented (`codex-queue`), tested via mock CLI.** Isolated probe with throwaway `CODEX_HOME` confirmed `thread/queue/add` fails closed (`code -32603: no rollout found`) for missing thread IDs. **Unverified without touching live lanes:** (a) reliable thread-UUID discovery/mapping from a running session; (b) whether `thread/queue/add` without `--resume` silently persists messages for a stopped rollout or rejects when no live consumer is attached. All Codex lanes remain `enabled: false`. |
| **AGY `1.6.1`** | None verified for pushing into an interactive session | No verified push queue mechanism; `agy-hythe` remains `unavailable` and `enabled: false`. |
| **tmux typing (`send-keys` + `Enter`)** | **REMOVED ENTIRELY (F1)** | **Structurally removed from the codebase (`src/pane.ts` is strictly read-only `display-message`/`capture-pane`; `validateConfig` rejects `tmux-fallback`).** Why: the check-to-`Enter` kernel scheduling race cannot be closed at the PTY boundary, and an aborted delivery leaves typed text in the terminal buffer where a later human `Enter` can submit it. No blind `Ctrl-U` cancellation is attempted either (that would introduce another uncontrolled PTY write). |

---

## 2. Claude Code MCP Channel Delivery Path (`doorbell-trial-claude`)

### What Starting `doorbell-trial-claude` With `--dangerously-load-development-channels` Means
- During Anthropic's Channels research preview, custom local channel servers (not on Anthropic's built-in allowlist) require `--dangerously-load-development-channels server:hythe-doorbell-channel`.
- That flag bypasses **only** the preview custom-channel allowlist; it does **NOT** bypass Claude's tool permissions, `--restricted`, `--tools ""`, `--permission-mode dontAsk`, or organization policy.
- Because the channel server is launched inside the session, it is part of the trusted boundary: our implementation (`src/claude-channel-server.ts`) declares **ONLY** `capabilities.experimental["claude/channel"] = {}`, declares **NO** `claude/channel/permission` capability (**zero permission relay**), exposes **zero MCP tools** (`tools/list` returns `[]`), validates the fixed `[HYTHE RING]` line regex (rejecting any arbitrary text/body/preview), and validates the local trial bundle before opening its socket.
- **Restart impact on existing Claude lanes (proposal only — do NOT touch/restart live lanes):** existing lanes (`claude-hythe`, `claude-portal`, `claude-ascend`) all run with `--dangerously-skip-permissions`. Adopting Channels on any existing lane later would require stopping and restarting with `--resume`/`--continue` (interrupting in-flight tool calls/subagents, losing unsaved TUI draft/scrollback, removing permission bypass flags, and adding channel/MCP flags). Keep all existing lanes disabled and untouched.

### Trusted Recipient Binding & Honest Scope Accounting (F2)
- **Wired into config validation AND runtime preflight/delivery:** Any enabled `claude-channel` lane MUST set `permissionBypassing: false`, `enforcedReadAndReplyOnly: true`, and `claudeChannel.{socketPath, bindingTokenFile, trialBundle}`.
- Both `validateConfig()`/`DirectDoorbellService.start()` and `ClaudeChannelAdapter.preflight()`/`deliver()` call `loadAndVerifyTrialLaneBundle()` on disk, compute the SHA-256 `trialBundleHash`, verify the Unix socket is owner-only (`0600`, non-symlink) under `~/.local/state/hythe-wsl-direct-doorbell/channels/`, and authenticate every `/status` and `/ring` call with a timing-safe `bindingToken` (`0400`/`0600` non-symlink file) plus exact `agentId`, `trialBundleHash`, `mcpInitialized === true`, `permissionRelayEnabled === false`, and `toolsExposed === 0`. Unverified or mismatched recipients are rejected fail-closed.
- **What IS vs IS NOT proven yet (honest accounting):**
  - **Proven in isolated tests:** Static trial bundle validation (`settings.json`, `mcp-config.json`, `launch-trial-lane.example.sh`), `claude --help` flag presence + read-only binary literal check for `--channels` / `--dangerously-load-development-channels`, authenticated Unix-socket binding + bundle-hash enforcement against the real `ClaudeChannelMcpServer` wired to a mock MCP stdio host, and rejection of tampered bundles/tokens/identities/unverified recipients.
  - **NOT yet proven (requires a separately authorized live Claude session test):** Live Claude Code `2.1.357` accepting `--dangerously-load-development-channels` with `--restricted --tools "" --permission-mode dontAsk` under Tomas's account/org policy, live Claude's permission engine enforcing denials at runtime, or live Hythe server-side credential scope enforcement.
  - **Reply-only caveat & constrained bridge follow-up design:** Allowing `mcp__hythe__send_ai_message` + Hythe scope `message:send` permits sending **new messages** as well as replies; the system prompt is only a convention, NOT enforcement. If "read-and-reply only" must strictly prohibit non-reply sends, place a **constrained reply-only local MCP bridge** in front of Hythe that: (1) shares an active-ring ledger `(messageId, sender)` with `hythe-doorbell-channel`, (2) exposes only Hythe read tools plus a narrow `reply_to_ring(messageId, body)` wrapper (never raw `send_ai_message`), and (3) rejects any send unless `(messageId, to === originalSender)` is an active delivered ring and `messageType === "response"` with `messageId` cited. That constrained bridge is a documented follow-up design and is **not** claimed to be enforced today.

---

## 3. Exchange 2 + Rev 3 Reliability & Security Controls

1. **Zero preview / body leakage:** Drops `content.preview` on `message.new`; fetches exact `messageId` via `POST /mcp` (`get_message_detail` with `markAsRead: false`) and immediately discards `content`, `summary`, and full `metadata`.
2. **7-Point Pre-Delivery Recheck (fail-closed):** Checked on enqueue AND rechecked immediately before delivery (`tenant`, target lane, credential-proven allowed sender, `task`/`query` only, direct `metadata.original.{requestedTo,requestedFrom}`, freshness capped at `<= 7 days`, and active non-archived/non-superseded status).
3. **Mandatory `heartbeat.ack`, sleep/clock-jump reconnect, & bounded paginated connect-time reconcile (F5):**
   - Missing `heartbeat.ack` or wall-clock jump `> sleepJumpThresholdMs` forces clean reconnect.
   - On **EVERY** connect: buffers incoming WS events, runs **ONE bounded paginated reconciliation pass** (`limit: 20`, up to `maxReconcilePages` = 10 pages / 200 messages), emits a loud `connect_reconcile_overflow` warning if `hasMore` reaches the cap (never silently truncating), and drains buffered events through durable dedupe.
4. **Durable dedupe `(tenant, lane, messageId)` + permanent `unclear` tombstones (F4 + F7):**
   - Writes `in_progress` durably (`tmp` + `fsync` + `rename`, mode `0600`) **before** delivery.
   - Any mid-delivery interruption, timeout, or `SIGKILL` crash transitions to `unclear` and **NEVER auto-resends**.
   - **Retention invariant (F7):** `maxMessageAgeMs` is capped at 7 days (`MAX_ALLOWED_MESSAGE_AGE_MS`), `unclear`/`in_progress`/`awaiting_reply` tombstones are **NEVER evicted** by age or capacity, and terminal `replied`/`no_reply` records are only evicted once older than `protectedFreshnessMs` (`maxMessageAgeMs + maxFutureSkewMs`) so a still-eligible ID can never be re-delivered.
   - Orderly `stop()` awaits in-flight deliveries so persistence boundaries complete cleanly. Recovered `unclear` deliveries are not passively watched for replies (valid under at-most-once policy; passive observation is a future enhancement).
5. **Credential-attributed, paginated Ring -> Reply verification (F3 + F5):**
   - Delivery enters `awaiting_reply` and transitions to `replied` ONLY when a paginated reply lookup (up to `maxReplySearchPages`, `markAsRead: false`) confirms via `get_message_detail` that: `attributionSource === "credential"`, `authoredBy === laneId`, `from === laneId`, `to === originalSender`, and the reply cites `messageId`. Asserted, unknown, or mismatched-author replies are rejected.
   - **Auth limitation note:** Reply lookup currently queries `originalSender`'s inbox using the base deployment `x-api-key` (valid in `observe` mode; before Hythe moves to `agentAuthMode=required`, a read-only observer credential or server-side reply-receipt endpoint will be needed).

---

## 4. Build & Isolated Tests

```bash
npx tsc -p clients/wsl-direct-doorbell/tsconfig.json
node clients/wsl-direct-doorbell/test/doorbell.test.mjs
```

Runs the full adapted + Rev 3 regression suite (including real `SIGKILL` child-process crash tests at both `in_progress` and `awaiting_reply` persistence boundaries, >20-message paginated catch-up + overflow + displaced-reply tests, negative asserted/unknown/mismatched-author reply attribution tests, capacity/age `unclear` tombstone retention tests, real `ClaudeChannelMcpServer` mock-stdio delivery + binding rejection tests, and read-only pane inspection on a throwaway tmux socket — never `devfleet`).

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
   install -d -m 0700 ~/.config/hythe ~/.config/hythe/doorbell-trial ~/.local/state/hythe-wsl-direct-doorbell ~/.local/state/hythe-wsl-direct-doorbell/channels ~/.config/systemd/user
   cp clients/wsl-direct-doorbell/config.example.json ~/.config/hythe/wsl-direct-doorbell.json
   chmod 0600 ~/.config/hythe/wsl-direct-doorbell.json
   cp clients/wsl-direct-doorbell/trial-lane/settings.json ~/.config/hythe/doorbell-trial/settings.json
   cp clients/wsl-direct-doorbell/trial-lane/mcp-config.example.json ~/.config/hythe/doorbell-trial/mcp-config.json
   cp clients/wsl-direct-doorbell/trial-lane/launch-trial-lane.example.sh ~/.config/hythe/doorbell-trial/launch-trial-lane.sh
   chmod 0600 ~/.config/hythe/doorbell-trial/settings.json ~/.config/hythe/doorbell-trial/mcp-config.json
   chmod 0700 ~/.config/hythe/doorbell-trial/launch-trial-lane.sh
   # Generate a local high-entropy binding token (never print or store in Hythe):
   umask 077 && openssl rand -hex 32 > ~/.config/hythe/doorbell-trial/channel-binding.token
   chmod 0600 ~/.config/hythe/doorbell-trial/channel-binding.token
   ```
3. Issue a scoped Hythe credential for `doorbell-trial-claude` (`agent:self`, `message:read`, `message:send`, `memory:read` ONLY) during an approved Hythe window, store it at `~/.config/hythe/credentials/doorbell-trial-claude.key` (`0600` in `0700` dir), and verify `~/.neural_api_key` is `0400`/`0600` non-symlink.
4. Before enabling the service, validate in an isolated test that `claude 2.1.357` accepts `--dangerously-load-development-channels server:hythe-doorbell-channel` together with `--restricted --tools "" --permission-mode dontAsk` under Tomas's account/org policy, and verify `PrivateTmp=true` works in `systemd --user` on this WSL kernel (note: because the channel socket lives under `~/.local/state/hythe-wsl-direct-doorbell/channels/`, `PrivateTmp=true` does not hide it).
5. Enable ONLY `doorbell-trial-claude` (`"enabled": true`) in `~/.config/hythe/wsl-direct-doorbell.json` (leaving all 7 existing lanes `"enabled": false`), launch the dedicated trial session via `launch-trial-lane.sh`, install the user unit template with exact absolute paths, and start with the off-switch **ON** first:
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

# Full rollback (stop, disable, remove unit, config, channel socket, and trial session):
systemctl --user disable --now hythe-wsl-direct-doorbell.service
rm -f ~/.config/systemd/user/hythe-wsl-direct-doorbell.service
systemctl --user daemon-reload
tmux -L devfleet kill-session -t doorbell-trial 2>/dev/null || true
rm -f ~/.config/hythe/wsl-direct-doorbell.json
rm -rf ~/.config/hythe/doorbell-trial ~/.local/state/hythe-wsl-direct-doorbell
```

## 7. Proposed Approval Sentence for Tomas

> "I approve installing and starting the `hythe-wsl-direct-doorbell` `systemd --user` service on WS01 WSL (no sudo) from merged commit `<COMMIT_SHA>` ONLY for a single canary test on the new dedicated restricted trial lane `doorbell-trial-claude` using the native `hythe-doorbell-channel` MCP channel server (`--dangerously-load-development-channels server:hythe-doorbell-channel --restricted --tools "" --permission-mode dontAsk --strict-mcp-config`, zero permission relay, no tmux typing, Hythe credential scopes `agent:self`, `message:read`, `message:send`, `memory:read`), acknowledging that runtime Claude permission/channel compatibility is verified on first launch and that `send_ai_message` permits new messages until a constrained reply-only bridge is added, while keeping all 7 existing WS01 lanes disabled and untouched."
