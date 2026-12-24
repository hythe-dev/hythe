# Hythe Direct Doorbell for WS01 WSL Lanes

A small, outbound-only Node.js/TypeScript service that listens to Hythe's Message Hub WebSocket (`port 3004`) on behalf of allowlisted WSL `tmux -L devfleet` agent lanes and types **one fixed single-line ring pointer** into an idle agent pane — never message text, never previews, never over Tomas's input, and never into a dead pane or bare shell.

> **STATUS:** Build & isolated test artifact only. Do **NOT** install or enable the `systemd --user` service without Tomas's explicit approval.

## Architecture & Security Properties

1. **Outbound-only, zero listening ports:** Maintains one outbound WebSocket connection per enabled allowlisted lane (`ws://<hythe-host>:3004`).
2. **Header-only auth (`0400`/`0600` files):**
   - Reads `x-api-key` from an owner-only regular file (`0400` or `0600`, non-symlink, same UID) and optional per-lane `x-hythe-agent-key` from an owner-only `0400`/`0600` file.
   - Refuses any secret file whose mode is not `0400`/`0600` or is a symlink.
   - Never puts secrets in query parameters, CLI `argv`, logs, or tmux panes.
3. **Zero message-body leakage:**
   - Immediately discards `content.preview` from `message.new` WebSocket events; extracts `messageId` only.
   - Fetches authoritative message metadata via Hythe MCP HTTP `POST /mcp` (`get_message_detail` with `markAsRead: false`) and immediately discards `content`, `summary`, and `metadata`.
   - Structured JSONL logs use an explicit safe-key allowlist and never contain message text, previews, or secrets.
4. **Strict Ring Gate (ALL required):**
   - Target lane is allowlisted and `enabled: true`
   - Recipient `to` matches the lane's `agentId`
   - Sender (`authoredBy` / `from`) is in `allowedSenders` (default: `claude-desktop-ws01`, `grok`)
   - `attributionSource === "credential"`
   - `messageType` is `"task"` or `"query"` (never `"response"` or `"info"`, preventing agent-to-agent loops)
5. **Pane Safety & ANSI Ghost-Text Detection:**
   - Queries `tmux -L <socket> display-message -p -t <target> '#{pane_dead}\t#{pane_current_command}\t#{pane_in_mode}'`.
   - Refuses dead panes (`pane_dead != 0`), bare shells (`bash`, `sh`, `zsh`, etc.), and unexpected commands. Holds on tmux copy-mode (`pane_in_mode != 0`).
   - Captures the pane with ANSI escapes (`tmux capture-pane -e -p`) and parses SGR attributes after the prompt marker (`❯`, `›`, `>`) so Claude Code dim/faint (`\x1b[2m`) or muted-gray ghost suggestions are **not** mistaken for typed input, while real user-typed text **is** detected and respected.
   - Types only when idle with an empty input box using literal single-line `tmux send-keys -l` + short pause + `Enter`.
6. **Reliability & Controls:**
   - Per-lane FIFO pending queue; polls tmux **only while a ring is pending**, bounded by `maxHoldMs` (default 5 min).
   - Durable `messageId` dedupe file (`0600`, atomic temp+fsync+rename) surviving service restarts.
   - Heartbeat (`{"type":"heartbeat"}`) every 22s (well under Message Hub's 60s timeout) + exponential backoff reconnect with jitter.
   - **Exactly ONE** catch-up inbox read (`get_ai_messages` unread with `markAsRead: false` + `get_message_detail` with `markAsRead: false`) after each reconnect — no periodic polling scanner.
   - Sliding-window rate limit: max **6 rings/hour per lane**.
   - Single off-switch sentinel file (`~/.local/state/hythe-wsl-direct-doorbell/OFF`) checked before every delivery.

## Default Lane Table

| Lane (`agentId`) | `tmuxTarget` | Default | Expected Cmd | Limits in Fixed Ring Line |
| --- | --- | --- | --- | --- |
| `claude-hythe` | `claude-hythe:0.0` | **enabled** | `claude` | Ask Tomas first *(when run with `ccy`; set `permissionBypassing: false` if not)* |
| `codex-hythe` | `codex-hythe:0.0` | **enabled** | `codex` | Ask Tomas first |
| `agy-hythe` | `agy-hythe:0.0` | **enabled** | `agy` | Ask Tomas first |
| `claude-portal` | `claude-portal:0.0` | disabled | `claude` | Read-and-reply only |
| `codex-portal` | `codex-portal:0.0` | disabled | `codex` | Read-and-reply only + ask Tomas first |
| `claude-ascend` | `ascend-site:0.0` | disabled | `claude` | Read-and-reply only |
| `codex-ascend` | `ascend-site:1.0` | disabled | `codex` | Read-and-reply only + ask Tomas first |

## Build & Isolated Tests

From the repository root:

```bash
# Typecheck and compile the doorbell service
npx tsc -p clients/wsl-direct-doorbell/tsconfig.json

# Run all 13 isolated tests (uses throwaway tmux socket + mock WS/HTTP, NEVER touches devfleet or Pavilion)
node clients/wsl-direct-doorbell/test/doorbell.test.mjs
```

## Install Steps (User-Level `systemd --user`, No `sudo` — Only After Tomas Approves)

1. Build the compiled JS from your clean `main` checkout on WS01 WSL:
   ```bash
   cd ~/projects/hythe
   npm ci
   npx tsc -p clients/wsl-direct-doorbell/tsconfig.json
   ```
2. Create protected config and state directories (`0700`):
   ```bash
   install -d -m 0700 ~/.config/hythe ~/.local/state/hythe-wsl-direct-doorbell ~/.config/systemd/user
   cp clients/wsl-direct-doorbell/config.example.json ~/.config/hythe/wsl-direct-doorbell.json
   chmod 0600 ~/.config/hythe/wsl-direct-doorbell.json
   ```
3. Verify `~/.neural_api_key` (and any optional per-lane `agentKeyFile`) is a non-symlink regular file with mode `0400` or `0600`:
   ```bash
   stat -c '%a %U %F %n' ~/.neural_api_key
   ```
4. *(Optional safety check)* Confirm `pane_current_command` in `tmux -L devfleet` matches each enabled lane's `expectedCommands` (if a lane launches via a wrapper whose process name is `node` rather than `claude`/`codex`/`agy`, note that before enabling rather than weakening bare-shell rejection).
5. Install the user unit template (updating the repo path and exact Node binary path from `which node`):
   ```bash
   cp clients/wsl-direct-doorbell/systemd/hythe-wsl-direct-doorbell.service \
      ~/.config/systemd/user/hythe-wsl-direct-doorbell.service
   # Edit ExecStart and WorkingDirectory to exact absolute paths (e.g. ~/.nvm/versions/node/v22.23.1/bin/node)
   systemctl --user daemon-reload
   ```
6. Start with the off-switch **ON** first, verify clean WS registration in `journalctl --user -u hythe-wsl-direct-doorbell`, then clear the off-switch:
   ```bash
   touch ~/.local/state/hythe-wsl-direct-doorbell/OFF
   systemctl --user enable --now hythe-wsl-direct-doorbell.service
   journalctl --user -u hythe-wsl-direct-doorbell -n 30 --no-pager
   # Once ws_registered appears for enabled lanes and Tomas approves live ringing:
   rm -f ~/.local/state/hythe-wsl-direct-doorbell/OFF
   ```

## Emergency Off Switch & Rollback Steps (No `sudo`)

- **Instant off switch (blocks all pane deliveries immediately without stopping WS):**
  ```bash
  touch ~/.local/state/hythe-wsl-direct-doorbell/OFF
  ```
- **Full rollback (stop, disable, and remove user unit):**
  ```bash
  touch ~/.local/state/hythe-wsl-direct-doorbell/OFF
  systemctl --user disable --now hythe-wsl-direct-doorbell.service
  rm -f ~/.config/systemd/user/hythe-wsl-direct-doorbell.service
  systemctl --user daemon-reload
  # Optional: remove config and state files (leaving ~/.neural_api_key untouched)
  rm -f ~/.config/hythe/wsl-direct-doorbell.json
  rm -rf ~/.local/state/hythe-wsl-direct-doorbell
  ```

## Proposed Approval Sentence for Tomas

> "I approve installing and starting the `hythe-wsl-direct-doorbell` `systemd --user` service on WS01 WSL (no sudo) from merged commit `<COMMIT_SHA>` for the first-set lanes (`claude-hythe`, `codex-hythe`, `agy-hythe`) on `tmux -L devfleet`, allowing only credential-attributed `task`/`query` messages from `claude-desktop-ws01` and `grok`, with the later-set lanes kept disabled."
