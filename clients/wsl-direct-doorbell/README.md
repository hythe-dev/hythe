# Hythe Direct Doorbell for WS01 WSL Lanes (HYT-47 Hardened)

An outbound-only Node.js/TypeScript service that subscribes to Hythe's Message Hub WebSocket (`port 3004`) on behalf of allowlisted WSL lanes and delivers fixed `[HYTHE RING]` wake notifications ONLY over native push/queue mechanisms — **with tmux typing delivery completely removed**, **never** passing message bodies/previews, **never** auto-resending `unclear` deliveries, and **all 8 lanes disabled (`enabled: false`) by default**.

> **STATUS:** Build & isolated test artifact only (HYT-47 Option B local branch `feat/doorbell-server-limits-b`). Do **NOT** install or enable the `systemd --user` service, do **NOT** deploy to Pavilion, and do **NOT** start or restart any WS01 lane without Tomas's explicit approval.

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

### Per-Launch Supervisor Binding & Option B Server-Side Enforcement (N1 + R1–R4 + V5-3 + V5-5 + HYT-47 Option B)
- **Transactional trusted launcher/supervisor (`src/trial-launcher.ts`) + Standard Bridge (`mcp-stdio-http-bridge.cjs`, Option B):**
  1. Validates `settings.json` (strict top-level allowlist `["permissions"]`, zero hooks/plugins/marketplaces), `mcp-config.json` (Option B: ONLY `hythe` running standard `mcp-stdio-http-bridge.cjs` with `HYTHE_AGENT_ID` + `HYTHE_AGENT_KEY_FILE` + `HYTHE_DISABLE_AUTO_REGISTER=1` — **forbidding** shared base key flags/env vars `--api-key-file`, `.neural_api_key`, `API_KEY`, `HYTHE_API_KEY`, `ENGRAM_API_KEY`, `start-hythe-mcp.sh`, and inline secrets — plus `hythe-doorbell-channel`), and `launch-trial-lane.sh`.
  2. Strips ALL Hythe secret/key env vars (`API_KEY`, `HYTHE_API_KEY`, `ENGRAM_API_KEY`, `HYTHE_API_KEY_FILE`, `HYTHE_AGENT_KEY`, `HYTHE_AGENT_TOKEN`, `HYTHE_AGENT_KEY_FILE`, `ENGRAM_AGENT_ID`, `FROM`) from the spawned Claude process environment so Claude never inherits raw Hythe keys.
  3. **Authoritative Server-Side Option B Limits (Hythe Server):** The custom client bridge (`trial-hythe-bridge.ts`), local ring ledger (`ring-ledger.ts`), and Option A IPC prototype (`constrained-bridge-ipc.ts`) have been **removed** because Hythe now enforces all limits server-side:
     - **Narrow agent-only auth (OFF BY DEFAULT, `HYTHE_ENABLE_AGENT_ONLY_AUTH=1` + per-principal `allowAgentOnlyAuth=1`):** Lets `doorbell-trial-claude` authenticate `/mcp`, `/agent/whoami`, `/api/tools`, and `/api/tools/:toolName` using ONLY its own `X-Hythe-Agent-Key` without ever holding the shared base key.
     - **Server-enforced 6-tool allowlist:** `tools/list`, `tools/call`, `/api/tools`, `resources/read`, and Message Hub WebSocket expose and permit ONLY the 5 read tools (`get_ai_messages`, `get_message_detail`, `search_entities`, `get_entity_detail`, `get_current_observation`) plus `reply_to_ring`. All other tools (`begin_session`, `end_session`, `resume`, `discover_related_context`, `get_agent_status`, `get_entity_neighborhood`, `set_agent_identity`, `send_ai_message`, `archive_messages`, etc.) are rejected with `403 AGENT_TOOL_NOT_ALLOWED`.
     - **Single-transaction `reply_to_ring(messageId, body)`:** Verifies the ring exists and was addressed directly to this principal, forces `to = originalSender`, forbids `wakeTarget`/broadcast/extra fields, and enforces at-most-one reply per ring via SQLite `PRIMARY KEY (tenant_id, lane_agent_id, ring_message_id)` inside ONE `BEGIN IMMEDIATE` transaction (preventing duplicate replies even across client timeouts, crashes, or post-commit errors).
     - **Zero schema drift:** Because `mcp-stdio-http-bridge.cjs` forwards `tools/list` and `tools/call` verbatim from the server, `get_entity_detail` accepts the real server schema (`{ ids, names, entity, maxTotalSize }`) with no client-side schema duplication.
  4. Generates a fresh ephemeral `launchId` (UUID) and 256-bit `sessionSecret` per launch, spawns the restricted session directly (no shell) with pinned restricted flags, writes mode-`0600` `bindingRecordFile` (serialized under kernel `flock(2)` guard `.launch.json.flock`), and writes mode-`0600` operator status (`doorbell-trial-claude.status.json`, bound to `agentId`, `launchId`, and kernel `startTimeTicks`). The read-only probe (`dist/trial-status.js`) performs live mutual-HMAC `GET /status` + `/proc` lineage + `mcpState === "ready"` verification before ever reporting `READY`, distinguishing `READY`, `CHANNEL_INITIALIZING`, `AWAITING_CHANNEL_OR_CONFIRMATION` (the real automatic launcher startup-wait signal), `WAITING_FOR_TOMAS_CONFIRMATION` (reserved/unimplemented in the real launcher flow — no production producer emits `confirmationPromptObserved: true`), `CHANNEL_FAILED`, `CHANNEL_UNAVAILABLE`, `STARTING`, and `STOPPED`.
  5. **Effective CLI endpoint readiness (V5-3):** Both `TrialLaneLauncher` and the `trial-launcher.js` CLI default `waitForChannelEndpointMs` to `5000 ms` (configurable `100..120000 ms` via `--wait-for-channel-ms` / `HYTHE_CHANNEL_ENDPOINT_WAIT_MS`, or `--operator-confirm-wait-ms` up to `600000 ms` for interactive restart confirmation). **Readiness contract:** launcher readiness verifies the channel Unix socket is **bound & reachable** (`GET /status` returns `200` with valid mutual HMAC, matching `launchId`, matching `sessionPid`, and verified `/proc` descendant `channelPid` lineage). Full MCP **`ready`** state (`initialize` + `notifications/initialized`) is gated separately by `ClaudeChannelAdapter.preflight()`.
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
- **Operational Definition of `"delivered"` (Channel MCP):** Here `"delivered"` means the `notifications/claude/channel` JSON-RPC frame write to stdout completed while the MCP transport remained `ready`. It does **not** prove that Claude accepted or processed the ring (Anthropic's [channels reference](https://code.claude.com/docs/en/channels-reference.md) explicitly notes notifications can be dropped when a channel is not loaded or blocked by policy).
- **Option B server-side enforcement & remaining shared-key scope (HYT-47 Option B):** The trial Claude lane (`mcp-stdio-http-bridge.cjs` + `claude-channel-server.js`) holds **zero** shared base key — only `doorbell-trial-claude.key` — and all tool allowlist, sender/recipient/wakeTarget, and reply-once limits are enforced by the Hythe server itself (verified against a real throwaway Hythe server in `tests/contract-doorbell-option-b.test.ts`). The separate `DirectDoorbellService` daemon still holds `apiKeyFile` (`~/.neural_api_key`) because it is a multi-lane daemon and reads the original sender's mailbox to confirm credential-attributed replies. On WS01 without a separate Linux user, `~/.neural_api_key` remains readable on disk under `tomcat65` even though the trial lane config never loads or passes it. See [`docs/ISOLATION-ARCHITECTURE.md`](./docs/ISOLATION-ARCHITECTURE.md) for the full architecture, delivered-proof decision, and Migration 009 backup/rollback path.
- **Interactive `!` shell-mode & development-channel warning (HYT-47 Items 3–5):** Neither `--restricted` nor any documented setting in Claude `2.1.357` disables the interactive `!` shell-mode prefix (running in a dedicated detached tmux server `tmux -L hythe-doorbell-trial` with read-only `-r` attachment mitigates accidental typing, not a malicious same-UID process). Avoiding the bare `server:` development-channel warning in a supported way depends on Tomas's account/organization policy (packaging as an allowed `plugin:<name>@<marketplace>` channel under administrator-managed `allowedChannelPlugins`, plus org `channelsEnabled` on Team/Enterprise — Tomas's account and managed settings were not inspected). The startup notice `"server:hythe-doorbell-channel · no MCP server configured with that name"` is present as a string literal in `2.1.357`, but its exact runtime branch/root cause remains **unresolved** (timing/registry hypotheses are not established, and the notice should not be claimed universally harmless).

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

> **CI Note (HYT-47 Item 7):** Repository GitHub Actions (`.github/workflows/ci.yml`) now includes a dedicated `doorbell-client` job on `ubuntu-latest` that ensures `tmux`/`flock`/`python3`, compiles `clients/wsl-direct-doorbell`, and runs `node clients/wsl-direct-doorbell/test/doorbell.test.mjs` automatically on pushes to `main` and pull requests. (On headless CI runners without a local `claude` binary, the optional installed-binary literal check in Case 20 is skipped cleanly while all isolated protocol, bridge, lock, and rollback tests run in full.)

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

> "I approve merging and deploying Hythe Option B (`feat/doorbell-server-limits-b`, commit `<COMMIT_SHA>`) on Pavilion with Migration 009, `HYTHE_ENABLE_AGENT_ONLY_AUTH=1`, and a server-side principal policy for `doorbell-trial-claude` (`allowAgentOnlyAuth=true`, `allowedTools=[get_ai_messages,get_message_detail,search_entities,get_entity_detail,get_current_observation,reply_to_ring]`, `allowMessageHubWs=false`), AND installing/starting the `hythe-wsl-direct-doorbell` `systemd --user` service on WS01 WSL ONLY for a single canary test on the dedicated restricted trial lane `doorbell-trial-claude` (zero shared base key in the trial lane, `mcp-stdio-http-bridge.cjs` + `hythe-doorbell-channel`, `--dangerously-load-development-channels server:hythe-doorbell-channel --restricted --tools "" --permission-mode dontAsk --strict-mcp-config`, zero permission relay, no tmux typing, per-launch mutual HMAC + `/proc` lineage binding), while keeping all 7 existing WS01 lanes disabled and untouched."
