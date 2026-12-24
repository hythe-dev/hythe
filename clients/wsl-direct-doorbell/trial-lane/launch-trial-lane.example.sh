#!/usr/bin/env bash
# TEMPLATE ONLY — DO NOT RUN WITHOUT TOMAS'S EXPLICIT APPROVAL.
# Launches the dedicated restricted trial lane (`doorbell-trial-claude`) using
# Claude Code 2.1.357 native MCP Channel push (NO tmux typing, NO permission relay):
#   - NO shell, NO file reads/writes, NO web fetch, NO subagents (`--restricted --tools ""`)
#   - NO interactive approval prompts (`--permission-mode dontAsk`; refuses bypassPermissions)
#   - ONLY the two explicitly declared MCP servers (`hythe` + `hythe-doorbell-channel`)
#     via `--strict-mcp-config --mcp-config ...`
#   - Enables custom local channel push via `--dangerously-load-development-channels server:hythe-doorbell-channel`
#     (during Anthropic preview this flag bypasses only the custom-channel allowlist; it does NOT
#     bypass Claude tool permissions, `--restricted`, `--permission-mode dontAsk`, or org policy).
#   - Pair with a Hythe agent credential scoped ONLY to:
#       agent:self, message:read, message:send, memory:read
#     (NO memory:write, NO state:write, NO admin, NO wildcard).
#   - HONEST SCOPE NOTE: `send_ai_message` + `message:send` still allows sending new messages as
#     well as replies; argument-level reply-only enforcement requires a separate constrained bridge.
set -euo pipefail

TRIAL_DIR="${HYTHE_TRIAL_CONFIG_DIR:-$HOME/.config/hythe/doorbell-trial}"
SETTINGS_FILE="${TRIAL_DIR}/settings.json"
MCP_CONFIG_FILE="${TRIAL_DIR}/mcp-config.json"

ALLOWED_TOOLS="mcp__hythe__get_ai_messages,mcp__hythe__get_message_detail,mcp__hythe__search_entities,mcp__hythe__get_entity_detail,mcp__hythe__get_current_observation,mcp__hythe__send_ai_message"
DISALLOWED_TOOLS="Bash,Edit,Write,MultiEdit,NotebookEdit,Read,Glob,Grep,WebFetch,WebSearch,Agent,Task,mcp__hythe__create_entities,mcp__hythe__add_observations,mcp__hythe__create_relations,mcp__hythe__delete_entity,mcp__hythe__archive_messages,mcp__hythe__register_agent,mcp__hythe__unregister_agent,mcp__hythe__checkpoint"

exec claude \
  --restricted \
  --tools "" \
  --permission-mode dontAsk \
  --disable-slash-commands \
  --strict-mcp-config \
  --dangerously-load-development-channels server:hythe-doorbell-channel \
  --mcp-config "$MCP_CONFIG_FILE" \
  --settings "$SETTINGS_FILE" \
  --allowedTools "$ALLOWED_TOOLS" \
  --disallowedTools "$DISALLOWED_TOOLS" \
  --append-system-prompt "You are doorbell-trial-claude (restricted read-and-reply trial lane). On a [HYTHE RING] channel notification, call get_message_detail for the exact messageId, read it, and reply once to the original sender via send_ai_message citing the exact messageId. Never attempt shell, file, or write operations."
