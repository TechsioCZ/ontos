---
status: accepted
---

# ADR-0041: Principle of One Endpoint for the Storefront API

## Context

When a storefront must discover its configuration, resolve a public path and then fetch the
resource, every client has to implement the same sequence. A change in routing, visibility or
authorization between requests can produce inconsistent answers. Similar problems arise when
a client has to join several owner responses to display a list or complete a change.

## Decision

**One storefront business operation takes one public REST request.** OntOS resolves prerequisites
and composes the complete outcome in an Effect application layer below the HTTP handler. This
applies to every existing and future Storefront API operation, including reads and changes.

Define the operation from the caller's intent. Record what the caller already knows, the outcome
it needs and the conditions under which the outcome can be returned. If the caller must use an
intermediate response solely to discover the input for the next call, those steps belong to the
same operation. Moving a prerequisite to startup, caching it or hiding it in an SDK still makes
the storefront responsible for it.

A page can contain several independent operations. Acquiring a token, asking for another page
of results, following a public redirect and making a new user choice are separate interactions.
A price quote or availability check can stand alone when independently requested. When the
operation promises a quote or availability, OntOS obtains it within that operation.

## Request flow

```mermaid
flowchart TD
    Client[Storefront] -->|One authenticated request| HTTP[Effect HttpApi handler]
    HTTP --> App[Effect application operation]
    App --> Resolution[Shared identity, context and address resolution]
    Resolution --> Owners[Governed owner contracts]
    App --> Owners
    Owners --> Domains[Domain services and infrastructure]
    App -->|Typed outcome| HTTP
    HTTP -->|One response| Client
```

The diagram shows dependencies. Each operation invokes only the capabilities it needs.

## Layer responsibilities

| Layer | Owns | Must keep out |
| --- | --- | --- |
| Storefront | Presentation, user choices and submitting business input | Owner calls, prerequisite discovery and joins across API results |
| HTTP boundary | Effect HttpApi schemas, credential verification, input decoding, dispatch and HTTP response mapping | Routing decisions, business rules and sequencing owner calls |
| Application | One named Effect per operation, authorization checks, sequencing, concurrency, budgets and result composition | HTTP-specific branching, direct database access and duplicated owner rules |
| Resolution services | Reusable interpretation of verified identity, channel, language, host, path and resource references | Trusting caller-supplied identity overrides or inventing public URLs |
| Domain owners | Business rules, authoritative data, visibility decisions, governed Reads and Actions | Dependencies on a storefront's rendering or another owner's private implementation |
| Infrastructure | Scoped transports, persistence adapters, connections and telemetry | Business decisions and public response composition |

## Composition by operation

The following matrix describes the result when the named intent is supported. It does not
introduce new routes. Apply the same rules to every unlisted operation. For each operation,
specify required data, optional enrichment, permitted omissions and failure outcomes in its
contract and acceptance tests.

| Caller intent | OntOS coordinates internally | Caller receives in one response |
| --- | --- | --- |
| Read an addressable resource, including a product, category or content page | Host and language resolution, target lookup, scope, visibility and translated data | Localized representation, canonical URL and verified alternatives, or a routing outcome |
| Browse a collection or hierarchy | Membership, visibility, ordering, localization, batched link lookup and pagination | One page of visible entries with usable links for navigable items and continuation when applicable |
| Read scoped content | Requested use, publication status, exact scope and language | Authorized content or a declared absence without silent fallback |
| Search or request suggestions | Matching, disclosure and destination resolution for the result set | Visible results with verified destinations or an explicit link-unavailable outcome |
| Load navigation | Hierarchy, language, access and link resolution | Visible navigation entries with resolved destinations |
| Request a price or availability | Applicable market, subject, quantity, unit and customer context | The requested decision or the documented reason it is unavailable |
| Read or change a cart | Actor, cart ownership, line references, applicable pricing and stock rules | The contracted cart state or change outcome, including relevant constraints |
| Complete a checkout step | Identity, eligibility, delivery and payment dependencies for that step | The step outcome and any genuine next user action |
| Perform another change | Authorization, reference resolution, revision and idempotency checks, owner Action | The documented result, replay or typed refusal |

## Customer-bound purchase composition

**Accepted, 19 December 2026 (Q2 A, #1906).** Keep the single-hop constraint of
[ADR-0035](0035-delegation-for-signed-in-shop-customers.md). A purchase operation may need several independent
owners; compose their authoritative results inside the OntOS application operation using the existing gateway
and governed contracts. Domain decisions and the final admission of a state change remain with their owners.

- For signed-in Retail Customers and Counterparty Buyers, D24 uses the original verified customer session to obtain
  a fresh audience-specific first-hop assertion for each owner that needs the customer's authority. This is not a
  relay of the preceding owner's assertion. One additional owner-to-owner relay is allowed only on an already reviewed
  pair for its reviewed use; no `Cart → Pricing → Customer Context` or `Availability → Assortment → owners`
  chain of customer relays. No new pair or portal capability is authorized by this decision.
- For buyer-independent facts, call the owner under the independently admitted workload and exact scope. A workload
  is never the signed-in customer. For Guest, verify owner-issued continuity with Customer Context as part of the
  first operation requiring it. Never fabricate a Principal, turn a display-only context into purchase authority,
  or downgrade an invalid signed-in session to Guest.
- Establish one exact prospective candidate before any Cart write, including the verified purchase context,
  customer Principal and subject (or Guest continuity), Tenant, seller, Storefront, Market, Channel, occurrence
  identities, selection/quantity/Unit and applicable revisions and purpose. Obtain authoritative CCC, Catalog,
  Assortment PURCHASE, Availability, Pricing/Promotion and Tax answers as required by the intent. The application
  may sequence or fan out these calls, but it does not calculate an owner's verdict or open another owner's database.
- Pass owner-issued references and the minimum typed evidence through governed contracts. Each consumer verifies
  provenance, audience/purpose, exact candidate binding, completeness, revision and Current validity through the
  relevant owner. Use an authenticated direct owner response or an owner-verifiable reference under an explicitly
  admitted consumer operation; do not treat a reference-shaped string, browser claim, caller-supplied boolean,
  correlation ID, or a schema match alone as proof. A consumer workload may verify specifically admitted owner facts
  bound to a previously authorized customer/candidate, without assuming the customer's identity. A contract must
  explicitly define that admission and how the issuer rechecks current subject rights; an existing customer-only
  Read cannot simply be called as a workload. Never share an owner's signing key.
- The final owner Action (Cart, then the separate Checkout/Order steps as applicable) authenticates its actor and
  purpose, verifies the same candidate and expected revision, and fails closed on mismatch, stale/absent evidence,
  revoked authority or an unavailable required owner. Use the existing owner currentness/final-fence and
  idempotency mechanisms. Nothing is committed by displaying a quote or availability; do not reserve stock in Cart.
  Replay is scoped and authorized even when the previous Action already committed.

**Feasibility checked on [main `db4ee83f`](https://github.com/TechsioCZ/ontos/tree/db4ee83fc21d32611bf5edb40cd9927ab43bf32f), 19 December 2026 (source inspection).**
The mechanism exists; the complete purchase path does not:

| Existing primitive | Required purchase adoption |
| --- | --- |
| [D24 `makeCustomerDelegate`](../../app/verticals/commerce-storefront-api/api/ingress/channel-gateway.ts) calls the external gateway with the verified session, token, audience and composition revision. [Retail price](../../app/verticals/commerce-storefront-api/api/ingress/retail-product-price-ingress.ts) obtains separate customer assertions for CCC and Pricing in one request. | #1974 uses that same seam for actual Cart operations and exact admitted owner calls; #1931 handles Guest internally. Extend only the required owner admission and compatible public contract. |
| CCC [seals context references](../../app/verticals/commerce-customer-context/src/services/purchasing-context-reference.service.ts) to Tenant/seller/Storefront and Principal; [verification](../../app/verticals/commerce-customer-context/src/services/storefront-purchasing-context.service.ts) rechecks expiry, the same Principal and Current authority. | #1930 / #898 need purchase-purpose and candidate-bound evidence before a Cart exists. The existing display seal is not this contract, and `purchasing-context-resolution` does not authorize a different Principal just because it holds a reference. |
| Assortment's [general purchase evaluator](../../app/verticals/assortment/src/services/decision-evidence.repository.ts) is wired to an unavailable source; its live storefront path accepts an anonymous plain Variant only. [Prospective evidence](../../app/verticals/assortment/shared/domain/consumer-evidence.ts) already models exact subject, context, constituents and immutable decision references. | #1952/#1953 need the actual identified/Guest purchase source (decision set, Boundary, memberships and persistable evidence), the governed buyer entry and a Current verification path for the exact decision. Read owner facts with their legitimate authority, not a second customer relay. |
| [Availability's Current Read](../../app/verticals/availability/src/api/current-availability.read.ts) has D24 caller admission and storefront workload access; its [Assortment adapter](../../app/verticals/availability/src/services/availability-assortment-owner.service.ts) answers anonymous B2C informational use only. Inventory already has stock evidence. | #1954 / #1805 define the Cart preparation use (distinct from INFORMATIONAL, CHECKOUT_SUBMISSION and ORDER_COMMITMENT), admitted customer/Guest entry, owner-verified Assortment and purchasing-context inputs and Current exact-selection/quantity Inventory checks. Use direct first-hop calls or narrowly reviewed one-hop verification; do not ask Assortment to relay a delegated customer onward. |
| Pricing already revalidates owner inputs and composes Promotion; Cart has its own revision and Action boundary. | #898 / #1957 / #1958 and #1972 bind whole-candidate commercial results to the same pre-write candidate and final Cart authorization. Verify owner provenance at consumption, including Tax. |

This is a feasible composition of existing mechanisms with missing owner contracts/wiring, not an
implemented or deployed path. The current #1805 signed-in Availability path remains indeterminate.
No generic proof platform, cross-owner transaction, token exchange protocol or second delegation hop is needed.
Before implementation, specify each missing operation's exact caller/subject admission, input binding, owner
verification and change/replay boundary in the linked issues. Where fresh owner evidence needs revalidation,
the application coordinates the required independent calls; an owner may make a permitted one-hop verification
but the verification must not start a second customer relay. Any new private-data workload admission needs its
owner's security review and least-privilege contract.

Acceptance (#1997/#1998/#2000/#2004) must demonstrate the actual one-public-request Guest, Retail and Buyer
paths against real owner endpoints, including wrong customer, company, Storefront, candidate/revision or purpose,
expired or revoked authority, attempted second hop, owner outage and concurrent change/retry. Keep a binding
failure distinct from owner unavailability. Run the same evidence checks at the final write and authorized replay;
normal positive-path composition alone is insufficient. No E32 eligibility/approval capability is activated by
this decision.

## URL and language resolution

For any operation serving an addressable resource, accept the public address as business input
when the caller starts with a URL. An identifier-based read may also exist. The caller must
never need to convert a path into an internal identifier before requesting the representation.

- Validate the host against the authenticated application. Resolve the path and language using
  the Registry's approved routing configuration. A path or locale alone grants no access.
- Keep the stable resource reference independent of localized names and slugs. Different paths
  in different languages may identify the same resource. Resolve the requested translation
  through its owner and verify visibility before revealing any destination.
- Return the canonical URL for an addressable detail and verified alternatives for language
  switching. Distinguish an empty complete set from unavailable or incomplete alternatives.
  Do not manufacture a URL from a translated title or expose an unverified translation.
- Resolve historical aliases to the current authorized destination. Preserve the distinction
  between permanent and temporary redirects, explicit withdrawal, unknown paths and dependency
  failure. Apply disclosure policy before exposing any distinction to the caller.
- Keep routing and visibility consistent across the composed answer. Where revisions are
  available, pin or revalidate them. If consistency cannot be established within budget, use
  the declared failure or partial-result policy. Never substitute stale links.

## Effect implementation

The following TypeScript illustrates a read shared in shape by addressable resources. The
service names and types are illustrative. Each operation retains its own typed contract.
The resolver handles aliases and admission. Only a visible target reaches the parallel reads.

```ts
import { Effect, Layer } from 'effect'

const readLocalizedResource = Effect.fn('Storefront.readLocalizedResource')(
  function* (input: LocalizedRead) {
    const resolver = yield* AddressResolution
    const resources = yield* ResourceReader
    const links = yield* PublicLinks

    const route = yield* resolver.resolve(input)
    if (route._tag !== 'Resolved') return route

    const visible = yield* resources.authorize(input.context, route)
    const { representation, destinations } = yield* Effect.all(
      {
        representation: resources.readLocalized(visible),
        destinations: links.forResource(visible, route.revision),
      },
      { concurrency: 2 },
    )

    return yield* composeVerifiedResult(visible, representation, destinations)
  },
)

// Compose implementations at the application boundary. Tests can supply alternate Layers.
const services = Layer.mergeAll(AddressResolutionLive, ResourceReaderLive, PublicLinksLive)
const program = (input: LocalizedRead) =>
  readLocalizedResource(input).pipe(Effect.provide(services))
```

Use Effect Schema for boundary validation, Context services and Layers for dependencies,
Effect.fn or Effect.gen for sequencing, and bounded Effect.all for independent work. Batch or
deduplicate repeated reads within the verified scope. Represent expected failures with typed
errors and handle them by tag. Preserve cancellation and deadlines across service calls. Use
scoped resources, tracing spans and bounded Schedule policies for replay-safe retries. Share
long-lived Layers at runtime and keep request identity and per-request caches isolated.

## Architectural rules

1. Deliver each caller intent in one public endpoint call.
2. Require no preliminary discovery, identity lookup or resolution call for that intent.
3. Keep HTTP handlers thin and delegate each operation to the application layer.
4. Compose owner operations inside OntOS. A storefront must never coordinate internal services.
5. Reuse resolution services across operations and resource types.
6. Respect MicroVertical ownership through governed Reads and Actions.
7. Define typed success, refusal and failure outcomes for every operation.
8. Bound total execution time, downstream calls, concurrency, retries and result sizes.
9. Authenticate the application through OAuth 2.0 Client Credentials. Verify customer identity
   separately where required. Enforce channel, tenant, scope and resource authorization.
10. Design public resources around caller intents. Internal service boundaries do not dictate
    the public route structure.

## Compliance and verification

For every existing operation, record its caller intent, required input, expected outcomes,
downstream budget and acceptance test in the API inventory or linked contract evidence.
Mark gaps explicitly until verified. Require the same evidence for new and changed operations.
An operation complies only when the applicable checks below pass.

- Exercise the real public HTTP boundary with credentials and business input alone. Assert one
  request and the complete contracted result. A test that preloads a mapping by calling another
  discovery endpoint does not demonstrate compliance.
- Check that the handler delegates to one application operation. Test the operation with
  replacement Layers and test transport mapping separately. Reject owner orchestration inside
  the handler, direct access to another owner's storage and client-side joins.
- For localized resources, exercise two language paths to the same identity, verified links,
  redirects, withdrawal, hidden resources, missing translations and a routing revision change.
- For collections, measure downstream calls at small and maximum page sizes. Reject per-item
  lookups that grow into an unbounded sequence. Verify the declared batching and call limits.
- Exercise invalid scope, unavailable dependencies, timeout and cancellation. Verify that
  failures do not leak hidden resources or turn outages into successful empty results.
- For changes, verify revision conflicts, idempotent replay and that retries cannot duplicate
  side effects. Preserve owner transaction and outbox boundaries.

## Consequences and compatibility

OntOS assumes responsibility for composition latency, consistency and failure handling.
Inventory existing gaps and migrate callers before retiring dependencies. Follow the REST,
OpenAPI, compatibility and versioning requirements of
[ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md) for released contracts.

This decision supersedes the caller-side discovery and address lookup sequence described in
[ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md) and
[ADR-0038](0038-storefront-registry-owns-public-addresses.md). It preserves Registry ownership
and language-prefix rules. This record alone changes no deployed route or payload.
