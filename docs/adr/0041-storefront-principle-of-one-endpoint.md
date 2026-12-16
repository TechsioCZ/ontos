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
