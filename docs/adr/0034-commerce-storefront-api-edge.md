---
status: partially superseded
superseded_by: ADR-0037
---

# ADR-0034: Commerce Storefront API is a stateless channel ingress

Status: Partially superseded by [ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md): its
rule that a dedicated channel-ingress generator is the only way to add a public route. Routes are defined only
in Effect HttpApi as standard REST; the rest of this ADR stays current.

Amended on 9 December 2026 to state what the branch ships, with no change to any behaviour: see
[Amendment, 9 December 2026](#amendment-9-december-2026-as-built-with-the-rest-interface-frozen) and
[Owner capabilities added by the rework](#owner-capabilities-added-by-the-rework). Amendment accepted by the product
owner, 2026-12-09.

Accepted on 2 December 2026 by the user as Product Owner (source: chat instruction in the implementing
session; nothing is posted on GitHub) for [D24 / #1412](https://github.com/TechsioCZ/ontos/issues/1412) and
[roadmap #253, step 24](https://github.com/TechsioCZ/ontos/issues/253#issuecomment-5661414584). The
approval covers the issuer below, a token endpoint in Shell over managed API keys, with its audience and
credential lifecycle. It does not settle the [open domain decisions](#open-domain-decisions).
Refines [ADR-0017](0017-commerce-application-boundaries.md) and supersedes only its Medusa Store
Compatibility Facade. ADR-0017, `COMMERCE_APPLICATIONS.md`, the Commerce `CONTEXT.md` and the ADR index state that
supersession since 25 December 2026 ([follow-up](#follow-up-outside-this-issue)). Mechanics:
[Commerce Storefront API](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md).

## Context

Storefront backends need a native, server-to-server HTTP surface over several owner modules. Two
identities are involved in one request: the storefront application and, for protected operations,
the customer. OntOS already issues short-lived signed assertions, delegates them between
deployments, and admits Commerce Portal subjects. It had no inbound OAuth 2.0 and no approved kind
of deployment or generator for an external channel.

## Decision

- **One headless deployment, no data of its own.** `commerce-storefront-api` is an api-only
  MicroVertical with a module contract and no tables, Actions, Reads, outbox or workflow. It has a
  Core database connection only for the module-state server gate that Module Entrypoints requires;
  no rule is excepted. A dedicated channel-ingress generator is the only way to add a public route
  *(superseded by [ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md): routes are defined only in
  Effect HttpApi and the generator is removed; amendment accepted by the product owner, 2026-12-09)*;
  there is no generic operation or Action proxy.
- **Native contracts only.** The public surface is versioned OntOS REST/JSON. The product owner
  excluded MedusaJS, Medusa Store compatibility routes and a compatibility facade
  ([#1415](https://github.com/TechsioCZ/ontos/issues/1415)), so the facade ADR-0017 permitted is
  superseded: neither this edge nor another OntOS surface offers it. Owner and edge contracts are
  consumed from `packages/*-contracts`; the edge adds no module-to-module dependency.
- **Shell issues the storefront token.** Approved by the user as Product Owner on 2 December 2026, as
  the issuer, its audience and its credential lifecycle (rotation and revocation end the old secret in
  the Core transaction that installs the new one). OAuth 2.0 Client Credentials is a protocol face on the
  existing managed API key and service Principal lifecycle. The access token is an audience-bound
  gateway assertion marked as token-endpoint issued, so no second signing key, credential store or
  revocation list exists. Currentness is re-established on every exchange, never from the token
  alone.
- **Storefront Registry owns the client binding.** Which Principal is which Storefront Application, and for
  which Selling Legal Entities, is a Registry record with revisions and a final revocation; its Actions record
  the authenticated operator Principal, never free text, and fence on the observed revision (product owner
  decision of 2 December 2026, source: chat instruction in the implementing session; it supersedes the
  Shell-configuration interim and rejected option 5 below). Only Shell asserts the trusted Storefront, from the
  record it reads from Registry on every token request and every exchange; it keeps no copy. Amended 11 December
  2026 (owner ruling, read-only storefront search only): the exchanges of product searches, searches and search
  suggestions share one binding read per verified calling credential and client for at most five seconds, per Shell
  process, and a failed read is never kept, so a revoked binding may keep reaching Commerce Search for up to five
  seconds plus the edge's hold of the search read assertion. Revoking a binding advances the Storefront Registry
  generation in the same transaction (amended 17 December 2026), so Commerce Search admits the next such search
  again, against Registry's own binding read, and refuses it: no search answer outlives the revocation. Amended
  30 December 2026: the read-only requests of one client share one binding read for five seconds too (see "Shared
  answers at the edge"). Every other exchange, every write and staff search keep the per-exchange read. A storefront client
  credential never regains direct use when the binding ends. Core keeps the client's workload bindings, which
  are Core's own table: they are written by the operator command after, and from, the Registry record, and one
  of them is the Core addition this needed: `commerce.storefront-registry.storefront-client`, the workload with
  which a client reads its own binding at Registry. The `core.identity-provider` workload, which Shell needs to
  admit a signed-in customer, stays a Core binding of the client.
- **Two access paths, never merged.** Public operations reach owners as the storefront workload
  acting through the edge. Protected operations reach owners as the customer Principal, under that
  customer's own grants. An application identity never stands in for a customer.
- **A session reference is not proof.** A Commerce-namespace assertion is issued, to any caller,
  only after the Commerce authentication owner verifies possession of the session credential, except the
  [ADR-0035](0035-delegation-for-signed-in-shop-customers.md) delegation relays, which ask the authentication owner by
  reference. A public route ignores a presented customer session; a customer route refuses a missing or failing one;
  the request never continues as a Guest. *Amendment accepted by the product owner, 2026-12-09: both changes are
  explained in [the amendment below](#amendment-9-december-2026-as-built-with-the-rest-interface-frozen). The text
  read: "...to any caller, only after the Commerce authentication owner verifies possession of the session
  credential. A presented session that fails is refused; the request never continues as a Guest."*
- **Missing owners stay missing.** A route is published when its owner capability is real. The edge
  does not compute, cache or substitute owner facts, and it holds no authorization cache. *Amended 11 December 2026
  (owner decision): the three storefront search routes share their admission answers for at most five seconds; see
  [the storefront search read](#amendment-11-december-2026-the-storefront-search-read).*

## Amendment, 8 December 2026: a customer with no portal role may accept an invitation

Product owner decision of 8 December 2026 (chat instruction to the implementing session, lane srest-09 of
[ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md)): a signed-in Commerce Portal customer who holds
no portal role in the selling company yet may accept a Counterparty access invitation. Before it, Shell issued a
customer assertion for the token's company only to a person who may select that company, so such a person was
refused (`403`) before Customer Context was asked.

- **One owner operation.** The edge may ask Shell for a customer context restricted to
  `commerce.customer-context.accept-counterparty-access-invitation`. Shell accepts that request only through a
  storefront channel client, for the `commerce-customer-context` audience, for a Commerce Portal session of a user
  subject. Everything else naming an operation is refused as invalid.
- **What is not asked.** For that request alone, Shell checks only that the company is an active one of the Tenant,
  not that the person may select it. The session, the binding, the storefront client and the trusted Storefront are
  verified exactly as before. Impersonation is never restricted this way.
- **Signed and narrow.** The version 2 assertion carries `operation`. It requires a session principal with a company
  and a trusted Storefront, no route scope and no storefront token use, and no other issuance path can set it.
- **Refused everywhere else.** Every receiving verifier refuses an assertion with `operation`, before it is trusted
  or redeemed, unless the route names that operation. Only Customer Context's acceptance route does. Shell never
  takes it as a delegation subject ([ADR-0035](0035-delegation-for-signed-in-shop-customers.md)).
- **The owner still decides.** The invitation secret and the match of the customer's verified email with the
  invited address decide the acceptance. Only after it is the customer admitted as the invitee and claims the
  invitation, which gives the company access as it does for an enrolling invitee.

Residual risk: a person with no role in the company can now make Customer Context redeem a secret for them. The
redemption is throttled per customer and invitation, an invitation id Customer Context does not know answers the
neutral `404` and never `429`, and every invitation the secret does not open is one neutral `404`. *Amendment accepted
by the product owner, 2026-12-09: this replaces "throttled per customer (five wrong secrets end in `429`)"; the
[amendment below](#amendment-9-december-2026-as-built-with-the-rest-interface-frozen) gives the code.*
**Security sign-off:** signed off by the Product Owner on 8 December 2026 (chat approval
in the implementing session: "ok, I approve"). This is a Product Owner sign-off, not an independent security audit;
the lane's change was reviewed by agents.

## Amendment, 9 December 2026: as built, with the REST interface frozen

Amendment accepted by the product owner, 2026-12-09 (the product owner's answer in the planning session of the
Storefront REST audit remediation; nothing is posted on GitHub). It states what the branch ships and takes no further
decision.

**Why the ADR moves.** The Storefront REST interface is frozen: no path, method, field, status, header or problem
code changes. Where this ADR and the code disagree, the code is the interface and the ADR changes. Nothing below
changes behaviour.

1. **A public route ignores a presented customer session; a customer route refuses a missing or failing one.** This
   replaces "A presented session that fails is refused; the request never continues as a Guest" in the Decision and
   "A public route refuses a presented customer session" in open decision 1.
   - Code: a public read gets an empty customer context and the session is "neither verified nor refused"
     (`app/verticals/commerce-storefront-api/api/ingress/channel-gateway.ts:707`); a customer route refuses a missing
     session (`:596`, `CUSTOMER_SESSION_REQUIRED`, or `ACTION_AUTHENTICATION_REQUIRED` for a change) and a session
     that fails verification (`CustomerSessionRefused`, `:583-600`), and never continues as a Guest.
   - The behaviour was already on `main`: `origin/main` carries the same comment and branch at
     `channel-gateway.ts:659`. The branch edited this ADR twice and left the sentence untouched.
   - The mechanics and consumer documents already say it
     (`app/docs/architecture/COMMERCE_STOREFRONT_API.md:314,800`, `COMMERCE_STOREFRONT_API_CONSUMER.md:30`), and a
     composed test proves that a forged session on the public context route answers as no session does
     (`app/apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts:87-92`). No customer data is
     answered by a public route.
2. **The delegation relays are the exception to "to any caller, only after the authentication owner verifies
   possession of the session credential".** The direct route still requires the credential and fails unless the
   owner states that possession was verified (`app/apps/shell-super-app/api/auth/external-identity/commerce-admission-observation.ts:163-191,266`).
   A relay over a reviewed [ADR-0035](0035-delegation-for-signed-in-shop-customers.md) pair asks the authentication
   owner whether the session is live by reference (`sessionRef`), with no credential
   (`app/apps/shell-super-app/api/auth/gateway-delegation-external-session.ts:336-346`). The branch added three such
   pairs, each by its own ADR-0035 amendment with the product owner's sign-off; the ADR-0034 sentence was not
   amended with them. The ADR-0035 text is the authority for the relays.
3. **The generator rule is superseded.** "A dedicated channel-ingress generator is the only way to add a public
   route" (Decision, first bullet) no longer holds; [ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md)
   decision 1 removed the generator. The status line at the top of this ADR already says so; the bullet now carries
   the marker too.
4. **The acceptance throttle, as built.** The 8 December amendment says the redemption "is throttled per customer
   (five wrong secrets end in `429`)". As built:
   - The attempt count is kept per Tenant, Legal Entity, invitation and claimant
     (`counterparty_invitation_claim_attempts`, unique key `ccc_invitation_claim_attempts_claimant_uk`,
     `app/verticals/commerce-customer-context/drizzle/20260909134514_add-profile-observation-owner-outcome-and-invitation-proof-evidence/migration.sql`),
     so the budget is per customer and invitation, not per customer alone.
   - The redeem routine `redeem_invitation_claim_secret` (same migration) returns before it records any attempt when
     the invitation is not found in the company, so an unknown invitation id answers the neutral `404` and never
     `429`. The mechanics document calls this an accepted leftover
     (`app/docs/architecture/COMMERCE_STOREFRONT_API.md`, "Counterparty invitations").
   - The acceptance route reaches this routine through the redemption of
     `app/verticals/commerce-customer-context/src/invitation-acceptance/accept-invitation.ts:167-183`.
   - Verified (`drizzle/20260909134514_…/migration.sql:474`): the fifth wrong secret for one existing invitation still
     answers the neutral `404`; the sixth within 15 minutes answers `429`. The 8 December text said "five wrong secrets
     end in `429`"; read it as five failed attempts, then the block. The budget is per (Tenant, company, invitation,
     claimant), so a customer can try five secrets on every invitation it can name (T3-15).

## Amendment, 11 December 2026: the storefront search read

Accepted by the product owner on 11 December 2026 (storefront fast path, design `storefront-fast-path`, ruling D-4/P-6
relaxed for read-only storefront search). It covers `search.list`, `search.full` and `search.suggestions` only; every
other route, every write and staff search keep the decisions above unchanged.

- **One short-lived read assertion per client and company.** For those routes the edge asks Shell for a
  *storefront search read*: a version 3 delegated assertion for Commerce Search, signed with
  `readUse: storefront_search_read`, naming the Storefront Client, its Tenant, Selling Legal Entity and trusted
  Storefront, and living at most five seconds (`STOREFRONT_SEARCH_READ_TTL_SECONDS`). Shell mints it only for the
  edge's own module credential, for an exchange the edge marks as a search read, and only for the Commerce Search
  audience. The edge keeps it per Tenant, client, Selling Legal Entity, Storefront and release, and stops presenting
  it two seconds before it expires, so Shell mints at most one per client and company every few seconds per edge
  process instead of one per request.
- **Read-only and route-bound.** Commerce Search accepts the assertion again within its life without redeeming it,
  never after `exp` (no clock skew). Core refuses it for every Action and for every read that is not one the
  storefront edge makes for a Storefront Client (`accessActor` callers `commerce-storefront-api`, subject workload
  `commerce.storefront-client`). Each module still authenticates as itself on every hop; an assertion Commerce
  Search delegates onward from it keeps its interval and is single-use.
- **Admission reuse.** Commerce Search admits the assertion once per process (scope, module state, access gate,
  owner rule at admission) and reuses that admission for later requests carrying the same assertion until it
  expires. The module's own transactions still fence on the admitted release.
- **Shared answers at the edge.** For the same routes the edge shares the Tenant's module state check and the
  Current application for at most five seconds (and never past its own applicability boundary), never a refusal or a
  failure. Suspending or retiring a Storefront application still stops searching at the next request, because
  Commerce Search admits every search against Storefront Registry itself (its Guest admission, and the Registry
  generation it holds that admission under); only the origin list the edge checks may lag. The edge reads no Registry
  generation of its own: `storefront_registry.registry_generation()` answers for the session Tenant, so reading it
  would cost the edge a scoped transaction per request that Search's fence statement already pays.
  *Extended on 30 December 2026:* every read route shares the Current application the same way, and the read-only
  requests of one client name themselves to Shell as one for five seconds, so they share one binding read. Asking both
  again cost each read two credential exchanges and two Registry reads (about 100 SQL statements). A change, and a
  signed-in customer's search, still ask both every time. What Shell admitted is shared for one client, one of its
  credentials and one selling company: a token of another company, or of another credential, is admitted by Shell itself.
- **Revocation lag.** A revoked credential or client binding may keep serving storefront searches for up to five
  seconds. The same credential, a suspended or retired Storefront, or a changed origin list, may keep serving other
  reads for up to five seconds. Nothing else lags.
- **Guest admission and release in Commerce Search.** Commerce Search keeps each slice's Guest admission per process
  while the Storefront Registry, Market Catalog and Customer Context generations it was made under are unchanged,
  before the owner's applicability boundary and for at most 60 seconds, and releases a page with one fence statement
  over the owners' published SQL read functions instead of the coverage hop (search `OVERVIEW.md`, "Release
  protocol"). An owner write that moves a generation is seen by the next request: there is no lag.
- **No read evidence rows.** The three reads declare evidence `none`: Commerce Search writes no `data_access_events`
  row for them, neither its own nor one per owner call. The edge's request record stays their record.

## Amendment, 20 December 2026: one approved addition to the frozen interface

Accepted by the product owner on 20 December 2026 for #1599. The REST interface stays frozen as the
[9 December amendment](#amendment-9-december-2026-as-built-with-the-rest-interface-frozen) states, with one approved
additive route: `POST /storefront/v1/search-previews` (`search.preview`), the Guest preview question of
[ADR-0037's amendment of 20 December 2026](0037-storefront-api-is-rest-defined-by-effect-httpapi.md#amendment-20-december-2026-the-guest-preview-question).
It is a public read, so a presented customer session is ignored (item 1 of the 9 December amendment). No existing
path, method, field, status, header or problem code changes.

Widened the same day by decision OD2 of the #1599 delivery
([ADR-0037: signed-in preview audiences](0037-storefront-api-is-rest-defined-by-effect-httpapi.md#amendment-20-december-2026-signed-in-preview-audiences-od2)):
with the optional `retail` or `b2b` selection the preview is a signed-in Full Search question, so its
`Ontos-Customer-Session` is verified exactly as there; without either it stays the Guest question above.

## Amendment, 30 December 2026: a module's repeatable read

**Why.** One Buyer Cart journey asked Shell for 1,799 delegated assertions, for 820 different combinations of
requester, calling module, receiving module and scope. A module that already held an assertion asked for another one
for its next read of the same request, and each cost an HTTP exchange, 18 SQL statements and a redemption. The product
owner asked on that day to remove the repeated proof and simplify the database work; the times below are the
implementation's choice.

**Decision.** A calling module that only reads another module for the requester it is serving marks the exchange
`repeatableRead`. Shell decides it exactly as before and signs `repeatableReadUntil`, at most ten seconds ahead
(`REPEATABLE_READ_SECONDS`) and never past the requester's own assertion.

- The calling module presents the same assertion for at most five seconds, only for the same source assertion, calling
  module, receiving module, scope and release. Another request or requester never shares it.
- The receiver accepts it again until `repeatableReadUntil` without redeeming it. Afterwards it is an ordinary
  assertion, redeemed once.
- Every read still decides its own permission, module state and owner rule at the receiver. Core refuses the assertion
  for every Action. Only an `Assertion` subject may ask for one.

**What it gives up.** A calling module's revoked credential, or a requester whose session ended, can go on reading inside
the request already under way for up to five more seconds. An intercepted assertion can repeat reads, never a write, for
up to ten seconds instead of being used once.

## Owner capabilities added by the rework

Amendment accepted by the product owner, 2026-12-09. The Storefront REST rework (branch `feat/storefront-rest-api`,
ADR-0037) built or changed the owner capabilities and edge behaviours below. No ADR named them. This section records
them, one row each, with the date and the source that carries the decision, so that the ADRs and the code agree. It
changes no owner behaviour. If the owner wants a row removed, that is the owner's decision and a change of the owner's
code, not of this record. A row's decision source is the one the code or the evidence names; where it names none, the
row says so.

Paths are relative to the repository root. `app/docs/evidence/1412/` is the evidence folder of D24 / #1412.

| # | What was added or changed | Date and decision source | Code and migration |
| --- | --- | --- | --- |
| 1 | **Invitation lifetime of at most 7 days.** Customer Context's Create Counterparty access invitation Action, and the routine behind it, refuse an expiry in the past or more than 7 days ahead as invalid input. It binds every caller of the Action, not only the storefront. `expiresAt` stays a required field. | Product owner, 2026-12-08 (stated in the code comment and the migration header). Evidence: `app/docs/evidence/1412/run-output/2026-12-08-invitation-lifetime.md`. Glossary: `docs/contexts/commerce/CONTEXT.md:591`. | `app/verticals/commerce-customer-context/src/actions/invitation-action-support.ts:11,20`; migration `20261208125031_counterparty-invitation-lifetime` (recreates `create_access_invitation`, interval `7 days`). |
| 2 | **Bulk backfill of Privacy's consent portal role.** Action `commerce.customer-context.assign-consent-portal-roles` (access key `commerce.customer-context.consent-portal-roles.assign`; `kind: admin`, `risk: critical`, idempotency required) assigns `privacy.core.consent-subject` to the Active Retail bindings of one Tenant and Legal Entity, in pages of 1 to 100, and refuses with `CONSENT_ROLE_UNRELEASED` until Privacy's release declares the role. Operator-gated; the runbook names the rollout. **Pricing has no such backfill**: the runbook says a binding activated before the Pricing role "gets no signed-in price until the binding is activated again; no operator backfill exists" (`docs/runbooks/commerce-storefront-client-credentials.md:604`). No source records why Pricing has none. | Commit `e4283afef0` of 2026-12-08; its message cites no product-owner decision. Rollout: `docs/runbooks/commerce-storefront-client-credentials.md` ("Own Consent: Privacy to Customer Context") and `app/docs/architecture/COMMERCE_STOREFRONT_API.md#own-marketing-consent`. | `app/verticals/commerce-customer-context/src/actions/assign-consent-portal-roles.action.ts:28`; migration `20261208122454_privacy-consent-role-backfill` (`list_active_retail_portal_bindings`); `topology/authorization-catalog.json`. |
| 3 | **Invitation delivery-state read.** Customer Context's `counterparty-access-invitation-read` answers a required `delivery`: what the owner recorded about the message of the invitation's newest proof. The storefront route is `GET …/counterparties/{counterpartyId}/invitations/{invitationId}`. This changes the answer of an existing owner Read for every consumer. | Product owner, 2026-12-09 ("do whatever you need to unblock it", lane srest-12), recorded at `app/docs/evidence/1412/acceptance.md:84`. Evidence: `app/docs/evidence/1412/run-output/2026-12-09-delivery-state.md`. | `app/verticals/commerce-customer-context/shared/apis/counterparty-access-invitation-read.ts:20`; migration `20261209084334_counterparty-invitation-delivery-state` (`read_invitation_delivery_state`). |
| 4 | **Deployment wiring of `ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES`.** The Privacy owner's policy array is passed to the three services that run Privacy code: `privacy`, `privacy-worker` and `outbox-worker-host`. Unset, empty and an unresolved `${…}` reference mean no policy; any other value that does not decode as the array fails the two operations that read it (`operation_context_unavailable`). Before this commit unset and empty already meant no policy and every other non-decoding value, whitespace-only and an unresolved `${…}` reference included, failed the same two operations; the commit makes whitespace-only and an unresolved `${…}` mean no policy, and its message ("instead of falling back to no policy") describes no earlier behaviour (T4-4). | Commit `7e1d09d2a8` of 2026-12-09; its message names no product-owner decision. | `app/zerops.yaml:797,1616,1912`; `app/scripts/ops/owner-runtime-configuration.mts:300-307`; `app/verticals/privacy/src/services/pre-verification-binding.service.ts:53-61`. |
| 5 | **Invitation e-mail copy v1, Czech and English, state `APPROVED`.** Seed copy that a Tenant administrator still has to prepare and activate; the approval is about the wording only. The shared seed-copy approval type was widened for it. | Product owner (also the invitation owner), 2026-12-09, as quoted in the code comment. | `app/verticals/communications/src/domain/catalog/invitation-copy-draft.ts:23` (`INVITATION_COPY_APPROVAL`); `app/verticals/communications/shared/template-revision.ts:210` (`SeedCopyApprovalSchema`). |
| 6 | **A Read handler's refusal of its input answers Core's invalid-input answer (400), not a generic execution failure (500), for every Read of every module.** It exposes no owner reason. | Commit `af0e085c24` of 2026-12-08, found by a composed test; no product-owner decision recorded. | `app/packages/core-runtime/src/reads/run-form.ts:81`. |
| 7 | **`committedInvocationOfKey`, a Core commit lookup by Idempotency-Key**, used only by invitation acceptance, to answer a repeat as the first acceptance. | Commit `b3be1197b3` of 2026-12-08 (acceptance and its repeats, [ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md) decision 4 deviation). | `app/packages/core-runtime/src/actions/commit-lookup.ts:59,168`; `app/verticals/commerce-customer-context/api/accept-counterparty-access-invitation-server.ts:141`. |
| 8 | **`settlePreferenceChange`**: an omitted instant of a payment-term preference change becomes the owner's commit instant, and setting the term that already is the open-ended preference keeps that preference. | Commit `8003e8b54b` of 2026-12-08 (a repeat must state the same content); the second rule has no recorded decision. | `app/verticals/commerce-customer-context/shared/domain/payment-terms.ts:114`. |
| 9 | **Design of the customer's own Consent.** The ADR names only list, give and withdraw. As built: only an offered scope that is not given can be given, citing the current Marketing Consent Notice; an own scope of another Purpose, or of more than a channel, is listed without a channel, only to withdraw; a scope whose decisions contradict each other is `UNRESOLVED`; a refused scope is shown as never decided; the Consent id is a digest of the scope reference with no deployment secret (the evidence says it "can be recomputed by someone who knows a scope name"); the revision is the number of retained decisions and is checked again under an advisory lock before an append. | Product owner's order of 2026-12-08 to build own Consent (open decision 2); the design details are recorded in the Privacy glossary and evidence only. | `docs/contexts/privacy/CONTEXT.md:205-210,288-315`; `app/verticals/privacy/src/services/own-consent.service.ts:356`; `app/verticals/privacy/src/persistence/privacy-operation-postgres-repository.ts:1199`; `app/docs/evidence/1412/run-output/2026-12-08-own-consents.md:136-138`. |
| 10 | **In-memory concurrency and rate limits of the edge.** A token bucket (default 300 requests per 5 seconds, `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT`) and an in-flight counter (default 32, `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT`), each kept per Tenant and Storefront Application, in the memory of one instance. They are not an authorization cache. | The mechanics document records that the product owner chose to limit requests in flight in the edge, per instance, rather than in deployment ingress (#1412); it records no decision for the rate bucket. | `app/verticals/commerce-storefront-api/api/ingress/channel-concurrency.ts:8,20,54`; `app/docs/architecture/COMMERCE_STOREFRONT_API.md`, "Requests in flight per client". |
| 11 | **Edge-only constants.** Product listing answers `listing: 'NOT_EXHAUSTIVE'` and `visibilityContext: 'PUBLIC'`; the request header `Ontos-Channel` selects the Channel; the boundary adds `Cache-Control: no-store` and `X-Correlation-Id` to its answers; a `401` carries `WWW-Authenticate`. | No ADR clause names these constants. For the listing fields, the "Settled by the product owner" section below requires that the list publishes no number of omitted Products ([#1422](https://github.com/TechsioCZ/ontos/issues/1422)). | `app/packages/commerce-storefront-api-contracts/src/products.ts:95`; `…/src/request-headers.ts:9`; `app/verticals/commerce-storefront-api/api/ingress/channel-gateway.ts:553,654-655`. |
| 12 | **A second OpenAPI document of the whole edge.** Besides the committed document that ADR-0037 decision 1 names (served at `/storefront/v1/openapi.json`), the platform serves its own generated document at the configured path `/openapi.json` under the mount prefix `/commerce-storefront-api-api`, listing the readiness route and every `/storefront/v1` route. Verified in the readiness harness: `GET /openapi.json` on this mount answers 200 without any token (also with an invalid one); it lists the 48 operations of the committed document plus readiness, with title `Api` and no security scheme; it is a plain router add outside HttpApi, so no edge authentication runs. Whether the deployment's ingress exposes the path publicly is not decidable from the repository (T4-8). | No ADR; pre-existing on `main`. | `app/verticals/commerce-storefront-api/modern.config.ts:20`; `app/topology/reference-topology.json:7376`; `app/verticals/commerce-storefront-api/tests/unit/storefront-openapi.test.ts:159`. |
| 13 | **`GET /storefront/v1/contents` and `GET /storefront/v1/content-changes`** are published, with the three Content read routes. ADR-0037 decision 7 says "Every route a storefront needs whose owner capability exists on `main` is defined, including published Content, …"; it names neither the list nor the change feed, and the general clause covers both, because the Content handoff makes the feed part of the consumer's recovery (`CONTENT_HANDOFF.md:52-54`) (T4-9). | Routes of D23 Content; no further decision recorded. | The route table names the owner calls `contentChanges` and `publishedContentSet`: `app/verticals/commerce-storefront-api/api/ingress/channel-routes.ts:209-210`. |

## Settled by the product owner

- **Anonymous visibility.** Anonymous visitors see Products: a public B2C Product read needs no
  customer account or session.

[#1422](https://github.com/TechsioCZ/ontos/issues/1422) also requires that the list publishes no
number of omitted Products. How a request is served without an account (Assortment issues its own
Guest browse context from owner-verified facts, the edge creates and forwards no Guest evidence) is
the implementation of that decision, not a further one by the product owner.

## Open domain decisions

The routes that depend on these stay unmounted, or keep the stated limitation, until the owner
decides.

1. **Customer-specific visibility.** A public route ignores a presented customer session; whether and
   how a signed-in customer browses is not decided. *Amendment accepted by the product owner, 2026-12-09: the text
   read "refuses"; the code on `main` already ignores it, and the REST interface is frozen, so the ADR moves (see the
   [amendment below](#amendment-9-december-2026-as-built-with-the-rest-interface-frozen)).*
2. **Customer consent across modules (implemented, decided 8 December 2026).** On 3 December 2026 the Product
   Owner put the customer's own Consent out of D24's scope. On 8 December 2026 the Product Owner ordered it
   built. The routes `GET /storefront/v1/retail-profiles/{profileId}/consents` and
   `PUT /storefront/v1/retail-profiles/{profileId}/consents/{consentId}` are published, and Privacy owns both
   ([#332](https://github.com/TechsioCZ/ontos/issues/332), `retail.consent.manage`). The list is Privacy's
   own-Consent Read. A give or withdrawal is Privacy's Consent Self-Service Action, in its own-profile form, against
   the revision in `If-Match`. The edge forwards, projects only allowlisted fields and implements no Consent rule.
   Privacy asks Customer Context about the customer's binding through the Shell pair of the
   [ADR-0035 amendment](0035-delegation-for-signed-in-shop-customers.md#amendment-8-december-2026-privacy-to-customer-context).
   Mechanics: [Commerce Storefront API](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md).
3. **Anonymous list page filling (implemented, settled by default).** The implementer's design, changed on
   2 December 2026 by decision AD-5 (a default of the remediation, not asked of the Product Owner): a page lists
   up to `limit` visible Products and is complete, or the whole request is a declared retryable 503
   `PRODUCT_DATA_UNAVAILABLE` when one request's candidate scan ends first. No short page carries a cursor and
   no bound of omitted candidates is disclosed. Whether a request completes, and its response time, still vary
   with the hidden candidates. To confirm: whether a different mechanism is wanted, such as an owner's
   visibility-filtered page
   ([mechanics](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)).
4. **Counterparties a customer may act for (implemented, pending confirmation).** The implementer's
   design: any Current grant lists the Counterparty with the customer's own permissions, because an
   access administrator holds no `counterparty.profile.read`; the profile state needs that
   permission; and one profile under reconciliation withholds the whole list, as for Retail
   ([mechanics](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#counterparty-routes)).

## Consequences

- The edge scales and rolls back without data migration, and cannot become a second system of record.
  It does need a Core database credential and fails closed when module state cannot be read.
- Each owner must admit the edge explicitly on every public-path operation it serves, so that
  surface is reviewable in owner descriptors.
- Residual risk: a customer assertion names no channel actor. Owners cannot tell that a protected
  call came through the edge or limit it to the edge's routes.
- A Principal bound as storefront client can no longer call owner Actions directly with its key,
  including enrollment Actions the edge does not yet publish.
- Public traffic depends on Shell for token issuance and per-call delegation. Shell availability
  and latency bound the edge.
- Tokens and module credential bindings are release-bound. A release that does not update them stops
  public traffic, which is fail-closed but operationally visible.
- Changing a client binding is a Registry Action, not a deployment change, and Shell asks Registry once per token
  request and per exchange, so Registry's availability also bounds the edge. A client registered before the
  lookup workload existed needs `pnpm storefront:client register` repeated once. Revoking a credential, ending a
  binding or suspending an application is immediate, except that storefront searches may continue for up to five
  seconds after a revoked credential or binding ([amendment of 11 December 2026](#amendment-11-december-2026-the-storefront-search-read)).

## Considered options

1. **Host the routes in Shell.** Rejected: Shell stays business-neutral.
2. **A full business module with its own governed Reads and tables.** Rejected: it duplicates owner
   authorization and evidence and invites copied facts.
3. **A separate authorization server or token format.** Rejected: it adds a second credential and
   revocation authority for the same identities.
4. **Opaque tokens with introspection.** Rejected: downstream delegation already rechecks the
   credential, so introspection would add a call without adding authority.
5. **Store the client binding in Storefront Registry.** Rejected for Launch (Shell would need a
   business-module dependency to issue a token), then taken by the product owner on 2 December 2026: the
   dependency is one Read, relayed to the approved Registry release as the client Principal, and it leaves no
   second registry of identities.

## Follow-up outside this issue

[#1415](https://github.com/TechsioCZ/ontos/issues/1415) says ADR-0017, `COMMERCE_APPLICATIONS.md` and the
Commerce `CONTEXT.md` are not rewritten in this issue. They stay as on `main`: ADR-0017 still permits a
temporary Medusa Store Compatibility Facade, the application guide still describes it and the Commerce
glossary still has its entry. This ADR is the decision record that supersedes that part. The owner scope that
rewrites those files states the supersession there, sets ADR-0017's status to "Partially superseded by
ADR-0034" and updates the ADR index entry; D24 does not.

**Done, 25 December 2026 ([#2356](https://github.com/TechsioCZ/ontos/issues/2356)).** The paragraph above describes the
files as #1415 left them. ADR-0017, its index entry, `COMMERCE_APPLICATIONS.md` and the Commerce `CONTEXT.md` now state
that the permission for the facade is superseded and link here. Nothing else in ADR-0017 changed.
