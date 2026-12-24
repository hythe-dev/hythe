#!/usr/bin/env bash
# TEMPLATE ONLY — DO NOT RUN WITHOUT TOMAS'S EXPLICIT APPROVAL.
# Launches the dedicated restricted trial lane (`doorbell-trial-claude`) via the trusted
# `trial-launcher.js` supervisor (HYT-47):
#   - Validates `settings.json` (rejecting hooks/plugins/extra keys), `mcp-config.json`
#     (Option B: requiring standard `mcp-stdio-http-bridge.cjs` with `HYTHE_AGENT_KEY_FILE`
#     ONLY — NO shared base key, NO `--api-key-file`, NO `.neural_api_key`, NO `start-hythe-mcp.sh`),
#     and this script before spawning anything.
#   - Strips ALL Hythe API/agent secret env vars from the spawned Claude process environment.
#   - Generates a fresh ephemeral per-launch `launchId` + 256-bit `sessionSecret` for
#     mutual HMAC request/response auth and writes mode-0600 `bindingRecordFile` + `statusFile`.
#   - Spawns `claude` directly (no shell) with pinned restricted flags:
#       --restricted --tools "" --permission-mode dontAsk --disable-slash-commands
#       --strict-mcp-config --dangerously-load-development-channels server:hythe-doorbell-channel
#       --mcp-config ... --settings ... --allowedTools ... --disallowedTools ...
#   - Ties the binding record lifetime to the spawned session (deletes on exit).
#   - Pair with a Hythe agent credential scoped ONLY to:
#       agent:self, message:read, message:send, memory:read
#     AND an Option B server-side principal policy (`allowAgentOnlyAuth=true`,
#     `allowedTools=[get_ai_messages,get_message_detail,search_entities,get_entity_detail,get_current_observation,reply_to_ring]`,
#     `allowMessageHubWs=false`).
#   - Run inside a dedicated tmux server (`tmux -L hythe-doorbell-trial`, separate from `devfleet`)
#     and attach read-only (`-r`) outside the one-time dev-channel confirmation so nobody types `!`.
set -euo pipefail

HYTHE_REPO="${HYTHE_REPO_DIR:-$HOME/projects/hythe}"
TRIAL_DIR="${HYTHE_TRIAL_CONFIG_DIR:-$HOME/.config/hythe/doorbell-trial}"
STATE_DIR="${HYTHE_DOORBELL_STATE_DIR:-$HOME/.local/state/hythe-wsl-direct-doorbell}"

exec node "${HYTHE_REPO}/clients/wsl-direct-doorbell/dist/trial-launcher.js" \
  --agent-id "doorbell-trial-claude" \
  --socket "${STATE_DIR}/channels/doorbell-trial-claude.sock" \
  --binding-record-file "${STATE_DIR}/channels/doorbell-trial-claude.launch.json" \
  --status-file "${STATE_DIR}/channels/doorbell-trial-claude.status.json" \
  --settings-file "${TRIAL_DIR}/settings.json" \
  --mcp-config-file "${TRIAL_DIR}/mcp-config.json" \
  --launch-script-file "${TRIAL_DIR}/launch-trial-lane.sh" \
  "$@"
