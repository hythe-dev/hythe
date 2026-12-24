# Hythe Direct Doorbell for WS01 WSL Lanes (Rev 4)

An outbound-only Node.js/TypeScript service that subscribes to Hythe's Message Hub WebSocket (`port 3004`) on behalf of allowlisted WSL lanes and delivers fixed `[HYTHE RING]` wake notifications ONLY over native push/queue mechanisms — **with tmux typing delivery completely removed**, **never** passing message bodies/previews, **never** auto-resending `unclear` deliveries, and **all 8 lanes disabled (`enabled: false`) by default**.

> **STATUS:** Build & isolated test artifact only (Draft PR #44). Do **NOT** install or enable the `systemd --user` service, and do **NOT** start or restart any WS01 lane without Tomas's explicit approval.

---

## 1. CLI Delivery Mechanism Findings (Verified Read-Only on WS01 WSL)

| Tool & Version | Native Push / Queue Mechanism | Verification Status & Honest Limits |
| --- | --- | --- |
| **Claude Code `2.1.357`** (`/home/tomcat65/.local/share/claude/versions/2.1.357`) | **MCP Channels** (`--channels` and `--dangerously-load-development-channels`, `notifications/claude/channel`) | **Both `--channels` and `--dangerously-load-development-channels` ARE present in the installed `2.1.357` binary** (confirmed via read-only literal check; Anthropic documents both flags are hidden from `--help` during the research preview). Native push is **available in principle without a CLI upgrade**, but **unverified at runtime for Tomas's account/org/session policy** (no live Claude session was started). **Supervisor (`src/trial-launcher.ts`) + MCP channel server (`src/claude-channel-server.ts`) + mutual-HMAC/lineage adapter (`src/delivery.ts`) implemented and tested with fake restricted host processes.** Existing permission-bypassing Claude lanes (`claude-hythe`, `claude-portal`, `claude-ascend`) remain `unavailable` and `enabled: false`. |
| **Codex CLI `0.167.0`** (local app-server daemon `0.180.0` at `~/.codex/app-server-control/app-server-control.sock`) | `codex queue --thread <THREAD> --message <TEXT>` (JSON-RPC `thread/queue/add`, **NEVER passes `--resume`**) | **Adapter implemented (`codex-queue`), tested via mock CLI.** Isolated probe with throwaway `CODEX_HOME` confirmed `thread/queue/add` fails closed (`code -32603: no rollout found`) for missing thread IDs. **Unverified without touching live lanes:** (a) reliable thread-UUID discovery/mapping from a running session; (b) whether `thread/queue/add` without `--resume` silently persists messages for a stopped rollout or rejects when no live consumer is attached. All Codex lanes remain `enabled: false`. |
| **AGY `1.6.1`** | None verified for pushing into an interactive session | No verified push queue mechanism; `agy-hythe` remains `unavailable` and `enabled: false`. |
| **tmux typing (`send-keys` + `Enter`)** | **REMOVED ENTIRELY (F1)** | **Structurally removed from the codebase (`src/pane.ts` is strictly read-only `display-message`/`capture-pane`; `validateConfig` rejects `tmux-fallback`).** Why: the check-to-`Enter` kernel scheduling race cannot be closed at the PTY boundary, and an aborted delivery leaves typed text in the terminal buffer where a later human `Enter` can submit it. No blind `Ctrl-U` cancellation is attempted either. |

---

## 2. Trusted Per-Launch Binding & Hardened MCP Channel (`doorbell-trial-claude`, Rev 4 N1–N5)

### Per-Launch Supervisor Binding & Same-UID Trust Assumption (N1)
- **Trusted launcher/supervisor (`src/trial-launcher.ts`):**
  1. Validates `settings.json` (enforcing a strict top-level key allowlist `["permissions"]` — rejecting ANY `hooks`, `SessionStart`, `plugins`, `enabledPlugins`, or extra marketplaces), `mcp-config.json` (ONLY `hythe` + `hythe-doorbell-channel`), and `launch-trial-lane.sh` (zero bypass/hook/plugin flags).
  2. Generates a fresh ephemeral `launchId` (UUID) and 256-bit `sessionSecret` per launch.
  3. Spawns the restricted session directly (no shell) with the pinned restricted argv (`--restricted`, `--tools ""`, `--permission-mode dontAsk`, `--disable-slash-commands`, `--strict-mcp-config`, `--dangerously-load-development-channels server:hythe-doorbell-channel`, `--mcp-config`, `--settings`, `--allowedTools`, `--disallowedTools`).
  4. Reads the spawned session's kernel `/proc/<sessionPid>/stat` start-time ticks (blocking PID reuse) and writes a mode-`0600` atomic `bindingRecordFile` (`~/.local/state/hythe-wsl-direct-doorbell/channels/doorbell-trial-claude.launch.json`), deleting it automatically when the session exits.
- **Channel server (`src/claude-channel-server.ts`) & Adapter (`src/delivery.ts`) dual verification:**
  - At startup, `ClaudeChannelMcpServer` verifies via Linux `/proc` that **it itself is an OS descendant** of `bindingRecord.sessionPid` (matching kernel `sessionStartTimeTicks`) and that `/proc/<sessionPid>/cmdline` contains all required restricted flags (refusing to start under an unrestricted host!).
  - On every `preflight()` and `deliver()`, `ClaudeChannelAdapter` independently verifies `/proc/<sessionPid>` (alive, same UID, matching `sessionStartTimeTicks`, matching `expectedSessionExe`, restricted `/proc/<sessionPid>/cmdline`), verifies `verifyProcessLineage(channelPid, sessionPid, sessionStartTimeTicks)` for the peer PID, AND requires **mutual HMAC-SHA256** (`x-hythe-channel-nonce`, `x-hythe-channel-auth`, `x-hythe-channel-response-auth`) over the exact raw request and response bytes using the ephemeral `sessionSecret` — defeating any rogue same-UID HTTP peer that does not hold the per-launch secret or lineage.
- **Explicit Same-UID Trust Boundary Assumption:** Under Linux/POSIX, processes running as the same unprivileged UID can read each other's `0600` files and inspect `/proc`. This per-launch binding operates within the **same-UID local-user trust boundary**: it fail-closed defends against misconfiguration, unrestricted launches, stale/reused PIDs, accidental socket collisions, and unauthenticated/non-MCP peers — it is **NOT** a kernel sandbox against malicious code already running as the same UID.

### Channel Lifecycle, Socket Ownership, Fixed Line, & Input Hardening (N2–N5)
- **Strict MCP lifecycle (N2):** `uninitialized` -> `initializing` (on `initialize`) -> `ready` (**only** on `notifications/initialized` after `initialize`) -> `closed`. Declares ONLY `capabilities.experimental["claude/channel"] = {}` (zero `claude/channel/permission`, zero tools). Immediately revokes readiness and closes the Unix socket on MCP stdin `end`/`close`/`error` or stdout `close`/`error`. Handles stdout write errors and backpressure (`write() === false`) with a bounded drain timeout, returning `502`/`504` (`uncertain: true`) so the doorbell marks `unclear` and NEVER auto-resends.
- **Instance-safe Unix socket ownership (N3):** `start()` runs a conservative connect probe (`probeUnixSocketLiveness`) and refuses to replace a live endpoint; unlinks an existing socket ONLY on `ECONNREFUSED` (confirmed stale) with matching owner UID; tracks `(dev, ino)` of its created socket so `stop()` removes ONLY the socket created by that instance.
- **Server-constructed canonical fixed ring line (N4):** `POST /ring` builds the notification line server-side from validated `messageId`/`sender` tokens plus immutable `READ_AND_REPLY_ONLY_LIMITS` and rejects any caller-supplied trailing text (`400 ring_line_mismatch_canonical`).
- **Malformed payload resilience (N5):** Rejects JSON `null`, arrays, scalars, invalid field types, malformed JSON, and payloads `> 4096` bytes cleanly on both HTTP and MCP stdio without crashing.

### Honest Scope Accounting (What IS vs IS NOT Proven Yet)
- **Proven in isolated tests:** Strict bundle validation (including hook/plugin rejection), `TrialLaneLauncher` + real OS child-process `/proc` lineage + mutual HMAC verification with fake restricted host processes, MCP lifecycle/EOF/backpressure handling, instance-safe socket ownership, canonical fixed-line enforcement, malformed payload resilience, and binary check confirming `--channels` / `--dangerously-load-development-channels` in installed `claude 2.1.357`.
- **NOT yet proven (requires a separately authorized live Claude session test):** Live Claude Code `2.1.357` accepting `--dangerously-load-development-channels server:hythe-doorbell-channel` with `--restricted --tools "" --permission-mode dontAsk` under Tomas's account/org policy, live Claude's permission engine enforcing denials at runtime, or live Hythe server-side credential scope enforcement.
- **Reply-only caveat & constrained bridge follow-up design:** Allowing `mcp__hythe__send_ai_message` + Hythe scope `message:send` permits sending **new messages** as well as replies; the system prompt is only a convention, NOT enforcement. Enforcing argument-level reply-only sends requires a separate constrained local MCP bridge exposing only Hythe read tools + a narrow `reply_to_ring(messageId, body)` wrapper checked against an active delivered-ring ledger (documented follow-up design; NOT claimed to be enforced today).

---

## 3. Core Doorbell Controls (F1–F8 Preserved)

1. **Zero preview / body leakage:** Drops `content.preview` on `message.new`; fetches exact `messageId` via `POST /mcp` (`get_message_detail` with `markAsRead: false`) and discards content/summary.
2. **7-Point Pre-Delivery Recheck (fail-closed):** Checked on enqueue AND right before delivery (`tenant`, target lane, credential-proven allowed sender, `task`/`query` only, direct `metadata.original.{requestedTo,requestedFrom}`, freshness capped `<= 7 days`, active non-archived/non-superseded).
3. **Mandatory `heartbeat.ack`, sleep/clock-jump reconnect, & bounded paginated connect-time reconcile (F5):** Buffers WS events on every connect, runs one bounded paginated reconciliation pass (`limit: 20`, up to `maxReconcilePages`, logging `connect_reconcile_overflow` on cap), drains buffered events through dedupe.
4. **Durable dedupe `(tenant, lane, messageId)` + permanent `unclear` tombstones (F4 + F7):** Persists `in_progress` durably before delivery; `unclear`/`in_progress`/`awaiting_reply` are NEVER evicted by age or capacity; terminal `replied`/`no_reply` are only pruned once strictly older than `maxMessageAgeMs + maxFutureSkewMs`. Orderly `stop()` awaits in-flight deliveries; real `SIGKILL` recovery promotes `in_progress` to `unclear` without resending.
5. **Credential-attributed, paginated Ring -> Reply verification (F3 + F5):** Requires `get_message_detail(..., markAsRead: false)` with `attributionSource === "credential"`, `authoredBy === laneId`, `from === laneId`, `to === originalSender`, and `messageId` citation. (Observe-mode base `x-api-key` limitation vs future `agentAuthMode=required` noted.)

---

## 4. Build & Isolated Tests

```bash
npx tsc -p clients/wsl-direct-doorbell/tsconfig.json
node clients/wsl-direct-doorbell/test/doorbell.test.mjs
```

---

## 5. Install Steps (User-Level `systemd --user`, No `sudo` — Only After Tomas Approves)

1. Build from clean merged `main` checkout on WS01 WSL:
   ```bash
   cd ~/projects/hythe
   npm ci
   npx tsc -p clients/wsl-direct-doorbell/tsconfig.json
   ```
2. Prepare protected directories (`0700`) and trial lane configs (`0600`/`0700`):
   ```bash
   install -d -m 0700 ~/.config/hythe ~/.config/hythe/doorbell-trial ~/.local/state/hythe-wsl-direct-doorbell ~/.local/state/hythe-wsl-direct-doorbell/channels ~/.config/systemd/user
   cp clients/wsl-direct-doorbell/config.example.json ~/.config/hythe/wsl-direct-doorbell.json
   chmod 0600 ~/.config/hythe/wsl-direct-doorbell.json
   cp clients/wsl-direct-doorbell/trial-lane/settings.json ~/.config/hythe/doorbell-trial/settings.json
   cp clients/wsl-direct-doorbell/trial-lane/mcp-config.example.json ~/.config/hythe/doorbell-trial/mcp-config.json
   cp clients/wsl-direct-doorbell/trial-lane/launch-trial-lane.example.sh ~/.config/hythe/doorbell-trial/launch-trial-lane.sh
   chmod 0600 ~/.config/hythe/doorbell-trial/settings.json ~/.config/hythe/doorbell-trial/mcp-config.json
   chmod 0700 ~/.config/hythe/doorbell-trial/launch-trial-lane.sh
   ```
   *(No static channel token file is needed — `trial-launcher.js` generates a fresh ephemeral 256-bit `sessionSecret` and writes mode-`0600` `doorbell-trial-claude.launch.json` per launch, cleaning it up on exit.)*
3. Issue a scoped Hythe credential for `doorbell-trial-claude` (`agent:self`, `message:read`, `message:send`, `memory:read` ONLY) during an approved Hythe window, store at `~/.config/hythe/credentials/doorbell-trial-claude.key` (`0600` in `0700` dir), and verify `~/.neural_api_key` is `0400`/`0600` non-symlink.
4. Run an isolated pre-enable check confirming (a) `claude 2.1.357` launched via `launch-trial-lane.sh` accepts `--dangerously-load-development-channels server:hythe-doorbell-channel --restricted --tools "" --permission-mode dontAsk --strict-mcp-config` under Tomas's account/org policy, and (b) `systemd --user` supports `PrivateTmp=true` on this WSL kernel.
5. Enable ONLY `doorbell-trial-claude` (`"enabled": true`) in `~/.config/hythe/wsl-direct-doorbell.json` (leaving all 7 existing lanes `"enabled": false`), start the trial session via `launch-trial-lane.sh`, install the unit template with exact absolute paths, and start with `OFF` present first:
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

# Full rollback:
systemctl --user disable --now hythe-wsl-direct-doorbell.service
rm -f ~/.config/systemd/user/hythe-wsl-direct-doorbell.service
systemctl --user daemon-reload
tmux -L devfleet kill-session -t doorbell-trial 2>/dev/null || true
rm -f ~/.config/hythe/wsl-direct-doorbell.json
rm -rf ~/.config/hythe/doorbell-trial ~/.local/state/hythe-wsl-direct-doorbell
```

## 7. Proposed Approval Sentence for Tomas

> "I approve installing and starting the `hythe-wsl-direct-doorbell` `systemd --user` service on WS01 WSL (no sudo) from merged commit `<COMMIT_SHA>` ONLY for a single canary test on the new dedicated restricted trial lane `doorbell-trial-claude` launched via `trial-launcher.js` with the native `hythe-doorbell-channel` MCP channel server (`--dangerously-load-development-channels server:hythe-doorbell-channel --restricted --tools "" --permission-mode dontAsk --strict-mcp-config`, zero permission relay, no tmux typing, per-launch mutual HMAC + `/proc` lineage binding within the same-UID trust boundary, Hythe credential scopes `agent:self`, `message:read`, `message:send`, `memory:read`), acknowledging that live Claude permission/channel compatibility is verified on first launch and that `send_ai_message` permits new messages until a constrained reply-only bridge is added, while keeping all 7 existing WS01 lanes disabled and untouched."
