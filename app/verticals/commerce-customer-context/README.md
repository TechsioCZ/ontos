# Commerce Customer Context

The Commerce customer MicroVertical: customer profiles, counterparty access, purchasing policy, and
the Commerce Portal (authentication realm and enrollment).

## Optional deployment configuration

Both groups below are opt-in. A deployment that names none of a group's values never opted into it,
and the vertical still serves readiness and every business route: the corresponding routes answer a
retryable `503` instead. Naming only some of a group's values is a misconfiguration, not an opt-out,
and is reported as one.

### Commerce Portal authentication realm — `COMMERCE_PORTAL_AUTH_*`

The Better Auth provider realm behind the portal session, MFA, recovery, step-up and enrollment
routes. Read by `api/portal-auth/provider/config.ts`.

| Variable                               | Required when opted in | Meaning                                                   |
| -------------------------------------- | ---------------------- | --------------------------------------------------------- |
| `COMMERCE_PORTAL_AUTH_URL`             | yes                    | The portal origin. Also the first trusted origin.         |
| `COMMERCE_PORTAL_AUTH_DATABASE_URL`    | yes                    | The provider's own PostgreSQL connection string.          |
| `COMMERCE_PORTAL_AUTH_SECRET`          | yes                    | At least 32 characters. Rotated independently of Staff's. |
| `COMMERCE_PORTAL_AUTH_SECRETS`         | no                     | `version:value` entries, current key first.               |
| `COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS` | no                     | Extra comma-separated origins.                            |
| `COMMERCE_PORTAL_AUTH_TRUSTED_PROXIES` | no                     | Exact peer addresses of the deployment's own proxies.     |
| `COMMERCE_PORTAL_AUTH_NODE_ENV`        | no                     | `production` forces secure cookies.                       |

`COMMERCE_PORTAL_AUTH_EMAIL_ROUTE` (`DIRECT` or `COMMUNICATIONS`) declares where the realm's e-mails
go. Create it explicitly before deploying, as `DIRECT` where Communications is not used; see
[the route runbook](../../docs/architecture/DEPLOYMENT.md#portal-auth-e-mail-route).

### Core identity transport — `COMMERCE_CORE_IDENTITY_*`

The provider-neutral Core endpoint enrollment reaches for a Tenant-scoped Principal Auth Binding,
and the server-owned service credential presented to it. Read by
`api/portal-auth/provider/core-identity-client-config.ts`. It is deliberately separate from the
portal realm: the realm is the provider half of enrollment, this is the Core half, and a deployment
rotates them independently.

| Variable                          | Required when opted in | Meaning                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMMERCE_CORE_IDENTITY_BASE_URL` | yes                    | `http`/`https` base URL of the Core identity API. It carries no credential material: a URL with userinfo, a query or a fragment is rejected.                                                                                                                                                                                                                                                         |
| `COMMERCE_TENANT_CREDENTIALS`     | yes                    | JSON `{ "<tenant id>": { "coreIdentityApiKey", "gatewayApiKey" } }`: each Tenant's own server-owned workload keys, at least 16 characters each. A call uses the keys of its Attempt's or request's Tenant; a Tenant without an entry fails closed, never with another Tenant's key. The keys are `Redacted` from the moment they are read and never reach a log, a span attribute or a problem body. |

With neither value named, enrollment commit convergence stays the fail-closed capability and refuses
retryably rather than reaching an unconfigured endpoint. The endpoint and the credential are
deployment inputs: the installed transport replaces both on every call, so a caller supplies only
the correlation it is dispatching under and can neither redirect the client nor present a
credential of its own.

Enrollment owner evidence now needs both halves of the realm. The owner preparation authority — the
gate every governed enrollment Action passes — is installed only when a deployment named both the
`COMMERCE_PORTAL_AUTH_*` realm and this Core identity transport, because a Retail transition is
vouched for against the Principal Auth Binding Core retains for the Attempt's provider subject. A
deployment that named only one of them keeps the fail-closed leaf: every claimed owner payload is
refused retryably instead of proceeding without owner evidence, and the readiness and business
routes are unaffected.

## Authentication namespace registration

The vertical registers its own authentication namespace, `ontos.commerce.portal.better-auth.v1`,
and the Shell's staff namespace, `ontos.staff.better-auth.v1` (staff sessions and API keys reach it
through Shell-issued gateway assertions), for its own action-boundary audience
`commerce-customer-context` (`api/portal-auth/authentication-namespace-registry.ts`). It needs no configuration, but it is a
required deployment input of every governed route here: Core revalidates the namespace a presented
session binding names before any authorization runs, and with no registry reachable every
namespace-carrying gateway assertion is answered `503 operation_context_unavailable`. A deployment
that supplies its own registry alongside the gateway assertion redemption store overrides this one.

## Portal enrollment routes

| Route                                         | Purpose                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/portal-auth/enrollment/start`      | Starts (or converges on) an Enrollment Attempt for one of the three supported journeys, durably claims its `provider.account.create` transition, and performs that one provider effect. This is the only Commerce route that carries an enrollment credential; the password is `Redacted` end to end, never enters the durable Attempt and never reaches an intent or request digest. |
| `GET /api/portal-auth/enrollment/{attemptId}` | Reads the Attempt projection back for the caller's own governed Tenant. The durable read is Tenant-scoped inside PostgreSQL, so an Attempt belonging to another Tenant answers exactly as an absent one does.                                                                                                                                                                         |

Both routes run the trusted-origin gate before any owner effect. There is no route that advances,
completes or terminates an Attempt from the outside: every later transition travels through the
governed enrollment Actions, and `COMPLETE` is derived from durable owner outcomes rather than
asserted by a caller.

`POST /enrollment/start` spends a budget scoped to the caller's Principal _and_ a customer-specific
signal that Principal alone never establishes, so a single shopper cannot exhaust it for every other
shopper behind the same shared Storefront Principal. Both budgets below are keyed under the
deployment secret; neither is route-wide:

1. **(Principal, address), per hour** (`rateLimit.accountCreation`) — what one (Principal, address)
   pair may spend on provider account creation. Spent only by the journeys that actually create a
   provider account (`RETAIL_SELF_ENROLLMENT`), after the caller's gateway assertion is verified;
   Existing-account proves ownership of an account that already exists and dispatches no provider
   effect this budget throttles.
2. **(Principal, session subject), per hour** (`rateLimit.accountCreation`, reused) — what one
   Existing-account session may spend on the ownership probe (a portal session read plus a provider
   directory lookup). Spent only after that session is confirmed live: a start with no session
   answers `401` without spending anything, so this budget can never be exhausted by an
   unauthenticated caller walking addresses.

A `429` names the window of whichever rule actually refused the request.

`journey: COUNTERPARTY_INVITATION` starts like a Retail self-enrollment — the same body plus the
`invitationId` it claims — and its journey declares four required transitions: the provider account,
the Tenant-scoped Principal Auth Binding's reservation and activation, and the Counterparty Access
invitation claim. The continuation drives the first three; the claim is the one transition it may
never dispatch, because only the recipient may present the invitation's one-time secret: the server
keeps its digest and a sealed copy that only the delivery release opens. `POST /api/portal-auth/enrollment/:attemptId/claim-invitation` is the
recipient presenting it: the secret is `Redacted` from decode to redemption, the caller's portal
session must be authenticated as the exact provider subject the Attempt journalled, and the caller's
gateway assertion must name the exact Principal Auth Binding the Attempt reserved — so a caller
holding any other Principal's assertion, the shared Storefront Client Principal included, is
answered exactly as an absent Attempt is. A request made before that binding is active answers `409
enrollment_binding_pending`. The redemption is the claimability gate as well as the secret check:
the owner routine locks the invitation, refuses anything but a current invitation with a staged,
unexpired proof, and stamps the claimant from the authenticated scope. The claim Action writes the
Counterparty Access Grants the invitation intends final in its own transaction; the journey records
the claim and nothing more. The recipient runs that Action in the Selling Legal Entity, so it must
already be a member of that company's access scope with a role granting
`commerce.customer-context.counterparty-access-invitation.claim`. `journey: EXISTING_ACCOUNT` creates no account either:
its journey definition drops the `provider.account.create` step and declares `provider.account.verify`
in its place, so the start must be made by the authenticated owner of that account — it requires a
live Commerce portal session whose subject holds the presented address (`401` without one, and the
group's invalid-request answer when the session owns a different account, in both cases before any
Attempt is persisted), then claims that transition and journals the session subject on the Attempt.
Its request body carries no `password` and no `displayName`: those fields exist only to create a
provider account, this journey never does, and a body that names either is refused at decode with
`400 invalid_request` before any Attempt is persisted.

A journey that halts is not abandoned. Reading an Attempt that is neither terminal nor under a live
lease advances it once more, and an in-process sweeper
(`src/workers/enrollment-continuation-sweeper.ts`) re-advances every halted Attempt whose last
activity is older than the lease window. The sweeper needs no Tenant knowledge: it pages through
`list_due_portal_enrollment_attempts`, a worker-only cross-Tenant listing that refuses any caller
whose transaction installed a verified Tenant, so an Attempt one process abandoned is finished by
the next even in a Tenant that process has never served. Both are safe to repeat: the durable claim
and its lease, not the caller, are what grant ownership.

A halt that keeps repeating is an operator fact rather than a retry loop, so the sweeper's budget is
durable too. Each pass is taken on the Attempt itself by `claim_portal_enrollment_sweep` — the same
worker-only credential the listing takes — into `sweep_revision`/`sweep_count`, and the listing
excludes an Attempt that has spent the budget while still standing at that revision. Taking the
pass and charging it are one statement: every replica's listing reports the same due row, so a
routine that charged first would let each replica that then lost the transition claim spend a sweep
it never performed. The winner also stamps `sweep_claimed_until`, which keeps the row out of every
other listing until the claim expires on its own — the replica holding it may be the process that
just died — and a replica whose claim is refused skips the row without charging it. A count held
only in a worker's memory would die with its process and be granted again in full by the next
listing, and because the listing is oldest-first that Attempt would then fill the first page of
every tick ahead of newer work. Anything that moves the Attempt — a read that resumes it, an owner
outcome — changes its revision and starts the count over.

Once start has committed, the journey is carried the rest of the way by the server-side enrollment
continuation (`src/enrollment/continuation/`), which the start route triggers as a detached,
concurrency-bounded fork. It reads the durable Attempt, asks the journey definition which required
transition the owner journal has not proven, looks that transition's owner effect up in the
owner-effect registry (`src/enrollment/orchestration/owner-effect-registry.ts`) and runs it through
the generic owner-transition driver — one committed transaction per phase, every owner effect
outside all of them. The continuation is idempotent: every owner invocation identity it claims under
is derived from the Attempt, so a re-run after a crash replays the durable operation instead of
repeating the external effect, and an owner whose answer was lost is settled by one authoritative
read rather than a second dispatch. The `provider.account.create` transition is reconcile-only
there — its credential-carrying dispatch belongs to the start route alone — and a transition this
deployment registers no owner effect for halts the journey with the Attempt untouched.

## Counterparty invitation acceptance by a signed-in customer

`POST /commerce-customer-context/counterparty-access-invitation-acceptance`
(`accept-counterparty-access-invitation`, product owner, 8 December 2026) accepts an invitation for a customer who is
already signed in to the Commerce portal, with no enrollment. The storefront edge
(`PUT /storefront/v1/invitations/{invitationId}/acceptance`) forwards `{ invitationId, claimProofReference,
invitationSecret }` under the customer's own Shell-issued assertion. That assertion names the inviting company and
the Storefront, so no delegation pair is involved. It is restricted to this one operation (claim `operation`,
[ADR-0034 amendment of 8 December 2026](../../../docs/adr/0034-commerce-storefront-api-edge.md)): Shell issues it
to a signed-in Commerce portal session without asking whether the customer may select the company, so a person with
no portal role there yet can accept. Only this route's authentication (`api/invitation-acceptance/acceptance-principal.ts`)
accepts it; every other route refuses it. `Idempotency-Key` is required.

`src/invitation-acceptance/accept-invitation.ts` reuses the enrollment claim's steps in one owner transaction:

1. An acceptance this customer already completed with the same secret is answered again
   (`read_invitation_acceptance_replay`): `REPLAYED` when Core's commit lookup
   (`ActionCommitLookup.committedInvocationOfKey`) finds that this request's Idempotency-Key committed that very
   claim, otherwise `ALREADY_ACCEPTED`.
2. The secret is redeemed for the customer. A wrong one counts an attempt, which stays, and so does a rate limit or
   an expiry. Every invitation the secret does not open is one `invitation_not_found`. When the redemption waited on
   a concurrent request that has meanwhile completed this customer's acceptance, the acceptance is read again in the
   same transaction and answered as step 1, and no attempt is counted.
3. Only then are two checks made. A Storefront invitation must be for the customer's own trusted Storefront, or it
   is `invitation_not_found`; a Counterparty-wide one may be accepted on any Storefront of the company. The
   customer's own verified email, read from the portal session the assertion names
   (`src/portal-auth/persistence/portal-auth-verified-address.ts`, trimmed and lower-cased, no Unicode
   normalisation, so another form fails closed), must give the proof's recipient digest
   (`verify_invitation_proof_recipient`), or it is `invitation_recipient_mismatch`. A customer with no verified address,
   or whose verification expired, is `invitation_email_unverified` (product owner, 8 December 2026). Last, an
   Idempotency-Key that already committed another acceptance is `action_request_hash_conflict`. A refusal from
   here on rolls back to a savepoint taken before the redemption, so the secret does not stay redeemed for a
   customer the invitation refused.
4. The customer is admitted as the invitation's invitee for as long as the proof is valid, and the governed claim
   Action runs as the customer. Its grants are `APPLIED` or `ALREADY_ACTIVE`; other grants and any Retail profile
   are untouched.

The secret leaves the handler only as its digests; no answer or problem names it. A refused request is recorded
under the caller's correlation id as `An Action request did not succeed`, with tags and codes only.

## Counterparty invitation proof delivery — `COMMERCE_INVITATION_PROOF_SEAL_KEY`

Creating or resending a Counterparty Access Invitation seals its one-time proof with a key derived from
`COMMERCE_INVITATION_PROOF_SEAL_KEY` (at least 32 characters; it is its own secret, never the Portal Auth
realm's). The sealed proof, its staging state and the reference-only message
`commerce.customer-context.counterparty-invitation-delivery-requested.v1` commit in the same transaction as
the invitation. Without a usable secret the Action answers unavailable and nothing is created. Deployments
declare it as described in [the deployment playbook](../../docs/architecture/DEPLOYMENT.md#counterparty-invitation-proof-seal-key).

The module's own consumer of that message takes it to Communications (#1405):
`request-counterparty-invitation-communication` hands the reference to the `relay-counterparty-invitation-communication`
Action under the `ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS` key of the Tenant, and
`submit-counterparty-invitation-communication-request` builds one Communication Request per proof from it
(`src/invitation-communications/`) and submits it for the invitation's company. The closed intake decision is logged, as
a warning when nothing will be sent.

**What became of the request reaches the owner by pull, until the invitation has expired (#1405 INV-COM-12, HR-12).**
Beside the request, the relay Action commits a second message,
`commerce.customer-context.counterparty-invitation-communication-observation-requested.v1`, which has no completion
consumer, so it holds no completion debt and a pending delivery of it blocks no release publication. Its worker,
`observe-counterparty-invitation-communication-outcome`, asks Communications' public `communication-outcome-feed` Read
about exactly the request of its proof, as the same registered source workload (`communications.core.request-source`)
and for the invitation's company only; the Shell admits the call only in a delivery of that observation message. It
records each reading on the proof row (`communication_outcome`: `SENT` = provider-accepted or delivered; `NOT_SENT`;
`FAILED`; `PENDING`; `UNCERTAIN`; `NOT_SUBMITTED`, with the feed's closed codes and the observation time) through the
`record_invitation_communication_outcome` routine, so a later reading replaces an earlier one. The observation cadence
(constants in `src/workers/observe-counterparty-invitation-communication-outcome.worker.ts`):

| Value                                      | Final value                                | Why                                                                |
| ------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------ |
| `INVITATION_OUTCOME_PROMPT_PHASE_MS`       | 15 minutes after issue                     | the intake decision, a stop, the acceptance or an early failure    |
| `INVITATION_OUTCOME_PROMPT_STEP_MS`        | 60 seconds                                 | the module's retry backoff ceiling                                 |
| `INVITATION_OUTCOME_LATE_STEP_MS`          | 1 hour (also the worker's `maxDeferralMs`) | a late bounce or failure reaches the owner within an hour          |
| `INVITATION_OUTCOME_GRACE_AFTER_EXPIRY_MS` | 1 hour after the invitation expiry         | the hard stop: one more late step covers a change in the last hour |
| `INVITATION_OUTCOME_ASK_TIMEOUT_MS`        | 10 seconds per ask                         | a third of the 30-second lease; the feed client has no bound       |
| `INVITATION_OUTCOME_PROMPT_JITTER_MS`      | up to 30 seconds added to the prompt step  | invitations issued together stop asking together                   |
| `INVITATION_OUTCOME_LATE_JITTER_MS`        | up to 10 minutes taken from the late step  | the same, never past `maxDeferralMs`                               |

A final reading ends the delivery: `FAILED`, `NOT_SENT`, or `SENT` with every message `DELIVERED`. A provider acceptance
is not final, because the message can still bounce; a bounce or drop after acceptance is `FAILED` with no reason, and is
final because the invitation type has no recovery rule. Any other reading, an unavailable Communications (an ask that
has not answered after `INVITATION_OUTCOME_ASK_TIMEOUT_MS` counts as one, because neither the governed module client nor
the Shell assertion bounds the call and a delivery that outlives its lease is reclaimed and charged an attempt), and an owner
store or company scope that cannot be reached are asked again one step later, at the hard stop at the latest; a final
reading ends the delivery only once it is recorded. Each invitation's steps are moved by an offset its proof fixes
(`invitationOutcomeScheduleOf`), because a batch would otherwise ask at the same moments for its whole life, each ask a
transaction per company of the Tenant: the prompt step is 60 to 90 seconds and the late step 50 to 60 minutes. Every next
ask is at least 60 seconds and at most an hour ahead, because Core counts a wake time already past at settlement as a
failure and refuses one past `maxDeferralMs`, so it lands at most 60 seconds past the hard stop. At the hard stop the last reading stands. Deferrals do not spend the
retry budget, so outages spread over the invitation's life never end the observation early; one observation asks 10 to
15 times in the prompt phase and then once per late step of the invitation's remaining life plus one. A company Core never
visits for the Tenant, or a context Core cannot verify, is refused instead. The record changes nothing of the invitation: no rollback, no new proof, no resend. Tests:
`tests/unit/counterparty-invitation-communication-outcome.test.ts` (the late bounce, the stop) and
`scripts/integration/invitation-communication-outcome-reading.test.mts` (the feed Communications really publishes, read
by this owner).

**The record is read back through the invitation Read.** `counterparty-access-invitation-read` answers
`{ "delivery", "invitation" }` to the readers who may already see the invitation (the Counterparty-access read
permission in the invitation's scope); an invitation outside that scope, or absent, is the same not found, and the
delivery is read only after the invitation passed those checks. `delivery` is `{ "state", "observedAt" }` of the
invitation's NEWEST proof, through the `read_invitation_delivery_state` routine (a resend rotates the proof, so an
earlier message's outcome is never stated for a later one): `NOT_OBSERVED` (nothing recorded yet, no `observedAt`),
`NOT_SUBMITTED`, `PENDING`, `PROVIDER_ACCEPTED`, `NOT_SENT`, `FAILED` or `UNCERTAIN`. The stored `SENT` is read as
`PROVIDER_ACCEPTED` only: it means every message is at least provider-accepted, and the record keeps no later
provider-reported delivery, so no state ever claims a delivery. Never in the answer: the recipient, the claim proof, the
delivery reference or the feed's codes. Tests: `tests/unit/invitation-delivery-persistence.test.ts`,
`tests/unit/access-reads.test.ts` and `tests/integration/counterparty-invitation-delivery-state-postgres.test.ts`.

**The invitation hops wait while the invitation is valid.** A relay, Privacy or Communications that does not answer, and a
missing relay credential or configuration, are asked again one step (60 seconds, the retry policy's ceiling) later as a
deferral Core never charges to the retry budget (`waitWhileInvitationValid`), so an outage that ends before the expiry
still requests the message (#1664, BR-09, T3-31). Once the invitation has expired nothing valid is left to request: the
delivery ends with a warning. The messages of both hops carry **no completion debt**, so a waiting delivery does not
block a release publication. A refusal no wait can change ends the delivery `dead` at once and is redriven by an
operator: the relay Action's own refusal (`INVITATION_RELAY_REFUSED`; a 409 that the request is already committed counts
as success), a Communications refusal for good, a delivery Core cannot verify, a reference the contract cannot express.
When the relay committed and no hop submitted the message before the expiry, the outcome observer records it on the
proof (`NOT_SUBMITTED` / `NOT_SUBMITTED_BY_EXPIRY`); a relay that never committed leaves only a warning, because the
Tenant-wide relay hop has no company scope to record in (accepted gap).

**The recipient is bound in Privacy before the submit.** An invitee has verified no address, so the source worker
first binds `counterparty-invitation-recipient` / invitation id as a pre-verification subject, for the invitation's
company, and the request carries Privacy's references. Without a current Privacy policy for the Tenant, company, source
purpose and that resource type nothing is bound and Communications stops the message; no policy value is defaulted.
Privacy's withdrawal, objection and restriction apply **per invitation**: a Resend keeps the invitation and so keeps
them, and **a new invitation of the same person does not inherit an earlier objection**. The invitation relay's
integration principal must therefore also hold `privacy.core.pre-verification-subject-source` and
`privacy.core.communications-pre-verification-check`.

No proof, delivery address, delivery reference or Permission is in the message. A staged proof authorizes
no submission. The proof is opened only by the owner's release judgement
(`src/services/counterparty-invitation-release.service.ts`), asked anew each time: the issuing operation is
committed, the asked binding is the stored one, the invitation and proof are Current and the inviting
administrator still manages the Counterparty's access. Work that is not visible as committed is
unconfirmed, which releases nothing and proves nothing invalid; Communications records that apart from an owner outage
(`PROTECTED_RELEASE_SOURCE_UNCONFIRMED`, retryable).

**Sealed proof material is owned by this module, and its retention is an open obligation handed to the Privacy
owner (AD-12).** commerce-customer-context, the #326 invitation owner, seals, stores and alone opens the material
(`counterparty_invitation_claim_proofs.sealed_delivery_material`). Once a proof is expired, revoked, claimed or
rotated the release refuses it, but the material stays stored and decryptable with the deployment key. How long it
may stay is not this module's decision: the Privacy owner decides it under a Privacy rule, with human confirmation.
Until then the obligation is reported open (`src/database/sealed-proof-retention.ts`, test
`tests/unit/sealed-proof-retention.test.ts`), with every retention input pending and none defaulted. **Nothing
destroys the material automatically**: no state transition, trigger or sweep clears a sealed value (#1606 addendum
§5, #1598 R1-R9 §3). Privacy asks this module for it: the Read `commerce.customer-context.api.privacy-retention-obligations` (Privacy only,
tenant-level, configuration only, no record read and nothing written, no status of its own) states the obligation, and
Privacy's owner inventory shows it as a `CONFIGURATION_GAP` on an `INDETERMINATE` entry of this owner. Only Privacy's
External Obligation ledger states a status. No HTTP gateway test of that Read as Privacy exists yet (gap). A value sealed under a replaced secret can no longer be opened, so it is never
released. **Leave the secret unset** in a deployment until the owner decision OD-6 is closed and the relay credential
is bound: until then no invitation message can be sent, and each Create or Resend leaves a delivery that waits, without
blocking release publication, until the invitation expires.

Communications asks through two Reads published in `@app/counterparty-invitation-contracts`, both
Legal-Entity-scoped and answered only to the Communications module calling as the exact registered workload.
No other public operation confirms a release (`counterparty-access-invitation-read` is a person's Read of the
invitation, its Permissions and its recorded delivery state), and no other module calls the staging or release routines:

- `counterparty-invitation-assessment` (`…communications-invitation-assessment`): the judgement, a mask of the
  original address, the approved inviting-company name or its absence, and whether a claim link can be composed.
  It opens nothing.
- `counterparty-invitation-release` (`…communications-invitation-release`, handoff delivery only): for one
  attempt, the original address, the claim link, the company name and an echo of the binding.

The three facts the module does not hold come from `src/integrations/invitation-message-facts.ts`:

- the original address from Party Registry's protected `contact-point-original-email` Read of the exact revision
  `deliveryReference` names (`<contact point id>:<revision>`), for `VERIFIED_CONTACT_POINT` only. A revoked,
  corrected or otherwise changed Contact Point has no address, and no other one stands in. The owner reaches
  that Read as a declared follow-up of the Read Communications asked, under the same system Principal;
- the company display name from `ONTOS_COMMERCE_INVITATION_COMPANY_NAMES`, with no default and no legal name;
- the claim link from the https template in `ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES`, per company and
  Storefront. It names `{invitationId}`, `{proofReference}` and `{proof}` once each, because the storefront's
  acceptance needs all three. **The claim page it points to does not exist yet.**

The release also records, once per proof, a digest of the address it releases to, keyed by the raw proof
(`record_invitation_proof_recipient`; `recipient_digest`, never the address). A repeat to the same address is
replayed; another address writes nothing, and the release answers unavailable. A proof released before this existed
has no digest: its acceptance by a signed-in customer is refused as another address, and the inviter resends.

Create and Resend accept every delivery binding #326 publishes, as before D22 (AD-2), `APPROVED_RECIPIENT_DISCOVERY`
and any reference shape included; only the **message** needs `VERIFIED_CONTACT_POINT` with that shape, and an
invitation without it is created and its message stops. A contact the inviter names is accepted only when the inviter
is entitled to it, always decided by Party Registry with the inviter's own relayed identity
(`src/integrations/invitation-contact-access.ts`), by the **kind of inviter**, taken from the authentication namespace
the principal signed in through and never from its grants (`shared/domain/invitation-contact-reference.ts`):

- a portal (customer) administrator, Commerce portal namespace (`COMPANY_TIE`), may use only a contact tied to that
  Counterparty's company: Party Registry's `contact-point-counterparty-link` Read, `TIED` for the Counterparty's own
  Party or a Party with a Current ACTIVE `CONTACT_PERSON_OF` to it, after alias and merge resolution, for an ACTIVE
  Current e-mail at the named revision;
- staff, the Shell staff namespace (`PARTY_READ`), keep the Party-read rule: they must be allowed to read the contact
  (`contact-point.read` and `contact-point-value.read`);
- an inviter of any other kind is refused before any Read is asked (`inviter_authority_denied`).

Every refusal is the same `invitation_invalid`, so none says whether a contact exists. **Open handoff, PROPOSED until the
Party Registry owner confirms it:** (1) both ties count, the Counterparty's own Party and its contact persons; (2) staff
keep maintaining `CONTACT_PERSON_OF`, the only writers of the relationship the Read trusts; (3) the contact's purpose
is not asked, so every Current e-mail of a tied Party counts, a person's private one included (accepted). An archived
Party is never tied.

The revision is asked again whenever the message is assessed and released, and the tie only of a proof the tie rule
admitted: the rule is recorded with the proof (`counterparty_invitation_claim_proofs.contact_rule`; proofs staged before
migration `20261208202150` are `COMPANY_TIE`). A contact that no longer belongs to the company (the person left) is
refused for good (`CONTACT_NOT_TIED`) for a tie-admitted proof, nothing is released and nothing is sent; a staff proof
is not asked. A tie Read that Party Registry refuses to the caller reads as denied, never as unavailable, so a refusal
stays retryable and is never recorded as `CONTACT_NOT_TIED`.

A revision that is not Current is refused for good (`CONTACT_NOT_CURRENT`), and the assessment states a missing
company name or claim-link template, so Communications records the message as not sent and its delivery completes.
Only an owner that cannot answer leaves a delivery to end `dead`. **Resend keeps the stored reference**, so after
any change of the Contact Point only Revoke and a new invitation recovers, and **the new invitation does not
inherit an earlier objection**. A missing name or template is recovered by configuring it and a Resend.

For this chain alone the Shell issues company calls. Production stays blocked until the Core owner closes OD-6;
verify the target tenant’s relay enrollments separately. See
[the deployment playbook](../../docs/architecture/DEPLOYMENT.md#what-stops-an-invitation-message-and-what-recovers-it).

## Retail Portal Permission grants: rollout

Retail permissions are explicit grants on one Retail Portal Profile Binding (#325). Migrations
`20261127164520_retail-portal-permission-grants`, `20261127164539_retail-portal-permission-grant-routines` and
`20261127190239_retail-portal-permission-serialization-and-states` are the expand step:

- Every Binding that was `ACTIVE` gets the Self-Service set of catalog `retail-portal-permission-catalog.v1` as
  recorded grants (authority `MIGRATED_BASELINE`). A `REVOKED` Binding gets none.
- A new Binding gets that set from a database trigger, whichever release creates it. A recovered Binding and a
  retried bind get nothing; an administrator grants the intended codes one at a time.
- A code added to the catalog or to the Self-Service set later is held by no existing Binding. Catalog revision
  `retail-portal-permission-catalog.v2` (`20261221090600_retail-cart-permission-codes`) adds `retail.cart.read` and
  `retail.cart.prepare` (#1932): a Binding created after it gets both with its other Self-Service grants; a Binding
  that existed before holds neither until an administrator grants it, one code at a time. The migration writes no
  grant row. `counterparty.cart.read` (#1933) is a new code of the Counterparty catalog and is granted only explicitly
  or by the reviewed Buyer group at the time of a grant; `counterparty.purchase.prepare` keeps its meaning.
- Catalog revision `retail-portal-permission-catalog.v3` (`20261226151123_retail-purchase-submit-permission-code`) adds
  `retail.purchase.submit`, the submit permission of Checkout (#2113), to the Self-Service set. A Binding enrolled after
  it gets it with its other Self-Service grants (recorded as v3), so a properly enrolled Retail Customer can order without
  an administrator. A Binding that existed before holds it only once an administrator grants it; the migration writes no
  grant row. The successor of a retired Binding gets only the codes its predecessor still held, so an explicitly revoked
  submit code stays revoked. Read, prepare and submit stay three separate codes.
- While releases overlap, or after the application is rolled back, the older release reads authorization only for a
  Binding that holds exactly the Self-Service set. For any other Binding it is given none, so it refuses every
  permission-gated operation of that Binding rather than allowing a revoked code. It cannot grant or revoke.
- The contract step (drop `read_retail_portal_binding` and the bindings' authorization columns) waits until no
  older release runs. It is not done.

Privacy's Consent Subject portal role is a separate assignment. For Bindings activated before it, see the
[Consent role backfill](../../docs/architecture/COMMERCE_STOREFRONT_API.md#own-marketing-consent).

## Commerce source routes

A source system writes Customer Profiles, Customer Group definitions, Group Memberships and Saved
Addresses only through an active source route of the matching kind. An administrator establishes,
changes or pauses a route with the `commerce.customer-context.configure-customer-source-route`
Action, and reads it, with the generation a decision must name and its decision history, through the
`customer-source-route` Read. Every principal a configured route names must be one Core enrolls for
the route's workload and registers for the route's legal entity, the one company Core's gate then
admits it in; any other is `PRINCIPAL_INELIGIBLE`.

The owner routine compares the stored route generation with the one the administrator read (none
for a route that must not exist yet) before anything else it decides. A mismatch writes nothing, so
a second create-only request for an existing route is refused even when it states the same route.
Only then does a pause clear the active flag, or a configuration check its principals, its source
identity and whether it changes anything; an identical route is `UNCHANGED`, with no new
generation. A configuration whose read of Core's enrollment fails or is ambiguous (two enrolled
writers) is answered unavailable before the routine runs, and writes nothing. An exact replay of
the same idempotency key is answered by the Action runtime with the original result.

Limitation: pausing a route blocks recovery through that route of a receipt whose reply the source
lost. A Profile, Group definition or Membership receipt can still be recovered through another
active route of the same source that satisfies its recovery routine's checks. A Saved Address
receipt is pinned to its original route, route revision, mapping revision and writer: it is
recovered only while that route is active at those revisions with that writer. Nothing committed is
lost. Change a route only after the source's outstanding work has settled.

## Purchase proposal basis completion

The basis buyer completes its own Purchase Proposal Basis. The buyer prepares the basis, reads its Pricing input
(`purchase-proposal-basis` read, `PRICING_INPUT`), has Pricing quote it (`manage-quotation`) and then completes the
basis with that Quotation's issuance invocation (`complete-purchase-proposal-basis`). Completion admits only the basis
buyer acting for itself: no module actor and no impersonation. Before anything is written, Customer Context verifies
the Quotation and its issuance with Pricing exactly as before, so a forged or another buyer's issuance is refused.

This amends design D6, under which only the Pricing module completed a basis, acting for its buyer. No product flow
ever made that call, so no basis could be completed outside the native test harness (orchestrator ruling of
13 December 2026, "Order chain triggers", in the #1599 delivery plan). E33 (#2169) may revisit this when checkout is
designed. The same ruling lets the buyer request the Quotation of its own final Cart from Pricing; Pricing still checks
that the final candidate names that buyer and that the request equals Cart's immutable handoff.

## Cart purchasing authority (E29 lane L2)

- **Cart permissions** (#1932, #1933): `retail.cart.read`, `retail.cart.prepare` and `counterparty.cart.read` are separate
  atomic permissions; `counterparty.purchase.prepare` keeps its meaning. Callers apply `decideCartAuthority`
  (`@app/commerce-customer-context-contracts/domain/cart-authority`) to the permissions this module states as Current: a
  prepare right alone never discloses Cart content through the answer to a write. `counterparty.cart.read` is not in the
  Storefront API's closed Counterparty view vocabulary and is never in the portal subject answer; the purchase-purpose
  context reads it from the owner record. No Buyer holds it through a customer path today.
- **Portal roles for the Cart journey** (E29 W58): a Binding's activation (Retail) and each ACTIVE Counterparty Commerce Access
  grant row (Buyer) also assign six owner-declared roles, so the customer needs no test-only grant: the Cart's
  `commerce.cart.customer` (`current-cart.read`, `cart-item.add/change/withdraw`, `cart-choice.change`, `cart-price.confirm`,
  `guest-cart.adopt`, `checkout-entry.read`, `order-into-cart.repeat`, `cart-change-commit.read`) and one `purchase-admission` role per admitting
  owner (Assortment, Availability, Pricing, TAX, Promotion: `admit-purchase-candidate.read`). A role opens an operation; the owner rule
  still decides every call on the customer's own Permission (`retail.cart.read`/`retail.cart.prepare`,
  `counterparty.cart.read`/`counterparty.purchase.prepare`), so read stays apart from prepare and revoking one Permission
  refuses only its operations. A release that carries no such owner assigns the customer without that role
  (`UNRELEASED`). A Binding or grant row activated before this change holds none of them until it is activated again. The
  roles are declared in each owner's `*-contracts/src/portal-roles.ts`; the module's own list is `CART_JOURNEY_OWNER_ROLES`.
- **Guest continuity** (#1931): `commerce.customer-context.issue-guest-session` takes an optional
  `presentedGuestSessionRef` and answers `ISSUED`, `VERIFIED` or `REPLACED_NOT_CURRENT`; an unreadable owner record fails
  the operation instead of issuing.
- **Purchase-purpose context** (#1930, #1959): `issue-purchase-purpose-context` and `verify-purchase-purpose-context`
  issue and verify a context for one purpose, one operation (`READ`/`PREPARE`) and one pre-write candidate digest, from
  owner facts read at every use. A reference is not single-use: it is verified again within its five minutes, and the
  consumer's own idempotency makes a repeat harmless. Market eligibility has no production adapter (it needs a declared
  requirement toward the Market Catalog, a new admission): production answers `MARKET_UNVERIFIABLE`, never a positive
  result, so every issue and verify is `UNAVAILABLE` until that is admitted. Nothing calls these Reads yet: Cart reaching
  them needs a Cart-to-Customer-Context admission that is not added here.
- **Checkout authority** (E33 #2111–#2115): the evidence of a `READ` context also states `checkoutAuthority`, read from
  the owner facts at the same use and never sealed: `SUBMIT` for a Guest with verified continuity, or for a Principal
  holding read, prepare and submit (`retail.purchase.submit` / `counterparty.purchase.submit`) on the exact profile or
  Counterparty; `PREPARE` for read and prepare; `READ` for read alone. A revoked grant lowers it at the next
  verification; an owner that cannot answer makes the verification `UNAVAILABLE`, never a lower authority. The request is
  unchanged and a `PREPARE` context states none, so earlier consumers keep their evidence shape. The pure rule is
  `decideCheckoutAuthority` in `@app/commerce-customer-context-contracts/domain/cart-authority`.
- **Candidate binding** (#1959, #1950, #1960): a Purchase Currency, Commerce Quantity or Payment Terms request may name
  a candidate and its context; it is verified again first. A refusal is a typed outcome of Commerce Quantity, a typed
  `read_permission_denied` of the Payment Terms Reads (their published outcome union stays closed for its consumers) and
  a typed `INCONSISTENT_CURRENCY_POLICY` of the Purchase Currency; an owner that cannot answer is unavailable. Commerce Quantity reads its policy from this module's own repository; its Catalog port stays
  unavailable (a second hop to Catalog is a new admission).
- **Inventory-qualified slice** (#1935): `@app/commerce-customer-context-contracts/domain/inventory-qualified-context`
  is the public contract; the producer answers `UNAVAILABLE` because no Customer Configuration owner supplies a verified
  Tenant-config binding. Customer Configuration is never derived from the Buyer or the client.
- **Repeat Order** (#1976): the Cart owner port receives the trusted Storefront and the confirmed `replaceOpenCart`, and
  answers the new `cartRevision`; the Cart the owner closed must be exactly the confirmed one; a `CHANGED` line needs
  Quantity Normalization evidence (exact decimals, same Unit family; the evidence is the Cart owner's statement, since it
  carries no Normalization reference).
