---
status: accepted
---

# ADR-0035: Shell may delegate a signed-in shop customer once, over reviewed owner pairs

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
- **Reviewed pairs in code:** for a display price ([ADR-0036](0036-display-price-before-a-cart.md)),
  `pricing` to `commerce-customer-context`, `catalog` and `commerce-market-catalog`; since the amendments of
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

- **Pricing's three pairs** are what a relayed customer can reach in Customer Context, Catalog and
  Market Catalog; [ADR-0036](0036-display-price-before-a-cart.md#consequences-and-residual-risk) states it.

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
