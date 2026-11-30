# Messaging Adapter (step 22)

Current state of the path from an approved Communications message to an email provider, what the shared
transport does and does not do, and the gaps that later D22 issues (#1598) close. The boundary of the
shared package is fixed by [ADR-0022](../../../docs/adr/0022-optional-provider-neutral-email-delivery.md);
domain terms are in [the Communications context](../../../docs/contexts/communications/CONTEXT.md).

**No production Communications message reaches a provider today.** The email transport exists and
Communications is not composed with it. Nothing here is evidence of provider delivery.

## The shared transport (#1613)

`@app/email-delivery` (`packages/email-delivery`) is the one mailer D22 builds on. Do not add a second
one beside it.

| Public entry | Content                                                                                                                                                                      |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `./server`   | `EmailDeliveryService.send`, `EmailDeliveryMessage`, `EmailDeliveryReceipt` and the four tagged errors                                                                       |
| `./resend`   | `ResendEmailDeliveryLive`, `ResendEmailDeliveryConfig`, the endpoint, the environment parser, its `Layer`, key schema and types, and `ResendEmailDeliveryConfigurationError` |

A message carries one recipient (`to`), `subject`, `text`, optional `html` and an optional
`idempotencyKey`. The sender is configuration. There is no reply-to, header, tag, metadata or
attachment field.

Four things that must stay apart:

| Thing                     | Owner                | What it says                                                                                     |
| ------------------------- | -------------------- | ------------------------------------------------------------------------------------------------ |
| One submission            | the transport        | One `send` makes at most one provider request. No retry, redirect, queue or memory of calls      |
| Submission receipt        | provider, relayed    | `{ accepted: true, id }`: the provider took the API submission. Not delivery, not a read         |
| Stored intent and attempt | Communications (D21) | Message Intent, Delivery Attempt, provider observations: the only business history               |
| Next attempt              | Communications (D21) | Recovery decides it from proven non-acceptance or proven non-submission. Never from an error tag |

The last two rows hold for Communications messages only. The Auth direct sender stores no attempt, and
an existing Auth flow sends again after an unknown outcome
([open gap](#open-the-enrollment-continuation-sends-the-verification-e-mail-again)).

A second `send` with the same message is a second provider request. An idempotency key is forwarded
when the caller supplies one and is not a send approval.

### What `send` through Resend answers

| Situation                                                     | Answer                                                    | Request made |
| ------------------------------------------------------------- | --------------------------------------------------------- | ------------ |
| Unusable API key, sender or endpoint                          | `EmailDeliveryUnavailable` `configuration`                | no           |
| Invalid recipient, subject, body or idempotency key           | `EmailDeliveryInvalidMessage`                             | no           |
| 2xx with an id of 1 to 256 characters                         | receipt                                                   | yes          |
| 2xx whose body cannot be read or carries no usable id         | `EmailDeliveryAcceptanceIndeterminate` `response_invalid` | yes          |
| Connection or transport failure                               | `EmailDeliveryAcceptanceIndeterminate` `transport`        | possibly     |
| No complete answer within the timeout (10 seconds by default) | `EmailDeliveryAcceptanceIndeterminate` `timeout`          | possibly     |
| 5xx                                                           | `EmailDeliveryUnavailable` `provider_unavailable`         | yes          |
| A redirect, or any other status between 2xx and 4xx           | `EmailDeliveryAcceptanceIndeterminate` `response_invalid` | yes          |
| 429                                                           | `EmailDeliveryRejected` `rate_limited`                    | yes          |
| Any other 4xx                                                 | `EmailDeliveryRejected` `provider_rejected`               | yes          |

The last row is too wide: it includes HTTP 408 and 409, which do not prove a refusal. See the gaps.

A fetch based client never follows a redirect: after a 307 or 308 it would post the message a second
time. The adapter controls the request it makes, not another `HttpClient` implementation or a wrapper
around the injected one: a client that retries or follows redirects itself repeats the request.

Proof: `packages/email-delivery/tests/unit`, and for redirects through the real fetch client
`scripts/tests/email-delivery-redirect.test.mts`.

### Who uses it

- Commerce Portal Auth, the one live user, sends its three messages over one of two routes per
  deployment
  (`verticals/commerce-customer-context/src/portal-auth/communications/email-route.ts`):
  - `DIRECT`, the default: Auth sends them itself
    (`api/portal-auth/provider/transactional-email.ts`), without an idempotency key and without
    Communications.
  - `COMMUNICATIONS`, when the realm is configured and the relay credential is named (`zerops.yaml`
    passes that credential): Auth hands them to Communications, which submits nothing today
    (`api/portal-auth/provider/communications-email-delivery.ts`). The route follows the credential
    (#1681).
- Communications imports the package for types only. Its production composition asks Portal Auth's
  protected release, and its handoff is `unavailableMessageHandoffLayer`, which answers
  `NOT_ATTEMPTED` / `NO_ADAPTER_CONFIGURED`
  (`verticals/communications/src/composition/owner-ports.ts`). Communications declares no registered
  workload call for the release yet (#1618), so the Shell admits none and a message stops in
  preparation.
- Lean Core, staff Auth and the Shell neither depend on nor import the package
  (`scripts/tests/communications-core-absence.test.mts`).

## The handoff boundary (#1617)

Communications prepares and releases; the adapter validates and submits. The published types are in
`@app/communications-contracts/prepared-submission`; the published answer is `MessageHandoffResult`.

1. Communications verifies the pinned Template Revision (identity, content digest, unsafe
   invalidation) and the Current language mode, and renders it with a stand-in for each value the
   source owner supplies. It then asks every Current gate, and the source owner's protected release
   for the original address, the owner slots and the supplied values for exactly the next attempt id
   and template content digest (#1631).
2. In the transaction that begins the attempt it verifies the pin and the language mode again, holds
   the content to the digest the release was asked for, checks the release against the bound
   recipient and endpoint, renders the pinned revision and fills the owner slots. A refusal, a
   mismatch or an incomplete message is a pre-handoff stop: no attempt exists and the transport is
   never asked.
3. `MessageTransport.bind` takes the `PreparedSubmission` without I/O and returns either a `submit`
   handle bound to that content, or `NOT_SUBMITTED` with its result. Communications records the
   attempt first, with the provider binding in the same transaction; a `NOT_SUBMITTED` result is
   recorded in that transaction too. A binding that is not exactly the published shape records
   nothing.
4. A transaction of its own then takes the one call permit (below).
5. `submit` takes only Tenant, intent and attempt. Other identities reach no provider
   (`NOT_ATTEMPTED` / `CALL_NOT_AUTHORIZED`).

The recomputed digest must equal the one stored with the revision and, when the pin has one, the
pinned one (`pinned_template_content_mismatch`). A pin without a digest uses the verified stored one
and is never rewritten. Only a `text` placeholder marked `ownerSupplied` gets a value from the source
owner, and only when the pinned revision declares it. No approved type marks one today. A released
value that is blank counts as left out, and one with surrounding space is neither trimmed nor sent;
either stop is `PROTECTED_RELEASE_INCOMPLETE`, which is unproven and asked again.

The prepared input is protected content in memory. It has no Schema and must never reach an outbox,
Action, HTTP payload, stored row, log, span or error. It carries documents as link references only; a
cleared attachment stops with `DOCUMENT_ATTACHMENT_UNSUPPORTED`.

Proof, with labelled doubles for the transport and the release (not provider evidence):
`verticals/communications/tests/integration/prepared-submission-handoff.test.ts`.

### Portal Auth assessment and release (#1632, #1633)

Portal Auth is the only source owner that publishes both Reads.

- `portal-auth-issuance-source` is the safe assessment: Auth's verdict, the account binding and a
  mask. One answer feeds the source and the recipient gate of one owner reading. It carries no
  address.
- `portal-auth-protected-release` releases the original address and the one slot of the flow
  (`verification_link`, `reset_link` or `otp_code`) for one attempt, or refuses with a closed reason.
  Only the `prepare-message-handoff` delivery may ask. Auth issues, extends and changes nothing.
- The released issuance is the intent's own occurrence. One account can hold several live reset
  links, so Communications stops a message whose contact names another issuance
  (`ORIGINAL_ENDPOINT_UNUSABLE`) and asks Auth for no release.

Auth judges its lifecycle; Communications keeps no Auth state names. Proof, with the transports run
in process and a labelled Messaging Adapter double: `scripts/integration/auth-communications-*`, and
for who may call, `verticals/commerce-customer-context/tests/integration/communications-owner-reads-admission.test.ts`.

### The one call of an attempt (#1656)

Knowing the ids, or holding the bound handle, is not enough to call. Two append-only tables that only
routines write say what an attempt is bound to and whether it may be called:
`delivery_attempt_bindings` (provider, account, environment, configuration, idempotency key, content
digest and its key name; no secret, URL or address) and `delivery_attempt_calls` (the one permit).

Right before the call, one transaction checks the pinned revision and the Current language mode again
and then asks `worker_authorize_call`, which answers in this order: `MISSING`, `ALREADY_AUTHORIZED`,
`NOT_PREPARED`, `UNBOUND`, `BLOCKED` (the intent is no longer pending, a proven handoff or recovery
stop exists, an attempt of the intent is accepted, an observation evidences a presence, or a conflict
of provider evidence is unresolved), `WINDOW_CLOSED` (the 30 second worker lease passed since the
attempt was prepared), or it writes the permit and answers `AUTHORIZED` with the time left on the
database clock. `submit` is bounded by the smaller of that and what is left of the delivery's lease.

The one worker whose begin committed is the only one that ever holds a `submit` handle for the
attempt: only the insert answers `BEGUN`, the attempt id is the row's key, a row is never deleted and
the handle exists in memory only. So when it fails or is shut down before it invoked `submit`, it
records, best effort and in a new transaction, that it made no request. A lost acknowledgement of the
begin is different: that worker cannot tell whether the attempt is its own, so it records nothing.

| Case                                                                       | What happens                                                                                                |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Gate fails, `BLOCKED`, `WINDOW_CLOSED` or no time left                     | No call; recorded `NOT_ATTEMPTED` / `CALL_NOT_AUTHORIZED`; the delivery fails and everything is asked again |
| Permit transaction fails, its acknowledgement is lost, or a shutdown first | The same, recorded by the holder; if that cannot be saved the attempt stays `PREPARED`                      |
| `ALREADY_AUTHORIZED`, `NOT_PREPARED`                                       | Nothing is touched or called                                                                                |
| `PREPARED` without evidence of a presence, with or without a permit        | The delivery is never done: deferred until the window passed, then failed until `dead` (redrivable)         |
| The attempts changed while a delivery was about to skip or halt            | When the history now asks for more, the delivery is redelivered instead of completed                        |
| Lost begin acknowledgement, crash, expired lease, answer not saved         | The attempt stays as it is. None of these proves that no request was made, and it is never called again     |

The delivery rules hold also under a proven stop or a halted recovery. `PreparedWithoutCallPermit` and
`PreparedCallUnresolved` are the two failures after the window; `HandoffHistoryMoved` is the one of a
history that moved. A redrive evaluates the history again, so a refusal that the late holder recorded
in the meantime lets the intent continue.

Each refusal writes one `CALL_REFUSED` line with the attempt id and one closed cause: `TEMPLATE_GATE`,
`BLOCKED`, `WINDOW_CLOSED`, `NO_TIME_LEFT` or `PERMIT_NOT_CONFIRMED`. `CALL_REFUSAL_NOT_SAVED` says
that the holder could not record it.

One lock order holds everywhere: the advisory lock of the intent, then of the provider observation of
the attempt, then the attempt row. Observation ingest, the finish and close routines, retry begins and
permits of one intent are therefore decided one after another. An observation naming another provider
than the binding's is answered `PROVIDER_MISMATCH`.

What stays open: a commit between two statements of the permit transaction is accepted; an attempt
that no holder ever records and no provider evidence settles stays unknown, with its delivery `dead`;
and no lock or lease says anything about what the provider does with a call that was made.

Proof, with labelled doubles: `verticals/communications/tests/integration/call-boundary.test.ts`,
`call-boundary-visibility.test.ts`, `call-boundary-refusal.test.ts`, `call-boundary-guards.test.ts`
and `call-boundary-redelivery.test.ts`.

### What an answer and a failure may leave behind (#1636)

- An answer of the adapter is decoded with unknown fields refused, and only the decoded value is
  stored. A field the contract does not name, another identity, or an `ACCEPTED` that names another
  `providerKey` than the binding's makes it `INDETERMINATE` / `response_invalid`.
- A defect of a source owner, release, document owner or binding is replaced where the port is
  called by that port's own typed failure, before a span of Communications ends with it. A defect of
  `submit` is `INDETERMINATE` / `transport`. A binding that dies records nothing and is redelivered.
  The Portal Auth adapter contains a defect of its own transport or answer inside its own spans.
- A released refusal reason outside the closed vocabulary is read as an unavailable owner.
- A released answer is read once, where its defects are contained, so a value that throws when it is
  read is a defect of the release owner. A shutdown while a port runs stays a shutdown: what the
  port's clean-up throws reaches no span.
- The safe kind of a failure is its tag or name only when it reads as an error class (letters ending
  in `Error` or `Failure`) or is one of the handoff path's own typed failures; otherwise `unknown`.
- The closed log codes of an answer or a failure are `DOCUMENT_OWNER_DEFECT`, `MESSAGE_BINDING_DEFECT`,
  `PROTECTED_RELEASE_DEFECT`, `SOURCE_OWNER_DEFECT` and `SUBMISSION_DEFECT`, which carry the safe
  kind of the cause and never its text; `ANSWER_UNREADABLE`, written when an answer is not taken and
  carrying nothing of it; `SUBMISSION_INTERRUPTED`, a shutdown while the call was in flight; and
  `RESULT_NOT_SAVED` and `LATE_ANSWER_NOT_RECORDED`, which carry the outcome kind. Every line of the
  step names the Tenant and the intent, and from the preparation of an attempt on the attempt id.
- `RESULT_NOT_SAVED` means a call was made and its answer was not confirmed as stored, also when a
  shutdown cut the save. The attempt is never called again; only provider evidence can settle it. A
  process that is killed writes no line at all.
- Released values (address, owner slots, owner-supplied values) are `Redacted`.

An adapter still has to keep its own spans, logs and HTTP tracing free of the message: Communications
cannot clean what an adapter records before it answers. It also has to build its answer from the
declared fields only (an absent one omitted, never a transport receipt spread into it), or every send
reads as an unknown effect. Proof, with labelled doubles:
`verticals/communications/tests/integration/protected-evidence-canary.test.ts` scans every
Communications and Core table, every log line, every span and the process output, and
`handoff-diagnostic-lines.test.ts` shows the lines of a lost or unreadable answer. Communications
bounds no release, source or document call itself; each owner adapter has to.

## What the demo dispatcher keeps to itself (#1615)

The demo commit `987b04163cb2d7f3feaac2ff2dd5d01e9295c85a` is evidence only. It is not an ancestor of
this code, and nothing here changes or removes its behaviour. Paths are under `app/`.

| Demo part                                                                                                                                                                                                     | What it is                                                                                              | Decision        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------- |
| `packages/email-delivery/src/{resend,server}.ts` and the four error modules                                                                                                                                   | The neutral seam and Resend, identical to the files at the D22 base                                     | Adopted         |
| `.../src/{smtp,cloudflare,cloudflare-api}.ts`, `cloudflare-workers.d.ts`                                                                                                                                      | Provider transport                                                                                      | Candidates only |
| `.../src/{transport,transport.node,transport.workerd,transport-runtime}.ts`                                                                                                                                   | Demo provider selection: test-capture routing by recipient, defaults, company settings                  | Not adopted     |
| `verticals/commerce-customer-context/api/portal-auth/provider/platform-email-delivery.ts`, composed in that `api/index.ts`                                                                                    | Moves the Auth direct sender onto that selection, with the default sender `OntOS <oznameni@ontos.demo>` | Not adopted     |
| `.../src/dispatcher/{sources,person-invitation}.ts`                                                                                                                                                           | SQL over other owners' tables                                                                           | Not adopted     |
| `.../src/dispatcher/{plan,templates,senders,recipients}.ts`                                                                                                                                                   | Business planning: which message, to whom, from whom, with what content                                 | Not adopted     |
| `.../src/dispatcher/dispatch.ts`                                                                                                                                                                              | Its own batch and send decision                                                                         | Not adopted     |
| `.../src/dispatcher/{ledger,scope}.ts`                                                                                                                                                                        | A second send history with its own `RETRY` backoff and window, and its database scope                   | Not adopted     |
| `.../src/dispatcher/contract.ts`                                                                                                                                                                              | Demo vocabulary, `DEMO_TENANT_ID` and hard-coded company ids                                            | Not adopted     |
| `apps/shell-super-app/api/email/`, wired in `api/index.ts` and `api/shell-transport.ts`                                                                                                                       | `POST /email/dispatch` (bearer secret), which runs a send batch, and a second Read of what was sent     | Not adopted     |
| `scripts/email-dispatch-trigger.mts`, started by `scripts/zerops/outbox-host-startup.mts`, configured by `app-host.mts`                                                                                       | The send scheduler: calls that endpoint every 10 seconds                                                | Not adopted     |
| `scripts/demo/email-dispatcher/`, started by `scripts/demo/up.sh`                                                                                                                                             | Local send loop, every 2 seconds by default                                                             | Not adopted     |
| `.../src/{receipt-api,receipt-client}.ts`                                                                                                                                                                     | The public contract and client of that second Read                                                      | Not adopted     |
| Receipt views in `verticals/{merchandise,finance-billing,facility-operations}`; the order e-mails route of `akros-storefront`                                                                                 | Consumers of that Read                                                                                  | Not adopted     |
| `packages/core-runtime/src/db/email-schema.ts`, the five `demo_email` migrations, the `demo_email` entries in `scripts/postgres/runtime-role-bootstrap.mts` and `scripts/application-migration-inventory.mts` | The send ledger schema inside Core                                                                      | Not adopted     |
| `demo_email.pending_deliveries()` (final form in migration `20261116002959_email-delivery-company-key`)                                                                                                       | A `SECURITY DEFINER` function that reads other owners' tables across tenants and decides what is due    | Not adopted     |

### Owner inputs the demo took without a public contract

Communications approves three message types today, all of Commerce Portal Auth. None of the demo's
inputs has an approved message type or a published source contract, and D22 does not add one. A
missing or unavailable owner contract stops the message; it is never replaced by a private read.

| Demo message       | Private data it read                                                                                      | What its owner would have to publish first                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Order status       | `demo_merchandise.orders`                                                                                 | An Order occurrence and recipient Read (D34, not activated)                                  |
| Rent reminder      | `finance_billing.finance_states`, `core.legal_entities`                                                   | A Billing occurrence and recipient Read (not activated)                                      |
| Agenda notice      | `facility_operations.agenda_states`, `core.principal_auth_bindings`, `auth."user"`, `core.legal_entities` | The agenda owner's occurrence and recipient Read                                             |
| Storefront inquiry | `work_tasks.work_states`                                                                                  | The inquiry owner's occurrence and a configured staff inbox                                  |
| Staff invitation   | `core.person_invitations`, `auth."user"`, `auth.verification` (reads the token), `core.legal_entities`    | A Core or staff Auth release contract. This is not the Commerce invitation of #1661 to #1665 |

Provider evidence belongs to exactly one Delivery Attempt (`tenantId`, `intentId`, `attemptId` in
`MessageHandoffResult` and `ProviderObservationInput`). Technical correlation data that a later D22
issue stores supports that history; it is not a second history and never approves a submission.

### Boundary guard

Two script tests (`pnpm test:scripts`, CI Repository Tooling gate):

- `scripts/tests/email-delivery-transport-boundary.test.mts` pins the package: its manifest
  (dependencies, exports, scripts, no `bin`), its top level entries, its source modules, every
  imported name with the members taken from it, and the runtime globals the modules name. A database
  or queue client, an owner package, a planner or ledger module, `Effect.retry` or a forked loop,
  `fetch`, a timer, a `Map` or a computed load fails it.
- `scripts/tests/communications-core-absence.test.mts` pins who depends on the package (Commerce
  Customer Context and Communications), that no other workspace package or script loads it by name or
  path, and that production Communications sources import its types only. A real adapter has to change
  this on purpose.

The limits: both read names, not behaviour. They do not see logic built from reviewed names (a loop,
a recursion, a second request through the injected client's own methods, state in a plain object), a
send built on another mail library or a bare HTTP call anywhere else, or a database function in a
migration. Review judges those.

## SMTP and Cloudflare transports from the demo (#1614)

An assessment, not an adoption. Only Resend, the initial adapter of ADR-0022, is used. SMTP and both
Cloudflare variants stay candidates until a deployment with a concrete need is approved; a candidate
is not mandatory and is not forbidden. Nothing below adds an export, a dependency or a fallback.

The code claims were read from `987b04163` under `app/packages/email-delivery/` (`src/` and
`tests/unit/`) and describe that code, not the providers' feature lists. The demo tests were read, not
run. The demo pins an older Effect version, so any reuse is a reviewed port. Statements about providers
and runtimes cite their documentation, read 2026-11-29; none of them was tried.

| Capability in the code  | Resend (current)                                | SMTP                                                                                                                                             | Cloudflare Workers binding                                            | Cloudflare REST                                                                    |
| ----------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Verdict                 | Use                                             | Candidate, needs changes                                                                                                                         | Candidate, needs changes                                              | Candidate, needs changes                                                           |
| Acceptance              | 2xx with `id`                                   | `250` after `DATA`                                                                                                                               | Result with a non-blank `messageId`                                   | 2xx with the recipient in `delivered` or `queued`                                  |
| Provider id             | 1 to 256 characters                             | Own `Message-ID`, `{64 hex}@{sender domain}`                                                                                                     | Any non-blank string, no length limit                                 | 1 to 256 characters                                                                |
| Idempotency             | Key sent as header                              | Key only seeds the `Message-ID`. No deduplication                                                                                                | Key ignored                                                           | Key ignored                                                                        |
| Attachments in the code | None                                            | None                                                                                                                                             | None                                                                  | None                                                                               |
| Outcome lookup          | None                                            | None                                                                                                                                             | None                                                                  | None                                                                               |
| `Rejected`              | 429 and any other 4xx                           | Any unexpected reply that is not 4xx, at every step from the greeting on, a failed `AUTH` included                                               | Never                                                                 | Any non-2xx below 500, and a 2xx that lists the recipient as bounced or suppressed |
| `Unavailable`           | 5xx; unusable setup (`configuration`)           | Transport loss, a refused connection or a timeout before the body is written; any 4xx reply, also after `DATA`; unusable setup (`configuration`) | Missing binding or sender (`configuration`)                           | 5xx; missing or malformed credentials or sender (`configuration`)                  |
| `Indeterminate`         | Transport, timeout, unreadable 2xx, redirect    | Transport loss or timeout after the message body was written                                                                                     | Every thrown error, timeout, unreadable result                        | Transport, timeout, unreadable 2xx, recipient not listed                           |
| Runtime                 | Injected `HttpClient`, redirects not followed   | Uses `node:net` and `node:tls`; the demo wires it on Node only; not tried on Workers                                                             | Cloudflare Workers only                                               | Global `fetch` with its default redirect following                                 |
| Transport security      | `https` endpoint only                           | **Plaintext to any host** unless `SMTP_SECURE=true`. Implicit TLS only, no `STARTTLS`                                                            | Platform binding                                                      | Fixed `https` origin                                                               |
| Timeout                 | 10 seconds per submission                       | 10 seconds per reply, not per submission                                                                                                         | 10 seconds, the call itself is not cancelled                          | 10 seconds; the request is aborted only while it waits for the response headers    |
| Configuration           | API key and sender required, endpoint defaulted | Silent defaults to `127.0.0.1:1025`, a demo sender and no TLS                                                                                    | Binding and sender                                                    | Account id, token and sender                                                       |
| Tests in the demo       | `resend.test.ts`                                | `smtp.test.ts`, `smtp-config.test.ts`: no `AUTH` success or failure, no TLS connection                                                           | `cloudflare.test.ts`: no error code case; imports the demo dispatcher | `cloudflare-api.test.ts`: no redirect case                                         |

Key places: SMTP chooses TLS or plaintext in `smtp.ts:96-99` (default at `:298-299`), maps replies in
`:139-142` and refuses only credentials over plaintext (`:210`). The binding hides every thrown error
in `cloudflare.ts:41-47`. REST classifies in `cloudflare-api.ts:147-165` and aborts in `:193`.

What a later decision has to know beyond the code:

- **Cloudflare ids.** The REST documentation shows `message_id` as `<...@example.com>`
  ([REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/),
  [API reference](https://developers.cloudflare.com/api/resources/email_sending/methods/send/)).
  `ProviderRef` must start with a letter or digit and allows only `A-Za-z0-9._:-`, so an accepted
  submission with such an id cannot be recorded as accepted without a mapping (#1650). The demo tests
  use ids like `cf-123`, which hide this. The binding documents `messageId` only as a unique email id
  ([Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)); the
  REST page says both APIs return the message ID of the sent email, so the same problem is likely and
  not proven.
- **Cloudflare binding refusals.** The documented binding throws errors with a `code`, such as
  `E_VALIDATION_ERROR`, `E_SENDER_NOT_VERIFIED`, `E_RATE_LIMIT_EXCEEDED` or `E_RECIPIENT_SUPPRESSED`
  ([Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)). The
  demo code never reads it, so it reports no refusal. That is a limit of this code, not of the
  binding. Which codes prove non-acceptance is not established.
- **Runtime.** Workers offers client
  [`node:net`](https://developers.cloudflare.com/workers/runtime-apis/nodejs/net/) and
  [`node:tls`](https://developers.cloudflare.com/workers/runtime-apis/nodejs/tls/) with
  `nodejs_compat` (default from compatibility date 2026-08-04), so the imports alone do not make SMTP
  Node only. Its [TCP sockets](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/)
  block port 25 by default and refuse `localhost` and private addresses, which includes the demo's
  default host.
- **Deployment.** A demo comment (`cloudflare-api.ts:241-244`) says its Node stage host uses REST
  because the platform blocks outbound SMTP over implicit TLS on port 465. The SMTP candidate has no
  other TLS mode. Not verified here.
- **Attachments.** Both Cloudflare APIs document them; the neutral message has no field for them.

Before any candidate is adopted:

- **All:** map answers to the D21 meanings above. `provider_unavailable` there means the effect is
  unknown; a candidate must never present it as safe to retry. Take configuration from server
  composition without defaults (#1638), and take nothing from `src/dispatcher/` or `src/transport*.ts`
  (#1615).
- **SMTP:**
  - Require TLS. As written, recipient, subject and body, Auth links and codes included, cross the
    network in clear text to any configured host without credentials.
  - A stable `Message-ID` proves neither non-acceptance nor deduplication, and the id does not fit
    `ProviderRef` (#1650).
  - A 5xx at the greeting, `EHLO`, `AUTH` or `MAIL FROM` must not read as a refused message.
  - A refused connection submitted nothing but answers `provider_unavailable`, which D21 reads as
    unknown. With no lookup, such an intent could never be resolved.
  - The time limit must bound the whole submission.
  - The subject is written as one base64 encoded word. A long subject exceeds the 75 characters of
    an encoded word ([RFC 2047](https://www.rfc-editor.org/rfc/rfc2047#section-2)) and can exceed
    the 1000 octet line limit
    ([RFC 5321, 4.5.3.1.6](https://www.rfc-editor.org/rfc/rfc5321#section-4.5.3.1.6)).
  - A reply code with no space or text after it is legal
    ([RFC 5321, 4.2](https://www.rfc-editor.org/rfc/rfc5321#section-4.2)) but ignored (`smtp.ts:107`),
    so such an acceptance ends as `timeout`.
- **Cloudflare binding:** review the error codes one by one before any counts as a refusal; a
  timed-out call may still complete.
- **Cloudflare REST:**
  - The same refusal range problem as Resend (#1649).
  - A bounced recipient must not map to proven non-acceptance. The answer carries a message id, and
    D21 records a bounce as `DELIVERY_FAILED`, a failure after acceptance (#1649, #1653). A
    suppressed recipient is documented as dropped, which is a different case.
  - Redirects must not be followed, and the abort must also cover reading the response body.

Resend's own documentation
([idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys), read 2026-11-29) says
an idempotency key is kept for 24 hours, the same key and payload return the first response, another
payload answers 409 `invalid_idempotent_request`, and a request still in progress answers 409
`concurrent_idempotent_requests`. It does not state the key's scope. The code proves only that the
header is sent.

Attachments belong to #1666 to #1669, correlation to #1641, #1650 and #1652, observations to #1651
to #1655, and recovery to #1656 to #1660.

## No new submission after an unclear answer (#1616)

The demo turns every `EmailDeliveryUnavailable` into `RETRY` (`deliveryOutcomeOf`,
`src/dispatcher/plan.ts`) and its ledger sends again for up to 24 hours. Its Cloudflare REST transport
reports a 5xx that way, so a message accepted before the error could be sent twice. **That rule is not
adopted.** Neither the transport nor an adapter decides a next attempt; for a Communications message,
Communications does (#1403). **The property does not hold for every live send path**: see the open gap
below.

| Communications handoff outcome                            | What it proves                | Next submission                                                       |
| --------------------------------------------------------- | ----------------------------- | --------------------------------------------------------------------- |
| `NOT_ATTEMPTED`                                           | Nothing was submitted         | The same intent may continue when it is evaluated again               |
| `UNAVAILABLE` `configuration`                             | No request was made           | The same, by Core redelivery or redrive; only before any request      |
| `MESSAGE_INVALID` with `PROVIDER_NOT_ASKED`               | The provider was not asked    | Halted                                                                |
| `REJECTED`                                                | The provider refused          | Only `rate_limited` under an approved recovery rule; otherwise halted |
| `UNAVAILABLE` `provider_unavailable`, any `INDETERMINATE` | Nothing about acceptance      | None until a reconciliation proves non-acceptance                     |
| No stored answer (attempt still `PREPARED`)               | Nothing about acceptance      | The same                                                              |
| `ACCEPTED`                                                | The provider took the message | Never                                                                 |

`UNAVAILABLE` `configuration` is recorded and the delivery then fails (#1634), so a broken deployment
leaves it `dead` and redrivable instead of completed. An adapter may answer it only before any request.
An answer that claims `configuration` and carries a `providerStatus` contradicts itself and is stored
as `INDETERMINATE` / `response_invalid`. `NOT_ATTEMPTED` with `NO_ADAPTER_CONFIGURED` completes the
delivery.

Such a message reads as `PREPARED` / in progress with no reason code and no feed reason, also once its
delivery is `dead`: the cause `configuration` is only on its `SUBMISSION_ANSWERED` history entry, and
only an operator redrive moves it. A source with a required message cannot see that from the headline.

**Awaiting product-owner confirmation.** Every Core delivery after such a proven non-submission starts
a new attempt with its own protected release: up to the worker's retry budget (five deliveries) and as
many again after each redrive. This needs no recovery rule, so it also happens for a type with recovery
`NONE`, the three Auth types included, and these attempts do not count against an approved limit. The
#1634 addendum says Communications adds no automatic retry and does not change Auth `NONE` /
`NOT_ALLOWED`. This code reads a redelivery after a proven non-submission as not being a Technical Retry
in that sense. The product owner has not confirmed that reading. Pinned by
`verticals/communications/tests/integration/unknown-outcome-redelivery.test.ts`.

A stop in preparation is shown in the history, Read, source feed and recovery evaluation under one
closed code. A template, language or protected release stop shows its own cause, so
`PROTECTED_RELEASE_UNAVAILABLE` and `PROTECTED_RELEASE_INCOMPLETE` stay distinct. The code is derived
from the stored reasons when read, so rows written before show the cause too; recovery evaluations
written before keep the code they stored.

A Core redelivery and an operator redrive run the same evaluation again. They are not a send approval,
and neither an idempotency key, an SMTP `Message-ID` nor another provider changes that.

Proof, with doubles for the provider (none of it is provider evidence):

- Transport: a received submission followed by 5xx or a redirect, a dropped, cut, unreadable or
  missing answer is one request and never a refusal or `configuration`
  (`packages/email-delivery/tests/unit/unknown-outcome.test.ts`,
  `scripts/tests/email-delivery-redirect.test.mts`).
- Communications, under Core's own claim, retry, dead letter and redrive:
  `verticals/communications/tests/integration/unknown-outcome-redelivery.test.ts`. Also
  `technical-retry.test.ts`, `late-provider-answer.test.ts`, `reconciliation.test.ts` and, for an
  Explicit Resend, `tests/unit/resend-admission.test.ts`.
- Auth direct sender, narrowly: one invocation of a callback is one `send`, and an unknown outcome
  reaches the caller
  (`verticals/commerce-customer-context/tests/unit/portal-auth-transactional-email.test.ts`). It
  proves nothing about how often a callback is invoked.

What is not proven or not closed:

- No adapter joins the two halves, so no test runs from a provider answer to the stored attempt.
- **408 and 409 read as proven refusal today (#1649).** A 409 can mean that a request with the
  same key already exists. No automatic retry follows (`provider_rejected` halts), but the history
  shows a failure, and an Explicit Resend of a type that allows one would be admitted.
- Communications continues an intent whose attempts provably submitted nothing without any approved
  recovery rule (`verticals/communications/src/domain/recovery/retry-eligibility.ts`), and since #1634 a
  broken configuration also triggers that continuation by itself. The #1616 specification names such a
  rule as a condition of every automatic Technical Retry. See the open confirmation above.
- The Auth route follows the presence of the relay credential, so a deployment that loses it goes back
  to the direct sender (#1681).
- An unknown outcome stays unknown. No transport can look an outcome up, and a redelivery after a lost
  answer completes without calling anything. Obtaining the evidence, an acceptance lost between the
  call and its record, recovery limits and the unresolvable case belong to #1605 (#1657 to #1660).
- End-to-end acceptance and live provider evidence belong to #1612 (#1678 to #1682). Not run.

### Open: the enrollment continuation sends the verification e-mail again

**Not closed.** The existing Commerce Portal Auth enrollment continuation sends the verification e-mail
again after an unknown outcome, so one account creation can reach the provider more than once. This is
Auth behaviour that D22 did not change. Changing it needs the product owner's decision. Paths are under
`verticals/commerce-customer-context/`.

1. Account creation commits the user row and then sends
   (`api/portal-auth/provider/account-create.ts`). Any failed send, a 5xx, timeout or lost answer
   included, ends the request as unavailable and no outcome is recorded.
2. After the 30 second lease, the sweeper of the API host
   (`src/workers/enrollment-continuation-sweeper.ts`) or a read of the Attempt
   (`api/portal-auth/enrollment/http.ts`) resumes the Attempt.
3. The resume reconciles `provider.account.create`
   (`src/enrollment/continuation/enrollment-continuation.ts`,
   `src/enrollment/orchestration/owner-effect-registry.ts` and
   `owner-transition-composition.ts`), and
   `src/portal-auth/persistence/portal-auth-account-creation-reconciliation.ts` calls the provider's
   `sendVerificationEmail`. It does not read what the first send did. While the account is still
   unverified, Better Auth sends: a second provider request, without an idempotency key.

- A provider that accepted the first message and answered 500 gets a second one. So does a host that
  stopped after an accepted send and before the outcome was recorded.
- A failed second send leaves the operation `INDETERMINATE` and due again. The sweeper stops after 8
  sweeps of one Attempt revision (`SWEEP_BUDGET`); that budget does not limit resumes by a read.
- The behaviour is locked by `tests/integration/enrollment-journeys-http.test.ts`, "reissues
  verification through continuation before reconciling a committed account as successful": the first
  answer is 503 and the continuation makes the second request.
- On the direct route a repeated creation of the same owner invocation also sends again
  (`directVerificationReplayLayer`), locked by
  `tests/integration/enrollment-account-creation-correlation.test.ts`, "legacy direct delivery".
- On the Communications route, read from the code and not covered by a test: the reconciliation does
  not ask `CommercePortalAuthVerificationReplay`, so the callback finds no reservation and commits a
  new issuance with a new Communication Request, although the earlier one may be unknown.

## Gaps and their owners

| Gap                                                                                                                                                                         | Issue                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| No adapter translates transport answers into `MessageHandoffOutcome`; production composes the unavailable one                                                               | #1619, #1649                  |
| The enrollment continuation sends the verification e-mail again after an unknown outcome                                                                                    | Product owner decision, #1605 |
| Communications declares no registered workload call for the Auth release, so production releases and prepares nothing                                                       | #1618                         |
| No process calls the observation ingest as the adapter workload, and no credential is set for it                                                                            | #1622                         |
| One process-wide key, sender and endpoint; no tenant or account binding                                                                                                     | #1638                         |
| A missing sender is reported as the configuration reason `api_key`                                                                                                          | #1638                         |
| A key or API key with a character outside Latin-1 passes the checks. On Node no request is made and the outcome reads as unknown; on Workers the request is sent            | #1643, #1649                  |
| The stored binding is not yet part of the message history                                                                                                                   | #1641                         |
| No attempt-scoped idempotency key and no stored digest of what was sent                                                                                                     | #1643                         |
| The Auth route follows the presence of the relay credential: no pinned route, no guard against a second send                                                                | #1681                         |
| 408 and 409 are answered as a proven rejection                                                                                                                              | #1649                         |
| Resend ids may be 256 free characters; `ProviderRef` allows 200 restricted ones                                                                                             | #1650                         |
| No provider callbacks, signature checks or event correlation                                                                                                                | #1651 to #1655                |
| Nothing obtains evidence about an unknown outcome (no provider lookup or callback), so D21's `reconcile-provider-evidence` worker, fed by the observation ingest, gets none | #1622, #1651, #1657 to #1660  |
| The neutral message has no tag or metadata field to correlate a provider event                                                                                              | #1643, #1652                  |
| The neutral message has no attachment field                                                                                                                                 | #1666 to #1669 (#1668 later)  |
| No end-to-end proof with a real adapter, and no live provider evidence                                                                                                      | #1678 to #1682                |
