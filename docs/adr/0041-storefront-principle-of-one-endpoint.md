---
status: accepted
---

# ADR-0041: Principle of One Endpoint for the Storefront API

## Context

A visitor opens a localized product URL. Requiring the storefront to discover the application's
hosts, resolve the path, then fetch the product makes every storefront coordinate the same reads.
A routing or visibility change between those calls can also make their answers disagree.

## Decision

**One storefront business operation takes one public REST request.** This applies to every
existing and future Storefront API operation. OntOS composes the complete result promised by
the operation. The caller supplies its credentials, request context and business input without
first calling a discovery, URL resolution or identity lookup endpoint.

The unit is the caller's business operation. A page may need several independent operations.
For example, obtaining a product and placing an order are separate intents. Acquiring an OAuth
2.0 Client Credentials token, requesting another page of results and following a public redirect
are distinct interactions. A token identifies the application. OntOS still checks the requested
host, channel, customer authority and resource visibility for each operation.

### Responsibility below the HTTP boundary

1. The Effect HttpApi contract defines the request, response and documented errors. The HTTP
   handler decodes input, passes verified context to one application operation and maps its typed
   outcomes to HTTP. Keep routing decisions and coordination out of handlers.
2. The Storefront API application layer implements each operation as a named Effect. Compose
   reusable resolution services and governed owner clients with Effect services and Layers.
   Use Effect.gen for dependent work and bounded concurrency for independent reads. Batch
   collection lookups so a list of products does not require a separate call per product.
3. Domain owners retain their rules and data. Registry owns public address assignments and
   language routing. Catalog owns product identity and translated product data. Use governed
   Reads and Actions across MicroVerticals. Preserve authorization and disclosure checks before
   returning data, redirects or links.
4. Propagate deadlines, cancellation and tracing through the Effect program. Use scoped resources,
   typed failures and bounded retries only where replay is safe. Respect the operation's total
   request budget. A dependency outage must remain distinguishable internally from an unknown
   resource. The public response must respect the operation's disclosure policy.

### Example and verification

For a product lookup by localized path, the application layer resolves the approved host and
path to a product reference and language, checks visibility, and returns the localized product
with the canonical link and any verified alternatives promised by the contract. Two localized
paths may resolve to the same product reference. A historical path can yield a redirect in
that same request. The storefront never has to translate a slug into a product ID first.

Test the public operation from an authenticated client with only its business input. Assert
one request, the documented result and no prerequisite discovery call. Cover hidden resources,
stale routing, unavailable owners and bounded downstream calls. Test resolution separately
from HTTP mapping using replacement Layers.

## Consequences and compatibility

OntOS assumes responsibility for composition latency, consistency and failure handling.
Review existing endpoints against this rule when changing them. Changes to released contracts
still follow the compatibility and versioning requirements of
[ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md).

This decision supersedes the caller-side discovery and address lookup sequence described in
[ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md) and
[ADR-0038](0038-storefront-registry-owns-public-addresses.md). It preserves REST, Registry
ownership and language-prefix rules. It does not by itself remove a route or change a payload.
