---
status: accepted
---

# ADR-0038: Storefront Registry owns public addresses

> [ADR-0041](0041-storefront-principle-of-one-endpoint.md) supersedes the caller-side discovery and address lookup sequence. OntOS composes each storefront operation internally.

**Accepted 10 December 2026, amended 15 December 2026.** The Product Owner corrected the original
D25 decision in [#2244](https://github.com/TechsioCZ/ontos/issues/2244). This record describes the
target architecture for [D25](https://github.com/TechsioCZ/ontos/issues/1562). Delivery and composed
acceptance are tracked separately.

## Decision and rationale

Storefront Registry owns host admission, language configuration, public address assignments, canonical
moves, aliases and retirement. Governed Actions enforce authorization, audit, idempotency, revision checks
and exclusive host claims across Tenants. An address remains reserved for its original target across
withdrawal, language changes and restarts. A move resolves historical aliases directly to the current
canonical after checking disclosure.

Each Storefront Application keeps its own deployment, identity, credentials, presentation and UX.
Its stateless BFF uses the additive [D24 REST](0037-storefront-api-is-rest-defined-by-effect-httpapi.md)
contract to discover approved hosts and enabled languages, resolve requests and obtain links. It has
no address database, management CLI, recovery files or API for internal consumers.

One default language may retain bare paths when another language is enabled. Other languages use
explicit segments. Each language has a preferred approved host. Disabled languages have no public
routes, redirects or alternates. A configured language alone establishes no translation. Host and
language never choose a Market, seller or Price.

- **Q4/B — exact scoped Content.** Support explicitly selected Tenant, Channel and Storefront Content, in the actual language and exact use. No automatic fallback across scopes, languages or revisions. D23 owns Content selection, publication, read admission, scoped inventory and change evidence; D24 binds the requested approved use to its Current authenticated application/Channel and delegates only authorized reads. Implementation update (2026-12-19): #2230 and #2231 implement the narrow D23/D24 amendment, including explicit `contentScope` selection on D24 (default Tenant). The registration UUID amendment still needs Content and security owner review before rollout ([verification](../../app/docs/evidence/1562/2244-verification.md)); this is not approval for wider machine access or evidence of deployed acceptance. Do not remove it for arbitrary machine callers or trust a client-supplied Storefront identity. Preserve existing explicit Tenant-use reads; introduce any new scope selection through a reviewed compatible/versioned public contract, never a silent meaning change to frozen v1. This approval does not expand public B2C reads to B2B browse or authorize customer/worker impersonation, wider relay or private owner access. D25 consumes the resulting contract and fails safely when required scoped Content is unavailable.
- **Q5/A — exact navigation.** D25 supports exact Variant deep links within a Product detail while maintaining one Product canonical per application and actual language. An optional hint for a separately requested Product navigation is not an exact deep link. Add Package Option, Quantity or other offer-specific preselection only when actual owner contracts and application support prove its exact meaning. D26 must not construct slugs or preselection parameters; D27 may publish a concrete offer only if the resulting public landing page truthfully represents that exact offer and meets its recipient's requirements.

## Consequences

Search and Channel Publication use scoped Registry Reads with separate workload identities. They
must verify the Tenant, application and purpose and recheck source eligibility before publication.
Inventory includes reservations and history. Consumers reconcile revisions after a lost signal and
fail closed if current eligibility cannot be established. A sitemap stays inside its approved site
scope. Channel Publication owns issuance and withdrawal. The storefront serves the public HTTP paths.

This replaces the initial per-deployment database and consumer authentication proposal. Central
reservation makes conflicts and changes observable across deployments. Registry or owner outages
can prevent public delivery, so responses must never substitute stale addresses or visibility.
[Composed acceptance](https://github.com/TechsioCZ/ontos/issues/1577) must exercise that dependency.
Legacy import remains outside this delivery.
