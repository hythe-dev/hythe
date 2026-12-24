import type Database from 'better-sqlite3';

// Single-source additive DDL used by runtime and migration tests.
// @ts-ignore -- checked .mjs export, copied to dist by TypeScript.
import { DDL as DDL_008 } from '../migrations/008-agent-principals.mjs';
// @ts-ignore -- checked .mjs export, copied to dist by TypeScript.
import { DDL as DDL_009 } from '../migrations/009-agent-principal-policies-and-ring-replies.mjs';

/**
 * Additive, identity-only schema (008) plus server-controlled per-principal
 * policies and transactional one-reply-per-ring ledger (009, HYT-47 Option B).
 * Registrations remain liveness/presentation records and are intentionally not
 * a credential or authorization source.
 */
export const AGENT_PRINCIPAL_DDL = [
  ...(DDL_008 as readonly string[]),
  ...(DDL_009 as readonly string[]),
].filter((statement) => !/^\s*PRAGMA\b/i.test(statement));

export function applyAgentPrincipalSchema(db: Database.Database): void {
  db.pragma('foreign_keys = ON');
  const apply = db.transaction(() => {
    for (const statement of AGENT_PRINCIPAL_DDL) db.exec(statement);
  });
  apply();
}
