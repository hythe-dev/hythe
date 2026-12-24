# Option B Server-Side Enforcement & Credential Isolation Architecture (HYT-47)

> **STATUS:** Built and verified in isolated tests on local branch `feat/doorbell-server-limits-b`
> (Option B selected by Claude at 2:46 PM CT and approved for draft build by Tomas at 2:47 PM CT).
> **NOT merged, NOT deployed to Pavilion, NOT installed on WS01.**

---

## 1. Why Option B Was Needed (Pre-Option-B Server Boundary)

On `origin/main` (`61d3c769`):
1. `src/unified-neural-mcp-server.ts` mounted `authMiddleware` unconditionally before
   `createAgentCredentialMiddleware`.
2. `src/middleware/security.ts` required valid base authentication (an accepted Auth0 JWT,
   a tenant API key when `MULTI_TENANT_ENABLED=true`, or the deployment `API_KEY`/`NEURAL_API_KEY`
   via `x-api-key` or non-JWT `Authorization: Bearer`), rejecting requests lacking base auth with
   HTTP `401 API_KEY_MISSING`.
3. `src/agent-auth/middleware.ts` refused `X-Hythe-Agent-Key` without an already-authenticated
   base `requestContext` with HTTP `401 AGENT_BASE_AUTH_REQUIRED`.

As a result, any API-key client bridge had to hold the shared deployment `API_KEY`
(`~/.neural_api_key`), and client-side tool/reply enforcement sat inside the same Linux UID
as Claude.

---

## 2. How Option B Enforces Limits Inside the Hythe Server

All tool, credential, and reply-once limits are now enforced authoritatively in the Hythe server:

1. **Narrow Per-Agent Credential Path (OFF BY DEFAULT):**
   - Controlled globally by `HYTHE_ENABLE_AGENT_ONLY_AUTH=1` (unset / `0` = completely disabled).
   - Controlled per principal in SQLite (`agent_principal_policies.allow_agent_only_auth = 1`),
     configured only via the offline operator CLI (`hythe-agent-auth set-policy`), never by any
     client request or header.
   - Activates ONLY when:
     - `HYTHE_ENABLE_AGENT_ONLY_AUTH === '1'`,
     - NO base credential header/query (`x-api-key`, `Authorization`, `api_key`) was presented
       (even empty or whitespace-only supplied base credentials **never** fall back to agent-only
       auth),
     - `X-Hythe-Agent-Key` verifies against an active credential in `agent_credentials`,
     - in multi-tenant mode (`MULTI_TENANT_ENABLED=true`), the principal's tenant exists and
       resolves in `TenantManager` (deleted/missing tenants fail closed on HTTP, fresh WS upgrade,
       and existing WS connections),
     - the principal's policy has `allowAgentOnlyAuth === true`, AND
     - the route is strictly in the narrow allowlist: `POST /mcp`, `GET /agent/whoami`,
       `GET /api/tools`, or `POST /api/tools/:toolName` (all other HTTP routes return
       `403 AGENT_ONLY_ROUTE_FORBIDDEN`).
   - Every other client and auth mode (`observe`, `required`, base API key, tenant key, JWT)
     works identically to `main`.

2. **Server-Side Per-Principal Tool Allowlist (`tools/list`, `tools/call`, `/api/tools`, Message Hub WS):**
   - Stored in `agent_principal_policies.allowed_tools_json`.
   - For `doorbell-trial-claude`, configured to the exact 6-tool set (`DOORBELL_TRIAL_ALLOWED_TOOLS`):
     1. `get_ai_messages`
     2. `get_message_detail`
     3. `search_entities`
     4. `get_entity_detail`
     5. `get_current_observation`
     6. `reply_to_ring`
   - `tools/list` and `GET /api/tools` return **only** those 6 tools for that principal.
     Principals without an `allowed_tools` policy keep the exact unchanged default tool set
     (and do NOT see `reply_to_ring` unless explicitly allowed).
   - Direct `tools/call` or `POST /api/tools/:toolName` for any other tool (`begin_session`,
     `end_session`, `resume`, `discover_related_context`, `get_agent_status`,
     `get_entity_neighborhood`, `set_agent_identity`, `send_ai_message`, `archive_messages`,
     `create_entities`, `add_observations`, `register_agent`, `unregister_agent`, `checkpoint`,
     etc.) is rejected at `bindAgentInvocation()` with `403 AGENT_TOOL_NOT_ALLOWED` (JSON-RPC `-32003`).
   - `resources/read` and `resources/templates/list` also respect `allowedTools` (e.g., blocking
     `engram://snapshot/*` and `engram://handoff/*` when `resume` is not allowed).
   - **Message Hub WebSocket (`src/message-hub/websocket-server.ts`):**
     - Refuses upgrade whenever `policy.allowMessageHubWs === false` OR `get_ai_messages` is not
       allowed — even if a caller also presents the shared base key.
     - When `HYTHE_ENABLE_AGENT_ONLY_AUTH=1` and `policy.allowAgentOnlyAuth && policy.allowMessageHubWs`,
       supports narrow agent-only WS upgrade, enforces own-mailbox subscription only, and suppresses
       other agents' `agent.online`/`agent.offline` presence broadcasts unless `get_agent_status`
       is in `allowedTools`.

3. **Single-Transaction `reply_to_ring(messageId, body)`:**
   - Implemented in `MemoryManager.replyToRing()` inside ONE SQLite `BEGIN IMMEDIATE` transaction.
   - Rejects any argument other than `messageId` and `body` (no `to`, `recipient`, `broadcast`,
     `wakeTarget`, or `from` overrides).
   - Verifies inside the transaction that `messageId` exists in `ai_messages` for `tenant_id`,
     is addressed directly to the authenticated `laneAgentId` (never broadcast `*`), is active
     (not archived or superseded), and has a valid non-self original sender.
   - Enforces at-most-one reply per ring via `PRIMARY KEY (tenant_id, lane_agent_id, ring_message_id)`
     in `ring_replies` AND inserts the reply into `ai_messages` (`message_type = 'response'`,
     `priority = 'normal'`, `to_agent = original.from_agent`, ZERO `wake_outbox` enqueue) in the
     same transaction.
   - Even after a client timeout, crash, concurrent duplicate call, or post-commit error, SQLite's
     PK constraint makes a second reply impossible (`RING_ALREADY_REPLIED`).

4. **Custom Client Bridge Dropped (Zero Schema Drift):**
   - Because Option B enforces auth, the 6-tool allowlist, and transactional `reply_to_ring`
     inside Hythe, the custom client bridge (`trial-hythe-bridge.ts`), client ring ledger
     (`ring-ledger.ts`), and Option A IPC prototype (`constrained-bridge-ipc.ts`) are no longer
     needed and have been removed.
   - The trial lane now uses Hythe's standard `mcp-stdio-http-bridge.cjs` with:
     - `HYTHE_AGENT_ID=doorbell-trial-claude`
     - `HYTHE_AGENT_KEY_FILE=/home/tomcat65/.config/hythe/credentials/doorbell-trial-claude.key`
     - `HYTHE_DISABLE_AUTO_REGISTER=1`
     - **ZERO** shared base key (`-u API_KEY -u HYTHE_API_KEY -u ENGRAM_API_KEY -u HYTHE_API_KEY_FILE`)
   - Because `mcp-stdio-http-bridge.cjs` forwards `tools/list` and `tools/call` verbatim from the
     real server, the `get_entity_detail(name)` vs `{ ids, names, entity }` drift bug is eliminated
     structurally — and verified by a real-server + bridge child-process schema-drift test in
     `tests/contract-doorbell-option-b.test.ts`.

---

## 3. Delivered-Proof Decision & Admission Semantics for `reply_to_ring`

**Decision:** The Hythe server does **NOT** require a separate client-supplied "ring was delivered"
attestation before accepting `reply_to_ring(messageId, body)`.

**Exact Server-Side Semantics (Honest Scope):**
- `reply_to_ring(messageId, body)` accepts a reply to **any active direct message addressed to
  this authenticated principal**, including **unread or undelivered mail**.
- It does **NOT** prove that `DirectDoorbellService` physically delivered a ring to Claude, and
  it does **NOT** enforce the doorbell daemon's sender allowlist, `task`/`query` `messageType`
  filter, or 7-day freshness rule — specifically, direct `info` and `response` messages addressed
  to the principal **are** accepted as replyable rings.
- Inside the `BEGIN IMMEDIATE` transaction, the server authoritatively enforces:
  1. `messageId` exists in `ai_messages` for this tenant AND `to_agent` resolves to this principal
     (missing IDs and other principals' IDs both return a uniform `RING_NOT_FOUND` error so callers
     cannot probe message-ID existence in other mailboxes within the same tenant),
  2. the message is active (not archived or superseded) and has a valid non-self sender,
  3. **authoritative direct-vs-fan-out provenance:** routing, metadata provenance, wake gating,
     and receipts all share one authoritative server-derived `selectionMode` (`'direct' | 'broadcast' | 'capabilities'`).
     Messages routed via `broadcast: true`, `to: '*'`, or `toCapabilities` fan-out are refused
     (`RING_BROADCAST_NOT_REPLYABLE`). Explicit-recipient direct sends (`to: <lane>`, even if
     unused capability selectors were passed) record `deliveryMode: 'direct'` and remain replyable.
     **Legacy-row conservative rule:** ANY row lacking an authoritative `deliveryMode: 'direct'`
     (including **all** pre-Option-B historical rows, even pre-Option-B direct rows whose
     `original.requestedTo` named this lane, because pre-Option-B `main` `61d3c769` retained
     `original.requestedTo` on mixed `to + broadcast: true` fan-outs) is conservatively refused as
     `RING_PROVENANCE_AMBIGUOUS`. This tradeoff is acceptable because `doorbell-trial-claude` is a
     new dedicated trial lane with no pre-Option-B backlog, and every new direct message after
     deploy carries authoritative `deliveryMode: 'direct'`.
  4. **Release / Compatibility Note (`send_ai_message` unified `selectionMode`):** When an
     otherwise authorized sender calls `send_ai_message` combining an explicit direct target
     (`to: <agent>`), an unused capability selector (`toCapabilities` or `capabilities`), and an
     explicit `wakeTarget`, unified `selectionMode === 'direct'` now allows that wake to enqueue
     (where intermediate commit `c0774f97` suppressed it), and the tool receipt reports
     `selection.mode: "direct"` with `selection.capabilities: []` instead of `"capabilities"`.
     The restricted six-tool lane cannot invoke `send_ai_message`, and `reply_to_ring` never
     enqueues a wake.
  5. the reply recipient is forced to `original.from_agent` (never caller-chosen), `wakeTarget` is
     never permitted (zero `wake_outbox` enqueue), and
  6. `ring_replies` `PRIMARY KEY (tenant_id, lane_agent_id, ring_message_id)` guarantees at most
     one committed reply per message even across timeouts, crashes, or concurrent retries.

**Reasoning & Tradeoffs:**
1. A self-attested delivery proof from the lane itself adds zero security against a compromised
   lane, while requiring `DirectDoorbellService` to round-trip a delivery attestation to Pavilion
   before the lane can reply would create a distributed race condition and an uncertain crash
   window between channel write and server acknowledgement.
2. **Important Threat-Model Qualification (Same-UID WS01 Caveat):**
   - Option B's server-side limits hold **ONLY while the caller possesses just its scoped agent
     credential (`doorbell-trial-claude.key`)**.
   - While holding only that scoped credential, a compromised lane could still discover and reply
     once to unread/undelivered direct mail (including `info`/`response` messages) addressed to
     `doorbell-trial-claude` even if the local doorbell `OFF` file is set.
   - **However, Option B does NOT provide OS/filesystem/process isolation on WS01:** if an
     arbitrary compromised process running under the same Linux UID (`tomcat65`) reads the shared
     base key (`~/.neural_api_key`) from disk, it can omit its restricted agent credential and use
     the legacy base-only path in `observe` mode — bypassing Option B's per-principal limits
     entirely. That stronger OS/filesystem/process isolation requirement remains **OPEN** until a
     separate Linux user/filesystem boundary is provisioned on WS01 or Tomas explicitly accepts
     the weaker same-UID threat model.

---

## 4. What Still Needs the Shared Base Key (and Why)

- **Trial Claude lane (`claude` + `mcp-stdio-http-bridge.cjs` + `claude-channel-server.js`):**
  Holds **ZERO** shared base key (`~/.neural_api_key` is never configured, never passed, and
  explicitly rejected by `validateTrialLaneBundle`).
- **`DirectDoorbellService` daemon (`clients/wsl-direct-doorbell/src/doorbell-service.ts`):**
  Still requires `apiKeyFile` (`~/.neural_api_key`) for two architectural reasons:
  1. It is a multi-lane daemon designed to subscribe to Message Hub WS and inspect inbox metadata
     for up to 8 configured lanes under one process.
  2. Its Ring -> Reply verification (`checkLaneReplyCitingMessage`) queries the **original sender's**
     inbox (`get_ai_messages(agentId: originalSender, from: laneId)`) to confirm the lane's reply
     was persisted with `attributionSource: "credential"`. A single lane's scoped credential
     (`doorbell-trial-claude.key`) cannot read another agent's mailbox (`grok` or
     `claude-desktop-ws01`).
- **Same-UID WS01 Caveat (OPEN — Not OS Isolation):** Because both `DirectDoorbellService` and the
  trial Claude lane currently run under `tomcat65`, `~/.neural_api_key` remains readable on disk by
  any `tomcat65` process even though the trial lane config never loads or passes it. Option B
  reduces credential distribution and constrains requests made with `doorbell-trial-claude.key`
  without requiring WS01 `sudo`, but it does **not** contain a same-UID process that reads
  `~/.neural_api_key` and uses the legacy base-only path in `observe` mode. Stronger OS/filesystem
  isolation remains **OPEN**.

---

## 5. Schema Migration 009, Backup, Rollback & Backward Compatibility

- **Migration file:** `src/migrations/009-agent-principal-policies-and-ring-replies.mjs`
- **Additive-only DDL:** Adds two new tables only:
  - `agent_principal_policies` (FK to `agent_principals`, strict CHECK constraints)
  - `ring_replies` (`PRIMARY KEY (tenant_id, lane_agent_id, ring_message_id)`, `reply_message_id UNIQUE`)
  - **ZERO** changes to pre-009 tables (`agent_principals`, `agent_credentials`, `ai_messages`,
    `entities`, `observations`, `wake_outbox`, etc.).
- **Backup & Rollback Path:**
  1. Stop Hythe (`engram-v1`) once during the approved deploy window and take a verified SQLite
     backup (`sqlite3 ... ".backup ..."` + row count check).
  2. Apply Migration 009 + configure `doorbell-trial-claude` policy offline via `hythe-agent-auth set-policy`:
     ```bash
     node dist/agent-auth/operator.js set-policy \
       --db /path/to/hythe.db \
       --tenant-id default \
       --agent-id doorbell-trial-claude \
       --actor <operator-actor> \
       --allow-agent-only-auth true \
       --allow-message-hub-ws false \
       --allow-tool get_ai_messages \
       --allow-tool get_message_detail \
       --allow-tool search_entities \
       --allow-tool get_entity_detail \
       --allow-tool get_current_observation \
       --allow-tool reply_to_ring
     ```
  3. Start new Hythe image with `HYTHE_ENABLE_AGENT_ONLY_AUTH=1`.
  4. **Emergency rollback to `main` (`61d3c769`):** Stop container, switch back to previous image
     digest + saved `runtime.env` (without `HYTHE_ENABLE_AGENT_ONLY_AUTH`), start container.
     No destructive DB restore is required because `61d3c769` opens a 009-migrated database cleanly
     (ignoring the two new tables), all existing credentials/entities/messages continue working,
     and any agent-only lane without a base key fails closed (`401 API_KEY_MISSING`).
     (If a full pre-migration DB restore is ever desired, restore the verified SQLite backup taken
     before Migration 009.)
