# Messaging Adapter (step 22)

Current state of the path from an approved Communications message to an email provider, what the shared
transport does and does not do, and the gaps that later D22 issues (#1598) close. The boundary of the
shared package is fixed by [ADR-0022](../../../docs/adr/0022-optional-provider-neutral-email-delivery.md);
domain terms are in [the Communications context](../../../docs/contexts/communications/CONTEXT.md).

**Production delivery remains unverified.** The worker composes the
[Messaging Adapter](#the-messaging-adapter-1638-1641-1643-1649-1650) and
[declares its owner calls](#composition-and-workload-authority-1618-1619-1622).
A deployment needs relay workload bindings, provider configuration, confirmed Privacy inputs and
active Tenant revisions. The [invitation wording](./DEPLOYMENT.md#counterparty-invitation-proof-seal-key)
has approval for CS/EN v1. Tenant activation is separate. Portal Auth wording still awaits approval.
The [provider callback route](#provider-callbacks-1651-1652-1653-1655) is off by default. The
[acceptance evidence](../evidence/1598/acceptance.md#d22-scenario-matrix) distinguishes controlled
tests from the outstanding deployment, provider registration, delivery and inbox checks.

## The shared transport (#1613)

`@app/email-delivery` (`packages/email-delivery`) is the one mailer D22 builds on. Do not add a second
one beside it.

| Public entry | Content                                                                                                                                                                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `./server`   | `EmailDeliveryService.send`, `EmailDeliveryMessage`, `EmailDeliveryReceipt` and the four tagged errors                                                                                                                                        |
| `./resend`   | `ResendEmailDeliveryLive`, `makeResendEmailDelivery` (one transport for one configuration), `ResendEmailDeliveryConfig`, the endpoint, the environment parser, its `Layer`, key schema and types, and `ResendEmailDeliveryConfigurationError` |

A message carries one recipient (`to`), `subject`, `text`, optional `html`, an optional
`idempotencyKey` and optional `tags`, sent as Resend `tags`. The transport does not check tag names or
values; Resend allows ASCII letters, digits, `_` and `-`, up to 256 characters each. The sender is
configuration. There is no reply-to, header, metadata or attachment field.

Four things that must stay apart:

| Thing                     | Owner                | What it says                                                                                     |
| ------------------------- | -------------------- | ------------------------------------------------------------------------------------------------ |
| One submission            | the transport        | One `send` makes at most one provider request. No retry, redirect, queue or memory of calls      |
| Submission receipt        | provider, relayed    | `{ accepted: true, id }`: the provider took the API submission. Not delivery, not a read         |
| Stored intent and attempt | Communications (D21) | Message Intent, Delivery Attempt, provider observations: the only business history               |
| Next attempt              | Communications (D21) | Recovery decides it from proven non-acceptance or proven non-submission. Never from an error tag |

The last two rows hold for Communications messages only. The Auth direct sender stores no attempt; the
enrollment continuation only observes the account and sends nothing
([enrollment](#the-enrollment-sends-no-second-verification-e-mail)).

A second `send` with the same message is a second provider request. An idempotency key is forwarded
when the caller supplies one and is not a send approval.

### What `send` through Resend answers

| Situation                                                            | Answer                                                                                                | Request made |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------ |
| Unusable API key, sender or endpoint                                 | `EmailDeliveryUnavailable` `configuration`                                                            | no           |
| Invalid recipient, subject, body or idempotency key                  | `EmailDeliveryInvalidMessage`                                                                         | no           |
| 2xx with an id of 1 to 4096 characters                               | receipt                                                                                               | yes          |
| 2xx whose body cannot be read or carries no usable id                | `EmailDeliveryAcceptanceIndeterminate` `response_invalid`                                             | yes          |
| Connection or transport failure                                      | `EmailDeliveryAcceptanceIndeterminate` `transport`                                                    | possibly     |
| No complete answer within the timeout (10 seconds by default)        | `EmailDeliveryAcceptanceIndeterminate` `timeout`                                                      | possibly     |
| A redirect, or any other status below 400 that is not 2xx            | `EmailDeliveryAcceptanceIndeterminate` `response_invalid`                                             | yes          |
| 400, 401, 403, 404, 405, 422                                         | `EmailDeliveryRejected` `provider_rejected`                                                           | yes          |
| 429 with the error name `rate_limit_exceeded`                        | `EmailDeliveryRejected` `rate_limited`, `retryAfterSeconds` when `retry-after` is a number of seconds | yes          |
| 429 with `daily_quota_exceeded` or `monthly_quota_exceeded`          | `EmailDeliveryRejected` `provider_rejected` with `quota`                                              | yes          |
| 429 with any other or no readable error name                         | `EmailDeliveryRejected` `rate_limited`                                                                | yes          |
| 409 `concurrent_idempotent_requests` or `invalid_idempotent_request` | `EmailDeliveryUnavailable` `provider_unavailable` with `status` and `conflict`                        | yes          |
| **Every other 4xx and 5xx**, 408 and other 409 included              | `EmailDeliveryUnavailable` `provider_unavailable` with `status`                                       | yes          |

Only the statuses Resend documents as refusals of a send are refusals
([errors](https://resend.com/docs/api-reference/errors), read 2026-11-30); a 429 is told apart further
by the error `name` of the answer (`resend.ts`, `classifyTooMany`; only the name is read, never the
message). `provider_unavailable` proves nothing about acceptance: both 409 idempotency answers can
exist beside an accepted original request. The classification is shared, so the Auth direct sender
reads it too.

A fetch based client never follows a redirect: after a 307 or 308 it would post the message a second
time. The adapter controls the request it makes, not another `HttpClient` implementation or a wrapper
around the injected one: a client that retries or follows redirects itself repeats the request.

Proof: `packages/email-delivery/tests/unit`, and for redirects through the real fetch client
`scripts/tests/email-delivery-redirect.test.mts`.

### Who uses it

- Commerce Portal Auth, the one live user, sends its three messages over one of two routes per
  deployment, declared in `COMMERCE_PORTAL_AUTH_EMAIL_ROUTE`
  (`verticals/commerce-customer-context/src/portal-auth/communications/email-route.ts`, #1681). No
  credential selects a route; see
  [the route runbook](./DEPLOYMENT.md#portal-auth-e-mail-route).
  - `DIRECT`: Auth sends them itself (`api/portal-auth/provider/transactional-email.ts`), without an
    idempotency key and without Communications.
  - `COMMUNICATIONS`: Auth hands them to Communications, whose worker submits through the Messaging
    Adapter once a deployment has provider values (`api/portal-auth/provider/communications-email-delivery.ts`).
- The Messaging Adapter submits through it, and the Communications worker composes the adapter.
  Communications' own sources import the transport for types only.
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
   recorded in that transaction too. `bind` proves a malformed message (address, subject, control
   characters, size, a document that is not a link) before any call permit, so such a message ends as
   an attempt closed `MESSAGE_INVALID` with no permit and no provider call. A binding that is not exactly
   the published shape records nothing.
4. A transaction of its own then takes the one call permit (below).
5. `submit` takes only Tenant, intent and attempt. Other identities reach no provider
   (`NOT_ATTEMPTED` / `CALL_NOT_AUTHORIZED`).

The recomputed digest must equal the one stored with the revision and, when the pin has one, the
pinned one (`pinned_template_content_mismatch`). A pin without a digest uses the verified stored one
and is never rewritten. For such a pin the check shows only that the stored revision is intact, not
that it is the text that was pinned, and the intent keeps showing a pin without a digest.

Each of these checks reads the original request scope, not the scope the pin was taken from. In mode
B a pinned English message needs the Czech revision that a new decision for that scope would use
(R-D7): a Legal Entity that ever activated its own Czech text is answered by that history alone, and
only one that never did by the Tenant-wide text. The pin itself is never selected again.

This is fixed forward. An earlier Communications build is not a supported rollback target while
intents are pending, because it does not ask the same Current questions about them.

Only a `text` placeholder marked `ownerSupplied` gets a value from the source
owner, and only when the pinned revision declares it. Only the Counterparty invitation type marks one (its
`companyName`); the three Auth types mark none. A released
value that is blank counts as left out, and one with surrounding space is neither trimmed nor sent;
either stop is `PROTECTED_RELEASE_INCOMPLETE`, which is unproven and asked again.

The prepared input is protected content in memory. It has no Schema and must never reach an outbox,
Action, HTTP payload, stored row, log, span or error. It carries documents as link references only; a
cleared attachment stops with `DOCUMENT_ATTACHMENT_UNSUPPORTED`.

### Documents (#1666, #1667, #1669)

A message type carries a document only when its `documents` policy says so, and a link only in the
body slot the policy names (`linkSlot`, an owner-rendered placeholder). The source owner is never
asked for that slot and may not fill it.

- The document owner is asked for every named document of every evaluation, with the intent, the
  attempt and the original recipient, and asked again for each as the last question before anything
  is bound. A right withdrawn, an owner unreachable or an answer that names another Asset,
  recipient or attempt by then stops the whole message; only the link of that last answer is sent.
  Changes after that check are invisible to the call. Opening a Catalog link still requires current
  Catalog and Core Media access. Each answer names the exact Core Media Asset (revision 1) and,
  for a link, one https link prepared for that attempt, and echoes the attempt and recipient it
  approved. An answer for another attempt is `DOCUMENT_OWNER_UNAVAILABLE` (unproven), for another
  recipient `DOCUMENT_RECIPIENT_MISMATCH` (proven); neither link is used. The echo is the owner's
  claim: whether a link really opens only for that recipient stays the owner's check. The link is put into the body (several
  documents: one link per line) and is stored, logged and traced nowhere. The history keeps the pin:
  reference, Asset, revision and form.
- The first answer pins the Asset and form with the attempt. A later answer that names another stops
  with `DOCUMENT_PIN_NOT_CURRENT`; it never repoints. A Technical Retry is a new evaluation: every
  owner is asked again and a new link is prepared.
- A released value that is left out takes its whole paragraph with it. When the link slot stood
  there, nothing is handed over or pinned and no attempt begins: the stop is
  `DOCUMENT_LINK_SLOT_OMITTED` (unproven), evaluated again when something else triggers the step. A
  link slot the revision requires stops earlier, as the renderer's `required_owner_slot_missing`.
- No slot in the policy or in the pinned text is `DOCUMENT_FORM_UNSUPPORTED` (proven). An approval
  without a usable link is `DOCUMENT_OWNER_UNAVAILABLE` (unproven). One stopped document stops the
  whole message.
- The Current source, recipient and Privacy gates are read once before the documents and once after
  them and the release, for all documents together; the last document question follows that
  reading. A refusal there keeps its own reason; there is no
  document-specific Privacy or recipient verdict.
- After the attempt begins and immediately before the call permit, the source, the original recipient
  and endpoint, Privacy and every linked document owner are asked once more. Anything that moved refuses
  the call (`CURRENT_GATE`, nothing sent) and the redelivered evaluation records the owner's own stop.
  Auth's safe assessment is part of this reading (the limit of ruling 2, below, starts after it).
- Before anything is bound, the prepared links are held against the pins they were made from: revision
  1, a Core Media Asset, the original recipient, one document per slot, and exactly the document and
  Asset pinned at each position. A mismatch stops the message with the closed document reasons and binds
  nothing.
- An approved attachment stops with `DOCUMENT_ATTACHMENT_UNSUPPORTED` before any document owner is asked,
  so an owner outage cannot turn it into a redelivered stop. Attachment transport (#1668) is not built.

In production [the owner ports](../../verticals/communications/src/composition/owner-ports.ts)
pass `catalogDocumentOwnerTransportLive` to the [Catalog adapter](../../verticals/communications/src/integrations/catalog-document-owner.ts).
It asks Catalog's public disclosure Read for a `LINK` under the current handoff authority.
Documents of other modules remain unavailable. No [approved message type](../../verticals/communications/src/domain/catalog/approved-registry.ts)
declares a document policy, so this wiring alone activates no send.

The [Communications integration test](../../verticals/communications/tests/integration/catalog-document-owner.test.ts)
uses a fixture type, Catalog answers in the public contract and doubles for recipient, Privacy,
release and provider HTTP. The [Shell download test](../../apps/shell-super-app/tests/integration/core-media-e2e-document-download.test.ts)
separately opens the content route with current rights and checks refusal after revocation.
It uses seeded identities and an emulated object store. Neither test carries an approved message
from Catalog through Communications to a recipient.

Proof, with labelled doubles for the transport and the release (not provider evidence):
`verticals/communications/tests/integration/prepared-submission-handoff.test.ts`.

### Portal Auth assessment and release (#1632, #1633)

Portal Auth publishes the two Reads below for its own issuances. Customer Context publishes
separate [assessment](../../verticals/commerce-customer-context/src/api/counterparty-invitation-assessment.read.ts)
and [release](../../verticals/commerce-customer-context/src/api/counterparty-invitation-release.read.ts)
Reads for Counterparty invitations.

- `portal-auth-issuance-source` is the safe assessment: Auth's verdict, the account binding and a
  mask. One answer feeds the source and the recipient gate of one owner reading. It carries no
  address.
- `portal-auth-protected-release` releases the original address and the one slot of the flow
  (`verification_link`, `reset_link` or `otp_code`) for one attempt, or refuses with a closed reason.
  Only the `prepare-message-handoff` delivery may ask. Auth issues, extends and changes nothing.
- The released issuance is the intent's own occurrence. One account can hold several live reset
  links, so Communications stops a message whose contact names another issuance
  (`ORIGINAL_ENDPOINT_UNUSABLE`) and asks Auth for no release.
- An issuance Auth holds no record of stops the message for good at the handoff
  (`SOURCE_OCCURRENCE_UNKNOWN`). An Auth that cannot be asked, or answers about another issuance, is
  asked again.
- Auth is last asked by the final reading before the call permit, after the protected release. Between
  that reading and the provider call lie only Communications' own permit transaction and the call: the
  content is held in memory, and a redelivery or restart releases again. An invalidation in that
  interval is not seen; Auth's link or code stays the authority on its use (owner ruling 2 of
  2026-12-02, T3-16).
- The release is Auth's own check, not an echo. It serves only an intent that Communications decided
  `PENDING_HANDOFF` for the issuance's request, as Auth recorded that decision; a request with no
  recorded decision is unavailable (retryable), never a release. Auth pins the template content digest
  per (issuance, intent) at the first release and refuses other content for that intent. The Delivery
  Attempt is Communications' own and is bound through its intent only. If the first submission was
  decided but its report to Auth failed, the source worker resubmits the first Privacy-bound request
  pinned on Auth's outbox row (`submitted_request`), so Communications replays its stored decision and
  the release is served. A row relayed before that release has no pin and can still wait for the
  issuance's expiry.
- A message whose pinned revision leaves no slot for the secret its type requires stops as
  `required_owner_slot_missing`, whatever the revision declares.

Auth judges its lifecycle; Communications keeps no Auth state names. Proof, with the transports run
in process and a labelled Messaging Adapter double: `scripts/integration/auth-communications-*`, and
for who may call, `verticals/commerce-customer-context/tests/integration/communications-owner-reads-admission.test.ts`.

### Privacy intended use (#1752)

Privacy decides on every reading, from references and facts; Communications declares no Controller,
purpose version, activity or legal basis.

- The Privacy canonical intended-use reference (`PrivacyIntendedUseRef {ref, version}`) is today's
  pre-verification policy and its revision. It is context, never an ALLOWED, and it is not the subject
  locator (`PreVerificationBindingRef`).
- The Portal Auth submit worker binds the account first and publishes both references on the original
  recipient (`privacy`). A refused bind publishes nothing and the message stops. A committed bind whose
  reply Privacy withholds (`ActionAlreadyCommitted`) is not a refusal: nothing is submitted and the
  delivery asks again while the issuance is usable.
- Communications stores `{intendedUse, subject, channel, catalogPurposeRef, recipient}` with the intent
  and asks the same question at the decision and before the handoff. Privacy resolves the policy by the
  reference, requires the recipient to be the bound account, and evaluates nothing for an unknown or
  other version, another recipient, a data category outside the use or a channel the policy does not
  cover (`CHANNEL_NOT_COVERED`; an `sms` question against an e-mail policy is not allowed). Only an answer
  that echoes that question is applied.
- A message about a located source record (`SOURCE_ASSERTED`) or a Party (`PARTY_TARGET`) asks Privacy's
  source-processing Read (version 2) with the intended-use reference the source named, under the
  registered workload `privacy.core.communications-source-processing-check` (AD-1 of the
  [audit decisions](../../../docs/pr-2211-d22-audit-decisions.md)). That is D21's source-processing
  consumer, restored. Privacy matches the context from its own deployment configuration and checks the
  intended use and the Legal Entity; Communications checks the activity. A principal that holds
  `communications.core.request-source` must also hold this workload, otherwise every such message ends
  unavailable.
- The request fingerprint ignores the intended-use version, so the first committed request stands. A
  queued intent whose version is no longer configured stops. A redelivery that Core or Communications
  reports as already submitted erases nothing (`REQUEST_ALREADY_SUBMITTED`).
- No Privacy policy is configured by default, so nothing is bound and nothing is sent. Deploy Privacy,
  Communications and Commerce Customer Context first and configure policies afterwards; a skewed peer
  makes the Read unavailable or the request unaccepted, never a send. Privacy and Communications must
  deploy together: the new subject kinds, `CHANNEL_NOT_COVERED` and the version 2 Reads are not read by
  the previous release of either.
- A provider observation changes no Privacy Measure or External Obligation (#1677). An obligation
  keeps its measure, role holder, scope, relationship, decision revision, required result and every
  piece of evidence across revisions. Evidence is typed (`ACKNOWLEDGEMENT`, `APPROVAL` or
  `EXECUTION_EFFECT`, with issuer, target and observation time). `ACHIEVED` or `PARTIAL` needs an
  `EXECUTION_EFFECT` issued by the role holder or the obligation's responsible owner, about the exact
  target, with its observation time, on the first record and on every revision (AD-6). `ACHIEVED`
  also needs the whole obligation evidenced: an effect for every affected scope, or one about the role
  holder as a whole that was not already held while the obligation was not achieved (#1790). An
  acknowledgement or a human claim alone never completes an obligation; such a refusal is final (422).
  The kind and the issuer are stated by the caller: they are a declared claim, not proof that the effect
  happened. The responsible owner is fixed per obligation: a migrated row without one needs a new
  obligation.

The provider, account and environment facts about actual or possible copies and their holders (#1670)
are delivered by the [external copies Read](#external-copies-and-provider-changes-1670-1671). Not
delivered here: per-Tenant workload admission in production (#1618). Proof, with fictional policies and
no Shell: `verticals/privacy/tests/integration/communications-pre-verification-admission.test.ts`,
`scripts/integration/auth-communications-privacy-blocked.test.mts`; for the source-processing path,
`verticals/privacy/tests/integration/source-processing-eligibility-postgres.test.ts` and
`verticals/communications/tests/unit/privacy-eligibility-port.test.ts`.

### The one call of an attempt (#1656)

Knowing the ids, or holding the bound handle, is not enough to call. Two append-only tables that only
routines write say what an attempt is bound to and whether it may be called:
`delivery_attempt_bindings` (provider, account, environment, configuration, idempotency key, content
digest and its key name; no secret, URL or address) and `delivery_attempt_calls` (the one permit).

Right before the call, one transaction checks the pinned revision and the Current language mode again
and then asks `worker_authorize_call`, which answers in this order: `MISSING`, `ALREADY_AUTHORIZED`,
`NOT_PREPARED`, `UNBOUND`, `BLOCKED` (the intent is no longer pending, a proven handoff or recovery
stop exists, an attempt of the intent is accepted, an observation evidences a presence, a conflict
of provider evidence is unresolved, or the latest observation about the original endpoint through the
binding's own provider account is a permanent bounce), `WINDOW_CLOSED` (the 30 second worker lease passed since the
attempt was prepared), or it writes the permit and answers `AUTHORIZED` with the time left on the
database clock. `submit` is bounded by the smaller of that and what is left of the delivery's lease. A
call starts only when that budget covers the transport's own per-submission timeout (the adapter declares
it on the bound handle); otherwise the step refuses `NO_TIME_LEFT`, before the permit and again after it.

The one worker whose begin committed is the only one that ever holds a `submit` handle for the
attempt: only the insert answers `BEGUN`, the attempt id is the row's key, a row is never deleted and
the handle exists in memory only. So when it fails or is shut down before it invoked `submit`, it
records, best effort and in a new transaction, that it made no request. A shutdown while the attempt
is prepared and recorded rolls the whole begin transaction back. The rest of that transaction does
not give way to a shutdown: the wait for its pooled connection, `BEGIN`, the statements Core runs to
open the Tenant scope (isolation check, composition fence lock, authority read, scope settings,
Tenant read) and the `COMMIT`. A shutdown that arrives before the attempt is prepared takes effect
there and rolls back; one that arrives during the `COMMIT` is delivered only when the worker watches
the call, so the committed attempt gets that record too. The server bounds each statement by its
30 second `statement_timeout`; the wait for a free connection has no deadline of its own, and nothing
on this side bounds a dead network. A lost acknowledgement of the begin is different: that worker
cannot tell whether the attempt is its own, so it records nothing.

| Case                                                                                                                             | What happens                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Gate fails, `BLOCKED`, `WINDOW_CLOSED` or no time left                                                                           | No call; recorded `NOT_ATTEMPTED` / `CALL_NOT_AUTHORIZED`; the delivery fails and everything is asked again |
| Permit transaction fails, its acknowledgement is lost, or a shutdown first                                                       | The same, recorded by the holder; if that cannot be saved the attempt stays `PREPARED`                      |
| `ALREADY_AUTHORIZED`, `NOT_PREPARED`                                                                                             | Nothing is touched or called                                                                                |
| `PREPARED`, bound, no permit row, window passed on the database clock                                                            | Closed `NOT_ATTEMPTED` / `CALL_NOT_AUTHORIZED` (`worker_close_unpermitted_attempt`): no provider was asked  |
| `PREPARED` with a permit (also one whose acknowledgement was lost), or an attempt with no binding, and no evidence of a presence | The delivery is never done: deferred until the window passed, then failed until `dead` (redrivable)         |
| The attempts changed while a delivery was about to skip or halt                                                                  | When the history now asks for more, the delivery is redelivered instead of completed                        |
| Lost begin acknowledgement, crash, expired lease, answer not saved                                                               | The attempt stays as it is. None of these proves that no request was made, and it is never called again     |

The delivery rules hold also under a proven stop or a halted recovery. `PreparedWithoutCallPermit` and
`PreparedCallUnresolved` are the two failures after the window; `HandoffHistoryMoved` is the one of a
history that moved. A redrive evaluates the history again, so a refusal that the late holder recorded
in the meantime lets the intent continue.

Each refusal writes one `CALL_REFUSED` line with the attempt id and one closed cause: `TEMPLATE_GATE`,
`BLOCKED`, `WINDOW_CLOSED`, `CURRENT_GATE`, `NO_TIME_LEFT` or `PERMIT_NOT_CONFIRMED`. The same closed
cause is stored on the attempt's `NOT_ATTEMPTED` evidence (`refusal`). `CALL_REFUSAL_NOT_SAVED` says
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

An adapter has to keep its own spans, logs and HTTP tracing free of the message: Communications
cannot clean what an adapter records before it answers. It also has to build its answer from the
declared fields only (an absent one omitted, never a transport receipt spread into it), or every send
reads as an unknown effect. Proof, with labelled doubles and the real adapter:
`verticals/communications/tests/integration/protected-evidence-canary.test.ts` scans every
Communications and Core table, every log line, every span and the process output, and
`handoff-diagnostic-lines.test.ts` shows the lines of a lost or unreadable answer. Communications
bounds no release, source or document call itself; each owner adapter has to.

## The Messaging Adapter (#1638, #1641, #1643, #1649, #1650)

`@app/messaging-adapter` (`packages/messaging-adapter`) is the adapter's library, which only the
Communications deployment composes. It depends on the published Communications contracts
and the email transport, and has no database, owner call, queue, ledger or retry.

| Public entry           | Content                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `./configuration`      | The three variable names and `resolveProviderConfiguration`, which never fails        |
| `./transport`          | `makeMessagingTransport`: the `MessageTransport` (`bind`, then the handle's `submit`) |
| `./provider-reference` | `providerReferenceOf`, the one mapping of a provider's id to a safe reference         |
| `./resend-callback`    | `verifyResendCallback`, then `readResendCallback`: what a signed webhook proves       |

`verticals/communications/src/integrations/resend/resend-submission.service.ts` builds
`resendMessageHandoffLayerFrom()` from the variables and the host's `HttpClient`. It reads the
environment itself and keeps empty values, which Effect's default provider would take for unset ones.
The worker host composes it (`composition/owner-ports.ts`), and the deployment declares the sender,
digest key and webhook route variables on the Communications services
([what that requires](./DEPLOYMENT.md#module-credentials-and-bindings)).

### Configuration (#1638)

Provider, account, environment, endpoint, credential and sender come from the deployment's variables
only. Nothing of a request or message can add or override one. The shared package's `RESEND_*` variables
are not read.

- `ONTOS_COMMUNICATIONS_PROVIDER_SENDERS`: a JSON list of `{tenantId, accountRef, environment,
  configurationRef, apiKey, apiKeyAccountRef?, from, endpoint?, sharedAccount?}`, one entry for each
  Tenant. `accountRef` and `environment` are 1 to 64 of `A-Za-z0-9._-`; the endpoint is `https` without
  credentials and on the Resend API origin only (any other host would receive the credential and the
  message, so the entry is refused); the API key is visible ASCII. `apiKeyAccountRef` is the account the
  key was issued for, as its issuer names it: when present it must equal `accountRef`, else the entry is
  refused. The check is opt-in: an entry without it is used and logged as a warning, because nothing can
  then prove that a key belongs to the account it is declared under.
- `ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY`: `{ref, key}`, the key at least 32 characters
  ([RFC 2104](https://www.rfc-editor.org/rfc/rfc2104#section-3): not shorter than the hash output).
- `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS`: where set, even to nothing, every sender's `(tenantId,
  accountRef, environment)` must be one of its usable entries, read exactly as the callback side reads
  routes ([below](#provider-callbacks-1651-1652-1653-1655)); further entries are allowed. An entry that is
  malformed but names a Tenant stops that Tenant's sender alone (AD-9); an entry that names none stops
  nobody; a value that is no list at all gives no route, so every sender stops. One value is
  read as unset: an unresolved deployment reference (the whole value is `${...}`), which is what Zerops
  passes for a secret nobody created. It never turns a deployment into one without an adapter: a
  reference beside no usable sender stays broken and redrivable.

Two Tenants may use one `accountRef` only when both entries say `sharedAccount: true` and name the same
environment. One API key under two account references is refused.

| State                                                                      | Outcome, with no request                         | Log code                                 |
| -------------------------------------------------------------------------- | ------------------------------------------------ | ---------------------------------------- |
| None of the three variables set                                            | `NOT_ATTEMPTED` / `NO_ADAPTER_CONFIGURED`, final | none                                     |
| Sender variable empty, or unset beside another of the three                | `UNAVAILABLE` / `configuration`, every Tenant    | `PROVIDER_SENDERS_MISSING`               |
| Sender list unreadable (any entry malformed or with an unknown field)      | `UNAVAILABLE` / `configuration`, every Tenant    | `PROVIDER_SENDERS_UNREADABLE`            |
| Digest key missing, unreadable or short                                    | the same, every Tenant                           | `CONTENT_DIGEST_KEY_UNUSABLE`            |
| Webhook list set and unreadable or empty                                   | the same, every Tenant                           | `PROVIDER_WEBHOOKS_UNREADABLE`           |
| Webhook variable an unresolved `${...}` reference                          | no cross-check, senders as without it            | `PROVIDER_WEBHOOKS_UNSET_REFERENCE`      |
| No entry of the Tenant                                                     | the same, that Tenant                            | none                                     |
| Two entries of one Tenant                                                  | the same, that Tenant                            | `PROVIDER_SENDER_AMBIGUOUS`              |
| Account used by two Tenants without both saying so                         | the same, those Tenants                          | `PROVIDER_ACCOUNT_NOT_SHARED`            |
| Credential, sender or endpoint the transport would not use                 | the same, that Tenant                            | `PROVIDER_SENDER_UNUSABLE`               |
| Endpoint other than the Resend API origin                                  | the same, that Tenant                            | `PROVIDER_SENDER_ENDPOINT_NOT_ALLOWED`   |
| `apiKeyAccountRef` differs from `accountRef`                               | the same, that Tenant                            | `PROVIDER_SENDER_KEY_ACCOUNT_MISMATCH`   |
| `apiKeyAccountRef` absent                                                  | used; a warning                                  | `PROVIDER_SENDER_KEY_ACCOUNT_UNDECLARED` |
| Sender without its webhook entry, or its Tenant named by an unusable entry | the same, that Tenant                            | `PROVIDER_SENDER_WITHOUT_WEBHOOK`        |

The codes are logged when the layer is built, with the variable's name only. `UNAVAILABLE` /
`configuration` keeps the delivery redrivable (#1634), so a repaired configuration is used by a new
attempt. There is no default sender and no fallback to another account or to the direct sender.

### Binding, key and digest (#1641, #1643)

`bind` does no I/O. Its binding is stored before the call (#1656): `providerKey`
`resend:<accountRef>:<environment>`, the account, environment and `configurationRef`, the idempotency
key and the content digest with the digest key's name. A rotated credential of the same account changes
none of them. A changed account, environment or sender never rewrites a stored binding and sends
nothing; later evidence is matched against the stored `providerKey` (`PROVIDER_MISMATCH`).

- The idempotency key is `ontos-<environment>-attempt-<attemptId>` (`idempotency-key.ts`), always sent.
  One attempt has one key, and two deployments that share a Resend account and hold the same facts
  (a staging copy of production) send different keys. An authorized retry is a new attempt with a new
  key.
- The content digest is HMAC-SHA256 over a length-prefixed encoding of the provider key, endpoint,
  sender, recipient, subject, text, HTML, template revision and content digest, language, documents and
  tags. A changed endpoint is therefore a different binding; the endpoint itself is neither stored nor
  logged. The digest is keyed because a one-time code is short enough to guess from an unkeyed hash. It
  is stored in the binding only. No code calls one attempt twice; a second binding of an attempt with
  another digest is `BINDING_CONFLICT`.
- The tags `ontos_tenant`, `ontos_intent` and `ontos_attempt` carry the three identities, so a later
  provider event can name its attempt before any provider id is known (#1652).
- **Resend limits** ([idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys),
  read 2026-11-30): a key is kept for 24 hours and has at most 256 characters. The documentation states
  no scope (team, account or domain) for a key; that stays unproven. The key is no send permission, and
  its expiry proves nothing.

`submit` accepts only the Tenant, intent and attempt it was bound for. A document that is not a link is
refused at `bind` as `MESSAGE_INVALID` with `PROVIDER_NOT_ASKED`, naming the field `documents`; nothing
is dropped or converted. The same `bind` runs the email transport's own message checks against a client
that makes no request, so every malformed message is proven before an attempt takes a permit.

### Outcomes and references (#1649, #1650)

| Transport answer                                  | Handoff outcome                                                      |
| ------------------------------------------------- | -------------------------------------------------------------------- |
| receipt                                           | `ACCEPTED` with `providerKey` and `providerRef`                      |
| `EmailDeliveryInvalidMessage`                     | `MESSAGE_INVALID` with `PROVIDER_NOT_ASKED`                          |
| `EmailDeliveryRejected`                           | `REJECTED` with its reason                                           |
| `EmailDeliveryUnavailable` `configuration`        | `UNAVAILABLE` / `configuration`                                      |
| `EmailDeliveryUnavailable` `provider_unavailable` | `UNAVAILABLE` / `provider_unavailable` with `providerStatus`         |
| `EmailDeliveryAcceptanceIndeterminate`            | `INDETERMINATE` with its reason                                      |
| a defect of the call                              | `INDETERMINATE` / `transport`, log code `PROVIDER_SUBMISSION_DEFECT` |

The published `REJECTED` outcome keeps no status, quota or retry delay. Each refusal is therefore logged
once as `PROVIDER_SUBMISSION_REFUSED` with the attempt id, the numeric HTTP status and, for a 429, the
quota and `retry-after`, and nothing of the answer, the message or the credential, so a refused
credential or sender domain (401, 403) can be told from a refused message. A 409 is logged as
`PROVIDER_SUBMISSION_CONFLICT` with which idempotency conflict answered. Neither quota nor conflict kind
reaches the stored evidence (a gap below).

A provider id that fits the published safe identity (at most 200 of `A-Za-z0-9._:-`, starting with a
letter or digit) and does not start with `sha256:` is the `providerRef`. Any other id of 1 to 4096
characters (a longer one gives no reference; the receipt reads ids up to the same bound) becomes `sha256:<64 hex>` of exactly that id; nothing is cut or replaced. The raw id is not
kept, so such a reference cannot be used to look a message up. A later event is correlated by passing
its id through the same function.

The provider call is made with the HTTP client's tracing off, because its span would record the URL and
the request headers, the idempotency key among them.

Proof, with fictional configuration and doubles for the provider's HTTP side (none of it is evidence of
Resend): `packages/messaging-adapter/tests/unit`, and on native PostgreSQL
`verticals/communications/tests/integration/messaging-adapter-submission.test.ts` and
`protected-evidence-canary.test.ts`.

## Composition and workload authority (#1618, #1619, #1622)

Communications asks each input of its public owner. The Shell issues a call only for a registered call
the module's manifest declares (`src/registered-workload-calls.ts`), and each owner checks the caller
itself.

| Input                                    | Owner                                                                              | Asked                                | Refusal                        | Owner unavailable                                                                      |
| ---------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------ | -------------------------------------------------------------------------------------- |
| Pinned revision and language             | Communications                                                                     | own store, at preparation            | proven stop                    | delivery redelivered                                                                   |
| Source state and original recipient mask | Portal Auth assessment                                                             | intake and pre-handoff               | proven stop with Auth's reason | unproven stop, redelivered                                                             |
| Original address and owner slot          | Portal Auth release                                                                | pre-handoff worker only, per attempt | proven stop with Auth's reason | `PROTECTED_RELEASE_UNAVAILABLE`                                                        |
| Processing eligibility                   | Privacy pre-verification, or source-processing for a source record or Party target | intake and pre-handoff               | stop with Privacy's outcome    | intake: nothing stored, the source asks again; pre-handoff: unproven stop, redelivered |
| Document link                            | Catalog for its own documents, other owners unavailable                            | pre-handoff                          | proven stop                    | unproven stop, redelivered                                                             |
| Provider submission                      | Messaging Adapter                                                                  | after the attempt's one call permit  | provider evidence              | `NOT_ATTEMPTED` or `UNAVAILABLE`                                                       |

A Privacy question that **fails** at intake (the owner unavailable or silent past its deadline, the
caller refused or not admitted for want of a workload binding) is no answer: the request is not
decided, nothing is stored, and its source asks again until the request expires, as for a source owner
that cannot be asked (D22, review G1; decided 2026-12-01). Portal Auth therefore keeps its link or
code. What Privacy **answers** (not allowed, or no decision it can evidence) and a context that names
no question (no declared scope) still suppress the message.

**The handoff relay.** The Shell issues no owner call from a system-run invocation, and the intake
Action runs as the source worker's system principal. So `message-intent-prepared` is consumed by
`request-message-handoff`, which presents the tenant's integration key to
`communications.core.relay-message-handoff`. The Action accepts only a pending intent of that request
with no attempt, stop or recovery record, or whose stored history allows another attempt under the
type's approved recovery rule and has no proven stop (the closed code `handoff_not_first` is published and stays,
though it now means "no evaluation is due"; it completes the delivery;
`handoff_intent_unknown`, an intent this tenant has not, fails it), copies the intent's Legal Entity and
queues `message-handoff-requested` for the pre-handoff worker. It calls no owner and no transport, so it
is no second send path. Its principal can pass Core's gate of the owner Reads with its own key, and the
module may act for it; every owner handler refuses both.

The reconciliation gaps that remain (no provider lookup, no registered endpoint at Resend) are owned by #1605.

The reconcile worker has no registered call, and its delivery comes from the ingest, from which the
Shell issues none. It asks no owner. Where the history allows another attempt it asks the relay in the
same way, and the pre-handoff worker evaluates the same intent with every Current gate and a new
release. A relay that cannot be asked fails the reconcile delivery. No approved type has a recovery
rule today, so only a fictional rule exercises this.

**Ingest (#1622).** The provider callback runs the ingest Action in the API process, under the
Tenant's system principal enrolled for `communications.core.messaging-adapter`
(`integrations/resend/resend-evidence-ingest.ts`, as Core Media runs its integrity Action). The Tenant
is the verified route's. The principal is bound to that key alone, no registered call names it and no
other Action or Read admits the key, so it can reach nothing else. No API key, Shell assertion or
HTTP call is involved. The Action's public HTTP contract is unchanged and still admits only a caller
whose principal holds the key.

**Relay enrolment (#2379).** `pnpm communications:relay` registers or revokes the fixed Portal Auth,
invitation and handoff workloads on separate tenant integration principals. An integration key cannot
select a Legal Entity. Only the [reviewed invitation chain](./AUTHORIZATION.md#registered-workload-gateway-authority)
supplies company scope here. Callback ingest keeps its separate system enrolment.

Core must decide whether [deployment step 3](./DEPLOYMENT.md#module-credentials-and-bindings) satisfies
OD-6 in Ruling 1 below. Target enrolment is unconfirmed. [Production invitation email](./DEPLOYMENT.md#counterparty-invitation-proof-seal-key)
remains blocked. The [local public resend](../evidence/2378/2379.md#ac2-public-resend-and-handoff)
reached the Resend adapter with a controlled HTTP double and the webhook off. Delivery, user verification,
invitation redemption and live callbacks require separate evidence.

The following tests use controlled inputs.

- Shell issuance and every receiving Read from the modules' own contracts, with seeded integration
  bindings: `scripts/integration/communications-owner-admission.test.mts`.
- The relay: `tests/integration/message-handoff-relay.test.ts`,
  `tests/unit/handoff-relay-transport.test.ts` and `tests/unit/message-handoff-relay-access.test.ts` in
  `verticals/communications`.
- One composed owner path to one provider request, with a labelled provider double and fictional copy
  and Privacy policies: `scripts/integration/auth-communications-adapter.test.mts`.
- Who the public ingest Action admits over HTTP:
  `verticals/communications/tests/integration/production-http-authorization.test.ts`.
- The in-process ingest under a principal Core's real enrolment Action created, driven by signed
  callbacks over HTTP: `verticals/communications/tests/integration/provider-callback-handoff.test.ts`.

### What became of an invitation's request (#1405 INV-COM-12)

The invitation owner learns the outcome by pull. Communications pushes nothing to it. The
`relay-counterparty-invitation-communication` Action commits the request message and a second message,
`counterparty-invitation-communication-observation-requested.v1`. Neither carries completion debt: the
invitation hops (relay, Privacy bind, submit) wait for an owner while the invitation is valid and must hold
no release drain, so a waiting delivery blocks nothing. A hop refused by the relay Action fails at once
(`INVITATION_RELAY_REFUSED`); only an outage is waited out until expiry. The owner's `observe-counterparty-invitation-communication-outcome` worker consumes the second one. It
reads the public `communication-outcome-feed` as `communications.core.request-source` for the invitation's
company. The Shell admits that Read only in a delivery of the observation message to that worker (evidence:
the relay invocation, then the issuing Action and its company).

Each reading is recorded on the invitation proof. A pending observation holds no release drain, so the
observation can run long. A message that no hop submitted before the invitation expired is recorded as
`NOT_SUBMITTED` / `NOT_SUBMITTED_BY_EXPIRY` once its relay committed; a relay that never committed queues no
observer, and the Tenant-wide relay hop has no company scope to record in, so that case leaves only a warning
([gap](#gaps-and-their-owners)):

| Phase  | Cadence                                      | Ends                                                              |
| ------ | -------------------------------------------- | ----------------------------------------------------------------- |
| Prompt | every 60 to 90 s                             | 15 minutes after issue                                            |
| Late   | every 50 to 60 min (at most `maxDeferralMs`) | at the first final reading, at the latest 1 hour after the expiry |

Each invitation keeps one step in each range, fixed by its proof, so a batch issued together does not ask
together for a week. A wake is always 60 s to 1 h ahead, at most 60 s past the hard stop.

Only `FAILED`, `NOT_SENT`, or `SENT` with every message `DELIVERED` is final. A provider acceptance is not
final, so a later bounce still reaches the owner. An ask that has not answered after 10 seconds counts as an
unavailable Communications and is asked again on the cadence: the feed client has no bound of its own, and a
delivery that outlives its 30-second lease would be reclaimed and charged an attempt. Communications' own data,
decisions and history stay its own; the owner keeps only a closed outcome, closed codes and the observation time.

## Provider callbacks (#1651, #1652, #1653, #1655)

`POST /communications-api/communications/provider-notifications/resend/<routeKey>` is the public
Resend webhook of the Communications deployment. It is the one inbound boundary the product owner
approved outside the governed API (D22 OD-2, 2026-12-01): `shared/provider-webhook-api.ts` declares
it, `api/provider-webhook/handlers.ts` serves it, and `receiveResendCallback`
(`src/integrations/resend/resend-webhook.service.ts`) is everything behind it: route, verify, read,
hand over, answer. It has no OntOS credential, is excluded from OpenAPI and has no client. Do not add
a second inbound endpoint by copying it.

**The route is off by default (AD-10).** A deployment mounts it only when
`ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED` is exactly `true`. Unset, `false` or unreadable (then logged
as `PROVIDER_WEBHOOK_FLAG_UNREADABLE`), the route answers 404 like an unknown route and reads nothing. The
flag is read once, when the API process builds its routes. No endpoint is registered at Resend today, so off
costs nothing; the flag stays off until the ingress limits named [below](#the-public-route) exist.

### The public route

| Request                                                                                                                         | Answer                        |
| ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Committed ingest, a verified event deliberately no evidence, unqualified evidence, or an authentic event that can never be read | 200                           |
| Route flag off, or no usable route of that key                                                                                  | 404                           |
| Refused signature, headers or signed time                                                                                       | 400                           |
| Content type other than `application/json`                                                                                      | 415                           |
| Body above 64 KiB                                                                                                               | 413                           |
| Not taken over, or a defect                                                                                                     | 503, retryable, without cause |
| Another method                                                                                                                  | not found                     |

- The body is read as bytes, counted while it is read and never decoded before the signature is
  verified. Every reply is empty or a fixed Problem Details value, with `cache-control: no-store`, and
  repeats nothing of the request.
- No body, header value, signature, secret or address is logged. `svix-signature` is a redacted header
  name of the endpoint, so no server span attribute records it.
- **No server span.** Effect's HTTP tracer makes the failure value of a 5xx server span the request object
  itself, `svix-signature` included, and no redacted header name applies to it. So the route is built with
  tracing disabled for its path (`providerWebhookUntracedLive`, `provider-webhook/ingress.ts`); its own
  spans carry closed values only. The same tracer behaviour still holds for every other endpoint's headers
  before a span exporter that serializes error objects is added.
- **Body size before buffering.** The BFF framework reads the whole body of every JSON request into memory
  before routing. For the webhook path an `interceptRequest` hook moves the content type into a header of its
  own and blanks the original, so the framework passes the body on unread; the route then refuses an over-cap
  `content-length` and counts bytes while it reads, stopping at the 64 KiB chunk that passes the cap. A
  request that did not come through the hook has no such media type and is answered 415. The path shape is
  matched exactly as the router matches it (no `%2F` decoding, cut at `;`).
- **Refusal logs are throttled.** The log lines an anonymous caller can cause
  (`PROVIDER_CALLBACK_REFUSED`, `PROVIDER_CALLBACK_DEFECT`, `PROVIDER_WEBHOOK_DEFECT` and the four
  route-configuration codes of the table below, read for every request) say one line per code, reason and route per 60 s
  window; the next line carries how many were left out. The throttle state is bounded (64 keys).
- The framework answers two cases before the route: a JSON content type whose body is not JSON gets a
  400 that echoes nothing (not reached for this path, whose content type the hook blanks), and its batch
  endpoint (`/_data/batch`) carries `GET` only, so it cannot deliver a callback.

**Ingress protection that is still missing.** The route has no rate or concurrency limit in this
repository, and none was invented for it. Header size and header and request time are bounded only by
Node's HTTP server defaults. Each anonymous request to a mounted route costs a read of the route list and,
for a known route key, one HMAC. The access-log line the platform writes per request is not throttled by
this code. Before the flag is turned on, the ingress in front of the route has to bound request rate and
concurrent requests; nothing in this repository configures or proves that.

### Route configuration

`ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS` is a JSON list of `{routeKey, accountRef, environment,
tenantId, signingSecrets}`. One entry is one webhook endpoint of one account for one Tenant, and the
only source of a callback's account, environment and Tenant. Keep the entry of a former account while
its callbacks can still arrive. To rotate a secret, list the old and the new one, then remove the old
one. The variable is read for every callback.

| State                                                                     | Effect                                    | Log code                         |
| ------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------- |
| Variable unset, or an unresolved `${...}` reference                       | no route                                  | none                             |
| Variable not a JSON list                                                  | no route                                  | `PROVIDER_WEBHOOKS_UNREADABLE`   |
| Entry malformed, unknown field, no usable secret or more than two secrets | not that entry; its Tenant's sender stops | `PROVIDER_WEBHOOK_UNUSABLE`      |
| One secret listed for two accounts or environments                        | not those                                 | `PROVIDER_WEBHOOK_SECRET_SHARED` |
| One `routeKey` twice                                                      | not those                                 | `PROVIDER_WEBHOOK_AMBIGUOUS`     |

The sender cross-check of [#1638](#configuration-1638) reads the same variable. An unusable entry that
names a Tenant stops that Tenant's sender alone (AD-9); one that names none stops no sender. At most two
signing secrets are listed per entry: the one in use and the one being retired.

### Verification (#1651)

The [Svix scheme](https://docs.svix.com/receiving/verifying-payloads/how-manual) Resend uses:
HMAC-SHA256 over `svix-id.svix-timestamp.rawBody` with the base64 part of a `whsec_` secret, compared
in constant time with every `v1` entry. The signed time may differ from the server's by five minutes
either way, the Svix libraries' tolerance; the age of the event itself is not judged. A body above
64 KiB, the limit of the Payment provider ingress, is refused. A refusal carries a closed reason only.

### Correlation (#1652)

| Identity                  | Authority and source                                       | Unique within, and never used as                  |
| ------------------------- | ---------------------------------------------------------- | ------------------------------------------------- |
| Tenant                    | The route entry; Core verifies it again on the ingest      | The tag is only a claim that has to agree         |
| Account and environment   | The route entry, as `providerKey` `resend:<account>:<env>` | Must equal the binding stored before the call     |
| Message Intent, Attempt   | Communications; sent as tags, echoed by the callback       | The Tenant; never the latest or a guessed attempt |
| `providerRef`             | Resend `email_id`, through `providerReferenceOf`           | The account; not an event identity                |
| Observation key           | `svix-id`, the same on every delivery of one event         | Attempt, provider key and kind; not `email_id`    |
| Idempotency key of a send | `ontos-<environment>-attempt-<attemptId>` (#1643)          | One account; not a message or event identity      |

The tags are opaque UUIDs the server wrote, so no secret or personal value travels in them. Resend
documents that a webhook payload carries the e-mail's [tags](https://resend.com/docs/webhooks/emails/sent);
that has not been run against Resend. Missing or unreadable tags, or a tag naming another Tenant than
the route's, are acknowledged and ignored. Nothing is correlated by address, subject or time, and there
is no pending store: the attempt and its binding are committed before the call (#1656), so a callback
that arrives before the receipt is already assignable. `observedAt` is the payload's `created_at`. A
correlation that fails proves no non-acceptance and permits no send.

### What an event proves (#1653)

| Event                                                                                | Observation                                                                         | It does not prove                            |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- | -------------------------------------------- |
| `email.sent`                                                                         | `ACCEPTANCE_PROVEN`                                                                 | Delivery                                     |
| `email.delivered`                                                                    | `DELIVERY_PROVEN`                                                                   | Inbox placement, reading, any Auth step      |
| `email.bounced`, `Permanent`, with any subtype or none, except the two below         | `DELIVERY_FAILED`, `BOUNCED_PERMANENT`                                              | Non-acceptance of the submission             |
| `email.bounced`, `Permanent` with subtype `OnAccountSuppressionList` or `Suppressed` | `DELIVERY_FAILED`, `DROPPED_BY_PROVIDER`                                            | Anything about the address elsewhere         |
| `email.bounced`, `Transient` or `Temporary`                                          | `DELIVERY_FAILED`, `BOUNCED_TRANSIENT`                                              | A final failure                              |
| `email.suppressed`                                                                   | `DELIVERY_FAILED`, `DROPPED_BY_PROVIDER`                                            | A recipient ban or a Privacy verdict         |
| `email.failed` with reason `reached_daily_quota`                                     | `DELIVERY_FAILED`, `DROPPED_BY_PROVIDER`                                            | Anything about the address                   |
| `email.failed` with any other reason, `email.delivery_delayed`                       | none: unqualified evidence, logged `PROVIDER_EVIDENCE_UNQUALIFIED` and acknowledged | Anything (no observation kind is true of it) |
| Any other bounce type and every other event                                          | none                                                                                |                                              |

The basis is always `PROVIDER_EVENT`. A permanent bounce is the recipient server's rejection whatever its
subtype says (`NoEmail` and a missing subtype included), so it blocks later messages to that address through
the same account; only a subtype that names the provider's own suppression list is a drop. The drop carries
no cause: `dropCause: PROVIDER_SUPPRESSION_LIST` was removed from the #1402 contract (AD-5), and the subtype
is not stored. Rows recorded under the removed field lost only `dropCause` by a forward migration
(`20261208220400_drop-observation-drop-cause`); a `Permanent/NoEmail` bounce recorded before this change
stays a `DROPPED_BY_PROVIDER` row and is not re-read as a bounce ([gap](#gaps-and-their-owners)). No Resend event proves a non-acceptance.
`email.failed` for any other reason, `email.delivery_delayed` and the account-level `suppression.*` events
have no published observation kind that would be true of them; the contract for them is a handoff to
Communications' owners (#1402, #1396), not the adapter's.

### Handover and answer (#1655)

The protected `ingest-provider-observation` Action runs in process under the route Tenant's enrolled
`communications.core.messaging-adapter` system principal ([Ingest](#composition-and-workload-authority-1618-1619-1622)).
The Action idempotency key is derived from the whole observation: equal content is one invocation, and
the same event identity with other content reaches the owner, which records a `CONFLICT`.

The route acknowledges only a success: the Action committed (any of its six outcomes, or the same
invocation committed before), or the verified event is deliberately no evidence, is unqualified evidence,
or can never be read (`PROVIDER_CALLBACK_UNREADABLE`, without the body: an authentic poison event is not
redelivered until Resend would disable the endpoint). `UNBOUND`,
`PROVIDER_MISMATCH`, `NOT_SUBMITTED` and `CONFLICT` are logged as `PROVIDER_EVIDENCE_NOT_RECORDED`.
Every failure answers non-2xx. There is no D22 pending store. Check the original attempt for
the observation. A successful response alone does not establish that it was recorded.

The current handoff commits a binding with each callable attempt. A callback can reach it before
the receipt. A qualified tuple matching no attempt, or a historical attempt with no binding, permit
or provider identity in its answer, can yield `UNBOUND`. The [#2381 replay](../evidence/2378/2381.md#scenarios)
used the same enrolled Principal and qualified content after a fixture supplied the binding.
Ingest returned `ALREADY_COMMITTED`. No observation was added.

- A Tenant with no enrolled principal, or with two, is answered 503 before Core is asked
  (`PROVIDER_EVIDENCE_NOT_TAKEN_OVER`, step `PRINCIPAL`). Core records nothing, so enrolling later and
  letting Resend deliver again takes the evidence over.
- Core keeps a refused invocation. When it refuses the Action to the principal for permission
  (`PROVIDER_EVIDENCE_REFUSED_FOR_PRINCIPAL`, which names the attempt, route and observation key),
  that content stays refused for that principal. To recover, end the enrolment, enrol again (a new
  principal) and replay the events at Resend while Resend still offers the replay. Otherwise the
  evidence is lost, including a permanent bounce that would block the address.

### Provider block of an endpoint (#1655)

Only a `BOUNCED_PERMANENT` observation blocks a later message, and a later `DELIVERY_PROVEN` lifts it.
It applies to the same channel, contact reference and original contact evidence (kind with snapshot
reference or revision), and **per provider account and environment** (`provider_key`, AD-4): a permanent
bounce reported through account X blocks sends through X only, a delivery through Y neither lifts it nor is
blocked by it, and a later delivery through X lifts it. The history read answers one block per provider key
(`providerBlocks`); which account sends is known once the message is bound, so the bind applies the blocks of
that account before an attempt exists, and `worker_authorize_call` re-checks the binding's own key (answering
`BLOCKED`). An indivisible audience group stops whole when a sibling is blocked through the same account.
`DROPPED_BY_PROVIDER`, an account's own suppression included, blocks nothing.

### Before an endpoint is registered at Resend

1. The ingress protection [above](#the-public-route), then the flag
   `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED=true` on the Communications API.
2. The Tenant's enrolment of `communications.core.messaging-adapter`
   ([operator steps](./DEPLOYMENT.md#module-credentials-and-bindings)).
3. The route entry with the endpoint's signing secret, and every sender's account listed.

Proof, with fictional secrets and signed test payloads (none of it is evidence of Resend; live Resend
is **not run**): `packages/messaging-adapter/tests/unit/resend-callback.test.ts`, and in Communications
`tests/unit/resend-webhook.test.ts`, `tests/unit/resend-evidence-ingest.test.ts`,
`tests/integration/provider-callback-handoff.test.ts` (over HTTP against the production assembly,
behind a test Node server: Modern's own server and the platform ingress are not run) and
`handoff-provider-suppression.test.ts`.

## External copies and provider changes (#1670, #1671)

The Privacy owner coverage Read derives the external copies from stored attempts, their pre-call
bindings and observations. Nothing is stored for it, and no address, content, link or document byte is
returned.

| Stored fact of an attempt                                                          | External fact              |
| ---------------------------------------------------------------------------------- | -------------------------- |
| Accepted, or a later observation proves the provider had it                        | `ACCEPTED`                 |
| Unknown or contradicted, an unsettled non-acceptance and every `PREPARED` included | `POSSIBLE`                 |
| Refused, or non-acceptance proven by reconciliation                                | `TRANSMITTED_NOT_ACCEPTED` |
| Not attempted, invalid message or `UNAVAILABLE` / `configuration`                  | none: provably no request  |

- A holder is a provider account (`holderRef` `step-22-provider:<providerKey>`, or `...:unresolved`).
  It is a technical reference, never a legal role holder. Account and environment come from the
  binding.
- Each disclosure of the requester's own message names the intent, attempt, bound sender
  configuration, provider reference, carried data kinds, document pins (links, never the Media Asset)
  and the stored Privacy intended use. An attachment cannot be handed over.
- Processing Relationships, subprocessors included, are inputs of their owners, each with the period
  it held. It applies only to attempts prepared in that period; everything else keeps an unresolved
  holder. None is supplied today, so every holder is unresolved. A subprocessor's copy stays
  `POSSIBLE` whatever the provider proved.
- Each holder carries `providerMeasureCapability` (what the provider documents it can do about a Privacy
  request on its copies: `MANUAL_REQUEST_NO_PROOF_DOCUMENTED` for Resend, `NONE_DOCUMENTED` otherwise, never
  a result) and `providerSideObligation`, a descriptor of the obligation for that holder's copies: Privacy is
  the process owner and records it through its External Obligation Action, the Communications module (the
  D22 Messaging Adapter owner) is the responsible owner (AD-11, a role, not a person), and the status is
  stated only by Privacy's ledger (`statusAuthority`). The Read claims no status. The retention of the sealed
  invitation proof material is the same kind of handoff from the invitation owner,
  commerce-customer-context (AD-12), by a Privacy-only, configuration-only Read that writes nothing; Privacy's
  owner inventory shows it as `CONFIGURATION_GAP` when that entry is indeterminate.
- The part `communications.provider-copy-working-copy-protection` finds every such attempt, so it is
  never `NO_DATA`. It stays partial while an effect is `POSSIBLE` or a holder is unresolved.
- Its retention business start is the attempt's `prepared_at`. A callback, switch or lookup does not
  move it.

A change of provider, account, credential or sender configuration rewrites none of this:

- The same account and environment is the same holder through a rotation or another
  `configurationRef`. Another account is another holder, and the former one stays listed.
- The only configuration read is which account the Tenant's sender uses now, to mark holders
  `CURRENT_TRANSPORT`, `PRIOR_ACCOUNT_SAME_PROVIDER` (another account or environment of the provider that is
  current: the route changed, the provider was not replaced) or `PRIOR_PROVIDER` (a different provider is
  current). Without a usable sender every holder is `HISTORICAL_TRANSPORT`. The API process needs the same sender variables as the worker for this.
- A former account that can no longer be reached leaves its work open. Nothing is sent through it, no
  old credential is kept, and its webhook route stays listed so a late callback still verifies.
- Configuration changes start no send, retry or deletion.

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

Communications approves four message types today: the three Commerce Portal Auth messages (verification,
password reset, one-time code) and the Counterparty invitation message of #1661 to #1665 (production
delivery of the last still needs the inputs in the gap table). None of the demo's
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
  `fetch`, a timer, a `Map`, a computed load or a re-export of a package name fails it.
- `scripts/tests/communications-core-absence.test.mts` pins who depends on the package (Commerce
  Customer Context, Communications and the Messaging Adapter), that no other workspace package or
  script loads it by name or path, and that production Communications sources import its types only. It
  pins the Messaging Adapter too: it depends on the published contracts and the email transport alone,
  and only Communications depends on it.

The limits: both read names, not behaviour. They do not see logic built from reviewed names (a loop,
a recursion, a second request through the injected client's own methods, state in a plain object), a
specifier built at run time, a send built on another mail library or a bare HTTP call anywhere else, or
a database function in a migration. Review judges those.

## SMTP and Cloudflare transports from the demo (#1614)

An assessment, not an adoption. Only Resend, the initial adapter of ADR-0022, is used. SMTP and both
Cloudflare variants stay candidates until a deployment with a concrete need is approved; a candidate
is not mandatory and is not forbidden. Nothing below adds an export, a dependency or a fallback.

The code claims were read from `987b04163` under `app/packages/email-delivery/` (`src/` and
`tests/unit/`) and describe that code, not the providers' feature lists. The demo tests were read, not
run. The demo pins an older Effect version, so any reuse is a reviewed port. Statements about providers
and runtimes cite their documentation, read 2026-11-29; none of them was tried.

| Capability in the code  | Resend (current)                                                           | SMTP                                                                                                                                             | Cloudflare Workers binding                                            | Cloudflare REST                                                                    |
| ----------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Verdict                 | Use                                                                        | Candidate, needs changes                                                                                                                         | Candidate, needs changes                                              | Candidate, needs changes                                                           |
| Acceptance              | 2xx with `id`                                                              | `250` after `DATA`                                                                                                                               | Result with a non-blank `messageId`                                   | 2xx with the recipient in `delivered` or `queued`                                  |
| Provider id             | 1 to 4096 characters                                                       | Own `Message-ID`, `{64 hex}@{sender domain}`                                                                                                     | Any non-blank string, no length limit                                 | 1 to 256 characters                                                                |
| Idempotency             | Key sent as header                                                         | Key only seeds the `Message-ID`. No deduplication                                                                                                | Key ignored                                                           | Key ignored                                                                        |
| Attachments in the code | None                                                                       | None                                                                                                                                             | None                                                                  | None                                                                               |
| Outcome lookup          | None                                                                       | None                                                                                                                                             | None                                                                  | None                                                                               |
| `Rejected`              | 400, 401, 403, 404, 405, 422, 429 (a quota is `provider_rejected`)         | Any unexpected reply that is not 4xx, at every step from the greeting on, a failed `AUTH` included                                               | Never                                                                 | Any non-2xx below 500, and a 2xx that lists the recipient as bounced or suppressed |
| `Unavailable`           | Every other 4xx (408, other 409) and 5xx; unusable setup (`configuration`) | Transport loss, a refused connection or a timeout before the body is written; any 4xx reply, also after `DATA`; unusable setup (`configuration`) | Missing binding or sender (`configuration`)                           | 5xx; missing or malformed credentials or sender (`configuration`)                  |
| `Indeterminate`         | Transport, timeout, unreadable 2xx, redirect                               | Transport loss or timeout after the message body was written                                                                                     | Every thrown error, timeout, unreadable result                        | Transport, timeout, unreadable 2xx, recipient not listed                           |
| Runtime                 | Injected `HttpClient`, redirects not followed                              | Uses `node:net` and `node:tls`; the demo wires it on Node only; not tried on Workers                                                             | Cloudflare Workers only                                               | Global `fetch` with its default redirect following                                 |
| Transport security      | `https` endpoint only                                                      | **Plaintext to any host** unless `SMTP_SECURE=true`. Implicit TLS only, no `STARTTLS`                                                            | Platform binding                                                      | Fixed `https` origin                                                               |
| Timeout                 | 10 seconds per submission                                                  | 10 seconds per reply, not per submission                                                                                                         | 10 seconds, the call itself is not cancelled                          | 10 seconds; the request is aborted only while it waits for the response headers    |
| Configuration           | API key and sender required, endpoint defaulted                            | Silent defaults to `127.0.0.1:1025`, a demo sender and no TLS                                                                                    | Binding and sender                                                    | Account id, token and sender                                                       |
| Tests in the demo       | `resend.test.ts`                                                           | `smtp.test.ts`, `smtp-config.test.ts`: no `AUTH` success or failure, no TLS connection                                                           | `cloudflare.test.ts`: no error code case; imports the demo dispatcher | `cloudflare-api.test.ts`: no redirect case                                         |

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
Communications does (#1403). The Portal Auth enrollment holds the same property for its verification
e-mail: see below.

| Communications handoff outcome                            | What it proves                | Next submission                                                                                                         |
| --------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `NOT_ATTEMPTED`                                           | Nothing was submitted         | The same intent may continue when it is evaluated again                                                                 |
| `UNAVAILABLE` `configuration`                             | No request was made           | The same, by Core redelivery or redrive; only before any request                                                        |
| `MESSAGE_INVALID` with `PROVIDER_NOT_ASKED`               | The provider was not asked    | Halted                                                                                                                  |
| `REJECTED`                                                | The provider refused          | Only `rate_limited` under an approved recovery rule; otherwise halted (a daily or monthly quota is `provider_rejected`) |
| `UNAVAILABLE` `provider_unavailable`, any `INDETERMINATE` | Nothing about acceptance      | None until a reconciliation proves non-acceptance                                                                       |
| No stored answer (attempt still `PREPARED`)               | Nothing about acceptance      | The same                                                                                                                |
| `ACCEPTED`                                                | The provider took the message | Never                                                                                                                   |

`UNAVAILABLE` `configuration` is recorded and the delivery then fails (#1634), so a broken deployment
leaves it `dead` and redrivable instead of completed. An adapter may answer it only before any request.
An answer that claims `configuration` and carries a `providerStatus` contradicts itself and is stored
as `INDETERMINATE` / `response_invalid`. `NOT_ATTEMPTED` with `NO_ADAPTER_CONFIGURED` completes the
delivery.

Such a message reads as `PREPARED` / in progress. The history headline names the reason `configuration`,
`responsibleCapability: MESSAGING_ADAPTER` and `permittedNextStep: REPAIR_PROVIDER_CONFIGURATION`, also
once its delivery is `dead`, and only an operator redrive of a dead delivery moves it. The history adds
`CORE_DELIVERY_DEAD` to the reasons, lists the delivery in `coreDeliveries` and reads the message as
`NEEDS_REEVALUATION`, read through Core's published delivery-state Read for every caller of the history
(#1660, #1672). A delivery that has not moved when Core's own policy says it should (due time plus a slack,
or a running limit, both taken from the Core worker defaults: 60 and 90 s) adds `CORE_DELIVERY_POSSIBLY_STALLED`
instead: the history says it is possibly stalled, never that it is. The [source outcome feed](../../verticals/communications/src/domain/history/source-outcome.ts)
reports the decision reason, falling back to the stored handoff stop reason and then the recovery
code, when present. Only history adds Core delivery state. A dead delivery alone proves neither
provider refusal nor permission to send again.

**Accepted by owner ruling (#1634 decision, confirmed by the user, and ruling 10 of 2026-12-04).** Every Core
delivery after such a proven non-submission starts a new attempt with its own protected release: up to the
worker's retry budget (five deliveries) and as many again after each redrive. This needs no recovery rule,
so it also happens for a type with recovery `NONE`, the three Auth types included, and these attempts do not
count against an approved limit. The #1634 addendum says Communications adds no automatic retry and does not
change Auth `NONE` / `NOT_ALLOWED`; the owners accepted the other reading, that a redelivery after a proven
non-submission is not a Technical Retry in that sense. If the ruling is withdrawn this becomes a defect.
Pinned by `verticals/communications/tests/integration/unknown-outcome-redelivery.test.ts`.

A stop in preparation is shown in the history, Read, source feed and recovery evaluation under one
closed code. A template, language or protected release stop shows its own cause, so
`PROTECTED_RELEASE_UNAVAILABLE` and `PROTECTED_RELEASE_INCOMPLETE` stay distinct; an incomplete release
(`CONTENT_INCOMPLETE`) is the owner's answer, not an outage, and is not redelivered until dead. An
unconfirmed invitation source (the proof is not committed yet) is kept apart from an owner outage in the
history, and a refused call keeps which check refused it. The code is derived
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

- No production message is submitted: the composed adapter has no provider values and the owner calls
  before it have no production identities.
- Communications continues an intent whose attempts provably submitted nothing without any approved
  recovery rule (`verticals/communications/src/domain/recovery/retry-eligibility.ts`), and since #1634 a
  broken configuration also triggers that continuation by itself. The #1616 specification names such a
  rule as a condition of every automatic Technical Retry. This stays as the ruling above accepted it.
- An unknown outcome stays unknown. No transport can look an outcome up, and a redelivery after a lost
  answer calls nothing. The history shows such a message as unresolved; what the provider can and cannot
  tell, and what happens then, is in [Resend](../integrations/resend.md). An acceptance lost between the
  call and its record is recovered only by the provider's own later evidence.
- End-to-end acceptance and live provider evidence belong to #1612 (#1678 to #1682). What was run, per audit
  finding and per residual, is in [the acceptance evidence](../evidence/1598/acceptance.md); no live Resend,
  inbox or deployed run exists (`NOT_RUN`).

### The enrollment sends no second verification e-mail

Product owner decisions of 2026-12-01 (OD-4, rebuilt as the read-only observation by AD-3 of the
[audit decisions](../../../docs/pr-2211-d22-audit-decisions.md)): after an unknown outcome the Portal Auth
enrollment continuation sends no verification e-mail again and issues no new link, and a public request lets
the user ask for one. The unknown outcome stays unknown. Paths are under
`verticals/commerce-customer-context/`.

Two things run the enrollment again: the continuation (the sweeper of the API host or a read of the
Attempt) and a repeated start of the same owner invocation.

- **The continuation only observes.** It reads the account row by its enrollment invocation and calls no
  provider, on either route. No account is `NOT_FOUND`; a verified address reconciles (`FOUND`); an
  unverified one leaves the transition unresolved until the user verifies, with a message that did arrive or
  with a new one they request. No count, claim or submission record is kept, so the count is the same on both
  routes by construction.
- **A repeated start follows one replay rule**
  (`src/portal-auth/communications/verification-replay.ts`). An operation stays on the route it started on,
  pinned on its account. A verified account needs nothing, on any route. On `DIRECT` the existing direct path
  is kept (#1681): a replay of an unverified account re-issues the link, because the direct sender has no
  message, intent or outcome to correlate. On `COMMUNICATIONS` the replay issues the operation's one
  deterministic issuance only when Auth holds none (its own record then proves no request was ever
  committed); for a held issuance every outcome means no new issuance: owed, in progress, continuing,
  stopped or expired. A held issuance whose outcome cannot be read (the API composes no outcome Read; only the
  source workflow may ask) answers unavailable and the Attempt stays retryable. An operation on another route
  than the deployment's current one sends nothing (`PREVIOUS_ROUTE_DIFFERS`).
- **Retired columns.** The earlier build kept `verification_possible_submissions`,
  `verification_refused_submissions` and `verification_send_claimed` on `commerce_auth."user"`. They are
  retired: no code reads or writes them, and the Drizzle schema keeps them as unused legacy columns so that a
  previous release still running during a rolling deploy, or after a rollback, can write them. A later
  release drops them (a guard test proves that no migration does today; [deployment
  notes](../evidence/1598/acceptance.md#deployment-notes)).

The `provider.account.create` transition otherwise stays unresolved until the user verifies the address. The
sweeper stops after its budget (`SWEEP_BUDGET`); a later read of the Attempt resumes it.

#### The user's request for a new e-mail

`POST /api/portal-auth/send-verification-email` takes the address and nothing else
(`api/portal-auth/provider/recovery/verification-resend.ts`). It is the only public way to get a new
verification link: Better Auth's own handler is not mounted.

- The origin must be trusted. The budget is the realm's `/send-verification-email` rule, per named
  address, spent whether or not an account has it.
- An unknown, an unverified and a verified address get the same answer
  (`EMAIL_VERIFICATION_REQUESTED`). The account is read and the message sent after the answer, detached,
  so neither the answer nor its time depends on them. A failure of that work is logged without address,
  link or cause, and the caller does not learn of it.
- Only an unverified account gets a message, with a fresh link, on the deployment's current route. An
  enrollment account that started on the other route gets nothing: it stays on its pinned route.
- It answers unavailable only for the whole deployment: no determined route, no realm, or an audit or
  budget store that cannot answer.

Not covered: the detached send does not survive a process that stops right after the answer, and a
runtime that ends work with the response would not run it. Proven on the Node API composition only.

Proof, with doubles for the transport and the Communications outcome Read:
`tests/integration/portal-auth-verification-resend.test.ts`,
`portal-auth-verification-resend-http.test.ts`, `enrollment-journeys-http.test.ts`,
`enrollment-account-creation-correlation.test.ts` and `portal-auth-route-pinning.test.ts`. No live
provider evidence.

## Gaps and their owners

What stays open after the D22 audit remediation. Rulings are the owner rulings of the D22 implementation
record; ADs are the [audit decisions](../../../docs/pr-2211-d22-audit-decisions.md) of 2026-12-08. Each row
names what would close it. The per-finding status, tests and commits are in
[the acceptance evidence](../evidence/1598/acceptance.md).

### Production prerequisites and owner inputs

**2026-12-26 · Ruling 1 update.** The [operator command](#composition-and-workload-authority-1618-1619-1622)
now exists. The dated row below records the original gap. OD-6 remains undecided.

| Gap                                                                                                                                                                                                       | Ruling or decision                                                                       | Owner                              | What closes it                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------ |
| Core has no supported writer of an integration principal's workload binding: the relay and the Portal Auth relay cannot be enrolled in production (#2379)                                                 | Ruling 1 (2026-12-02): a production prerequisite, not an issue criterion; OD-6           | Core owner                         | A governed Core identity Action that writes the binding                              |
| An integration key cannot select a Legal Entity, so a company-scoped intent has no originator for its owner calls, except on the reviewed invitation chain                                                | OD-5 (reviewed Shell route scope for the invitation chain)                               | Product owner                      | A company-scoped originator for the other types                                      |
| Privacy has no confirmed controller, purpose, activity or legal basis value for any message type; the pre-verification policies carry stand-in values                                                     | Rulings 5 (2026-12-02), 12 and 14 (2026-12-05)                                           | Privacy owner                      | The real values, configured per deployment                                           |
| No owner supplies a Processing Relationship, role holder or subprocessor of a provider account, so every external copy has an unresolved holder (T3-40, #2382)                                            | Rulings 5 and 8 (2026-12-04)                                                             | Privacy owner, #1670               | A Processing Relationship source                                                     |
| #1677 has no approval or Legal Hold gate on the obligation receipt (T3-40, AC-D3, #2382)                                                                                                                  | Ruling 8 (2026-12-04), accepted without a gate                                           | Privacy owner                      | Privacy's definition of the gate                                                     |
| Counterparty invitation CS/EN v1 is approved. Tenant activation and delivery prerequisites remain unverified (T3-35, #2379/#2380)                                                                         | [Deployment](./DEPLOYMENT.md#counterparty-invitation-proof-seal-key)                     | Tenant admin, Storefront, operator | Activate copy, confirm claim page, company name, template, relay and seal            |
| The provider-side Privacy obligation per holder names the Communications module as responsible owner and is handed to Privacy; no provider procedure exists, and Resend documents none with proof (#1677) | AD-11 (2026-12-08), [Resend](../integrations/resend.md#privacy-requests-at-the-provider) | Communications module owner        | A documented provider procedure and an `EXECUTION_EFFECT` record in Privacy's ledger |
| The sealed invitation proof material has no destruction rule; its retention obligation is handed to Privacy as open (T3-32)                                                                               | AD-12 (2026-12-08)                                                                       | commerce-customer-context, Privacy | A retention rule decided by Privacy and executed by the owner                        |

### Provider and webhook

| Gap                                                                                                                                                                                                                                                                                                                                                                       | Ruling or decision                           | Owner                       | What closes it                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| The public webhook defaults off. This code sets no ingress rate, concurrency or platform access log limits (#2379/#2381)                                                                                                                                                                                                                                                  | AD-10 (2026-12-08)                           | Platform owner, #1651       | Confirm ingress limits, enrolment and route registration before relying on callbacks                                  |
| Reconciliation consumes observations. There is no provider lookup. The [replay procedure](../integrations/resend.md#the-unresolved-outcome) needs a registered endpoint and an authorized correlation reader (T3-5, #2381)                                                                                                                                                | Ruling 4 (2026-12-02): unknown stays unknown | #1622, #1651, #1605         | Verify the original attempt after an authorized replay with a registered route and permission to read its correlation |
| There is no pending store for unassignable evidence. An acknowledged event can leave the attempt unresolved (T3-25, #2381)                                                                                                                                                                                                                                                | Ruling 7 (2026-12-04)                        | PO and Communications       | Decide the scope of recovery for unassignable evidence                                                                |
| [Identical replay after a committed `UNBOUND`](../evidence/2378/2381.md#discovery-1-can-todays-attempt-be-unassignable) added no observation (#2381)                                                                                                                                                                                                                      | #1654                                        | PO and Communications       | Confirm which historical cases Ruling 7 covers                                                                        |
| `email.failed` (any reason other than `reached_daily_quota`) and `email.delivery_delayed` are authentic, logged and acknowledged, and become no observation; there is no published observation kind (T3-26, #2381)                                                                                                                                                        | #1653 GOLD AC6: named handoff                | #1402 and #1396 owners      | A published kind and its consumer rules                                                                               |
| `Permanent/NoEmail` and subtype-less permanent bounces recorded before the mapping fix stay `DROPPED_BY_PROVIDER` and do not block the address                                                                                                                                                                                                                            | none                                         | Communications              | A reconciliation of old rows, or acceptance                                                                           |
| The quota, retry-after and 409 conflict kind of a refusal reach the log only: the published outcome cannot hold them (T3-4)                                                                                                                                                                                                                                               | none                                         | #1402 owner                 | A field on the outcome contract                                                                                       |
| The account block is read before the sender's account is known and re-read at the permit. The bind-time stop uses blocks read in the first transaction: a delivery through that account in between still stops the message for good (stale-read over-block). A bounce ingested on another intent's attempt that commits between the block read and the permit is not seen | AD-4                                         | Communications              | A lock per endpoint, or acceptance                                                                                    |
| An indivisible audience group can be delivered in part when a sibling's bounce lands after the read                                                                                                                                                                                                                                                                       | AD-4, pre-existing and smaller               | Communications              | The same per-endpoint lock                                                                                            |
| Resend documents no account or team scope of an idempotency key                                                                                                                                                                                                                                                                                                           |                                              | Provider evidence, not run  | A provider statement or a live run                                                                                    |
| A hashed provider reference cannot be used to look a message up, and Resend offers no lookup by key or tag                                                                                                                                                                                                                                                                |                                              | #1657                       | A provider lookup                                                                                                     |
| The `apiKeyAccountRef` check of a rotated key against its account is opt-in: an entry without it is used and warned about (T3-22)                                                                                                                                                                                                                                         |                                              | Platform owner              | Requiring the field                                                                                                   |
| No runbook and no check detect that a former account's webhook route was removed after an account switch (T3-24, #2381); a key revoked before the restart loses the messages of that window (T3-23)                                                                                                                                                                       |                                              | Platform owner              | A check on the route list; the rotation order is in [the Resend notes](../integrations/resend.md)                     |
| For a direct caller of the shared transport, a missing sender is reported as the reason `api_key`                                                                                                                                                                                                                                                                         |                                              | Shared transport (no owner) | A distinct reason                                                                                                     |
| For a direct caller of the shared transport, a key outside Latin-1 passes its checks: on Node no request is made and the outcome reads as unknown; on Workers the request is sent (the adapter refuses such a credential and builds an ASCII key)                                                                                                                         |                                              | Shared transport (no owner) | A check in the transport                                                                                              |
| The neutral message has no attachment field                                                                                                                                                                                                                                                                                                                               |                                              | #1668 (later)               | Attachment transport                                                                                                  |

### Source owners, history and recovery

| Gap                                                                                                                                                                                                                                        | Ruling or decision                                                                           | Owner                           | What closes it                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------- |
| After a proven non-submission a new attempt starts automatically, also for Auth types with recovery `NONE` (T3-1)                                                                                                                          | #1634 decision (confirmed by the user) and ruling 10 (2026-12-04)                            | Product owner                   | Withdrawing the ruling (then this is a defect)                                                    |
| Auth is checked again after release, before the call permit. An invalidation after that check can still race the call (T3-16)                                                                                                              | Ruling 2 (2026-12-02)                                                                        | Product owner                   | Revisit the accepted interval if the validity requirement changes                                 |
| Span redaction rests on containment, with no exporter-level guarantee; Effect's tracer still puts the request into a failed server span of every other endpoint (T3-19)                                                                    | Ruling 9 (2026-12-04); HR-40 and HR-46 before any exporter                                   | Platform owner                  | Safe causes, header redaction and a canary test with a raw cause before a span exporter is added  |
| The source feed carries a message reason when known. Only history adds `CORE_DELIVERY_DEAD` or `CORE_DELIVERY_POSSIBLY_STALLED` (T3-6)                                                                                                     | Core delivery state is outside the feed's contract                                           | #1660, #1672                    | An approved need to expose Core state to the source                                               |
| A stalled delivery is only possible: Core's answer lacks the worker host's poll interval                                                                                                                                                   |                                                                                              | Core owner                      | The interval in Core's answer                                                                     |
| Production verification replay cannot establish the previous result. The API composes an unavailable outcome transport (T3-9, #2349)                                                                                                       | #1612 GOLD G                                                                                 | commerce-customer-context       | Demonstrate replay on the original route with a trusted outcome and no new send                   |
| Signing the invitation handoff defaults off. The signed trace covers the issuing Action, proof and intent. The owner still echoes the attempt (T2-8, #2380)                                                                                | [Invitation handover](../evidence/1598/acceptance.md#invitation-handover)                    | Shell and Customer Context      | Agree on the signed field and rollout. Validate the attempt independently including after restart |
| A relay that never committed leaves only a warning at expiry: the Tenant-wide relay hop has no company scope to record in                                                                                                                  |                                                                                              | commerce-customer-context, Core | A company-scoped record                                                                           |
| A request relayed before the Auth pin release has no `submitted_request` and can wait until its issuance expires; Communications' conflict answer for another principal is not reported; a failing report keeps failing until expiry (08c) |                                                                                              | commerce-customer-context       | Waiting for the old rows to expire                                                                |
| An Auth request already in flight when the new build is deployed keeps stalling the same way                                                                                                                                               |                                                                                              | commerce-customer-context       | Waiting for them to expire                                                                        |
| The defect span status of a contained Auth defect still holds a cause (repository design)                                                                                                                                                  |                                                                                              | Platform owner                  | HR-40 and HR-46                                                                                   |
| The three retired Auth columns stay in the schema for rolling deploys                                                                                                                                                                      | AD-3                                                                                         | commerce-customer-context       | A migration in the next release                                                                   |
| [A declared issuer](../evidence/2378/2382.md#what-the-ledger-checks) can support `ACHIEVED` without authenticated effect evidence                                                                                                          | AD-6 (2026-12-08, by the user as product owner and HITL; no separate Privacy owner sign-off) | Privacy owner                   | An issuer check against the role holder's own system                                              |
| `responsibleOwnerRef` is fixed per obligation: a migrated row without one needs a new obligation                                                                                                                                           | AD-6, AD-11                                                                                  | Privacy owner                   | A revision path for the owner                                                                     |
| [#2381](../evidence/2378/2381.md#scenarios) restarted the submitting worker. The callback test rebuilt the ingest handler in process                                                                                                       |                                                                                              | Communications                  | Verify callback ingest across an API process restart                                              |
| Core redelivery after a permitted unknown attempt is not covered by a Core-level test (needs a "permit committed, acknowledgement lost" fault double)                                                                                      |                                                                                              | Communications                  | That double                                                                                       |
| Accepted limit: no HTTP gateway test of the commerce-customer-context retention Read as Privacy                                                                                                                                            |                                                                                              | commerce-customer-context       | A gateway test                                                                                    |
| The Auth `savedReply` withhold is unused                                                                                                                                                                                                   |                                                                                              | commerce-customer-context       | Removal or use                                                                                    |
| No end-to-end proof of the composed path, and no live provider, inbox or deployed run (T1-1, #1678 to #1682)                                                                                                                               | #1682 is not moved by the rulings                                                            | Product owner                   | A deployment with provider values; the live rows of the evidence report                           |

### Reviewed with no action

T4-5 (`sharedAccount`), T4-8 (the public send-verification endpoint, approved 2026-12-01), T4-9 (invitation
features covered by rulings) and T4-10 (test and guard changes) were reviewed and need no change.
