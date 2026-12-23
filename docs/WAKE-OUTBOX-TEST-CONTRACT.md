# ADR-001 wake outbox: test contract v1

This is the **draft TEST-mode contract** under Tomas's December 21, 2026
approval. It does not approve merge, deployment, Pavilion restart, workflow
activation, production credentials, public endpoints, or a real agent wake.
The authoritative decision record is HYTHE entity `hythe-doorbell-router`.

The contract was sent to `grok`, tagged `[for: Platform]`, before implementation
in message `913deb3c-24a8-4357-ae76-05b8562d0a3e`. Independent reviewer lane:
`claude-hythe`. Platform accepted the v1 shape in
`0bd89348-29f2-4a36-ac74-eacd24e6df5e`; its request for an explicit target
allowlist is included. Round 4's extension is agreed in Platform message
`93f2f109-248c-4218-82dd-0d8860e91eb6`, with receiver readiness in
`3048e3c7-78c6-4c9e-ad2d-f705378fcf5b`. The new sender head still needs
independent re-review and the expanded isolated joint run.

## Explicit bot selection

All Grok bots share mailbox identity `grok`. A direct send must explicitly set
`wakeTarget: "txgrok"` or the newly proposed `"platform"` test selector; the
configured test allowlist selects exactly one. The recipient alone never queues
a wake. Broadcast and capability-selected sends cannot queue one. Missing/unknown targets, unproven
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
Then reject extra/malformed fields, a mismatched key, a timestamp over **two hours**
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
guard. The receiver's outbound fake-call timeout is **1000 ms**, below the sender's
2000 ms total deadline. A failed or pending claim is never a successful duplicate.

Receipts are **unsigned JSON**, acceptable only for this numeric-loopback test.
A signed receipt or an authenticated channel is a separate go-live gate; a
matching key alone does not authenticate a production receipt.

Delivery is at least once. A lost acknowledgment or expired worker lease can
cause a duplicate HTTP request. The test receiver deduplicates delivered rows;
this is not an exactly-once guarantee across downstream lost-ACK/crash windows.
Actual downstream idempotency remains a live gate. Neither a successful HTTP
response nor this queue changes
`clientsNotified`, `delivered_at`, or mailbox read state.

## Delivery and failure behavior

The worker is notified after a stored message commits and schedules timers only
for pending attempts or expired leases. It does not poll inboxes or unread state.
Startup recovers pending rows from the outbox. Each attempt claims a fenced,
30-second lease in an immediate SQLite transaction. The default/off mode makes
no wake-table writes and creates no worker timer.

Storage failures in scheduling or claiming are contained by the automatic
worker. They retry after one second, doubling to a 60-second cap; new-message
notifications cannot bypass the backoff. The constant `worker_failed`
diagnostic appears at most once per minute during a continuous incident, even
if its logger throws. Successful recovery resets the incident backoff. Real
SQLite missing-table and write-lock tests cover startup, post-flight scheduling
and recovery; no storage exception from those automatic paths escapes startup
or leaves an unhandled worker rejection.

There are at most five ordinary delivery attempts, with retry delays of 1, 5,
30, and 120 seconds, a 2-second total HTTP timeout, and a **two-hour TEST-only
expiration**. Transport errors and HTTP 408/5xx use this retry budget. HTTP 429
uses a separate bounded deferral budget described below. Other non-2xx statuses
become terminal. Redirects are not
followed. Success receipts are buffered up to 2048 bytes and are never logged;
non-success bodies are discarded. Expired/exhausted jobs become
`dead`; each newly dead row emits only the constant `[wake-outbox] wake_dead`
diagnostic, with its bounded reason retained in `last_error`. No body, header,
URL, identity, signing key or arbitrary error text is logged. Diagnostic failure
does not break mail or row processing. Committed mail is never removed by the worker. Active registration and
the endpoint pin are rechecked before dispatch.

### Rate-limit contract (Round 4, TEST only)

- Receiver 429 responses carry integer delta-seconds `Retry-After` plus JSON
  `reason: hourly_rate_limit | loop_guard_paused` and `retryAfterSeconds`.
  The header is the exact remaining cap/guard-window duration, not a fixed guess.
- Sender retry eligibility is measured from receipt of the response, never
  sooner than `max(60 seconds, Retry-After)`. Missing/malformed headers (including
  HTTP-date values) fall back to 60 seconds; this contract uses delta-seconds only.
  Non-success bodies are discarded, never trusted or logged.
- A 429 does not consume the five ordinary attempts: `attempts` counts ordinary
  attempts (including an abandoned lease); `rate_limit_deferrals` counts the
  three permitted 429 deferrals. The fourth 429 makes the row dead with
  `rate_limit_deferrals_exhausted`. Deferred rows remain pending with
  `last_error=rate_limited`, and cannot be claimed before `next_attempt_at`.
- A valid wait is never shortened. If it would reach/exceed the immutable
  expiration, the row becomes dead with `rate_limit_retry_after_expiry`, without
  another HTTP call. Huge integer headers cannot wrap into an early retry.
- `sentAt`, exact stored payload bytes, message ID, key, and absolute expiration
  remain unchanged across every retry/deferral. The new two-hour TTL applies
  only to new TEST rows; upgrading an existing TEST queue adds the counter
  without extending its old rows' expiry.
- The receiver loop guard counts distinct message IDs of **accepted** rings.
  Retries of the same key and rejected 429s do not add loop-guard entries.
  The sender's wake is still explicit, credential-gated and loopback-only. The
  Platform selector is a separate draft test path, not permission for a real ring.
- Pending rows wake at the earlier of retry eligibility or expiry. A currently
  processing row waits for its lease, avoiding an expired-row timer spin.

Historical Round 4 joint artifacts: inactive export SHA-256
`88e34719e26e5a33624cc01f259adc1c737a35866ba6a9db13d242aa0e47c93d`,
Postgres schema SHA-256
`c9aa20d3c5b3a44ae09f66f2e1622dbbf1e22b598bbc7505e170492469f6c7b2`.
No workflow activation is required or authorized. The next live-draft joint
run instead pins inactive export
`7cdb0b704f776b3f86a4bfd6c65fb8771c11c10f69affa423df08edb3901a060`
and schema `f3dbf6ae731901af2757d7eee96c71789e2ee34eed0eb0375c544904547f6571`.
Those newer artifacts need their own independent review and joint results;
the historical Round 4 run is not evidence for them.

**Storage failure tradeoff:** optional enqueue runs in a nested savepoint. If
that insert fails, the send retains its message and emits only the constant
`enqueue_failed` diagnostic. It cannot simultaneously guarantee an outbox row
for every message under storage failure and guarantee that an optional wake
never blocks mail. There is no reconciliation scanner in this draft. Disk-full
or other database failures that abort the enclosing mail transaction still
remain ordinary failed sends. The live design must explicitly settle this
tradeoff and its operator alerting before activation.

## Local configuration and verification

`HYTHE_WAKE_MODE=off` remains the default. This document describes
`HYTHE_WAKE_MODE=test`; the newly drafted live Platform policy has separate
configuration and signed receipts in
[WAKE-PLATFORM-PILOT.md](WAKE-PLATFORM-PILOT.md). It is being built/tested only
and has no operational approval. An invalid configuration disables wakes
without printing its contents. Test mode additionally requires:

- `HYTHE_WAKE_TEST_ENDPOINT`: exact HTTP URL on numeric `127.0.0.1` with an
  explicit port; no URL credentials, query, fragment, DNS name, HTTPS/public URL,
  or redirects. The active `grok` registration must contain the same URL.
- `HYTHE_WAKE_TEST_SECRET`: a disposable local fixture of at least 32 characters,
  kept only in process memory/environment, never in queue rows or test reports.
- `HYTHE_WAKE_TEST_SENDERS`: comma-separated exact authenticated sender IDs.
- `HYTHE_WAKE_TEST_TARGETS`: exactly one of `txgrok` (the default) or `platform`.
  Other, empty, or multiple-target lists cannot enable bots.
- `HYTHE_WAKE_TEST_TENANT`: the explicitly intended tenant, default `default`.

The recipient allowlist is restricted to `grok`. Do not provision a production
registration or credential to test it. The live Platform proposal and its
separate operational gates are in [WAKE-PLATFORM-PILOT.md](WAKE-PLATFORM-PILOT.md).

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
snapshot/restore coordination with an active worker; and signed/authenticated
receipts. Historical Round 4 receiver findings included outcome lock timeout
and SECURITY DEFINER search path/TEMP privileges. The newer Round 5/live build
reports address those findings, but independent verification must bind to its
new pinned artifacts. Actual downstream idempotency and the remaining live
policy/operational gates still require acceptance. None is waived by a
passing local test. No production endpoint, n8n workflow, or agent adapter was
created or activated here.
