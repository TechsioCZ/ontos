---
status: accepted
---

# ADR-0034: Shell may delegate a signed-in shop customer once, over reviewed owner pairs

Accepted for [D24 / #1412](https://github.com/TechsioCZ/ontos/issues/1412): the user chose to build
customer consent viewing and withdrawal on this rule, and later approved the same rule for the Retail
payment-term preference. On 2 December 2026, at the requester's instruction, the rule was reviewed against its code (`gateway-delegation-external-session.ts`) and by an independent agent review of the whole branch; it matches: the pairs are fixed in code and checked against the installed catalog, only a single-hop customer assertion is relayed, the opt-in is per Tenant and destination, and every missing fact is refused. No person has reviewed it. Refines [ADR-0033](0033-commerce-storefront-api-edge.md) and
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
  ([ADR-0035](0035-display-price-before-a-cart.md)).
- **Reviewed pairs in code:** `privacy` to `commerce-customer-context`, `privacy` to
  `party-registry`, `commerce-customer-context` to `payment-term-catalog`, and, for a display price
  ([ADR-0035](0035-display-price-before-a-cart.md)), `pricing` to `commerce-customer-context`, `catalog`
  and `commerce-market-catalog`. Configuration cannot add a pair.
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
- **Customer Context to Payment Term Catalog** exists so that choosing a preferred payment term can
  check the term with its owner. Only the Current catalog read admits a Customer Context call; every
  other operation of the catalog declares no `accessActor` and therefore refuses any delegated call.
  That read admits `identity`: it asks no Permission of the customer and answers the Tenant's Payment
  Term definitions, which hold no customer fact. Besides the references asked about it can answer up
  to 200 Current definitions of the Tenant, including their administrative provenance, to the calling
  module; Customer Context reads only the answers about its references and passes none of the rest to
  a customer. The Storefront API edge asks the same read as the storefront workload, not through this
  rule.
- The rule is per module: with the grant, any Customer Context operation that a customer is already
  permitted to run and that asks the catalog can do so, for example the Payment Terms resolution, not
  only the preference change the edge publishes. Each still checks the customer's own Permission, and
  reaches the one catalog read above. Clearing a preference asks nothing and needs no grant.
- Shell signs an assertion for the revalidation Principal without that Principal presenting its key.
  Shell already signs every assertion; what is new is a code path that does so for a request
  authenticated as another party. The path is reachable only from delegation, asks one question and
  sends the assertion only to the authentication owner.
- Delegation is addressed to a module, not an operation. The calling module can ask every operation of
  the destination that admits it, and an operation admitting `identity` asks none of the customer's own
  Permission. The reviewed list is pinned by a test in each destination module, and each `identity`
  entry reachable by `privacy` decides for itself whom it answers:
  - Customer Context `source-profile-subject` takes no requester, so it refuses every one but staff
    authentication and system jobs. A relayed customer is refused before anything is read.
  - Party Registry `person-party-evidence` answers only a storefront-signed-in person of an external
    namespace, and only whether the one Party named is a current person. It carries no name, contact
    data or fact value and never names a merge survivor. Party Registry cannot tell which Party is the
    customer's own: that is Privacy's duty, so a compromised Privacy module could ask it about another
    Party whose random identifier it already holds.
- The same compromise could run, for a customer it is serving, that customer's own `retail-consent-binding`
  Read in Customer Context, which now also answers the Party of the customer's own profile.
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

- **Pricing's three pairs** add what a relayed customer can reach in Customer Context, Catalog and
  Market Catalog; [ADR-0035](0035-display-price-before-a-cart.md#consequences-and-residual-risk) states it.

## Considered options

1. **Shell acts as the storefront workload to ask the session owner.** Rejected: it would let a
   module's request make Shell sign as a customer-facing workload with its other grants.
2. **Carry a session proof in the assertion.** Rejected: it changes the assertion format and still
   needs a revocation check.
3. **Re-present the customer's cookie on the second hop.** Rejected: it hands the session credential to
   modules.
4. **Register the external namespace in the delegation registry.** Rejected: asynchronous work could
   then act for a customer with no live session.
