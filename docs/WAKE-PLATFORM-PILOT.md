# Platform doorbell pilot — draft, not enabled

The first proposed pilot is exactly `claude-desktop-ws01` → mailbox `grok`,
`wakeTarget: "platform"`. Message bodies stay in Hythe; the doorbell carries
only the existing signed pointer. Default mode remains `off`. This document
and the draft branch do not authorize a merge, deployment, network change,
credential provisioning, workflow activation, or real ring.

## Current evidence (2026-12-23)

Read-only Pavilion metadata showed:

| Container | Networks |
| --- | --- |
| `engram-v1` | default Docker bridge, `172.17.0.2` |
| `n8n-pilot-n8n-1` | frontend `172.25.0.2`, database `172.26.0.3`, runner `172.24.0.2` |

There is no shared network. `127.0.0.1` inside Hythe is not n8n. Do not join
Hythe to n8n's database or runner network.

The production database contained no exact principal, credential, or
attestation for `claude-desktop-ws01`. Its coordinator messages were asserted,
not credential-proven. Only `grok` had an active per-agent credential. Observe
mode preserves legacy mail access; it does not authenticate asserted sender
names. The pilot must remain unable to enqueue without the exact sender's
valid per-agent proof and `message:send` authority. Do not substitute Grok's
credential or an alias.

## Agreed draft contract

Platform/Grok agreed the private route, ingress requirement, live retries and
separate signed receipts in HYTHE message
`77f2f11e-9ef5-4983-bfaf-6785ea273acd` on December 23. This is agreement to
build and test the draft, not authorization to operate it. Tests use synthetic
keys and fake numeric-loopback receivers, including when exercising live code.
The inactive receiver copy still needs its matching live-mode/signature update
and an independently reviewed, pinned joint acceptance run.

## Private route — deployment remains gated

Use a dedicated **internal** Docker bridge named `hythe-wake-private`, with
only Hythe and the n8n service attached. Give n8n the alias `hythe-wake-n8n`.
The proposed pinned address is:

```text
http://hythe-wake-n8n:5678/webhook/hythe-wake-platform
```

Keep n8n's existing networks and published-port policy unchanged. No new host
port, public hostname, tunnel or public ingress route is proposed. An internal
address alone does not make a webhook private: Platform must also demonstrate
that existing public n8n ingress denies this webhook path, or provide an
isolated private receiver listener. The route is not approved until that
condition is resolved. Container addresses above are observations, not static
IP assignments; use the reserved alias rather than those ephemeral addresses.

Agreed channel: HMAC-signed raw request bytes and separately signed bounded
receipt bytes. A separate receipt key avoids trusting unsigned HTTP responses
from other host/container paths. No raw keys belong in this document, Git,
Hythe messages, command-line arguments or logs. Endpoint and sender/target
allowlists are pinned in configuration, never supplied by a message. Redirects
must not be followed. The sender accepts only this exact alias/port/path or
numeric `127.0.0.1` with an explicit port for local fake tests. Alias DNS answers
must all be IPv4 RFC1918 addresses or numeric loopback; public, link-local or
mixed answers fail before a connection. The resolved address is used directly,
with no second lookup or IPv6 fallback. These sender checks do not replace the
required receiver-side public-ingress denial.

## Live configuration and receipts

Live mode has its own configuration namespace and never falls back to test
keys, endpoints or allowlists. The default remains off; the server disables
wakes with a constant diagnostic if the selected configuration is invalid.

| Variable | Required live value |
| --- | --- |
| `HYTHE_WAKE_MODE` | `live`, only after separate activation approval |
| `HYTHE_WAKE_LIVE_ENDPOINT` | Exact private URL above; numeric loopback only in disposable tests |
| `HYTHE_WAKE_LIVE_SENDERS` | Exactly `claude-desktop-ws01` |
| `HYTHE_WAKE_LIVE_TARGETS` | Exactly `platform` |
| `HYTHE_WAKE_LIVE_TENANT` | Intended tenant, default `default` |
| `HYTHE_WAKE_LIVE_SECRET` | Separate live request key, at least 32 characters |
| `HYTHE_WAKE_LIVE_RECEIPT_SECRET` | Distinct receipt key, at least 32 characters; equal request/receipt keys rejected |

The recipient remains exactly `grok`. The ten-field pointer is unchanged
except that live mode emits `mode: "live"`, `wakeTarget: "platform"` and the
sole proven pilot sender. It is signed as before with `X-Hub-Signature-256`
using the request key. A retained test row cannot be dispatched through live
mode, or vice versa: a mode mismatch becomes a terminal policy failure without
HTTP. Changing the mode never upgrades previously queued pointers.

A successful receipt must be HTTP 200 JSON, at most 2048 raw bytes, with
`X-Hythe-Wake-Receipt-Signature: sha256=<64 lowercase hex characters>`, the
HMAC-SHA256 of the **exact raw response bytes** under the distinct receipt key.
Verify the signature in constant time before parsing. Then require the exact
request `idempotencyKey` and either `status: "delivered"`, or
`status: "duplicate", delivered: true`. A missing/invalid signature, wrong key,
malformed JSON or unproven duplicate never marks the row delivered. Non-success
bodies are discarded; a 429 header can delay retries only within absolute
expiry. No body, response, signature, header, key or arbitrary error is logged.

## Live retries — agreed, bounded by expiry

Keep existing test-mode behavior unchanged: five ordinary attempts and three
429 deferrals, with delta-seconds headers only. For the new live pilot, retry
transport errors, 408/5xx and invalid receipts until immutable pointer expiry,
with waits `1s, 5s, 30s, 120s, 300s` and then a 300-second cap. The lifetime
is two hours; never refresh
`sentAt`, payload bytes or idempotency key on retry. A valid Retry-After must
not be shortened, including an HTTP-date (interpreted in GMT, including obsolete
HTTP date forms). The existing 60-second floor also applies to live 429s;
missing/malformed headers fall back to that floor. Live 429 deferrals do not
consume ordinary attempts and do not have the test mode's three-deferral cap;
expiry bounds them. A wait reaching/beyond expiry ends the row without another
dispatch. Rate-limit rejections must not enter the receiver's
accepted-ring loop budget. Terminal failures retain the mail and emit a
constant `wake_dead` diagnostic for the operator's existing log/alert path.
This adds no reconciliation scanner or automatic agent wake.

Worker-storage failures are a separate incident budget: schedule/claim errors
must be contained, retry at 1 second doubling to 60 seconds, and log at most
once per minute during one continuous incident. New-mail notifications must
not bypass that backoff; successful queue work resets it. No pending work
means no periodic timer.

## Required operator preparation (commands not executed)

Before credential or deployment operations, pause every writer, stop Hythe
gracefully, and take a verified owner-only consistent SQLite backup using
[BACKUP-AND-RESTORE.md](../BACKUP-AND-RESTORE.md). Never copy the main database
file alone while live WAL writers remain. Preserve the old image, container,
configuration and backup through the acceptance window.

The existing offline credential operator supports the following exact form,
to be run only after separate provisioning approval with the database offline:

```sh
hythe-agent-auth issue \
  --db /home/tomcat65/engram-prod/data/engram.db \
  --tenant-id default --agent-id claude-desktop-ws01 \
  --actor '<authorized-operator>' --create-principal \
  --scope agent:self --scope message:send --scope message:read \
  --secret-file '<new-private-client-key-file>'
```

The key-file destination is create-only and owner-only; issuance JSON is
metadata, not a token. Additional scopes needed by that client's existing
workflows require an explicit operator-selected profile. Privately provision
the client key-file and verify `/agent/whoami` for the exact identity before
an approved canary. Do not promote the entire deployment to required mode or
lock out legacy lanes as part of this pilot. No credential has been issued.

## Cutover packet template — commands not authorized or executed

This is an operator sequence for a future, separately approved change window.
It is incomplete until the live contract and the following pins are filled in:

| Required pin | Required evidence |
| --- | --- |
| Sender head and immutable image digest | Exact-head independent approval, CI, local and isolated joint results |
| Inactive receiver export and schema hashes | Platform review and the same joint run |
| Private route and ingress restriction | No public path reaches the pilot; no new published port |
| Pilot proof | Exact sender, scopes, fresh server-derived attestation; no raw key in evidence |
| Rollback set | Verified database backup hash, old image ID, protected old config, current registration metadata |
| Operator approval | Explicit merge, deploy, network, key provisioning, activation and canary authority |

1. **Before merge:** re-read the current draft head, independent verdict and CI.
   Head drift invalidates the recorded approval. Merge only that reviewed head
   using normal protected-repository procedures. Pin the resulting build's
   immutable digest; no manual image build on Pavilion is part of this proposal.
2. **Backup first:** pause all writers; stop Hythe gracefully; take and verify
   the consistent backup described above before any schema, registration or
   credential change. Keep the pre-change database and sidecars restricted.
   Record hashes and non-secret metadata, never dump the database or env file.
3. **Provision separately:** use the approved offline operator and the client's
   protected key-file mechanism. Preserve deployment/base authentication.
   Install distinct request and receipt keys privately only after separate
   provisioning approval. Do not issue a key to an asserted sender alias.
4. **Deploy with wakes off:** the existing production Compose source is
   `docker/pavilion-production.compose.yml`; protected runtime configuration is
   outside Git. Its reviewed deployment form is:

   ```sh
   HYTHE_IMAGE='<reviewed-immutable-image-digest>' docker compose \
     -f docker/pavilion-production.compose.yml up -d --no-deps --pull never hythe
   ```

   Keep `HYTHE_WAKE_MODE=off` for this step. Check `/ready` is HTTP 200 with
   `ready:true,degraded:false`, and authenticated discovery/read-only mail
   access work before resuming writers. Use the existing protected client for
   authentication; never place keys in shell arguments.
5. **Private network, after separate approval:** inspect the proposed network
   name before creating it. An existing network must be internal and contain
   only the intended endpoints; abort on an unexpected object. The proposed
   attachment commands for the observed topology are:

   ```sh
   docker network create --driver bridge --internal hythe-wake-private
   docker network connect --alias hythe-wake-n8n hythe-wake-private n8n-pilot-n8n-1
   docker network connect hythe-wake-private engram-v1
   ```

   These supplement existing networks, not replace them. The current Hythe
   Compose service uses `network_mode: bridge`; an extra runtime attachment is
   lost on container recreation and must be restored and verified after each
   approved recreate, including rollback. Do not attach Hythe to n8n's DB or
   runner network. Receiver path isolation at public ingress remains required
   even when the private bridge exists. No endpoint probe or ring is authorized
   by this document.
6. **Activation is a separate gate:** only after the receiver's own approval,
   ingress isolation, proof attestation and exact configuration pins may the
   operator select live mode. The sole sender is `claude-desktop-ws01`, target
   `platform`, mailbox `grok`. A real canary needs separate explicit approval;
   do not use ordinary mail as an accidental canary. Activation configuration
   is listed above; a command that actually selects it is deliberately deferred
   until the sender/receiver joint tests and operational pins are accepted.
7. **Off switch:** return protected runtime configuration to
   `HYTHE_WAKE_MODE=off` and gracefully recreate only Hythe using the pinned
   image and the reviewed Compose form above. Restore/verify its private
   attachment if retained. Off mode makes no queue/timer writes; it preserves
   mail and existing queue rows. A request already received by the receiver
   cannot be recalled, so coordinate disabling its pilot route and adapter too.
   Do not delete rows or cancel unrelated agent workflows to stop this pilot.
8. **Rollback:** normally restore the old image and protected configuration
   with wake mode off; retained additive outbox storage does not require a
   database restore merely to return to the old binary. If restoring data is
   necessary, stop every writer and follow the backup guide's verified sibling
   file/fsync/atomic-rename procedure, preserving the failed database and
   sidecars first. A database restore must not discard mail accepted after the
   backup: keep writers paused through preflight, or reconcile later writes
   before choosing a restore. Recheck readiness, discovery, exact mailbox/state
   and SQLite integrity before resuming writes. Remove only pilot-created
   network attachments/network after verifying no other user depends on them;
   never prune networks or containers.

None of these steps waives the existing optional-enqueue storage-failure
tradeoff: `enqueue_failed` can leave committed mail without a wake row. The
operator packet must name the alert owner and explicit recovery action before
activation. Receiver downstream idempotency and durable accepted/failed outcome
semantics also require independent review; a signed receipt alone proves
origin, not completion or exactly-once dispatch.
