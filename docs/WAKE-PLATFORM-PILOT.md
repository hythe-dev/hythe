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
The matching inactive live-mode/signed-receipt receiver copy is now built at
SHA-256 `7cdb0b704f776b3f86a4bfd6c65fb8771c11c10f69affa423df08edb3901a060`,
with schema `f3dbf6ae731901af2757d7eee96c71789e2ee34eed0eb0375c544904547f6571`.
Its build report records self-tests; independent final-head review and the fresh
pinned joint acceptance run are still required. It routes only to fake adapters
and must remain inactive during that joint test.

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

### Operator registration prerequisite

Before enabling live mode, the operator must ensure that `agent_registrations`
contains the exact agent ID `grok` with `status: active` in the intended tenant
(`default` for this pilot). A per-agent credential alone does not satisfy this
registration check. The pilot bot gateway does not expose `register_agent`, so
registration is an operator step using an authorized MCP client that exposes
that tool. Verify the resulting tenant, agent ID and active status before
enabling wakes; do not rely on the bot to register itself through the gateway.

Live delivery uses the endpoint pinned in operator configuration.
The registration's optional discovery endpoint and expiry metadata are not
live routing authority: ordinary `register_agent` calls can clear or replace
them. They cannot redirect or silently disable the pinned live route. TEST
still requires its matching, unexpired discovery registration. An otherwise
eligible live enqueue with a missing/inactive registration retains the mail
and emits only `wake_unregistered`, at most once per minute during the incident;
the diagnostic cannot fail the send. A status change to inactive still blocks
the live wake, and the operator's queue endpoint pin is rechecked at dispatch.
Unregistering `grok` while a row is pending makes that row terminal
`policy_or_payload` with `wake_dead` and no HTTP call. Re-registration without
an endpoint permits new eligible messages; it does not revive a terminal row
or retroactively create wake rows for mail sent while unregistered. This keeps
explicit unregister meaningful; pause/recovery policy remains operator-owned.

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
transport errors, 404/408/5xx and invalid receipts until immutable pointer expiry,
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

The live-only 404 exception covers n8n's temporarily unregistered webhook
during startup/restart or an inactive workflow. It never renews expiry. Other
4xx statuses (apart from 408/429) remain terminal; TEST 404 stays terminal.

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

Tomas's reported key-only approval covers the `claude-desktop-ws01` credential,
not a service stop, deployment, request/receipt secrets, activation or real ring.
No key is issued by this draft. The existing operator requires Hythe and every
SQLite user stopped, so actual issuance must wait for the separately approved
single maintenance/deploy window and its verified backup. It is not an online
API. The exact proposed profile is:

```sh
hythe-agent-auth issue \
  --db /home/tomcat65/engram-prod/data/engram.db \
  --tenant-id default --agent-id claude-desktop-ws01 \
  --actor '<authorized-operator>' --create-principal \
  --scope agent:self --scope message:send --scope message:read \
  --scope memory:read --scope memory:write \
  --scope state:read --scope state:write \
  --secret-file '<new-private-client-key-file>'
```

Use `--create-principal` only after confirming the exact `default` /
`claude-desktop-ws01` principal is still absent. The operator refuses this flag
if it already exists. The key-file destination is create-only and owner-only;
issuance JSON contains safe credential metadata, never the token or token hash.

The profile is checked against `src/agent-auth/binder.ts`:

| Scope | Client operations |
| --- | --- |
| `agent:self` | Register/unregister the exact lane, status and identity canary |
| `message:send` | Send the lane's messages |
| `message:read` | Inbox/detail/read/archive operations |
| `memory:read` | Entity search, detail, current observations and graph reads |
| `memory:write` | `create_entities`, `add_observations`, relations and ordinary memory writes |
| `state:read` | `resume` |
| `state:write` | `checkpoint`, begin/end session |

`create_entities` and `add_observations` need no additional scope. No admin or
wildcard is included. Base deployment/tenant authority remains required and is
intersected with the per-agent scopes. Broader administrative tools would still
be denied; this profile is not permission for them. Issuance creates a staged
principal. Leave server and client in `observe`; do not promote or change other
lanes to mixed/required as part of this pilot.

### WS01 Desktop bridge loading and undo — instructions only

The coordinator checked the non-secret Desktop launch metadata in message
`81c44d92-03c0-4d64-85a1-402432a461cf`: it launches
`wsl.exe -d Ubuntu-24.04 -e /usr/bin/env`, binds `HYTHE_AGENT_ID` and
`HYTHE_EXPECTED_AGENT_ID` to `claude-desktop-ws01`, selects observe, then runs
`/home/tomcat65/.claude/bin/start-hythe-mcp.sh`. This is a Linux bridge in WSL,
so its key file belongs in WSL with POSIX ownership/mode, not a Windows path.

Read-only static inspection on December 23 found:

| Public artifact | Version / SHA-256 |
| --- | --- |
| WSL launcher, owner UID 1000, mode 0700 | `5feff67634aa03b1adf7464c2699e4a7377d356891d9b2a56caaca5ff4792048` |
| Requested package | `@hythe/mcp@0.2.0` via `exec npx -y -p @hythe/mcp@0.2.0 hythe-mcp` |
| Cached package directory | `/home/tomcat65/.npm/_npx/ac7c4c289ca659f7/node_modules/@hythe/mcp` |
| Cached `package.json` | `55a8cf3f021abf466953d02e6bb74bb10471e55bb0b2f55ea891d538269f15fe` |
| Cached `bin/engram-mcp.cjs` | `8f8062af07f7f7b11effc015da20a717b4479eb94df79a2a29b2f5ff7a89434c` |
| Cached `mcp-stdio-http-bridge.cjs` | `d95eb5837cdb1899ec1c4e3dd5aff08dfa392d29593ca0e501ab5c5b9e0ca1b9` |

The cached CLI and bridge exactly match repository source and support
`HYTHE_AGENT_KEY_FILE`. This proves the launcher's requested cached version,
not an attestation of a currently running Desktop process: no launcher or
client was executed/restarted, and no runtime env/key file was opened. Recheck the
installed package hashes and identity canary in the approved client window.
The script unsets `API_KEY`, `ENGRAM_AGENT_ID` and `FROM`; it does not mention
or unset `HYTHE_AGENT_KEY_FILE`. The outer Desktop `env -u` names still need
confirmation; the script-only proposal below works after those outer unsets.

The smallest proposed reversible edit is a pilot-only export in that WSL
launcher **after** its current identity/unset steps and before its final exec:

```sh
if [[ "$agent_id" == 'claude-desktop-ws01' &&
      "$expected_id" == 'claude-desktop-ws01' ]]; then
  export HYTHE_AGENT_KEY_FILE='/home/tomcat65/.config/hythe/credentials/claude-desktop-ws01.key'
fi
```

This is a proposal, not an applied patch. Keep the Desktop launch/config and
other lanes unchanged. The destination must be a newly provisioned current-
owner regular file at mode 0400/0600 under a protected WSL directory; issuance
itself writes mode 0600. Preserve the existing base credential file mechanism.
The key has not been read, transferred or created here.

The installed bridge reads the referenced agent file **once at startup**,
refuses symlinks/non-regular files/oversized or malformed credentials and a
stat/open inode change, then retains the token in process memory. It sends it
only via `X-Hythe-Agent-Key` alongside base authentication and attests
`/agent/whoami` for the exact identity before reading MCP stdin. Never put the
raw token in an env variable, URL, argument, config, packet or message; raw
agent-key env variables are rejected. Leave client and server observe:
selecting mixed/required on the client while the server is observe makes its
attestation fail. An approved restart of only this connector/bridge (or its
Desktop host if needed) is necessary to pick up a new file reference.

Undo the client binding only in an approved client maintenance step: restore
its previous file-referencing configuration, remove `HYTHE_AGENT_KEY_FILE`,
keep the exact identity/base authentication and observe mode, then restart
**only that bridge** to remove the cached credential from memory. Removing the
file reference or file alone does not alter an already running bridge. Verify
ordinary read/mail access without a wake selector. Legacy observe calls will
not be credential-proven and cannot enqueue a pilot wake.

Revoke during a separately approved offline window, after a verified backup:

```sh
hythe-agent-auth revoke \
  --db /home/tomcat65/engram-prod/data/engram.db \
  --tenant-id default --agent-id claude-desktop-ws01 \
  --actor '<authorized-operator>' \
  --credential-id '<exact-24-lowercase-hex-id-from-safe-issuance-or-status>'
```

Revoke requires that exact active credential and tenant/agent binding. It needs
no raw token or secret-file argument and does not delete the principal. The
operator's status command is offline too. Revoking the last active key before
the client binding is removed/replaced intentionally breaks that proof-using
client; invalid supplied proof never falls back to legacy. No issuance, client
restart, server stop or revocation is executed by these instructions.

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
   authentication; never place keys in shell arguments. Before running Compose,
   verify its project identity and preserve rollback artifacts independently
   of the old container: same-project reconciliation can remove even a renamed
   rollback container. See [Compose project identity and rollback retention](PAVILION-PRODUCTION.md#compose-project-identity-and-rollback-retention).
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
   ingress isolation, proof attestation, active `grok` registration and exact
   configuration pins may the operator select live mode. The sole sender is
   `claude-desktop-ws01`, target `platform`, mailbox `grok`. A real canary needs separate explicit approval;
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

Two additional pre-activation decisions remain explicit: unsigned permanent
4xx responses other than the live 404 exception still end the row under the
agreed policy, and a superseded message's existing pointer is not cancelled
(both the original and replacement may ring). Neither behavior is changed by
these blocker fixes. The operator/receiver review must settle their acceptable
policy before activation; successful draft tests do not waive them.
