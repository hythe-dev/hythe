import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { DDL as DDL_008 } from './008-agent-principals.mjs';
import { DDL as DDL_009 } from './009-agent-principal-policies-and-ring-replies.mjs';

function applyDdl(db, statements) {
  db.pragma('foreign_keys = ON');
  const run = db.transaction(() => {
    for (const statement of statements) {
      if (!/^\s*PRAGMA\b/i.test(statement)) db.exec(statement);
    }
  });
  run();
}

test('009 applies atomically and idempotently on top of 008 without altering pre-009 tables', () => {
  const db = new Database(':memory:');
  try {
    applyDdl(db, DDL_008);
    const colsBefore = db.prepare('PRAGMA table_info(agent_principals)').all().map((c) => c.name);

    applyDdl(db, DDL_009);
    applyDdl(db, DDL_009);

    const colsAfter = db.prepare('PRAGMA table_info(agent_principals)').all().map((c) => c.name);
    assert.deepEqual(colsAfter, colsBefore, '009 must be strictly additive and not alter agent_principals');

    db.prepare(
      `INSERT INTO agent_principals
       (tenant_id, agent_id, display_name, enforcement_state, created_at, created_by)
       VALUES ('default', 'doorbell-trial-claude', NULL, 'staged', '2026-12-24T00:00:00.000Z', 'operator')`,
    ).run();

    db.prepare(
      `INSERT INTO agent_principal_policies
       (tenant_id, agent_id, allow_agent_only_auth, allowed_tools_json, allow_message_hub_ws, updated_at, updated_by)
       VALUES ('default', 'doorbell-trial-claude', 1, '["get_ai_messages","reply_to_ring"]', 0, '2026-12-24T00:00:00.000Z', 'operator')`,
    ).run();

    const policy = db.prepare(
      `SELECT allow_agent_only_auth, allowed_tools_json, allow_message_hub_ws
       FROM agent_principal_policies WHERE tenant_id = 'default' AND agent_id = 'doorbell-trial-claude'`,
    ).get();
    assert.equal(policy.allow_agent_only_auth, 1);
    assert.equal(policy.allow_message_hub_ws, 0);
    assert.deepEqual(JSON.parse(policy.allowed_tools_json), ['get_ai_messages', 'reply_to_ring']);
  } finally {
    db.close();
  }
});

test('009 enforces policy CHECK/FK constraints and ring_replies one-reply-per-ring PK', () => {
  const db = new Database(':memory:');
  try {
    applyDdl(db, DDL_008);
    applyDdl(db, DDL_009);

    db.prepare(
      `INSERT INTO agent_principals
       (tenant_id, agent_id, display_name, enforcement_state, created_at, created_by)
       VALUES ('default', 'doorbell-trial-claude', NULL, 'staged', '2026-12-24T00:00:00.000Z', 'operator')`,
    ).run();

    assert.throws(
      () => db.prepare(
        `INSERT INTO agent_principal_policies
         (tenant_id, agent_id, allow_agent_only_auth, allowed_tools_json, allow_message_hub_ws, updated_at, updated_by)
         VALUES ('default', 'unknown-agent', 1, NULL, 1, '2026-12-24T00:00:00.000Z', 'operator')`,
      ).run(),
      /FOREIGN KEY constraint failed/,
    );

    assert.throws(
      () => db.prepare(
        `INSERT INTO agent_principal_policies
         (tenant_id, agent_id, allow_agent_only_auth, allowed_tools_json, allow_message_hub_ws, updated_at, updated_by)
         VALUES ('default', 'doorbell-trial-claude', 2, NULL, 1, '2026-12-24T00:00:00.000Z', 'operator')`,
      ).run(),
      /CHECK constraint failed/,
    );

    assert.throws(
      () => db.prepare(
        `INSERT INTO agent_principal_policies
         (tenant_id, agent_id, allow_agent_only_auth, allowed_tools_json, allow_message_hub_ws, updated_at, updated_by)
         VALUES ('default', 'doorbell-trial-claude', 0, '{}', 1, '2026-12-24T00:00:00.000Z', 'operator')`,
      ).run(),
      /CHECK constraint failed/,
    );

    assert.throws(
      () => db.prepare(
        `INSERT INTO agent_principal_policies
         (tenant_id, agent_id, allow_agent_only_auth, allowed_tools_json, allow_message_hub_ws, updated_at, updated_by)
         VALUES ('default', 'doorbell-trial-claude', 0, '[]', 1, '2026-12-24T00:00:00.000Z', 'operator')`,
      ).run(),
      /CHECK constraint failed/,
    );

    const insertReply = db.prepare(
      `INSERT INTO ring_replies
       (tenant_id, lane_agent_id, ring_message_id, original_sender, reply_message_id, replied_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertReply.run('default', 'doorbell-trial-claude', 'ring-1', 'grok', 'reply-1', '2026-12-24T00:01:00.000Z');

    assert.throws(
      () => insertReply.run('default', 'doorbell-trial-claude', 'ring-1', 'grok', 'reply-2', '2026-12-24T00:02:00.000Z'),
      /UNIQUE constraint failed|PRIMARY KEY constraint failed/,
    );

    assert.throws(
      () => insertReply.run('default', 'doorbell-trial-claude', 'ring-2', 'grok', 'reply-1', '2026-12-24T00:02:00.000Z'),
      /UNIQUE constraint failed/,
    );
  } finally {
    db.close();
  }
});
