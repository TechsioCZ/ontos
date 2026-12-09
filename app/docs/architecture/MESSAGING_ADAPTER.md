# Messaging Adapter (step 22)

Current state of the path from an approved Communications message to an email provider, what the shared
transport does and does not do, and the gaps that later D22 issues (#1598) close. The boundary of the
shared package is fixed by [ADR-0022](../../../docs/adr/0022-optional-provider-neutral-email-delivery.md);
domain terms are in [the Communications context](../../../docs/contexts/communications/CONTEXT.md).

**No production Communications message reaches a provider today.** The production worker composes the
[Messaging Adapter](#the-messaging-adapter-1638-1641-1643-1649-1650) and
[declares its owner calls](#composition-and-workload-authority-1618-1619-1622), but no deployment has
provider values, the relays' workload bindings, a confirmed Privacy value or an activated Template Revision (the Counterparty invitation wording is approved, but no Tenant administrator has activated it; the Portal Auth copy is still unapproved). A
[provider callback route](#provider-callbacks-1651-1652-1653-1655) is mounted; no endpoint is
registered at Resend and no deployment has a route entry. Nothing here is evidence of provider
delivery.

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

The last two rows hold for Communications messages only. The Auth direct sender stores no attempt; an
enrollment keeps only a count of verification e-mails that may have left, and sends nothing again while
one may have ([enrollment](#the-enrollment-sends-no-second-verification-e-mail)).

A second `send` with the same message is a second provider request. An idempotency key is forwarded
when the caller supplies one and is not a send approval.

### What `send` through Resend answers

| Situation                                                     | Answer                                                          | Request made |
| ------------------------------------------------------------- | --------------------------------------------------------------- | ------------ |
| Unusable API key, sender or endpoint                          | `EmailDeliveryUnavailable` `configuration`                      | no           |
| Invalid recipient, subject, body or idempotency key           | `EmailDeliveryInvalidMessage`                                   | no           |
| 2xx with an id of 1 to 256 characters                         | receipt                                                         | yes          |
| 2xx whose body cannot be read or carries no usable id         | `EmailDeliveryAcceptanceIndeterminate` `response_invalid`       | yes          |
| Connection or transport failure                               | `EmailDeliveryAcceptanceIndeterminate` `transport`              | possibly     |
| No complete answer within the timeout (10 seconds by default) | `EmailDeliveryAcceptanceIndeterminate` `timeout`                | possibly     |
| A redirect, or any other status below 400 that is not 2xx     | `EmailDeliveryAcceptanceIndeterminate` `response_invalid`       | yes          |
| 400, 401, 403, 404, 405, 422                                  | `EmailDeliveryRejected` `provider_rejected`                     | yes          |
| 429 (rate limit, daily or monthly quota)                      | `EmailDeliveryRejected` `rate_limited`                          | yes          |
| **Every other 4xx and 5xx**, 408 and 409 included             | `EmailDeliveryUnavailable` `provider_unavailable` with `status` | yes          |

Only the statuses Resend documents as refusals of a send are refusals
([errors](https://resend.com/docs/api-reference/errors), read 2026-11-30). `provider_unavailable`
proves nothing about acceptance: both 409 idempotency answers can exist beside an accepted original
request. The classification is shared, so the Auth direct sender reads it too.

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
  - `COMMUNICATIONS`: Auth hands them to Communications, which submits nothing today
    (`api/portal-auth/provider/communications-email-delivery.ts`).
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

### Documents (#1666, #1667, #1669)

A message type carries a document only when its `documents` policy says so, and a link only in the
body slot the policy names (`linkSlot`, an owner-rendered placeholder). The source owner is never
asked for that slot and may not fill it.

- The document owner is asked for every named document of every evaluation, with the intent, the
  attempt and the original recipient, and asked again for each as the last question before anything
  is bound. A right withdrawn, an owner unreachable or an answer that names another Asset,
  recipient or attempt by then stops the whole message; only the link of that last answer is sent.
  What changes after that is not detected before the call; a check when the link is opened is the
  document owner's and is not proven. Each answer names the exact Core Media Asset (revision 1) and,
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
- An approved attachment stops with `DOCUMENT_ATTACHMENT_UNSUPPORTED`. Attachment transport (#1668)
  is not built.

Production composes `unavailableDocumentLinkOwnerLayer`: no owner publishes the resolution of a
document to an Asset and its link, so a message that names a document is held. Authorization of
every later open of a link is the owner's and is not proven here. Proof, with a labelled document
owner double: `verticals/communications/tests/integration/document-handoff.test.ts` and
`document-disclosure.test.ts`.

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
- An issuance Auth holds no record of stops the message for good at the handoff
  (`SOURCE_OCCURRENCE_UNKNOWN`). An Auth that cannot be asked, or answers about another issuance, is
  asked again.
- Auth is last asked by the protected release, after every other owner. Between it and the provider
  call lie only Communications' own transactions: the content is held in memory, and a redelivery or
  restart releases again. An invalidation in that interval is not seen; Auth's link or code stays the
  authority on its use.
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
  other version, another recipient or a data category outside the use. Only an answer that echoes that
  question is applied. A source record or Party target is never asked: the context is not supported.
- The request fingerprint ignores the intended-use version, so the first committed request stands. A
  queued intent whose version is no longer configured stops. A redelivery that Core or Communications
  reports as already submitted erases nothing (`REQUEST_ALREADY_SUBMITTED`).
- No Privacy policy is configured by default, so nothing is bound and nothing is sent. Deploy Privacy,
  Communications and Commerce Customer Context first and configure policies afterwards; a skewed peer
  makes the Read unavailable or the request unaccepted, never a send.
- A provider observation changes no Privacy Measure or External Obligation (#1677). An obligation
  keeps its measure, role holder, scope, relationship, decision revision, required result and every
  evidence reference across revisions. `ACHIEVED` or `PARTIAL` needs a reference other than the
  obligation's own (decision, measure, subject, scope, holder, provenance), and a revision that newly
  states one needs a reference it did not already hold. Such a refusal is final (422). References are
  opaque: nothing proves that a new one evidences an effect.

Not delivered here: provider, account and environment facts about actual or possible copies and their
historical holders (#1670), and per-Tenant workload admission in production (#1618). Proof, with
fictional policies and no Shell: `verticals/privacy/tests/integration/communications-pre-verification-admission.test.ts`,
`scripts/integration/auth-communications-privacy-blocked.test.mts`.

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
  configurationRef, apiKey, from, endpoint?, sharedAccount?}`, one entry for each Tenant. `accountRef`
  and `environment` are 1 to 64 of `A-Za-z0-9._-`; the endpoint is `https` without credentials; the API
  key is visible ASCII.
- `ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY`: `{ref, key}`, the key at least 32 characters
  ([RFC 2104](https://www.rfc-editor.org/rfc/rfc2104#section-3): not shorter than the hash output).
- `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS`: where set, even to nothing, every sender's `(tenantId,
  accountRef, environment)` must be one of its usable entries, read exactly as the callback side reads
  routes ([below](#provider-callbacks-1651-1652-1653-1655)); further entries are allowed. One value is
  read as unset: an unresolved deployment reference (the whole value is `${...}`), which is what Zerops
  passes for a secret nobody created. It never turns a deployment into one without an adapter: a
  reference beside no usable sender stays broken and redrivable.

Two Tenants may use one `accountRef` only when both entries say `sharedAccount: true` and name the same
environment. One API key under two account references is refused.

| State                                                                 | Outcome, with no request                         | Log code                            |
| --------------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------- |
| None of the three variables set                                       | `NOT_ATTEMPTED` / `NO_ADAPTER_CONFIGURED`, final | none                                |
| Sender variable empty, or unset beside another of the three           | `UNAVAILABLE` / `configuration`, every Tenant    | `PROVIDER_SENDERS_MISSING`          |
| Sender list unreadable (any entry malformed or with an unknown field) | `UNAVAILABLE` / `configuration`, every Tenant    | `PROVIDER_SENDERS_UNREADABLE`       |
| Digest key missing, unreadable or short                               | the same, every Tenant                           | `CONTENT_DIGEST_KEY_UNUSABLE`       |
| Webhook list set and unreadable or empty                              | the same, every Tenant                           | `PROVIDER_WEBHOOKS_UNREADABLE`      |
| Webhook variable an unresolved `${...}` reference                     | no cross-check, senders as without it            | `PROVIDER_WEBHOOKS_UNSET_REFERENCE` |
| No entry of the Tenant                                                | the same, that Tenant                            | none                                |
| Two entries of one Tenant                                             | the same, that Tenant                            | `PROVIDER_SENDER_AMBIGUOUS`         |
| Account used by two Tenants without both saying so                    | the same, those Tenants                          | `PROVIDER_ACCOUNT_NOT_SHARED`       |
| Credential, sender or endpoint the transport would not use            | the same, that Tenant                            | `PROVIDER_SENDER_UNUSABLE`          |
| Sender without its webhook entry                                      | the same, that Tenant                            | `PROVIDER_SENDER_WITHOUT_WEBHOOK`   |

The codes are logged when the layer is built, with the variable's name only. `UNAVAILABLE` /
`configuration` keeps the delivery redrivable (#1634), so a repaired configuration is used by a new
attempt. There is no default sender and no fallback to another account or to the direct sender.

### Binding, key and digest (#1641, #1643)

`bind` does no I/O. Its binding is stored before the call (#1656): `providerKey`
`resend:<accountRef>:<environment>`, the account, environment and `configurationRef`, the idempotency
key and the content digest with the digest key's name. A rotated credential of the same account changes
none of them. A changed account, environment or sender never rewrites a stored binding and sends
nothing; later evidence is matched against the stored `providerKey` (`PROVIDER_MISMATCH`).

- The idempotency key is `ontos-attempt-<attemptId>`, always sent. One attempt has one key; an
  authorized retry is a new attempt with a new key.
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
refused at `bind` as `MESSAGE_INVALID` with `PROVIDER_NOT_ASKED`; nothing is dropped or converted.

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

The published `REJECTED` outcome keeps no status. Each refusal is therefore logged once as
`PROVIDER_SUBMISSION_REFUSED` with the attempt id and the numeric HTTP status, and nothing of the answer,
the message or the credential, so a refused credential or sender domain (401, 403) can be told from a
refused message.

A provider id that fits the published safe identity (at most 200 of `A-Za-z0-9._:-`, starting with a
letter or digit) and does not start with `sha256:` is the `providerRef`. Any other id of 1 to 256
characters becomes `sha256:<64 hex>` of exactly that id; nothing is cut or replaced. The raw id is not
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

| Input                                    | Owner                     | Asked                                | Refusal                        | Owner unavailable                                                                      |
| ---------------------------------------- | ------------------------- | ------------------------------------ | ------------------------------ | -------------------------------------------------------------------------------------- |
| Pinned revision and language             | Communications            | own store, at preparation            | proven stop                    | delivery redelivered                                                                   |
| Source state and original recipient mask | Portal Auth assessment    | intake and pre-handoff               | proven stop with Auth's reason | unproven stop, redelivered                                                             |
| Original address and owner slot          | Portal Auth release       | pre-handoff worker only, per attempt | proven stop with Auth's reason | `PROTECTED_RELEASE_UNAVAILABLE`                                                        |
| Processing eligibility                   | Privacy pre-verification  | intake and pre-handoff               | stop with Privacy's outcome    | intake: nothing stored, the source asks again; pre-handoff: unproven stop, redelivered |
| Document link                            | document owner (none yet) | pre-handoff                          | proven stop                    | unproven stop, redelivered                                                             |
| Provider submission                      | Messaging Adapter         | after the attempt's one call permit  | provider evidence              | `NOT_ATTEMPTED` or `UNAVAILABLE`                                                       |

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

**Not available in production.** Core has no supported writer of an integration principal's workload
binding, so the relay and the Portal Auth relay cannot be enrolled. An integration key cannot
select a Legal Entity, so a company-scoped intent has no originator either, except on the reviewed
Counterparty invitation chain. Ingest needs neither: system enrolment is Core's supported writer.
[Operator steps](./DEPLOYMENT.md#module-credentials-and-bindings).

Proof, none of it provider or Shell-HTTP evidence:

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
`relay-counterparty-invitation-communication` Action commits the request message, which carries completion
debt, and a second message, `counterparty-invitation-communication-observation-requested.v1`, which carries
none. The owner's `observe-counterparty-invitation-communication-outcome` worker consumes the second one. It
reads the public `communication-outcome-feed` as `communications.core.request-source` for the invitation's
company. The Shell admits that Read only in a delivery of the observation message to that worker (evidence:
the relay invocation, then the issuing Action and its company).

Each reading is recorded on the invitation proof. A pending observation holds no release drain, so the
observation can run long:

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

### The public route

| Request                                                        | Answer                        |
| -------------------------------------------------------------- | ----------------------------- |
| Committed ingest, or a verified event deliberately no evidence | 200                           |
| No usable route of that key                                    | 404                           |
| Refused signature, headers, signed time or event               | 400                           |
| Content type other than `application/json`                     | 415                           |
| Body above 64 KiB                                              | 413                           |
| Not taken over, or a defect                                    | 503, retryable, without cause |
| Another method                                                 | not found                     |

- The body is read as bytes, counted while it is read and never decoded before the signature is
  verified. Every reply is empty or a fixed Problem Details value, with `cache-control: no-store`, and
  repeats nothing of the request.
- No body, header value, signature, secret or address is logged. `svix-signature` is a redacted header
  name of the endpoint, so no server span attribute records it; attributes, where a tracer records
  them, hold the path (with the route key), the other headers and the caller's network address.
- **Limit of the framework:** Effect's HTTP tracer makes the failure value of every 5xx server span
  the request object itself, `svix-signature` included, and no redacted header name applies to it.
  Nothing in this deployment exports spans. Before a span exporter that serializes error objects is
  added, this has to be closed (the same holds for every endpoint's headers).
- The framework answers two cases before the route: a JSON content type whose body is not JSON gets a
  400 that echoes nothing, and its batch endpoint (`/_data/batch`) carries `GET` only, so it cannot
  deliver a callback.

**Ingress protection that is still missing.** The route has no rate or concurrency limit, and none
was invented for it. Header size and header and request time are bounded only by Node's HTTP server
defaults. The BFF framework also reads the whole body of every JSON request into memory **before**
routing, so the 64 KiB cap limits what is verified and decoded, not what is buffered. That holds for
every endpoint of the deployment. Before the endpoint is registered, the ingress in front of it has to
bound body size, request rate and concurrent requests; nothing in this repository configures or proves
that. Each anonymous request costs a read
of the route list and, for a known route key, one HMAC; each refusal is logged, so anonymous callers
can also fill logs.

### Route configuration

`ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS` is a JSON list of `{routeKey, accountRef, environment,
tenantId, signingSecrets}`. One entry is one webhook endpoint of one account for one Tenant, and the
only source of a callback's account, environment and Tenant. Keep the entry of a former account while
its callbacks can still arrive. To rotate a secret, list the old and the new one, then remove the old
one. The variable is read for every callback.

| State                                               | Effect         | Log code                         |
| --------------------------------------------------- | -------------- | -------------------------------- |
| Variable unset, or an unresolved `${...}` reference | no route       | none                             |
| Variable not a JSON list                            | no route       | `PROVIDER_WEBHOOKS_UNREADABLE`   |
| Entry malformed, unknown field or no usable secret  | not that entry | `PROVIDER_WEBHOOK_UNUSABLE`      |
| One secret listed for two accounts or environments  | not those      | `PROVIDER_WEBHOOK_SECRET_SHARED` |
| One `routeKey` twice                                | not those      | `PROVIDER_WEBHOOK_AMBIGUOUS`     |

The sender cross-check of [#1638](#configuration-1638) reads the same variable and refuses every sender
when any entry lacks a readable account, environment or Tenant.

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
| Idempotency key of a send | `ontos-attempt-<attemptId>` (#1643)                        | One account; not a message or event identity      |

The tags are opaque UUIDs the server wrote, so no secret or personal value travels in them. Resend
documents that a webhook payload carries the e-mail's [tags](https://resend.com/docs/webhooks/emails/sent);
that has not been run against Resend. Missing or unreadable tags, or a tag naming another Tenant than
the route's, are acknowledged and ignored. Nothing is correlated by address, subject or time, and there
is no pending store: the attempt and its binding are committed before the call (#1656), so a callback
that arrives before the receipt is already assignable. `observedAt` is the payload's `created_at`. A
correlation that fails proves no non-acceptance and permits no send.

### What an event proves (#1653)

| Event                                       | Observation                              | It does not prove                       |
| ------------------------------------------- | ---------------------------------------- | --------------------------------------- |
| `email.sent`                                | `ACCEPTANCE_PROVEN`                      | Delivery                                |
| `email.delivered`                           | `DELIVERY_PROVEN`                        | Inbox placement, reading, any Auth step |
| `email.bounced`, `Permanent` and `General`  | `DELIVERY_FAILED`, `BOUNCED_PERMANENT`   | Non-acceptance of the submission        |
| `email.bounced`, `Permanent` otherwise      | `DELIVERY_FAILED`, `DROPPED_BY_PROVIDER` | Anything about the address elsewhere    |
| `email.bounced`, `Transient` or `Temporary` | `DELIVERY_FAILED`, `BOUNCED_TRANSIENT`   | A final failure                         |
| `email.suppressed`                          | `DELIVERY_FAILED`, `DROPPED_BY_PROVIDER` | A recipient ban or a Privacy verdict    |
| Any other bounce type and every other event | none                                     |                                         |

The basis is always `PROVIDER_EVENT`. No Resend event proves a non-acceptance. `delivery_delayed`,
`failed` and the account-level `suppression.*` events have no published observation kind that would be
true of them; that gap belongs to Communications' contract (#1402, #1396), not to the adapter.

### Handover and answer (#1655)

The protected `ingest-provider-observation` Action runs in process under the route Tenant's enrolled
`communications.core.messaging-adapter` system principal ([Ingest](#composition-and-workload-authority-1618-1619-1622)).
The Action idempotency key is derived from the whole observation: equal content is one invocation, and
the same event identity with other content reaches the owner, which records a `CONFLICT`.

The route acknowledges only a success: the Action committed (any of its six outcomes, or the same
invocation committed before) or the verified event is deliberately no evidence. `UNBOUND`,
`PROVIDER_MISMATCH`, `NOT_SUBMITTED` and `CONFLICT` are logged as `PROVIDER_EVIDENCE_NOT_RECORDED`.
Every failure answers non-2xx. Pending evidence is only Resend's own
[retry and replay](https://resend.com/docs/webhooks/retries-and-replays); there is no D22 store, and
evidence is lost if Resend gives up before the owner takes it. A callback for an answer that was lost,
or for an attempt a failed worker left open, is bound by the identities in its tags, so it needs no
stored receipt. Proof is in one process: the API handler is built again and a failure is injected after the
provider call. No run across real processes or a killed worker exists.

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
reference or revision), across accounts, because it is the recipient server's statement about the
address. `DROPPED_BY_PROVIDER`, an account's own suppression included, blocks nothing.

### Before an endpoint is registered at Resend

1. The ingress protection [above](#the-public-route).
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
- The part `communications.provider-copy-working-copy-protection` finds every such attempt, so it is
  never `NO_DATA`. It stays partial while an effect is `POSSIBLE` or a holder is unresolved.
- Its retention business start is the attempt's `prepared_at`. A callback, switch or lookup does not
  move it.

A change of provider, account, credential or sender configuration rewrites none of this:

- The same account and environment is the same holder through a rotation or another
  `configurationRef`. Another account is another holder, and the former one stays listed.
- The only configuration read is which account the Tenant's sender uses now, to mark holders
  `CURRENT_TRANSPORT` or `PRIOR_PROVIDER`. Without a usable sender every holder is
  `HISTORICAL_TRANSPORT`. The API process needs the same sender variables as the worker for this.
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
Communications does (#1403). The Portal Auth enrollment holds the same property for its verification
e-mail: see below.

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

Such a message reads as `PREPARED` / in progress. The history headline names the reason `configuration`,
`responsibleCapability: MESSAGING_ADAPTER` and `permittedNextStep: REPAIR_PROVIDER_CONFIGURATION`, also
once its delivery is `dead`, and only an operator redrive of a dead delivery moves it. The history adds
`CORE_DELIVERY_DEAD` to the reasons, lists the delivery in `coreDeliveries` and reads the message as
`NEEDS_REEVALUATION`, read through Core's published delivery-state Read for every caller of the history
(#1660, #1672). The
source outcome feed shows neither and still carries no reason, so a source with a required message cannot
see it from the feed.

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

- No production message is submitted: the composed adapter has no provider values and the owner calls
  before it have no production identities.
- Communications continues an intent whose attempts provably submitted nothing without any approved
  recovery rule (`verticals/communications/src/domain/recovery/retry-eligibility.ts`), and since #1634 a
  broken configuration also triggers that continuation by itself. The #1616 specification names such a
  rule as a condition of every automatic Technical Retry. See the open confirmation above.
- An unknown outcome stays unknown. No transport can look an outcome up, and a redelivery after a lost
  answer calls nothing. The history shows such a message as unresolved; what the provider can and cannot
  tell, and what happens then, is in [Resend](../integrations/resend.md). An acceptance lost between the
  call and its record is recovered only by the provider's own later evidence.
- End-to-end acceptance and live provider evidence belong to #1612 (#1678 to #1682). Not run.

### The enrollment sends no second verification e-mail

Product owner decisions of 2026-12-01: after an unknown outcome the Portal Auth enrollment sends no
verification e-mail again and issues no new link, and a public request lets the user ask for one. The
unknown outcome stays unknown. Paths are under `verticals/commerce-customer-context/`.

Two things run the enrollment again: the continuation (the sweeper of the API host or a read of the
Attempt) and a repeated start of the same owner invocation. Both ask one replay rule
(`src/portal-auth/communications/verification-replay.ts`):

- **One claim per send.** Every enrollment send, the first included, is claimed on the account row in one
  conditional write (`commerce_auth."user".verification_send_claimed`) before it happens, so two passes
  never both send. A claim is given back only after a failed send that submitted nothing. A process that
  stops while holding it leaves it taken, and nothing is then sent automatically.
- **Direct route.** `verification_possible_submissions` starts at 0 for an enrollment account. The
  delivery wrapper (`api/portal-auth/provider/recovery/email-delivery.ts`) adds one before it hands a
  verification e-mail to the delivery, and takes it back only for a failure that proves nothing was
  submitted: transport `configuration` or an invalid message. Only zero allows the send. No count
  (accounts from before this record) sends nothing.
- **Refusal and unknown stay apart.** A provider refusal is also counted in
  `verification_refused_submissions`. When every possible submission was refused, the replay and the
  continuation say the provider refused; an accepted message, a timeout, a 5xx and a process that
  stopped after the count read as unknown. Neither is sent again automatically.
- **Communications route.** The continuation sends only for an operation whose issuance Auth never
  committed and for which Communications reads no request; the send is the one deterministic issuance
  of that operation. The API composes no outcome Read, so there this cannot be proven and nothing is
  sent.
- **Verified address.** Nothing needs sending: the account reconciles and a repeated start settles, on
  any route.

Otherwise the `provider.account.create` transition stays unresolved until the user verifies the address,
with a message that did arrive or with a new one they request. The sweeper stops after its budget
(`SWEEP_BUDGET`); a later read of the Attempt resumes it.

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

| Gap                                                                                                                                                                                                                                                          | Issue                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| Core has no supported writer of an integration principal's workload binding: the relay and the Portal Auth relay cannot be enrolled in production                                                                                                            | Core owner                 |
| An integration key cannot select a Legal Entity, so a company-scoped intent has no originator for its owner calls, except on the reviewed invitation chain                                                                                                   | Product owner              |
| Privacy has no confirmed controller, purpose, activity or legal basis value for any message type                                                                                                                                                             | Privacy owner              |
| No owner supplies a Processing Relationship, role holder or subprocessor of a provider account, so every external copy has an unresolved holder                                                                                                              | Privacy owner, #1670       |
| A hashed provider reference cannot be used to look a message up, and Resend offers no lookup by key or tag                                                                                                                                                   | #1657                      |
| Resend documents no account or team scope of an idempotency key                                                                                                                                                                                              | Provider evidence, not run |
| For a direct caller of the shared transport, a missing sender is reported as the reason `api_key`                                                                                                                                                            | none                       |
| For a direct caller of the shared transport, a key or API key outside Latin-1 passes its checks: on Node no request is made and the outcome reads as unknown; on Workers the request is sent (the adapter refuses such a credential and builds an ASCII key) | none                       |
| Accepted limit, for the product owner to confirm: Auth is last asked by the protected release, so an invalidation between it and the provider call is not seen (#1633 AC5; Auth's link or code stays the authority on use)                                   | Product owner              |
| The reconcile worker asks no owner, but the manifest still declares its `reconcile-evidence-*` requirements (kept to avoid a conflict with the unmerged invitation lane, which pins its own; remove both together)                                           | Communications owner       |
| The public provider webhook has no ingress limit on rate, concurrency or body size before the framework buffers it                                                                                                                                           | Platform owner, #1651      |
| Nothing obtains evidence about an unknown outcome (no provider lookup, and no endpoint registered at Resend), so D21's `reconcile-provider-evidence` worker, fed by the observation ingest, gets none                                                        | #1622, #1651               |
| The neutral message has no attachment field                                                                                                                                                                                                                  | #1668 (later)              |
| No end-to-end proof of the composed path, and no live provider evidence                                                                                                                                                                                      | #1678 to #1682             |
