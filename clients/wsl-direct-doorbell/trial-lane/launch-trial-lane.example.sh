#!/usr/bin/env bash
# TEMPLATE ONLY — DO NOT RUN WITHOUT TOMAS'S EXPLICIT APPROVAL.
# Launches the dedicated enforced read-and-reply-only trial lane (`doorbell-trial-claude`)
# using Claude Code 2.1.357 hard restrictions:
#   - NO shell, NO file reads/writes, NO web fetch, NO subagents (`--restricted --tools ""`)
#   - NO interactive approval prompts (`--permission-mode dontAsk`; refuses bypassPermissions)
#   - ONLY the single Hythe MCP server (`--strict-mcp-config --mcp-config ...`)
#   - ONLY Hythe read tools + `send_ai_message` allowed (`--settings`, `--allowedTools`, `--disallowedTools`)
#   - Pair with a Hythe agent credential scoped ONLY to:
#       agent:self, message:read, message:send, memory:read
#     (NO memory:write, NO state:write, NO admin, NO wildcard).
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
  --mcp-config "$MCP_CONFIG_FILE" \
  --settings "$SETTINGS_FILE" \
  --allowedTools "$ALLOWED_TOOLS" \
  --disallowedTools "$DISALLOWED_TOOLS" \
  --append-system-prompt "You are doorbell-trial-claude (enforced read-and-reply-only trial lane). On a [HYTHE RING] message, call get_message_detail for the exact messageId, read it, and reply once via send_ai_message citing the exact messageId. Never attempt shell, file, or write operations."
