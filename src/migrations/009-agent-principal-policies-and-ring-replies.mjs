/**
 * Migration 009 — server-controlled per-principal access policies and
 * transactional one-reply-per-ring ledger (`reply_to_ring`, HYT-47 Option B).
 *
 * Strictly additive DDL only (leaves all pre-009 tables, including
 * `agent_principals`, `agent_credentials`, and `ai_messages`, untouched so
 * previous server releases such as `61d3c769` can still open a migrated DB).
 *
 * Policies are OFF BY DEFAULT: a principal with no `agent_principal_policies`
 * row keeps existing base-key auth, the default tool set, and default Message
 * Hub WebSocket behavior.
 */

export const DDL = [
  `PRAGMA foreign_keys = ON`,
  `CREATE TABLE IF NOT EXISTS agent_principal_policies (
     tenant_id TEXT COLLATE BINARY NOT NULL,
     agent_id TEXT COLLATE BINARY NOT NULL,
     allow_agent_only_auth INTEGER NOT NULL DEFAULT 0
       CHECK (allow_agent_only_auth IN (0, 1)),
     allowed_tools_json TEXT
       CHECK (
         allowed_tools_json IS NULL
         OR (
           json_valid(allowed_tools_json)
           AND json_type(allowed_tools_json) = 'array'
           AND json_array_length(allowed_tools_json) BETWEEN 1 AND 64
         )
       ),
     allow_message_hub_ws INTEGER NOT NULL DEFAULT 1
       CHECK (allow_message_hub_ws IN (0, 1)),
     updated_at TEXT NOT NULL,
     updated_by TEXT NOT NULL,
     PRIMARY KEY (tenant_id, agent_id),
     FOREIGN KEY (tenant_id, agent_id)
       REFERENCES agent_principals(tenant_id, agent_id)
       ON UPDATE RESTRICT ON DELETE RESTRICT
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS ring_replies (
     tenant_id TEXT COLLATE BINARY NOT NULL,
     lane_agent_id TEXT COLLATE BINARY NOT NULL,
     ring_message_id TEXT COLLATE BINARY NOT NULL,
     original_sender TEXT COLLATE BINARY NOT NULL,
     reply_message_id TEXT COLLATE BINARY NOT NULL UNIQUE,
     replied_at TEXT NOT NULL,
     PRIMARY KEY (tenant_id, lane_agent_id, ring_message_id)
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_ring_replies_reply_id
     ON ring_replies (tenant_id, reply_message_id)`,
];

const invokedDirectly = process.argv[1]
  && new URL(import.meta.url).pathname === process.argv[1];
if (invokedDirectly) {
  process.stderr.write(
    'Migration 009 is additive runtime DDL and is not directly executable. '
    + 'Use the reviewed offline agent-credential operator workflow (hythe-agent-auth set-policy).\n',
  );
  process.exitCode = 2;
}
