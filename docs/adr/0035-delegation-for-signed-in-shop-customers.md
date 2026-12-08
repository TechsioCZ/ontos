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
`d24/customer-delegation`. On 8 December 2026 the customer's own Consent came back by a Product Owner order, and
with it one pair, Privacy to Customer Context: see [the amendment](#amendment-8-december-2026-privacy-to-customer-context). The rule was checked on 2 December 2026 against its code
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
  Tenant and one destination. Pricing's and Privacy's relays each need a grant that also names that module as
  the source ([ADR-0036](0036-display-price-before-a-cart.md), [amendment](#amendment-8-december-2026-privacy-to-customer-context)).
- **Reviewed pairs in code:** for a display price ([ADR-0036](0036-display-price-before-a-cart.md)),
  `pricing` to `commerce-customer-context`, `catalog` and `commerce-market-catalog`; for the customer's own
  Consent (amendment), `privacy` to `commerce-customer-context`. Configuration cannot add a pair.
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

## Amendment, 8 December 2026: Privacy to Customer Context

> **Status: proposed.** Added for lane srest-10 of the REST rework on branch `srest/10-own-consents`. The Product
> Owner ordered the customer's own Consent on 8 December 2026 and allowed a new Shell pair only if strictly required,
> with an amendment to this ADR. No person has reviewed the amendment; it needs the same named security review as the
> Pricing relay before any `delegation-revalidate` grant naming Privacy is configured.

**Why the pair is required.** Privacy owns the customer's own marketing Consent
([#332](https://github.com/TechsioCZ/ontos/issues/332)) and must decide, on every request, that the signed-in
customer is bound to the named Retail profile and holds its Retail grant `retail.consent.manage`. Only Customer
Context knows that. The edge cannot ask in Privacy's place: Privacy would then trust the edge's word about who the
customer is, and Privacy's own decision would rest on a fact it never observed.

**What changes.**

- One more reviewed pair in code: `privacy` to `commerce-customer-context`.
- It is dormant like Pricing's: Shell relays a customer from Privacy only under a `delegation-revalidate` grant for
  Customer Context that names Privacy as its source (`sourceAudience: privacy`). A grant made for Pricing, or for no
  source, does not open it.
- Customer Context admits the relayed customer at exactly one operation, its Retail consent binding Read, under
  `rights`: the customer's own `commerce.customer-context.retail-consent-binding.read` capability and the bound
  profile's `retail.consent.manage` decide, as in a direct call. The operations that name Privacy as a caller are
  pinned by a test in Customer Context.

**Residual risk added.** Everything listed above for a relay holds for this pair. In addition, a module that holds
Privacy's module credential can learn, for a customer whose assertion it was handed, whether that customer is bound
to a profile and which Party the profile belongs to. Privacy uses this only to match its own Data Subjects and
publishes neither.

## Considered options

1. **Shell acts as the storefront workload to ask the session owner.** Rejected: it would let a
   module's request make Shell sign as a customer-facing workload with its other grants.
2. **Carry a session proof in the assertion.** Rejected: it changes the assertion format and still
   needs a revocation check.
3. **Re-present the customer's cookie on the second hop.** Rejected: it hands the session credential to
   modules.
4. **Register the external namespace in the delegation registry.** Rejected: asynchronous work could
   then act for a customer with no live session.
