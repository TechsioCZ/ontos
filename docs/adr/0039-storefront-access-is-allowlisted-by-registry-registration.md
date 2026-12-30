---
status: proposed
---

# ADR-0039: Storefront access is allowlisted by Registry registration

> **Status, 10 December 2026.** `proposed`. Extends [ADR-0034](0034-commerce-storefront-api-edge.md) and
> [ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md); supersedes neither. The browser origins listed
> here admit calls to the Storefront API. Registry manages public routes separately under
> [ADR-0038](0038-storefront-registry-owns-public-addresses.md).

## Context

A storefront reaches OntOS only through the Commerce Storefront API edge. Which **server** may do so is already a
Storefront Registry record: the client binding of a client Principal to one Storefront application and its Selling
Legal Entities, read on every token request and exchange. Which **browser origin** may call was nowhere: the edge
answered no CORS at all, and the one storefront flow that needs a shopper's `Origin` (registering a customer
account, whose Commerce Portal realm checks it against CSRF) could only be reached with a direct assertion of the
storefront client that D24 no longer issues.

## Decision

1. **One registration states both.** A Storefront application revision carries `allowedOrigins` next to its
   Channels: normalized `https://host[:port]` origins (lower-case host, no default port, path, query, fragment, user
   info or wildcard; `http://` only for `localhost` and `127.0.0.1`), at most 20, unique. Empty admits no browser;
   servers are unaffected. `register-storefront-application` and `revise-storefront-application` state the set (a
   revise states the whole set, fenced on the observed revision), the revision history keeps each set, and the
   Current application answer (`CURRENT`) carries it. The Registry's Actions and its Tenant list
   (`storefront-applications`) are published to agents through its MCP contribution; client binding stays an
   operator command.
2. **The edge enforces it.** Right after the Current application is read for a request, a request that carries
   `Origin` is admitted only when that exact origin is listed; otherwise it is refused `403 ORIGIN_NOT_ALLOWED`
   before any owner is asked, without CORS headers. An admitted answer carries `Access-Control-Allow-Origin: <origin>`,
   `Vary: Origin` and `Access-Control-Expose-Headers: ETag, Location, Idempotent-Replayed, x-correlation-id`; there
   is no credentials mode. A request without `Origin` is a server call, admitted by the client binding alone.
   *Exception, accepted by the product owner on 11 December 2026: for `search.list`, `search.full` and
   `search.suggestions` the edge shares the Current application for at most five seconds. A suspended or retired
   Storefront still stops at once, because Commerce Search admits each search against Storefront Registry itself; a
   changed origin list may take up to five seconds to apply to those three routes
   ([ADR-0034 amendment](0034-commerce-storefront-api-edge.md#amendment-11-december-2026-the-storefront-search-read)).
   Since 30 December 2026 every read shares it so, and there a suspension too may take up to five seconds; a change
   asks it every time.*
3. **Preflight answers any well-formed origin.** `OPTIONS` of a published path is answered by the edge's server
   guard with the path's methods, the request headers the edge reads and `Max-Age: 600`. A preflight carries no
   token, so it has no application to check; the real request is where the list is enforced.
4. **A visitor's change is a form of its own.** `publicAction` is a change made with the storefront's own credential
   and no customer session: an `Idempotency-Key` is required and the change is forwarded once. Its first use is
   `POST /storefront/v1/customer-enrollments`, which relays the shopper's `Origin` to the Commerce Portal realm; the
   realm admits the edge's delegated assertion of the storefront client (actor `commerce-storefront-api`) and the
   enrollment Actions declare that actor.
5. **Realm relays forward the approved Origin, and nothing else does.** The Commerce Portal realm guards the changes
   a shopper makes from a browser with its own trusted origins. A relay of such a change forwards the `Origin` the edge
   has already admitted against the registration, and is refused `403 ORIGIN_NOT_ALLOWED` without one: the enrollment
   start on the main Storefront API; on a stage that publishes them, the current enrollment's read, resume and restart,
   the customer's profile edits and the password change too. Every other relay sends no `Origin`. The start of an
   existing account's enrollment also hands the realm the shopper's portal session: only the portal-realm cookies of
   `Ontos-Customer-Session`, unchanged, for the realm to prove; the edge does not verify it first. A same-key repeat of
   a start is the realm's own answer to the first send (`200` `EXISTING`, `Idempotent-Replayed: true`); it starts
   nothing again.
6. **The Market list states what a storefront chooses by.** `GET /storefront/v1/markets` answers each Current Market
   with its locales, display currency, state and validity: the Market Catalog states each eligible Market from the
   definition revision its tuple names, and Customer Context decides each Market's display currency as for a display
   price.
7. **Not covered.** The realm's own CSRF list stays deployment configuration
   (`COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS`): realm routes carry no Tenant, so Registry cannot answer them without a
   cross-Tenant index. Tokens are still never handed to browsers (ADR-0034, ADR-0037).

## Consequences

- Adding or removing a storefront's browser origin is a governed Registry revision, not a deployment.
- The origin list is not a substitute for the client binding: a server call without `Origin` is admitted by the
  binding alone, and a forged `Origin` from a server only narrows what it may do.
- Every route answers `ORIGIN_NOT_ALLOWED` in its declared refusals.
