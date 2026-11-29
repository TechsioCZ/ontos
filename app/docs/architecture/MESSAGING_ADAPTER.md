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

| Public entry | Content                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------ |
| `./server`   | `EmailDeliveryService.send`, `EmailDeliveryMessage`, `EmailDeliveryReceipt` and the four tagged errors       |
| `./resend`   | `ResendEmailDeliveryLive`, `ResendEmailDeliveryConfig`, the environment parser and its `Layer`, the endpoint |

Four things that must stay apart:

| Thing                     | Owner                | What it says                                                                                     |
| ------------------------- | -------------------- | ------------------------------------------------------------------------------------------------ |
| One submission            | the transport        | One `send` makes at most one provider request. No retry, redirect, queue or memory of calls      |
| Submission receipt        | provider, relayed    | `{ accepted: true, id }`: the provider took the API submission. Not delivery, not a read         |
| Stored intent and attempt | Communications (D21) | Message Intent, Delivery Attempt, provider observations: the only business history               |
| Next attempt              | Communications (D21) | Recovery decides it from proven non-acceptance or proven non-submission. Never from an error tag |

The last two rows hold for Communications messages only. The Auth direct sender stores no attempt, and an existing Auth
flow sends again after an unknown outcome ([open gap](#open-the-enrollment-continuation-sends-the-verification-e-mail-again)).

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

A redirect is never followed: a fetch based client would post the message a second time after a 307 or 308. The
adapter controls the request it makes, not a wrapper around the injected `HttpClient`: a composition that adds its own
retry or redirect following to that client repeats the request.

Proof: `packages/email-delivery/tests/unit`, and for redirects through the real fetch client
`scripts/tests/email-delivery-redirect.test.mts`.

### Who uses it

- Commerce Portal Auth sends its three messages directly
  (`verticals/commerce-customer-context/api/portal-auth/provider/transactional-email.ts`), without an
  idempotency key and without Communications.
- Communications imports the package for types only. Its production handoff is
  `unavailableMessageHandoffLayer`, which answers `NOT_ATTEMPTED` / `NO_ADAPTER_CONFIGURED`
  (`verticals/communications/src/composition/owner-ports.ts`).
- Lean Core, staff Auth and the Shell neither depend on nor import the package
  (`scripts/tests/communications-core-absence.test.mts`).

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

Read from `987b04163` under `app/packages/email-delivery/` (`src/smtp.ts`, `src/cloudflare.ts`,
`src/cloudflare-api.ts`, `tests/unit/`). The claims describe that code, not the providers' feature
lists. The demo tests were read, not run. The demo pins an older Effect version, so any reuse is a
reviewed port.

| Capability in the code | Resend (current)                                | SMTP                                                                                                                      | Cloudflare Workers binding                     | Cloudflare REST                                                   |
| ---------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------- |
| Verdict                | Use                                             | Candidate, needs changes                                                                                                  | Candidate, needs changes                       | Candidate, needs changes                                          |
| Acceptance             | 2xx with `id`                                   | `250` after `DATA`                                                                                                        | Result with a non-blank `messageId`            | 2xx with the recipient in `delivered` or `queued`                 |
| Provider id            | 1 to 256 characters                             | Own `Message-ID`, `<64 hex>@<sender domain>`                                                                              | Any non-blank string, no length limit          | 1 to 256 characters                                               |
| Idempotency            | Key sent as header                              | Key only seeds the `Message-ID`. No deduplication                                                                         | Key ignored                                    | Key ignored                                                       |
| Attachments            | None                                            | None                                                                                                                      | None                                           | None                                                              |
| Outcome lookup         | None                                            | None                                                                                                                      | None                                           | None                                                              |
| `Rejected`             | Any non-2xx below 500                           | Any unexpected reply that is not 4xx, including a failed `AUTH`                                                           | Never                                          | Any non-2xx below 500, and a bounced or suppressed recipient      |
| `Unavailable`          | 5xx                                             | Transport loss or timeout before the body is written, any 4xx reply (also after `DATA`), unusable setup (`configuration`) | Missing binding or sender (`configuration`)    | 5xx; missing or malformed credentials or sender (`configuration`) |
| `Indeterminate`        | Transport, timeout, unreadable 2xx              | Transport loss or timeout after the message body was written                                                              | Every thrown error, timeout, unreadable result | Transport, timeout, unreadable 2xx, recipient not listed          |
| Runtime                | Injected `HttpClient`                           | Node only (`node:net`, `node:tls`). Implicit TLS only, no `STARTTLS`                                                      | Cloudflare Workers only                        | Global `fetch` with its default redirect following                |
| Timeout                | 10 seconds per submission                       | 10 seconds per reply, not per submission                                                                                  | 10 seconds, the call itself is not cancelled   | 10 seconds, request aborted                                       |
| Configuration          | API key and sender required, endpoint defaulted | Silent defaults to `127.0.0.1:1025` and a demo sender, without TLS                                                        | Binding and sender                             | Account id, token and sender                                      |
| Tests in the demo      | `resend.test.ts`                                | `smtp.test.ts`, `smtp-config.test.ts`                                                                                     | `cloudflare.test.ts`                           | `cloudflare-api.test.ts`                                          |

Before any candidate is adopted:

- **All:** map answers to the D21 meanings above. `provider_unavailable` there means the effect is
  unknown; a candidate must never present it as safe to retry. Take configuration from server
  composition without defaults (#1638), and take nothing from `src/dispatcher/` or `src/transport*.ts`
  (#1615).
- **SMTP:** a stable `Message-ID` proves neither non-acceptance nor deduplication. Its id does not fit
  `ProviderRef` (#1650), its failed `AUTH` must not read as a refused message, and its time limit must
  bound the whole submission.
- **Cloudflare binding:** cannot prove a refusal, and a timed-out call may still complete.
- **Cloudflare REST:** the same refusal range problem as Resend (#1649); redirects must be controlled.

Resend's own documentation (read 2026-11-29) says an idempotency key is kept for 24 hours, the same
key and payload return the first response, another payload answers 409
`invalid_idempotent_request`, and a request still in progress answers 409
`concurrent_idempotent_requests`. It does not state the key's scope. The code proves only that the
header is sent.

Attachments belong to #1666 to #1669, correlation to #1641, #1650 and #1652, observations to #1651
to #1655, and recovery to #1656 to #1660.

## No new submission after an unclear answer (#1616)

The demo turns every `EmailDeliveryUnavailable` into `RETRY` (`deliveryOutcomeOf`,
`src/dispatcher/plan.ts`) and its ledger sends again for up to 24 hours. Its Cloudflare REST transport
reports a 5xx that way, so a message accepted before the error could be sent twice. **That rule is not
adopted.** Neither the transport nor an adapter decides a next attempt; for a Communications message, Communications
does (#1403). **The property does not hold for every live send path**: see the open gap below.

| Communications handoff outcome                            | What it proves                | Next submission                                                       |
| --------------------------------------------------------- | ----------------------------- | --------------------------------------------------------------------- |
| `NOT_ATTEMPTED` `NO_ADAPTER_CONFIGURED`                   | Nothing was submitted         | The same intent may continue when it is evaluated again               |
| `UNAVAILABLE` `configuration`                             | No request was made           | The same. An adapter may answer this only before any request          |
| `MESSAGE_INVALID` with `PROVIDER_NOT_ASKED`               | The provider was not asked    | Halted                                                                |
| `REJECTED`                                                | The provider refused          | Only `rate_limited` under an approved recovery rule; otherwise halted |
| `UNAVAILABLE` `provider_unavailable`, any `INDETERMINATE` | Nothing about acceptance      | None until a reconciliation proves non-acceptance                     |
| No stored answer (attempt still `PREPARED`)               | Nothing about acceptance      | The same                                                              |
| `ACCEPTED`                                                | The provider took the message | Never                                                                 |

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
  recovery rule (existing D21 behaviour,
  `verticals/communications/src/domain/recovery/retry-eligibility.ts`). The #1616
  specification names such a rule as a condition of every automatic Technical Retry. Not changed
  here.
- The Auth route follows the presence of the relay credential, so a deployment that loses it goes back
  to the direct sender (#1681).
- Observation ingest and the retry begin take different advisory locks, so evidence of acceptance can
  commit while a retry after a proven non-acceptance is being begun (#1656).
- An unknown outcome stays unknown. No transport can look an outcome up, and a redelivery after a lost
  answer completes without calling anything. Obtaining the evidence, an acceptance lost between the
  call and its record, a stalled caller that calls after its lease, recovery limits and the
  unresolvable case belong to #1605 (#1656 to #1660).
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

| Gap                                                                                                           | Issue                         |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| The adapter's input is private to Communications and carries no content or call authority                     | #1617                         |
| No adapter translates transport answers into `MessageHandoffOutcome`; production composes the unavailable one | #1619, #1649                  |
| The enrollment continuation sends the verification e-mail again after an unknown outcome                      | Product owner decision, #1605 |
| Content, original address and Auth link or code are not released to a transport                               | #1618, #1631 to #1636         |
| No process calls the observation ingest as the adapter workload, and no credential is set for it              | #1622                         |
| One process-wide key, sender and endpoint; no tenant or account binding                                       | #1638                         |
| No provider, account or environment is stored with the attempt before the call                                | #1641, #1656                  |
| No attempt-scoped idempotency key and no stored digest of what was sent                                       | #1643                         |
| 408 and 409 are answered as a proven rejection                                                                | #1649                         |
| Resend ids may be 256 free characters; `ProviderRef` allows 200 restricted ones                               | #1650                         |
| No provider callbacks, signature checks or event correlation                                                  | #1651 to #1655                |
| No reconciliation of an unknown outcome                                                                       | #1657 to #1660                |
| The neutral message has no attachment field                                                                   | #1666 to #1669 (#1668 later)  |
| No end-to-end proof with a real adapter, and no live provider evidence                                        | #1678 to #1682                |
