#!/usr/bin/env bash
# TEMPLATE ONLY — DO NOT RUN WITHOUT TOMAS'S EXPLICIT APPROVAL.
# Launches the dedicated restricted trial lane (`doorbell-trial-claude`) via the trusted
# `trial-launcher.js` supervisor (Rev 4 / N1):
#   - Validates `settings.json` (rejecting hooks/plugins/extra keys), `mcp-config.json`,
#     and this script before spawning anything.
#   - Generates a fresh ephemeral per-launch `launchId` + 256-bit `sessionSecret` for
#     mutual HMAC request/response auth and writes the mode-0600 `bindingRecordFile`
#     with the spawned session's PID and kernel `/proc/<pid>/stat` start-time ticks.
#   - Spawns `claude` directly (no shell) with pinned restricted flags:
#       --restricted --tools "" --permission-mode dontAsk --disable-slash-commands
#       --strict-mcp-config --dangerously-load-development-channels server:hythe-doorbell-channel
#       --mcp-config ... --settings ... --allowedTools ... --disallowedTools ...
#   - Ties the binding record lifetime to the spawned session (deletes on exit).
#   - Pair with a Hythe agent credential scoped ONLY to:
#       agent:self, message:read, message:send, memory:read
#   - TRUST BOUNDARY NOTE: Operates within the same-UID Linux user trust boundary.
#   - HONEST SCOPE NOTE: `send_ai_message` + `message:send` still allows sending new messages
#     as well as replies; argument-level reply-only enforcement requires a separate constrained bridge.
set -euo pipefail

HYTHE_REPO="${HYTHE_REPO_DIR:-$HOME/projects/hythe}"
TRIAL_DIR="${HYTHE_TRIAL_CONFIG_DIR:-$HOME/.config/hythe/doorbell-trial}"
STATE_DIR="${HYTHE_DOORBELL_STATE_DIR:-$HOME/.local/state/hythe-wsl-direct-doorbell}"

exec node "${HYTHE_REPO}/clients/wsl-direct-doorbell/dist/trial-launcher.js" \
  --agent-id "doorbell-trial-claude" \
  --socket "${STATE_DIR}/channels/doorbell-trial-claude.sock" \
  --binding-record-file "${STATE_DIR}/channels/doorbell-trial-claude.launch.json" \
  --settings-file "${TRIAL_DIR}/settings.json" \
  --mcp-config-file "${TRIAL_DIR}/mcp-config.json" \
  --launch-script-file "${TRIAL_DIR}/launch-trial-lane.sh"
