---
status: accepted
---

# ADR-0035: Shell may delegate a signed-in shop customer once, over reviewed owner pairs

> **Amendment, 19 December 2026.** The Product Owner chose to retain the narrow Pricing → Promotion pair
> ([#1906](https://github.com/TechsioCZ/ontos/issues/1906), Q1 A) and to keep customer delegation single-hop
> (Q2 A). See the [security disposition](#amendment-19-december-2026-pricing-to-promotion) and
> [ADR-0041](0041-storefront-principle-of-one-endpoint.md#customer-bound-purchase-composition).
> Production opt-in still requires security sign-off; this is not a release authorization.

> **Status, 3 December 2026.** `accepted`: approved by the user as Product Owner on 3 December 2026 (chat instruction in the implementing session: "ADR-0035 ok, approve"). No separate person has security-reviewed the Pricing relay; the residual risks listed below stay open and are accepted by that approval.

Proposed for [D24 / #1412](https://github.com/TechsioCZ/ontos/issues/1412), and reduced on 2 December
2026, at the user's instruction ("move out", an answer to the extras question; no Product Owner approval is
on record), to the one use a published route has: the signed-in customer's own display price
([ADR-0036](0036-display-price-before-a-cart.md)). The pairs built for the customer's own Consent and for the
Retail payment-term preference left with the routes that needed them; that code is kept on the local branch
`d24/customer-delegation`. On 8 December 2026 the Retail payment-term preference and the customer's own Consent came
back by Product Owner orders, each with one pair, and an invitation's contact check added a third; each pair has its
own amendment below, and the Product Owner signed off all three on 8 December 2026. The rule was checked on 2 December 2026 against its code
(`gateway-delegation-external-session.ts`) by an agent, and by an independent agent review of the whole
branch; it matches: the pairs are fixed in code and checked against the installed catalog, only a single-hop
customer assertion is relayed, the opt-in is per Tenant and destination, and every missing fact is refused.
**No person has reviewed it. A Product Owner security review of the Pricing relay is required before it is
released**, and the residual risks below are open until then; the relay stays off until that review is
recorded with a name, a date and a source. Refines [ADR-0034](0034-commerce-storefront-api-edge.md) and
[ADR-0014](0014-authenticated-principal-session.md); it replaces neither. Mechanics:
[Commerce Storefront API](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#delegating-a-signed-in-customer).

## Context

An owner that serves a customer's request by calling a second owner relays the customer through Shell
delegation. Shell delegated only for authentication it owns (staff session, support impersonation, API
key) and for a storefront access token. A shop customer's session belongs to the Commerce
authentication owner, so every such hop was refused, and an operation that needs one could not exist.
The customer's session credential is presented only on the first hop.

## Decision

**Shell may also delegate once for a signed-in shop customer, only over a reviewed owner pair, after
it rechecks the Current session with the authentication owner, and the customer's binding and company and the
storefront's client with Core and Shell's own configuration.**

- **Dormant.** Nothing is relayed until the operator adds a `delegation-revalidate` grant for one
  Tenant and one destination. Pricing's relay needs a grant that also names it as the source
  ([ADR-0036](0036-display-price-before-a-cart.md)); since the amendment of 8 December 2026 every pair's
  grant must name its source.
- **Fixed pairs in code (subject to the security disposition of each pair):** for a display price ([ADR-0036](0036-display-price-before-a-cart.md)),
  `pricing` to `commerce-customer-context`, `catalog`, `commerce-market-catalog` and (when installed)
  `promotion` (19 December 2026 amendment); since the amendments of
  8 December 2026, `commerce-customer-context` to `payment-term-catalog` (a Retail payment term preference) and to
  `party-registry` (an invitation's contact), and `privacy` to `commerce-customer-context` (the customer's own
  Consent). Configuration cannot add a pair.
- **Single hop.** Only the customer's own `Assertion` is relayed, with its company and trusted
  Storefront. A delegated assertion, a tenant-only scope, asynchronous work (`Originator`) and
  registered workload evidence are refused.
- **Unchanged identity.** The delegated context names the same Tenant, Principal, authentication
  binding, session, company and storefront, within the source assertion's own validity window.
- **The session is asked about by reference.** Shell reads the provider subject from the Current Core
  binding and asks the authentication owner whether that session of that subject is live.
- **A dedicated revalidation Principal.** The question is signed as a service Principal named by the
  grant, which may hold no other external identity grant, never be a storefront client and never be a
  module credential. Shell does not act as the storefront workload.
- **The namespace is registered for that one resolution.** The delegation endpoint keeps its staff-only
  registry; an external namespace exists only for the subject just revalidated.
- **Fail closed.** A missing or withdrawn fact is refused; an authority that cannot be read is
  unavailable (503).
- **Never an operation-restricted assertion** (8 December 2026). A customer assertion restricted to one owner
  operation ([ADR-0034 amendment](0034-commerce-storefront-api-edge.md#amendment-8-december-2026-a-customer-with-no-portal-role-may-accept-an-invitation))
  is never a delegation subject, so it is not relayed to any owner.

## Consequences and residual risk

- A customer's authority can now travel between modules without the session credential.
- Shell signs an assertion for the revalidation Principal without that Principal presenting its key.
  Shell already signs every assertion; what is new is a code path that does so for a request
  authenticated as another party. The path is reachable only from delegation, asks one question and
  sends the assertion only to the authentication owner.
- Delegation is addressed to a module, not an operation. The calling module can ask every operation of
  the destination that admits it, and an operation admitting `identity` asks none of the customer's own
  Permission. The reviewed list is pinned by a test in each destination module that admits Pricing. Customer Context has
  one `identity` entry that has not been accepted for a customer subject, so **no grant may be
  configured until Customer Context settles it**.
- A delegated assertion is not revoked by a later sign-out. It is single use, addressed to one owner
  and ends with the source assertion's window (at most 300 seconds); receivers trust Shell and do not
  ask the session owner again.
- Shell does not redeem the source assertion: within its window the calling module can relay it again,
  to either destination, and every relay rechecks the session. The binding revision seen on the first
  hop is not carried.
- Shell cannot prove that the revalidation Principal holds no Permission elsewhere. The operator must
  give it none.
- The storefront secret presented on the first hop is not rechecked. Its client binding, workload,
  company, edge module, active Principal key binding and `gateway-context` grant are.
- Customer Context is both the session authority and a destination, so its outage stops these
  operations.
- Storefront Registry is not asked on this hop. Suspending an application or withdrawing a Channel stops the
  edge, but does not by itself stop a relay within an already issued assertion's window.
- Each relay costs one authentication owner call.

- **Pricing's four pairs** are bounded by the receiving operations in Customer Context, Catalog, Market Catalog
  and Promotion; [ADR-0036](0036-display-price-before-a-cart.md#consequences-and-residual-risk) and the
  Promotion amendment below state their surfaces and release conditions.

## Considered options

1. **Shell acts as the storefront workload to ask the session owner.** Rejected: it would let a
   module's request make Shell sign as a customer-facing workload with its other grants.
2. **Carry a session proof in the assertion.** Rejected: it changes the assertion format and still
   needs a revocation check.
3. **Re-present the customer's cookie on the second hop.** Rejected: it hands the session credential to
   modules.
4. **Register the external namespace in the delegation registry.** Rejected: asynchronous work could
   then act for a customer with no live session.

## Amendment, 8 December 2026: the payment term preference pair

Approved by the user as Product Owner on 8 December 2026 (chat instruction to the Storefront REST rework, lane
srest-07: restore the Shell customer-delegation pair Customer Context → Payment Term Catalog removed on 2 December).
**Security sign-off:** signed off by the Product Owner on 8 December 2026 (chat approval in the implementing session:
"ok, I approve"). This is a Product Owner sign-off, not an independent security audit; the lane's change was reviewed
by agents. The operator's opt-in grant below stays the production switch.

- **Pair:** `commerce-customer-context` to `payment-term-catalog` is restored to the reviewed list in code, for the
  published route `PUT /storefront/v1/retail-profiles/{profileId}/payment-term-preference`. When a signed-in Retail
  customer sets a preference, Customer Context's `change-retail-payment-term-preference` asks the catalog, as that
  customer, for the Current definition of the term, which the profile must already hold.
- **What it allows:** Payment Term Catalog accepts the Commerce portal namespace for its own audience only, and its
  only operation that admits caller `commerce-customer-context` is the Current read
  `payment.term-catalog.api.current-payment-terms` (subject `identity`: the Tenant's term definitions, nothing of a
  customer). No catalog Action is reachable; a unit test of the catalog fails if that list grows.
- **Opt-in:** the operator's `delegation-revalidate` grant for Tenant and destination `payment-term-catalog`, naming
  `sourceAudience: "commerce-customer-context"`, as every pair's opt-in names its source (see the next amendment).
  Every other rule above applies unchanged.
- **Why:** the preference is a customer's own choice among terms it holds, which the owner validates against the
  catalog; without the relay the route could only refuse. The Consent pairs (Privacy) stayed removed by this
  amendment; Privacy to Customer Context came back by [its own amendment](#amendment-8-december-2026-privacy-to-customer-context).

## Amendment, 8 December 2026: Customer Context to Party Registry, for an invitation's contact

Approved by the Product Owner on 8 December 2026, as relayed to the implementing lane (srest-08 of the
[ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md) rework). **Security sign-off:** signed off by
the Product Owner on 8 December 2026 (chat approval in the implementing session: "ok, I approve"). This is a Product
Owner sign-off, not an independent security audit; the lane's change was reviewed by agents. The operator's opt-in
grant below stays the production switch.

- **The pair.** `commerce-customer-context` to `party-registry` is added to the reviewed pairs in code
  (`CUSTOMER_DELEGATION_PAIRS` in `gateway-delegation-external-session.ts`). Every other pair is unchanged, and a
  Shell unit test proves that this one opens no other source or destination.
- **Why.** The storefront routes that invite a person to a Counterparty and send the invitation again
  (`POST …/counterparties/{counterpartyId}/invitations` and `…/invitations/{invitationId}/deliveries`) run Customer
  Context's create and resend invitation Actions as the signed-in Counterparty Access Administrator. Before it
  writes, Customer Context asks Party Registry, as that customer, whether the named e-mail Contact Point revision
  belongs to the Counterparty's company. Asking as the customer leaves the answer to Party Registry and gives Customer
  Context no Party Registry permission of its own.
- **The read it needs.** Only `party.registry.api.contact-point-counterparty-link`. It answers `TIED` or `NOT_TIED`
  with the contact's type and revision, and never the contact's value.
- **Nothing else the pair reaches.** Delegation is addressed to a module (see the consequences above), so Party
  Registry itself refuses a Commerce Portal session (`authMethod: session` in the Commerce namespace) in the other
  operations that admit Customer Context by identity alone: `party.registry.api.counterparty-read`,
  `party.registry.api.party-match` and `party.registry.create-party` (a policy before the handler). Customer Context
  asks the first during profile, purchase limit and approval checks as the subject of the request it serves, which
  could not be a Commerce Portal session before this pair existed, and the other two only for an enrolment Attempt as
  `Originator` (its Storefront workload). No working caller is refused by this.
- **What stays refused.** The nine Party Registry operations that admit Customer Context by the subject's own rights
  need a Party Registry Permission that a shop customer does not hold. These include Contact Point and Party
  detail, organization facts, ICO facts and inventories, guest Party resolution, and source person admission.
- **Pinned.** `verticals/party-registry/tests/unit/customer-context-delegation-surface.test.ts` lists every
  operation that admits Customer Context and proves that a relayed customer reaches exactly one,
  `contact-point-counterparty-link`. A change to either needs the security review of this pair.
- **Dormant until opted in, by name.** The pair relays nothing until the operator grants `delegation-revalidate`
  for the Tenant and the `party-registry` destination with `sourceAudience: "commerce-customer-context"`
  ([runbook](../runbooks/commerce-storefront-client-credentials.md#invitation-contact-customer-context-to-party-registry)).
- **Every pair is opted in by name.** As ADR-0036 did for Pricing, every pair's grant must name its source in
  `sourceAudience`; a grant that names no source admits no relay. An unnamed `party-registry` grant left from an
  earlier release therefore switches neither this pair nor any later pair into Party Registry on, and an operator's
  decision for one source never opens another.

## Amendment, 8 December 2026: Privacy to Customer Context

> **Status: accepted.** Added for lane srest-10 of the REST rework on branch `srest/10-own-consents`. The Product
> Owner ordered the customer's own Consent on 8 December 2026 and allowed a new Shell pair only if strictly required,
> with an amendment to this ADR. **Security sign-off:** signed off by the Product Owner on 8 December 2026 (chat
> approval in the implementing session: "ok, I approve"). This is a Product Owner sign-off, not an independent
> security audit; the lane's change was reviewed by agents. The pair still relays nothing until the operator
> configures a `delegation-revalidate` grant naming Privacy; that grant stays the production switch.

**Why the pair is required.** Privacy owns the customer's own marketing Consent
([#332](https://github.com/TechsioCZ/ontos/issues/332)) and must decide, on every request, that the signed-in
customer is bound to the named Retail profile and holds its Retail grant `retail.consent.manage`. Only Customer
Context knows that. The edge cannot ask in Privacy's place: Privacy would then trust the edge's word about who the
customer is, and Privacy's own decision would rest on a fact it never observed.

**What changes.**

- One more reviewed pair in code: `privacy` to `commerce-customer-context`.
- It is dormant until opted in by name, as every pair is (see the previous amendment): Shell relays a customer from
  Privacy only under a `delegation-revalidate` grant for Customer Context that names `sourceAudience: "privacy"`
  ([runbook](../runbooks/commerce-storefront-client-credentials.md#own-consent-privacy-to-customer-context)).
- Customer Context lets a relayed customer decide at one operation, its Retail consent binding Read, under `rights`:
  the customer's own `commerce.customer-context.retail-consent-binding.read` capability and the bound profile's
  `retail.consent.manage` decide, as in a direct call. *Amendment accepted by the product owner, 2026-12-09: this
  replaces "admits the relayed customer at exactly one operation", whose stated reason was wrong. Three Customer
  Context operations name Privacy as a caller. The reasons that decide the other two are:*
  - *`commerce.customer-context.api.source-profile-subject` is declared `identity`
    (`app/verticals/commerce-customer-context/src/api/source-profile-subject.read.ts:77`), which asks none of the
    customer's own Permission. The relayed customer is stopped by the handler guard `requireStaffOrSystemRequester`
    (`:27-46`, called at `:127`), which admits only Shell-owned staff authentication and system jobs, and refuses every
    external authentication namespace, a Commerce portal customer included.*
  - *`commerce.customer-context.api.customer-profile-organization-ico-facts` is declared `rights`
    (`app/verticals/commerce-customer-context/src/api/customer-profile-organization-ico-facts.read.ts:23`), so the
    relayed customer's own capability `commerce.customer-context.customer-profile-organization-ico-facts.read` decides, as
    in a direct call.
    No shop portal role holds that capability: it is in none of the three Customer Context portal roles
    (`app/verticals/commerce-customer-context/src/portal-access/portal-roles.ts:20-150`), and a module can name only its
    own capabilities in a role (`app/packages/core-runtime/src/access/portal/portal-role.ts:43-48`). A tenant
    administrator could still compose a custom role with it; that is staff authority, not a shop role (T3-8).*
  - *`subjectWorkloads` additionally admits a registered workload that stands as the subject of the call, whatever
    `subject` says about a person (`app/packages/core-runtime/src/authorization/access-declaration.ts:640-647`). The
    three operations are pinned by a test in Customer Context
    (`app/verticals/commerce-customer-context/tests/unit/customer-delegation-surface.test.ts:63`), whose comment says
    the two other operations "admit only Privacy's registered workloads"; that reason is not the one above.*

**Residual risk added.** Everything listed above for a relay holds for this pair. In addition, a module that holds
Privacy's module credential can learn, for a customer whose assertion it was handed, whether that customer is bound
to a profile and which Party the profile belongs to. Privacy uses this only to match its own Data Subjects and
publishes neither.

## Amendment, 19 December 2026: Pricing to Promotion

**Accepted product direction (Q1 A, #1906): retain the existing pair `pricing` → `promotion` for the
Current Promotion proof used by signed-in display pricing when Promotion is installed.** The pair was
introduced in #1808; removing it would make an otherwise ordinary signed-in price unavailable even when
no offer applies. This amendment records the Product Owner's choice in chat on 19 December 2026.
It approves neither more customer pairs nor the use of this pair for a Cart write, proof issuance,
shipping entitlement or purchase commitment.

**Source review, 19 December 2026.** Reviewed against
[main `db4ee83f`](https://github.com/TechsioCZ/ontos/tree/db4ee83fc21d32611bf5edb40cd9927ab43bf32f).
This was a static agent review, not an independent security audit or a new runtime test.

- Shell's [fixed pairs and admission](../../app/apps/shell-super-app/api/auth/gateway-delegation-external-session.ts)
  require an installed source and destination, the original customer assertion for the same Tenant, Legal Entity and
  trusted Storefront, and exactly one named opt-in for `sourceAudience: "pricing"`,
  `targetAudience: "promotion"`. The Current binding and session are revalidated; a delegated assertion,
  operation-restricted assertion or tenant-only relay is refused. No special signing or second customer hop is added.
- Promotion's [receiving verifier](../../app/verticals/promotion/api/auth/action-principal.ts) accepts the Commerce
  namespace for its own audience. Its [surface test](../../app/verticals/promotion/tests/unit/pricing-delegation-surface.test.ts)
  pins exactly two entries admitting Pricing: `commerce.promotion.api.verify-promotion-proof` under `identity`
  and `commerce.promotion.issue-promotion-proof` under `rights`. The latter requires its own capability
  (`commerce.promotion.promotion-proof.issue`); ordinary shop portal roles must never grant it. The price read
  uses the former only.
- [Pricing's owner adapter](../../app/verticals/pricing/src/integrations/promotion-owner.ts) binds its request to
  the decision's scope, currency, context and occurrences. The [display request builder](../../app/verticals/pricing/src/services/promotion-application.service.ts)
  supplies no voucher choice and the read receives no handle. Promotion returns the Current merchandise proof
  or a positively established `NO_APPLICABLE_OFFER`; an unavailable owner is not absence. The
  [historical #1808 evidence](../../app/docs/evidence/1773/1808.md#audit-remediation-lane-r05-pr-2239-2026-12-12)
  records the red/green installed-Promotion no-offer case and the surface test.
- **Residual subject-binding risk:** the [verify Read](../../app/verticals/promotion/src/api/verify-promotion-proof.read.ts)
  checks trusted Tenant and Selling Legal Entity and verifies the exact purchase or handle, but does not independently
  tie the request's purchasing context to the relayed Principal or Storefront. The module-audience relay is not
  operation- or purchase-restricted, and the same Read also accepts voucher choices and existing proof handles.
  The normal Pricing display adapter constrains its request; this is not an owner-side denial of a substituted
  same-company purchase from compromised Pricing. The surface test pins declarations, not those negative cases.
  The earlier residual risks of ADR-0035 also remain.

**Release disposition: dormant, not security-signed-off.** Keep the code pair and its narrow use. Before enabling
the separate named grant, #1808 / #894 must record a named security reviewer, date and source, and demonstrate
actual Shell/owner admission and denial for the wrong source, target, Tenant, company, expired/revoked session,
second hop and issue Action. Verify that a substituted customer/context, foreign purchase or handle and arbitrary
voucher choices cannot expose another customer's data through the relayed Read; narrow admission or verify the
customer-bound evidence at the owner if these cases are not refused. Record the review of any residual trust in
Pricing explicitly. Do not configure production grants before the required sign-off and do not conflate this
product decision with it. The [operator runbook](../runbooks/commerce-storefront-client-credentials.md#display-price-pricing-to-customer-context-catalog-and-market-catalog)
remains the opt-in procedure.

For purchase preparation and subsequent consumers, [ADR-0041](0041-storefront-principle-of-one-endpoint.md#customer-bound-purchase-composition)
defines the accepted composition direction. No second customer relay is permitted. Any additional pair or
expanded receiver surface requires its own review under this ADR; a workload may establish only facts admitted
under its own authority, never act as a substitute customer.
