# Hythe Direct Doorbell for WS01 WSL Lanes (Rev 8)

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

### Per-Launch Supervisor Binding & Same-UID Trust Assumption (N1 + R1–R4 + V5-3 + V5-5)
- **Transactional trusted launcher/supervisor (`src/trial-launcher.ts`):**
  1. Validates `settings.json` (enforcing a strict top-level key allowlist `["permissions"]` — rejecting ANY `hooks`, `SessionStart`, `plugins`, `enabledPlugins`, or extra marketplaces), `mcp-config.json` (ONLY `hythe` + `hythe-doorbell-channel`), and `launch-trial-lane.sh` (zero bypass/hook/plugin flags).
  2. Generates a fresh ephemeral `launchId` (UUID) and 256-bit `sessionSecret` per launch.
  3. Spawns the restricted session directly (no shell) with the pinned restricted argv (`--restricted`, `--tools ""`, `--permission-mode dontAsk`, `--disable-slash-commands`, `--strict-mcp-config`, `--dangerously-load-development-channels server:hythe-doorbell-channel`, `--mcp-config`, `--settings`, `--allowedTools`, `--disallowedTools`) and installs child error/exit handlers immediately.
  4. Reads BOTH the supervisor's and spawned session's kernel `/proc/<pid>/stat` start-time ticks (blocking PID reuse), sets mode `0600` on the temp file **before** atomic `renameSync`, and serializes publication and owned `(dev, ino)` cleanup under a persistent Linux kernel `flock(2)` guard inode (`doorbell-trial-claude.launch.json.flock`, mode `0600`, never unlinked) so a concurrent replacement launch can NEVER race cleanup. If `/proc` inspection, `write`/`fsync`/`rename`/`chmod`, or endpoint readiness probing fails, startup rolls back transactionally: terminates and reaps the child, deletes ONLY this launch's temporary/published `(dev, ino)` record while holding the kernel `flock`, and rejects (R1 + V5-5 + V6-4).
  5. **Effective CLI endpoint readiness (V5-3):** Both `TrialLaneLauncher` and the `trial-launcher.js` CLI default `waitForChannelEndpointMs` to `5000 ms` (configurable `100..120000 ms` via `--wait-for-channel-ms` / `HYTHE_CHANNEL_ENDPOINT_WAIT_MS`). **Readiness contract:** launcher readiness verifies the channel Unix socket is **bound & reachable** (`GET /status` returns `200` with valid mutual HMAC, matching `launchId`, matching `sessionPid`, and verified `/proc` descendant `channelPid` lineage). Full MCP **`ready`** state (`initialize` + `notifications/initialized`) is gated separately by `ClaudeChannelAdapter.preflight()`. If the endpoint never becomes reachable within the bound, CLI startup fails closed, stops/reaps the child, and removes its launch record.
  6. Ties the binding record lifetime to the spawned session (handles `SIGINT`, `SIGTERM`, and `SIGHUP`, deleting only its own `(dev, ino)`/`launchId` record on exit).
- **Channel server (`src/claude-channel-server.ts`) & Adapter (`src/delivery.ts`) dual verification:**
  - At startup, `ClaudeChannelMcpServer` runs a bounded fail-closed wait (`bindingWaitTimeoutMs`, default `5000 ms`) for the binding record matching THIS launch's `HYTHE_LAUNCH_ID` AND THIS process's real OS parent lineage (never accepting an unrelated old record — R2), and independently verifies `/proc/<sessionPid>/cmdline` and resolved `/proc/<sessionPid>/exe` (failing closed if `/proc/<pid>/exe` is unreadable or expected exe cannot be resolved — R4).
  - On every `preflight()` and `deliver()`, `ClaudeChannelAdapter` independently verifies `/proc/<sessionPid>` (alive, same UID, matching `sessionStartTimeTicks`, readable & matching `/proc/<sessionPid>/exe`, restricted `/proc/<sessionPid>/cmdline`), verifies `verifyProcessLineage(channelPid, sessionPid, sessionStartTimeTicks)`, AND requires **mutual HMAC-SHA256** (`x-hythe-channel-nonce`, `x-hythe-channel-auth`, `x-hythe-channel-response-auth`) over raw request and response bytes using `sessionSecret`.
- **Explicit Same-UID Trust Boundary & `/proc` Note:** Under Linux/POSIX, processes running as the same unprivileged UID can read each other's `0600` files and inspect `/proc`, and `/proc/<pid>/cmdline` reflects process memory rather than an immutable kernel exec record (if a binary mutates its argv/process title at runtime, verification fails closed). This per-launch binding operates within the **same-UID local-user trust boundary** and is **NOT** a kernel sandbox against malicious code already running as the same UID.

### Channel Lifecycle, Serialized Socket Ownership, Fixed Line, & Input Hardening (N2–N5 + R3)
- **Strict MCP lifecycle (N2):** `uninitialized` -> `initializing` (on `initialize`) -> `ready` (**only** on `notifications/initialized` after `initialize`) -> `closed`. Declares ONLY `capabilities.experimental["claude/channel"] = {}` (zero `claude/channel/permission`, zero tools). Immediately revokes readiness and closes the Unix socket on MCP stdin `end`/`close`/`error` or stdout `close`/`error`. Handles stdout write errors and backpressure (`write() === false`) with a bounded drain timeout, returning `502`/`504` (`uncertain: true`) so the doorbell marks `unclear` and NEVER auto-resends.
- **OS-backed kernel-`flock(2)`, instance-safe Unix socket ownership (N3 + R3 + V5-2 + V6-3 + V6-4):** Stale-socket liveness probing, stale unlink, and atomic `bind(temp)` -> `chmod 0600` -> `linkSync(temp, socketPath)` publication are serialized under a Linux kernel-released `flock(2)` guard inode (`.doorbell-trial-claude.sock.lock.flock`, persistent mode `0600`, never unlinked) paired with atomic `linkSync` owner metadata (`.doorbell-trial-claude.sock.lock`). Never uses a file timestamp/grace period as proof of death: live paused publishers retain kernel `flock` ownership indefinitely (and external/legacy incomplete files are checked via `/proc/<pid>/fd/*` before recovery), while `SIGKILL`ed holders release immediately. `stop()` unlinks `socketPath` ONLY when `(dev, ino)` matches the socket created by that instance.
- **Server-constructed canonical fixed ring line (N4):** `POST /ring` builds the notification line server-side from validated `messageId`/`sender` tokens plus immutable `READ_AND_REPLY_ONLY_LIMITS` and rejects any caller-supplied trailing text (`400 ring_line_mismatch_canonical`).
- **Malformed payload resilience & explicit size caps (N5 + D5):** Rejects JSON `null`, arrays, scalars, invalid field types, and malformed JSON cleanly on both HTTP (`400`) and MCP stdio (individual JSON-RPC `-32700`/`-32600`/`-32602` replies) without crashing. Distinct size caps: HTTP request bodies are capped at **4,096 bytes** (`413 payload_too_large`), while the MCP stdio line buffer is cleared if an unterminated line exceeds **65,536 UTF-16 code units** (JS string length).

### Honest Scope Accounting (What IS vs IS NOT Proven Yet)
- **Proven in isolated tests:** Strict bundle validation (including hook/plugin rejection), `TrialLaneLauncher` + real OS child-process `/proc` lineage + mutual HMAC verification with fake restricted host processes, MCP lifecycle/EOF/backpressure handling, instance-safe socket ownership, canonical fixed-line enforcement, malformed payload resilience, and binary check confirming `--channels` / `--dangerously-load-development-channels` in installed `claude 2.1.357`.
- **NOT yet proven (requires a separately authorized live Claude session test):** Live Claude Code `2.1.357` accepting `--dangerously-load-development-channels server:hythe-doorbell-channel` with `--restricted --tools "" --permission-mode dontAsk` under Tomas's account/org policy, live Claude's permission engine enforcing denials at runtime, or live Hythe server-side credential scope enforcement.
- **Reply-only caveat & constrained bridge follow-up design:** Allowing `mcp__hythe__send_ai_message` + Hythe scope `message:send` permits sending **new messages** as well as replies; the system prompt is only a convention, NOT enforcement. Enforcing argument-level reply-only sends requires a separate constrained local MCP bridge exposing only Hythe read tools + a narrow `reply_to_ring(messageId, body)` wrapper checked against an active delivered-ring ledger (documented follow-up design; NOT claimed to be enforced today).

---

## 3. Core Doorbell Controls (F1–F8 Preserved)

1. **Zero preview / body leakage:** Drops `content.preview` on `message.new`; fetches exact `messageId` via `POST /mcp` (`get_message_detail` with `markAsRead: false`) and discards content/summary.
2. **7-Point Pre-Delivery Recheck (fail-closed):** Checked on enqueue AND right before delivery (`tenant`, target lane, credential-proven allowed sender, `task`/`query` only, direct `metadata.original.{requestedTo,requestedFrom}`, freshness capped `<= 7 days`, active non-archived/non-superseded).
3. **Mandatory `heartbeat.ack`, sleep/clock-jump reconnect, freshness-window reconcile with tri-state already-replied suppression, & unified bounded retries (F5 + M1 + M2 + V5-1 + V6-1 + V6-2):**
   - Buffers WS events on every connect, runs one bounded paginated **freshness-window** reconciliation pass (`unreadOnly: false`, `since = now - maxMessageAgeMs`, `limit: 20`, up to `maxReconcilePages`, logging `connect_reconcile_overflow` on cap) so messages marked read before being rung are still recovered and deduplicated.
   - Before dispatching a freshness catch-up candidate with no local delivery history, verifies whether Hythe already holds a **credential-attributed recipient reply citing the exact task ID** (`checkLaneReplyCitingMessage`), separating three explicit outcomes: `'replied'` (persists durable `replied` / `already_replied_before_catchup` suppression and does NOT ring), `'not_replied'` (completed non-truncated negative search -> rings once), and `'indeterminate'` (HTTP error, MCP `result.isError`, malformed list/detail, or `truncated: true` -> neither rings nor marks complete; enters bounded exponential retry/give-up without resetting `attempts` or `firstSeenAt` across metadata + prior-reply lookup — V6-1 + V6-2). Read-but-unanswered messages, asserted replies, and replies citing a different task are NOT suppressed.
   - Transient `whoami` or catch-up reconcile errors retry with bounded exponential backoff while connected (`maxReconcileRetries`, logging `connect_reconcile_gave_up` if exhausted).
   - Transient `getMessageMetadata` or `prior_reply_lookup` failures retain the `messageId` with preserved `attempts` and `firstSeenAt` across the combined decision and retry with bounded exponential backoff until resolved, rejected, expired, or `maxMetadataFetchRetries` exhausted (`ring_metadata_fetch_gave_up`).
4. **OS-backed kernel-`flock(2)` single-instance lock + durable dedupe `(tenant, lane, messageId)` + permanent `unclear` tombstones (F4 + F7 + M3 + V5-2 + V6-3 + V6-4 + V7-1):**
   - Acquires a long-lived Linux kernel-released `flock(2)` on persistent mode-`0600` `${dedupeFile}.lock.flock` paired with atomic `linkSync` owner metadata (`${dedupeFile}.lock`) **before** loading `DurableDedupeStore`, serializing stale recovery and release across independent OS processes without timestamp/grace guessing (live paused publishers never lose ownership; `SIGKILL` releases immediately). Incomplete legacy/external lock files created without `.flock` are reclaimed ONLY after a complete `/proc/<pid>/fd` negative scan proves zero live holders; unreadable `/proc` metadata (e.g. `PR_SET_DUMPABLE=0` `EACCES`) refuses automatic takeover (operator-assisted cleanup).
   - Persists `in_progress` durably before delivery; `unclear`/`in_progress`/`awaiting_reply` are NEVER evicted by age or capacity; terminal `replied`/`no_reply` are only pruned once strictly older than `maxMessageAgeMs + maxFutureSkewMs`. Orderly `stop()` awaits in-flight deliveries; real `SIGKILL` recovery promotes `in_progress` to `unclear` without resending.
5. **Credential-attributed, paginated Ring -> Reply verification + late-reply acceptance (F3 + F5 + M4):**
   - Requires `get_message_detail(..., markAsRead: false)` with `attributionSource === "credential"`, `authoredBy === laneId`, `from === laneId`, `to === originalSender`, and `messageId` citation.
   - Marks `no_reply` after `replyTimeoutMs` (default `600,000 ms` = 10 min) without resending, while continuing to accept valid late replies within `lateReplyWatchMs` (default `3,600,000 ms` = 60 min, upgrading `no_reply` -> `replied` with `ring_late_reply_confirmed`). (Observe-mode base `x-api-key` limitation vs future `agentAuthMode=required` noted.)

---

## 4. Build & Isolated Tests

```bash
npx tsc -p clients/wsl-direct-doorbell/tsconfig.json
node clients/wsl-direct-doorbell/test/doorbell.test.mjs
```

> **CI Note:** Repository GitHub Actions (`.github/workflows/ci.yml`) runs root `typecheck`, `build`, `ci:schemas`, and release-tree checks; it does **not** currently execute `clients/wsl-direct-doorbell/test/doorbell.test.mjs` (which exercises local throwaway `tmux` sockets and read-only checks against the installed `claude` CLI). Run the command above locally to verify all isolated doorbell cases.

---

## 5. Install Steps (User-Level `systemd --user`, No `sudo` — Only After Tomas Approves)

1. Preflight prerequisites (no install; `/usr/bin/flock` is required by the kernel-backed ownership protocol — startup fails closed if unavailable) and build from clean merged `main` checkout on WS01 WSL:
   ```bash
   test -x /usr/bin/flock || command -v flock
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
   *(No static channel token file is needed — `trial-launcher.js` generates a fresh ephemeral 256-bit `sessionSecret` and writes mode-`0600` `doorbell-trial-claude.launch.json` per launch, cleaning it up on exit. Persistent 0-byte mode-`0600` `.flock` guard files under `~/.local/state/hythe-wsl-direct-doorbell/` and `channels/` coordinate kernel `flock(2)` across processes — **never delete active `.flock` guard files during normal operation or restarts**.)*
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

## 6. Emergency Off Switch & Ownership-Verified Rollback Steps (No `sudo` — R5 + V5-4)

```bash
set -euo pipefail

HYTHE_REPO="${HYTHE_REPO_DIR:-$HOME/projects/hythe}"
STATE_DIR="${HYTHE_DOORBELL_STATE_DIR:-$HOME/.local/state/hythe-wsl-direct-doorbell}"

# 1. Instant off switch (blocks all deliveries immediately):
touch "${STATE_DIR}/OFF"

# 2. Stop and disable the doorbell systemd --user service:
systemctl --user disable --now hythe-wsl-direct-doorbell.service || true
rm -f ~/.config/systemd/user/hythe-wsl-direct-doorbell.service
systemctl --user daemon-reload

# 3. Ownership-verified graceful stop & gated config/template removal (`src/rollback-trial.ts`):
#    - Verifies supervisor UID + kernel `supervisorStartTimeTicks` + cmdline (`trial-launcher.js` + `doorbell-trial-claude`)
#      AND bound session UID + `sessionStartTimeTicks` BEFORE sending SIGTERM.
#    - Waits for confirmed exit of BOTH supervisor & session AND removal of binding record & channel socket.
#    - Exits nonzero on verification failure or timeout, skipping ALL later config/template removal!
#    - NEVER removes `dedupe.json` (preserves permanent no-resend history by default).
node "${HYTHE_REPO}/clients/wsl-direct-doorbell/dist/rollback-trial.js" \
  --agent-id "doorbell-trial-claude" \
  --binding-record-file "${STATE_DIR}/channels/doorbell-trial-claude.launch.json" \
  --socket "${STATE_DIR}/channels/doorbell-trial-claude.sock" \
  --stop-timeout-ms 5000 \
  --remove ~/.config/hythe/wsl-direct-doorbell.json \
  --remove ~/.config/hythe/doorbell-trial

# Optional ONLY if you explicitly created a dedicated tmux session for this trial and verified
# its pane PID matches the stopped supervisor/session (never run blindly against an unverified name):
# tmux -L devfleet list-panes -t doorbell-trial -F '#{pane_pid} #{pane_current_command}'
# tmux -L devfleet kill-session -t doorbell-trial

# 4. Dedupe state preservation warning:
#    `${STATE_DIR}/dedupe.json` holds permanent no-resend `unclear`, `replied`, and delivered
#    tombstones. PRESERVE it if the service may ever resume!
#    ONLY for permanent decommission (intentionally discarding no-resend history):
#    rm -rf "${STATE_DIR}"
```

## 7. Proposed Approval Sentence for Tomas

> "I approve installing and starting the `hythe-wsl-direct-doorbell` `systemd --user` service on WS01 WSL (no sudo) from merged commit `<COMMIT_SHA>` ONLY for a single canary test on the new dedicated restricted trial lane `doorbell-trial-claude` launched via `trial-launcher.js` with the native `hythe-doorbell-channel` MCP channel server (`--dangerously-load-development-channels server:hythe-doorbell-channel --restricted --tools "" --permission-mode dontAsk --strict-mcp-config`, zero permission relay, no tmux typing, per-launch mutual HMAC + `/proc` lineage binding within the same-UID trust boundary, Hythe credential scopes `agent:self`, `message:read`, `message:send`, `memory:read`), acknowledging that live Claude permission/channel compatibility is verified on first launch and that `send_ai_message` permits new messages until a constrained reply-only bridge is added, while keeping all 7 existing WS01 lanes disabled and untouched."
