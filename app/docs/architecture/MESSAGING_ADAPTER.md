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
| One submission            | the transport        | One `send` makes at most one provider request. No retry, no queue, no memory of earlier calls    |
| Submission receipt        | provider, relayed    | `{ accepted: true, id }`: the provider took the API submission. Not delivery, not a read         |
| Stored intent and attempt | Communications (D21) | Message Intent, Delivery Attempt, provider observations: the only business history               |
| Next attempt              | Communications (D21) | Recovery decides it from proven non-acceptance or proven non-submission. Never from an error tag |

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
| 429                                                           | `EmailDeliveryRejected` `rate_limited`                    | yes          |
| Any other status below 500                                    | `EmailDeliveryRejected` `provider_rejected`               | yes          |

The last row is too wide: it includes HTTP 408 and 409, which do not prove a refusal. See the gaps.

Proof: `packages/email-delivery/tests/unit`.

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

| Demo part                                                                                                    | What it is                                                                             | Decision        |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | --------------- |
| `packages/email-delivery/src/{smtp,cloudflare,cloudflare-api}.ts`                                            | Provider transport                                                                     | Candidates only |
| `.../src/{transport,transport.node,transport.workerd,transport-runtime}.ts`                                  | Demo provider selection: test-capture routing by recipient, defaults, company settings | Not adopted     |
| `.../src/dispatcher/{sources,person-invitation}.ts`                                                          | SQL over other owners' tables                                                          | Not adopted     |
| `.../src/dispatcher/{plan,templates,senders,recipients}.ts`                                                  | Business planning: which message, to whom, from whom, with what content                | Not adopted     |
| `.../src/dispatcher/dispatch.ts`                                                                             | Its own send decision and scheduling                                                   | Not adopted     |
| `.../src/dispatcher/{ledger,scope}.ts`                                                                       | A second send history with its own `RETRY` backoff and window                          | Not adopted     |
| `.../src/dispatcher/contract.ts`                                                                             | Demo vocabulary, `DEMO_TENANT_ID` and hard-coded company ids                           | Not adopted     |
| `.../src/{receipt-api,receipt-client}.ts`, `apps/shell-super-app/api/email/`                                 | A second Read of what was sent                                                         | Not adopted     |
| `scripts/demo/email-dispatcher/` and the five `demo_email` migrations under `packages/core-runtime/drizzle/` | Demo runner and ledger schema inside Core                                              | Not adopted     |

### Owner inputs the demo took without a public contract

Communications approves three message types today, all of Commerce Portal Auth. None of the demo's
inputs has an approved message type or a published source contract, and D22 does not add one. A
missing or unavailable owner contract stops the message; it is never replaced by a private read.

| Demo message       | Private data it read                                                               | What its owner would have to publish first                                                   |
| ------------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Order status       | `demo_merchandise.orders`                                                          | An Order occurrence and recipient Read (D34, not activated)                                  |
| Rent reminder      | `finance_billing.finance_states`, `core.legal_entities`                            | A Billing occurrence and recipient Read (not activated)                                      |
| Agenda notice      | `facility_operations.agenda_states`, `core.principal_auth_bindings`, `auth."user"` | The agenda owner's occurrence and recipient Read                                             |
| Storefront inquiry | `work_tasks.work_states`                                                           | The inquiry owner's occurrence and a configured staff inbox                                  |
| Staff invitation   | `core.person_invitations`, `auth."user"`, `auth.verification` (reads the token)    | A Core or staff Auth release contract. This is not the Commerce invitation of #1661 to #1665 |

Provider evidence belongs to exactly one Delivery Attempt (`tenantId`, `intentId`, `attemptId` in
`MessageHandoffResult` and `ProviderObservationInput`). Technical correlation data that a later D22
issue stores supports that history; it is not a second history and never approves a submission.

### Boundary guard

`scripts/tests/email-delivery-transport-boundary.test.mts` (`pnpm test:scripts`, CI Repository
Tooling gate) pins the package's dependencies, exports, source modules and every imported name. It
fails on a database or queue client, an owner package, a new module such as a planner or ledger, a
persistence or queue capability of Effect, and a computed load. It does not judge logic written
inside a reviewed module; review does.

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
adopted.** Neither the transport nor the adapter decides a next attempt; Communications does (#1403).

| Handoff outcome                                           | What it proves                | Next submission                                                       |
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

- Transport: a received submission followed by 5xx, a dropped, cut, unreadable or missing answer is
  one request and never a refusal or `configuration`
  (`packages/email-delivery/tests/unit/unknown-outcome.test.ts`).
- Communications, under Core's own claim, retry, dead letter and redrive:
  `verticals/communications/tests/integration/unknown-outcome-redelivery.test.ts`. Also
  `technical-retry.test.ts`, `late-provider-answer.test.ts`, `reconciliation.test.ts` and, for an
  Explicit Resend, `tests/unit/resend-admission.test.ts`.
- Auth direct sender: one `send` per message for every unknown outcome
  (`verticals/commerce-customer-context/tests/unit/portal-auth-transactional-email.test.ts`).

What is not proven or not closed:

- No adapter joins the two halves, so no test runs from a provider answer to the stored attempt.
- **408, 409 and 3xx read as proven refusal today (#1649).** A 409 can mean that a request with the
  same key already exists. No automatic retry follows (`provider_rejected` halts), but the history
  shows a failure, and an Explicit Resend of a type that allows one would be admitted.
- Observation ingest and the retry begin take different advisory locks, so evidence of acceptance can
  commit while a retry after a proven non-acceptance is being begun (#1656).
- An unknown outcome stays unknown. No transport can look an outcome up, and a redelivery after a lost
  answer completes without calling anything. Obtaining the evidence, an acceptance lost between the
  call and its record, a stalled caller that calls after its lease, recovery limits and the
  unresolvable case belong to #1605 (#1656 to #1660).
- End-to-end acceptance and live provider evidence belong to #1612 (#1678 to #1682). Not run.

## Gaps and their owners

| Gap                                                                                                           | Issue                        |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| The adapter's input is private to Communications and carries no content or call authority                     | #1617                        |
| No adapter translates transport answers into `MessageHandoffOutcome`; production composes the unavailable one | #1619, #1649                 |
| Content, original address and Auth link or code are not released to a transport                               | #1618, #1631 to #1636        |
| No process calls the observation ingest as the adapter workload, and no credential is set for it              | #1622                        |
| One process-wide key, sender and endpoint; no tenant or account binding; the package sets no redirect policy  | #1638                        |
| No provider, account or environment is stored with the attempt before the call                                | #1641, #1656                 |
| No attempt-scoped idempotency key and no stored digest of what was sent                                       | #1643                        |
| 408, 409 (and 3xx when redirects are not followed) are answered as a proven rejection                         | #1649                        |
| Resend ids may be 256 free characters; `ProviderRef` allows 200 restricted ones                               | #1650                        |
| No provider callbacks, signature checks or event correlation                                                  | #1651 to #1655               |
| No reconciliation of an unknown outcome                                                                       | #1657 to #1660               |
| The neutral message has no attachment field                                                                   | #1666 to #1669 (#1668 later) |
| No end-to-end proof with a real adapter, and no live provider evidence                                        | #1678 to #1682               |
