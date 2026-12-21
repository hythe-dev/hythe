# ADR-001 wake outbox: test contract v1

This is a **draft, test-only** implementation under Tomas's December 21, 2026
approval. It does not approve merge, deployment, Pavilion restart, workflow
activation, production credentials, public endpoints, or a real agent wake.
The authoritative decision record is HYTHE entity `hythe-doorbell-router`.

The contract was sent to `grok`, tagged `[for: Platform]`, before implementation
in message `913deb3c-24a8-4357-ae76-05b8562d0a3e`. Independent reviewer lane:
`claude-hythe`. Platform accepted the v1 shape in
`0bd89348-29f2-4a36-ac74-eacd24e6df5e`; its request for an explicit target
allowlist is included. End-to-end interoperability review is still open.

## Explicit bot selection

All Grok bots share mailbox identity `grok`. A direct send must explicitly set
`wakeTarget: "txgrok"`; the recipient alone never queues a wake. Broadcast and
capability-selected sends cannot queue one. Missing/unknown targets, unproven
senders, non-allowlisted senders/recipients, another tenant, inactive/expired
registrations, and endpoints that do not match the pinned route are ignored by
the wake subsystem. They do not prevent ordinary mail delivery.

This new request field is the **flagged routing proposal**, not a new identity
or permission grant. Platform must agree on how a future router authorizes bot
selection before anyone proposes a real wake. Message text is never consulted.
Sender eligibility comes from the verified request principal, never from a
caller-supplied attribution label. The principal must match the stored sender
and have `message:send`.

## Wire format

An eligible message creates one pointer row, keyed by its full UUID, inside the
same SQLite transaction as the message and any supersession updates. Its body
is serialized once and retained unchanged across delivery attempts:

```json
{
  "kind": "hythe-mail",
  "mode": "test",
  "wakeTarget": "txgrok",
  "to": "grok",
  "messageId": "12345678-1234-4234-8234-123456789abc",
  "from": "allowlisted-sender",
  "messageType": "task",
  "priority": "high",
  "sentAt": "2026-12-21T20:00:00.000Z",
  "idempotencyKey": "hythe:12345678-1234-4234-8234-123456789abc"
}
```

Those ten fields are the complete schema. There is no content, preview,
arbitrary metadata, credential, secret, or signature in the body. `sentAt` is
the persisted message timestamp converted to UTC ISO representation.

HTTP POST headers:

- `Content-Type: application/json`
- `Idempotency-Key`: equal to the body key
- `X-Hub-Signature-256`: `sha256=` followed by the lowercase hexadecimal
  HMAC-SHA256 of the **exact raw UTF-8 body bytes**, using the local test secret

Authenticate raw bytes before parsing; compare signatures in constant time.
Then reject extra/malformed fields, a mismatched key, a timestamp over 15 minutes
old, or a timestamp more than 60 seconds in the future. The receiver must commit
a unique message-ID claim before simulated dispatch, and persist the delivered
result before acknowledging success. `mode: "test"`
must never invoke an agent adapter.

The sender accepts only HTTP 200 with `Content-Type: application/json` and a
complete JSON receipt of at most 2048 bytes, matching the request's
`idempotencyKey`. Success is either `status: "delivered"` or
`status: "duplicate", delivered: true`; duplicate success is allowed only when
the receiver's durable winning row is already delivered. Missing, malformed,
oversized, incorrect-key or unproven success receipts remain retryable under
the same bounded attempt limit; they never mark the outbox delivered.

While the winning claim is pending, return HTTP 503 (`wake_in_progress`). A
failed receiver call returns HTTP 502 (`receiver_unavailable`); the next request
may atomically reclaim that failed claim, subject to the same cap and loop
guard. The receiver's outbound fake-call timeout is 1500 ms, below the sender's
2000 ms total deadline. A failed or pending claim is never a successful duplicate.

Delivery is at least once. A lost acknowledgment or expired worker lease can
cause a duplicate HTTP request; the receiver's durable ledger provides one
effect. Neither a successful HTTP response nor this queue changes
`clientsNotified`, `delivered_at`, or mailbox read state.

## Delivery and failure behavior

The worker is notified after a stored message commits and schedules timers only
for pending attempts or expired leases. It does not poll inboxes or unread state.
Startup recovers pending rows from the outbox. Each attempt claims a fenced,
30-second lease in an immediate SQLite transaction. The default/off mode makes
no wake-table writes and creates no worker timer.

There are at most five attempts, with retry delays of 1, 5, 30, and 120 seconds,
a 2-second total HTTP timeout, and a 15-minute expiration. Transport errors and
HTTP 408/429/5xx retry; other non-2xx statuses become terminal. Redirects are not
followed. Success receipts are buffered up to 2048 bytes and are never logged;
non-success bodies are discarded. Expired/exhausted jobs become
`dead`; committed mail is never removed by the worker. Active registration and
the endpoint pin are rechecked before dispatch.

**Storage failure tradeoff:** optional enqueue runs in a nested savepoint. If
that insert fails, the send retains its message and emits only the constant
`enqueue_failed` diagnostic. It cannot simultaneously guarantee an outbox row
for every message under storage failure and guarantee that an optional wake
never blocks mail. There is no reconciliation scanner in this draft. Disk-full
or other database failures that abort the enclosing mail transaction still
remain ordinary failed sends. The live design must explicitly settle this
tradeoff and its operator alerting before activation.

## Local configuration and verification

Only `HYTHE_WAKE_MODE=off` (the default) and `HYTHE_WAKE_MODE=test` exist. There
is no live mode. An invalid test configuration disables wakes without printing
its contents. Test mode additionally requires:

- `HYTHE_WAKE_TEST_ENDPOINT`: exact HTTP URL on numeric `127.0.0.1` with an
  explicit port; no URL credentials, query, fragment, DNS name, HTTPS/public URL,
  or redirects. The active `grok` registration must contain the same URL.
- `HYTHE_WAKE_TEST_SECRET`: a disposable local fixture of at least 32 characters,
  kept only in process memory/environment, never in queue rows or test reports.
- `HYTHE_WAKE_TEST_SENDERS`: comma-separated exact authenticated sender IDs.
- `HYTHE_WAKE_TEST_TARGETS`: explicit bot-selector allowlist, restricted to
  `txgrok` in this draft (the default). Other/empty lists cannot enable bots.
- `HYTHE_WAKE_TEST_TENANT`: the explicitly intended tenant, default `default`.

The recipient allowlist is restricted to `grok` and the selector to `txgrok` in
this draft. Do not provision a production registration or credential to test it.

```sh
npm run typecheck
npm run build
npm run test:wake-outbox
```

The focused suite uses disposable SQLite databases and a fake HTTP receiver
bound to numeric loopback. It does not use `NEURAL_URL` or the contract suite's
global server. It covers both real message entry paths, atomic rollback, missing
proof/allowlists/selector, raw-body signing, invalid signatures, lost replies,
durable duplicate receipts, bounded retries, expiry, lease recovery/fencing,
registration changes, default-off behavior, and payload confidentiality.

## Pavilion read-only check and remaining gates

Read-only inspection on December 21 found `engram-v1` running image
`hythe:pavilion-8cdbc91`, image ID
`sha256:69175481735ec932986f3a530bd9688f88dc33e694a64e231222dff0846a1e90`,
revision label `8cdbc919aeda65f009d0fe0643048c0ead578eb8`, with no code bind
mount and `HYTHE_AGENT_AUTH_MODE=observe`. Current fetched main is that revision.
Actual compiled source was read without entering or reading the message database:
the registration table includes `endpoint`, and the server resolves its auth
mode through the current agent-auth implementation. No production row, file,
configuration, credential, or service was changed.

The deployed `unified-server/memory/index.js`, `unified-neural-mcp-server.js`, and
`agent-auth/middleware.js` each exactly matched emitted main source after
removing only the source-map path comment. Their deployed SHA-256 hashes were,
respectively:

```text
dffcafb70141a53327ff3111a911e0a88488945e8b57afa7935db45bc24fc6c7
5dd3cdc11696645e2cb0d3a1205c12da10563565166cd8133de584e1e7e08523
ad27f27402b8c7285c3264b9185f7406ad210bdbbef96d16dab6c60d3e3b4fb5
```

Before any live proposal: Platform interoperability acceptance; independent review;
Tomas's separate merge/deploy/activation approval; credential rollout; exact bot
dispatch authorization; sender/recipient policy; daily/hourly/thread budgets;
normal-info batching and follow-up rules; storage-failure alert/recovery policy;
and snapshot/restore coordination with an active worker. None is waived by a
passing local test. No production endpoint, n8n workflow, or agent adapter was
created or activated here.
