---
status: accepted
---

# ADR-0037: The Storefront API is standard REST defined by Effect HttpApi

> [ADR-0041](0041-storefront-principle-of-one-endpoint.md) supersedes the caller-side discovery and address lookup sequence. OntOS composes each storefront operation internally.

> **Status, 7 December 2026.** `accepted`: approved by the user as Product Owner on 7 December 2026 (chat
> instruction in the implementing session: "yes, create the ADR and mark it as accepted"; nothing is posted on
> GitHub). Partially supersedes [ADR-0034](0034-commerce-storefront-api-edge.md): only its rule that a dedicated
> channel-ingress generator is the only way to add a public route.
>
> **Amended on 9 December 2026.** An [As built](#as-built) section records what the branch ships. Amendment accepted
> by the product owner, 2026-12-09.
>
> **Addition of 10 December 2026.** One additive [Guest session](#addition-of-10-december-2026-guest-session) route and
> request header (#1803), made under the product owner's delegation of the open decisions to the implementing session.
> Its shape and the facts it verifies were decided by the implementing agent. The public issuance route was removed
> in #2280; the [19 December 2026 amendment](#amendment-19-december-2026-guest-continuity-and-purchase-operations)
> records the current boundary.
>
> **Amendment proposed on 10 December 2026: [Questions](#amendment-questions-proposed).** Raised by the #1599 delivery
> (Commerce Search storefront) as a decision for the owner of this ADR; it is `proposed`, not accepted. It adds one
> form of read, a question, and changes no other rule.
>
> **Amendment built on 11 December 2026: [scoped Content and the host binding read](#amendment-of-11-december-2026-scoped-content-and-the-host-binding-read).**
> Raised by #2231 and #1568 (D25). It adds two additive, baselined changes to `/storefront/v1` and nothing else. The
> user asked for them to be built without waiting; the exact diff of the contract, OpenAPI and baseline is still for
> the owner of this ADR to confirm before any pull request, and the `rest:` commits revert as one unit.

> **D25 correction, 15 December 2026.** [#2244](https://github.com/TechsioCZ/ontos/issues/2244)
> adds the B2C read `GET /storefront/v1/addresses`. It resolves an approved host and path
> or a typed target in one language after disclosure checks. Private address history and
> publication inventory remain Registry Reads. The earlier operation counts are historical.

> **Amendment accepted on 20 December 2026: [the Guest preview question](#amendment-20-december-2026-the-guest-preview-question).**
> One additive B2C route, `POST /storefront/v1/search-previews` (`search.preview`), approved by the product owner for
> #1599. No other route, field, status, header or problem code changes.

> **Amendment of 20 December 2026 (OD2): [signed-in preview audiences](#amendment-20-december-2026-signed-in-preview-audiences-od2).**
> The same route also serves a signed-in Retail shopper or business buyer through optional members only.

> **Amendment accepted on 25 December 2026: [warehouse display](#amendment-25-december-2026-warehouse-display).**
> The product owner approved two optional fields in the v1 contract.

> **Amendment accepted on 30 December 2026: [header-search suggestions](#amendment-30-december-2026-header-search-suggestions-on-the-demo-branch).**
> The product owner approved one catalogue mode and one optional answer field for the demo branch.

> **Amendment accepted on 1 January 2027: [category SEO texts and product feeds](#amendment-1-january-2027-category-seo-texts-and-product-feeds-on-the-demo-branch).**
> The product owner approved two optional category fields, one feed settings view and the feed-runs route for the demo branch.

> **Amendment accepted on 2 January 2027: [staff sign-in as a customer](#amendment-2-january-2027-staff-sign-in-as-a-customer-on-the-demo-branch).**
> The product owner approved one optional account field and one more sign-in credential for the demo branch.

> **Amendment accepted on 2 January 2027: [publication time and order-time availability](#amendment-2-january-2027-publication-time-and-order-time-availability-on-the-demo-branch).**
> The product owner approved two optional answer fields for the demo branch: `publishedAt` (#2550, #2522) and
> `availabilityAtOrder` (#2558, #2556).

A storefront backend is the only system outside OntOS that this decision concerns. It connects through a standard
REST API whose routes, fields, headers, errors and access facts are stated once, in Effect HttpApi definitions in
code. The REST surface, its OpenAPI document and its documentation are artifacts derived from that definition,
never written or kept by hand. Inside OntOS nothing about the transport changes: the edge still reaches the owners
through Shell-issued assertions and their Reads and Actions.

## Context

The first Storefront API ([D24 / #1412](https://github.com/TechsioCZ/ontos/issues/1412), merged on 6 December 2026)
was already built on HttpApi, but it mixed in remote-procedure shapes: removals as `POST …/removal`, defaults set
through verbs, availability and price switched on by query selectors of the Product detail, and separate routes to
ask what happened to an unconfirmed change. The HttpApi groups were emitted by the `scaffold:channel-ingress`
generator from command-line flags, and the routes were repeated by hand in `route-inventory.ts` and in the
documentation. Content (D23) had no storefront route at all, and Counterparty invitations (D22 delivery) only an
unmounted draft. The owners' Reads and Actions (`POST /reads/<name>`, `POST /<module>/actions/<name>`) are the
platform's internal transport and were never meant for a storefront.

## Decision

1. **One definition.** The Effect HttpApi definition in `packages/commerce-storefront-api-contracts` is the only
   statement of the Storefront API. Facts HTTP has no place for (actors, Channels, owner operations, error codes,
   acceptance rows) are typed annotations on the endpoint. The OpenAPI 3.1 document (served and committed, with a
   test that fails on drift), the Swagger documentation (`HttpApiSwagger`, public), the compatibility baseline and
   the consumer route tables are generated from it. `route-inventory.ts` and the `scaffold:channel-ingress`
   generator are removed.
2. **Standard REST.** Plural nouns, ids in the path, no verbs. `GET` reads, `POST` creates on the collection (`201`
   with `Location`), `PATCH` changes part, `PUT` sets, `DELETE` removes (`204`). An operation that is not create,
   change or delete becomes a sub-resource that is created (a resend is a new `deliveries` item). Revisions travel
   in `ETag` / `If-Match` (`412` when stale, `428` when missing). Errors are `application/problem+json` with the
   existing stable codes.
3. **A token on every request.** The storefront obtains an OAuth 2.0 Client Credentials token from Shell's token
   endpoint (ADR-0034) and sends `Authorization: Bearer` on every request; a signed-in customer's session travels
   in its own header on customer routes only.
4. **Retry is a repeat.** Every change carries `Idempotency-Key`. A storefront that did not get an answer repeats
   the same request with the same key. The edge first asks the owner whether that change is recorded: a recorded
   change answers its original outcome (`Idempotent-Replayed: true`) and the same key with another body `422`. A
   change the owner never recorded, or holds open with no commit yet, is sent under the same key; the owner's
   idempotency runs it at most once, and a repeat that meets a first send still running waits for it. The
   `change-resolutions` routes are removed. *[As built, the edge asks the owner first on 16 of the 23 change routes, and
   `Idempotent-Replayed` is set per route as the table shows; amendment accepted by the product owner, 2026-12-09, see
   [As built](#as-built).]*
   Invitation acceptance deviates (8 December 2026): the body carries the invitation secret, which the edge never
   hashes or keeps, so the owner checks the secret before the key and a reused key with another body is a `404` or
   a `422` ([Counterparty invitations](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#counterparty-invitations)).
5. **Only the outside connection changes.** The storefront reaches only the token endpoint and `/storefront/v1`;
   its credential is refused by Shell's gateway issuance and by every owner. The edge keeps calling owners with a
   Shell-issued assertion per call. The internal endpoints of D22 Communications, D23 Content and every other
   module, Symmy's own integration API and provider callbacks are not part of this decision.
6. **`/v1` is rewritten in place.** No storefront called the merged routes and no deployment served them, so the
   new definition replaces them under `/storefront/v1` without a second version or a transition period.
7. **Which routes exist.** Every route a storefront needs whose owner capability exists on `main` is defined,
   including published Content, Counterparty invitations, the Retail payment-term preference and Retail consents
   (the last answer the owner's refusal until Privacy wires its authority *[as built: Privacy answers them; amendment
   accepted by the product owner, 2026-12-09, see [As built](#as-built)]*). An operation without a real owner
   capability has no route and is listed as waiting on its owner.

## As built

Amendment accepted by the product owner, 2026-12-09 (the product owner's answer in the planning session of the
Storefront REST audit remediation; nothing is posted on GitHub). The Storefront REST interface is frozen at the state
below: where the decisions above and the shipped definition disagree, the definition is the interface and this ADR
moves. This section records the shipped state and takes no further decision. Everything that differs from a sentence
above and cannot change under the freeze is listed in the
[frozen findings register](../storefront-rest-api-audit-frozen-findings.md).

Paths are relative to the repository root; the definition is in `app/packages/commerce-storefront-api-contracts/src`
(`contracts/…`) and the handlers in `app/verticals/commerce-storefront-api/api/ingress` (`ingress/…`).

### Decision 7, as built: which routes exist

- **Retail consents are answered by Privacy, not refused.** Privacy's authority is wired
  (`OwnConsentAuthorityLive`, `app/verticals/privacy/api/index.ts:214`), so the clause "the last answer the owner's
  refusal until Privacy wires its authority" no longer holds. Both routes are published:
  `GET /storefront/v1/retail-profiles/{profileId}/consents` is Privacy's own-Consent Read
  `privacy.core.api.own-consents` (`app/verticals/privacy/src/api/own-consents.read.ts:44`), and
  `PUT /storefront/v1/retail-profiles/{profileId}/consents/{consentId}` is Privacy's Consent Self-Service Action in its
  own-profile form. [ADR-0034](0034-commerce-storefront-api-edge.md) open decision 2 states the mechanics.
- **Invitation acceptance exists.** `PUT /storefront/v1/invitations/{invitationId}/acceptance`
  (`contracts/invitation-acceptance.ts:87`) runs the owner operation
  `commerce.customer-context.accept-counterparty-access-invitation`, under the
  [ADR-0034 amendment of 8 December 2026](0034-commerce-storefront-api-edge.md#amendment-8-december-2026-a-customer-with-no-portal-role-may-accept-an-invitation).
- **The invitation detail read exists.** `GET /storefront/v1/counterparties/{counterpartyId}/invitations/{invitationId}`
  (route key `counterparty-invitation-detail.read`) answers the invitation and its delivery state; the owner Read
  behind it gained a required `delivery` field.
- **Owner capabilities created by the rework.** The decision defines a route when its owner capability "exists on
  `main`". Three of the capabilities behind the routes above do not exist on `origin/main` and were created by the
  rework itself: `privacy.core.api.own-consents`, `commerce.customer-context.accept-counterparty-access-invitation`
  and the `delivery` read (`read_invitation_delivery_state`). They and the other owner additions are recorded one row
  each in [Owner capabilities added by the rework](0034-commerce-storefront-api-edge.md#owner-capabilities-added-by-the-rework).
- **Content.** The routes `GET /contents`, `GET /contents/{useKey}`, `GET /content-changes`,
  `GET /products/{productId}/contents/{useKey}` and `GET /products/{productId}/variants/{variantId}/contents/{useKey}`
  are defined. The change feed is row 13 of the table linked above.

### Decision 1, as built: what is stated once

The definition holds 48 operations (25 `GET`, 5 `POST`, 2 `PATCH`, 7 `PUT`, 9 `DELETE`). Their paths, schemas,
annotations and errors are stated once, in the definition, and the committed OpenAPI document
(`app/packages/commerce-storefront-api-contracts/openapi/storefront-v1.json`) lists the same 48. The edge also keeps a
route table, `channelRoutes` (`ingress/channel-routes.ts:124`), which names each route's Channels and owner calls;
`app/verticals/commerce-storefront-api/tests/unit/storefront-definition.test.ts` fails when the table and the
definition's endpoints disagree.

### Decision 3, as built: request headers and the Bearer scheme in the document

Request headers and the Bearer scheme are now stated in the definition's OpenAPI document (served and committed).
Amendment accepted by the product owner, 2026-12-09; nothing is posted on GitHub. The document states them and decides
nothing: the edge admits a request itself before anything of it is decoded (`StorefrontChannelBoundary`), and every
status, problem code and answer is as it was; `storefront-header-characterization.test.ts` pins them before and after.

- **Bearer.** Every one of the 48 operations declares `security: [{ bearer: [] }]` and the document holds one scheme,
  `components.securitySchemes.bearer` (`http`, `Bearer`). Its description says the two documentation routes,
  `GET /storefront/v1/openapi.json` and `GET /storefront/v1/docs`, are served without a token and are not operations of
  the document.
- **Header parameters** (names in lower case, as the response headers of the document are):

  | Header | Declared on | Required |
  | --- | --- | --- |
  | `ontos-channel` | all 48 operations | yes |
  | `traceparent`, `x-correlation-id` | all 48 operations | no |
  | `ontos-customer-session` | the 38 customer routes, not the 10 public reads | yes |
  | `idempotency-key` | the 23 changes | yes |
  | `if-match` | the 17 versioned changes | yes (its schema keeps it optional because its absence is the answer `428`) |

  The six changes that read and validate an `If-Match` they never use (access grant and revoke, both address-book adds,
  invitation create, invitation acceptance) declare none; a malformed one is a `400`, as before.
- **How.** The parameters are generated from the schemas of `request-headers.ts` and attached, with the Bearer scheme,
  to the documented copy of the API only (`contracts/openapi-request-headers.ts`, applied in `contracts/openapi.ts`).
  Endpoint-level `headers:` on the mounted definition was tried and refused: the framework then decodes the headers
  inside the request: on `GET /context` even a valid request was answered `400 REQUEST_INVALID`, which the header
  characterization tests caught. The mounted API therefore declares no header and no security.
- **Not covered.** The platform's own document of the whole edge (`GET /openapi.json`, audit T4-8) is generated from the
  mounted API and still declares no header and no security scheme.
- **Held by tests.** `storefront-rest-conventions.test.ts` asserts every row above against the document and the edge's
  route table; the contract baseline records the header request fields.

### Decision 4, as built: which routes ask the owner first

The edge asks the owner whether a change is recorded, and then sends it, on 16 of the 23 change routes; the other seven
do not use that lookup. `Idempotent-Replayed: true` is declared and emitted per route as in the table. The lookup is
Customer Context's `customer-change-commit` Read (`ingress/change-semantics.ts:90-105`, `repeatOrForwardChange`); the
other routes go to the owner Action's own idempotency (`forwardOwnerIdempotentChange`, `ingress/change-semantics.ts:117`).

| Change routes | Before the owner Action | `Idempotent-Replayed` declared | Emitted |
| --- | --- | --- | --- |
| Address book of a Retail profile and of a Counterparty profile: add, update, remove, set and clear the default billing and delivery address (7 routes each, 14) and the access grant and revoke of a Counterparty (2); 16 routes | Lookup of the recorded change, then forward | Yes | When the owner's record is `COMMITTED` or `REJECTED` (`ingress/change-semantics.ts:98-101`) |
| Invitation create (`POST`), resend (`POST …/deliveries`) and revoke (`DELETE`) | None: straight to the owner Action's idempotency (`ingress/counterparty-invitation-ingress.ts:193,244,281`) | No (`contracts/counterparty-invitation.ts:271-289`) | Never |
| Retail payment term preference, set (`PUT`) | The edge reads Customer Context first (held terms, the preference, the revision) and answers a term not held `422` and a stale revision `412` itself, then forwards (`ingress/retail-payment-term-preference-ingress.ts:137-144`) | Yes (`contracts/retail-payment-term-preference.ts:80`) | When the owner answers a change at a revision no newer than the one the edge's own read held (`ingress/retail-payment-term-preference-ingress.ts:157`) |
| Retail payment term preference, clear (`DELETE`) | The same read; with no preference the edge answers `204` without asking the owner, and it decides `412` itself (`ingress/retail-payment-term-preference-ingress.ts:181-186`) | No (`contracts/retail-payment-term-preference.ts:85`) | Never |
| Consent change (`PUT …/consents/{consentId}`) | None: straight to Privacy's Action (`ingress/retail-consent-change-ingress.ts:38`) | Yes (`contracts/retail-consent-change.ts:59`) | Never |
| Invitation acceptance (`PUT …/acceptance`), the deviation the decision already names | None: the owner checks the secret before the key | Yes (`contracts/invitation-acceptance.ts:91`) | Only when the owner's outcome is `REPLAYED` (`ingress/invitation-acceptance-ingress.ts:77`) |

The six routes that go straight to the owner's idempotency without the lookup are invitation create, resend and revoke,
preference set and clear, and the consent change (the preference routes after the read described in the table). The
owner Action still runs a change at most once and answers the same key with another body `422`. For these routes the
split between a change that is recorded, held open and never recorded does not exist at the edge: the owner Action
decides.

### Decision 2, as built: where the shipped routes differ from the pattern

- **Access grant `POST`** answers `201` with `Location` for every outcome the owner states: `APPLIED`, `ALREADY_ACTIVE`
  and `CONFLICT` (`contracts/counterparty-access-change.ts:40,50`; `ingress/counterparty-access-change-ingress.ts:61`).
- **Invitation create** answers `201` for `CREATED` and `200` for `ALREADY_PENDING`, so two success statuses exist for
  one `POST` (`contracts/counterparty-invitation.ts:271-272`; `ingress/counterparty-invitation-ingress.ts:221-222`). The
  invitation answered for `ALREADY_PENDING` is the pending one to the same contact, whatever its permissions, scope or
  storefront (the operation's purpose, `contracts/counterparty-invitation.ts:304`).
- **Address add** answers `201` with `Location` for `ADDED` and for `REUSED`, where an equal saved address already
  existed and nothing was added; Retail and Counterparty share the schema
  (`contracts/retail-address-book.ts:60`; `ingress/address-book-changes.ts:158`).
- **`Location` does not always name a readable resource.** The `Location` of an invitation create and of a resend is the
  invitation path without the `scope` query that the invitation read requires
  (`ingress/counterparty-invitation-ingress.ts:170,208,260`; `contracts/counterparty-invitation.ts:99-101`). The
  `Location` of an access grant is `…/access-grants/{grantId}`, where only `DELETE` exists
  (`ingress/counterparty-access-change-ingress.ts:58-61`). The `Location` of a resend names the invitation, because
  no `deliveries` item can be read.
- **Acceptance is a `PUT` on `…/invitations/{invitationId}/acceptance`**, answers `200` and has no `Location`
  (`contracts/invitation-acceptance.ts:87`; `ingress/invitation-acceptance-ingress.ts:80`). It is not a created
  `acceptances` item.
- **The consent `PUT` is not idempotent for `GIVEN` on a consent that is given.** Privacy refuses it like an unknown
  consent (`app/verticals/privacy/src/services/own-consent.service.ts:537-547`), and the edge answers
  `404 CONSENT_NOT_FOUND` (`ingress/owner-outcome-mapping.ts:171`; `contracts/error-catalogue.ts:152-158`). The consent
  list declares no `ETag` and no single consent can be read; the revision a change states in `If-Match` is the
  `revision` field of the list body (`contracts/retail-consents.ts:62`). The `ETag` of a consent change answer is that
  revision plus one, computed by the edge (`ingress/retail-consent-change-ingress.ts:52`).
- **A replayed stale change answers `409`, the first send `412`.** A stale `If-Match` answers `412` on the first send;
  on the 16 lookup routes, when the owner's record of the change is `REJECTED`, the repeat keeps the owner's conflict as `409`
  `ACTION_REVISION_CONFLICT` (`ingress/owner-outcome-mapping.ts:378-390`; the test
  `app/verticals/commerce-storefront-api/tests/unit/change-semantics.test.ts:336-347`). The catalogue declares both
  statuses for the code (`contracts/error-catalogue.ts:117-123`).

## Addition of 10 December 2026: Guest session

**Historical wire contract; the separate issuance route was retired in #2280.** See the amendment below.

Decided by the implementing agent under owner delegation, not approved by a Product Owner. The delegation allows exactly
one additive change of the frozen interface; no existing route, field, status or error code changes, and a request
without the new header is answered as before. The [As built](#as-built) counts describe the state before this addition
and before the three [questions](#amendment-questions-proposed): the definition now holds 55 operations, 10 of them
`POST` (3 of those are questions), and 25 changes.

- **Route.** `POST /storefront/v1/guest-sessions` (route key `guest-sessions.issue`, Channel `B2C`, no customer session,
  `Idempotency-Key` required, no body fields) runs Customer Context's Action
  `commerce.customer-context.issue-guest-session` as the storefront workload and answers `201` with `guestSessionRef`,
  `issuedAt`, `expiresAt` and `channel`. A repeat with the same key answers the recorded session. Like the others named
  under [As built](#as-built), its `Location` names no readable resource.
- **Header.** `ontos-guest-session` is optional and read only on the anonymous Variant price and availability. A value
  that is not a session reference, or a session Customer Context does not hold current for this Tenant, company and
  Storefront (unknown, expired or revoked), is `400 REQUEST_INVALID`. Customer Context not answering is not that
  refusal: the price is `INDETERMINATE`, as without the header.
- **What is verified.** Tenant, selling Legal Entity (the scope of the record), Storefront, session identity, issue
  time, expiry time and revision. The record holds no personal data and identifies no person. The session lives as long
  as the deployment's `ONTOS_GUEST_SESSION_LIFETIME` says; there is no default in a deployment.
- **Revocation** is Customer Context's Action `commerce.customer-context.revoke-guest-session`, for an operator. It has
  no Storefront route.

## Amendment, 19 December 2026: Guest continuity and purchase operations

The Product Owner chose the Q2 A direction in #1906: keep one-hop customer delegation and compose purchase
operations within OntOS as required by [ADR-0041](0041-storefront-principle-of-one-endpoint.md#customer-bound-purchase-composition).

- `POST /storefront/v1/guest-sessions` is no longer published (merged #2280; the
  [retired-route test](../../app/verticals/commerce-storefront-api/tests/unit/storefront-openapi.test.ts) expects 404).
  The remaining optional Guest reference on supported display reads does not establish Cart authority.
- On the first purchase operation requiring Guest continuity, the OntOS application operation obtains it internally
  through Customer Context's existing `commerce.customer-context.issue-guest-session` Action or verifies the
  existing continuity. The externally meaningful result includes the required continuity under the approved
  contract. Public browsing stays session-free; no Guest Principal, second issuer, public preparatory endpoint,
  or client-side orchestration is introduced. This is target behavior (#1931, #1974, #2112, #2171), not a claim
  that Cart routes are implemented.
- For signed-in operations the edge issues fresh, audience-specific customer assertions directly from the verified
  session when required. An invalid customer session must not fall through to Guest for a purchase operation.
  Application identity alone never supplies a signed-in customer's authority.

New Cart or Checkout routes still require the D24 owner's approval of the concrete compatible REST/OpenAPI change
under this ADR. No route, field, role or delegation pair is added by this documentation amendment.

## Amendment: Questions (proposed)

> **Status.** `proposed` by #1599. Decision 2 says "`GET` reads, `POST` creates on the collection"; this amendment
> adds one exception to it and takes effect only when the owner of this ADR accepts it. When it is accepted, decision
> 2 gains "(except a question, decision 8)" after "`POST` creates on the collection".

The Storefront API gains three reads whose input is free text a customer typed: a Product listing with a query,
filters, facets and sort; a full search over Products, Categories and Content; and suggestions for a prefix. Such a
question must never appear in a URL, a header, a correlation id or a log. The edge redacts URL parameters in its own
diagnostics, but it cannot redact the access logs of the storefront's HTTP stack, proxies, load balancers or CDNs. A
read is a `GET` whose selectors travel in the URL, and a `POST` creates, so no form of this ADR fits.

8. **Questions.** A read whose input contains free text a person typed (a search query, a suggestion prefix) is a
   question. A question is a `POST` of the whole question as one strict JSON body to a plural noun that names the
   kind of question. It reads and changes nothing:
   - It answers `200` with the result. Never `201`, never `Location`; no resource is created or kept.
   - It takes no `Idempotency-Key` and carries no `ETag` or `If-Match`. Asking again is asking again.
   - Everything that belongs to the question travels in the body, filters, sort, locale, page size and the
     continuation cursor included. The endpoint has no query-string schema; a path holds no part of the question.
   - The question appears nowhere else: not in the path, the query string, a response header, a Problem, a span
     attribute or a log line. On a question route the edge always generates the correlation id and starts a new
     trace, ignoring an inbound `x-correlation-id` and trace context, so a storefront cannot copy the question into
     them.
   - Only `publicRead` handles a question, in a `read` entrypoint, and a group that publishes a question publishes
     only `publicRead` routes.
   - A read whose selectors are ids, codes, enumerations or a cursor alone stays a `GET` with a typed query schema.
     A question is the exception for typed text, not a second style of read.

   | operationId          | Route                                    | Answers                                        |
   | -------------------- | ---------------------------------------- | ---------------------------------------------- |
   | `search.list`        | `POST /storefront/v1/product-searches`   | ranked, faceted Product listing                |
   | `search.full`        | `POST /storefront/v1/searches`           | Products, Categories and Content for one query |
   | `search.suggestions` | `POST /storefront/v1/search-suggestions` | suggestions for a prefix                       |

   A stale continuation is `409` `SEARCH_RESTART_REQUIRED`; an unavailable Search is `503` `SEARCH_UNAVAILABLE`
   (retryable). Neither Problem repeats the question.

**How it is held.** The definition states a question once: a guest endpoint (`publicRead`) sent as `POST`. The edge's
route table derives `body: 'question'` from it (`api/ingress/channel-routes.ts`), and that one fact drives the
generated correlation id and the new root trace (`channel-gateway.ts`, `request-identity-seam.ts`). The boundary
gate (`app/scripts/channel-ingress-boundary.mts`) still requires a `write` entrypoint for every `POST`, `PUT`,
`PATCH` and `DELETE`, except a `POST` that declares a `payload` and no `query` in a group whose ingress declares
`read` and whose every handler is `publicRead`. Nothing changes in the success status (form-based: every
`publicRead` answers `200`), the server guard (it keeps a bounded JSON body of every published `POST` path), the
OpenAPI generator or Swagger: the operations appear as `post` with a request body and a `200` response, and their
purpose says they are questions.

**Options considered.**

1. `GET` with the question in the query string. Rejected: the question lands in the URL and in every hop's access
   log, which OntOS cannot redact; faceted filter sets also run into URL length limits.
2. `GET` with a body. Rejected: RFC 9110 gives content in a `GET` no defined meaning, intermediaries may drop it,
   the pinned server guard drops it by design, and OpenAPI 3.1 tooling does not describe it.
3. The HTTP `QUERY` method. Rejected for now: `OpenApi.fromApi` writes it under an uppercase `QUERY` key, invalid in
   OpenAPI 3.1; Swagger UI cannot render it; storefront clients, proxies and CDNs do not handle it uniformly. If the
   definition moves to OpenAPI 3.2, questions can become `QUERY` without changing their bodies.
4. `POST` creates a search resource (`201` + `Location`), then `GET` reads it. Rejected: it stores the customer's
   question with retention and erasure obligations, and adds a write, a key and a round trip to every keystroke of
   suggestions (p99 budget 300 ms uncached).
5. Encode or encrypt the question into the URL. Rejected: the ciphertext is still a per-question value in every log
   and needs a key and its rotation.

**Consequences.** Three `POST` routes are reads; a storefront may repeat them freely. HTTP caches do not store them
(no explicit freshness, no `Content-Location`), so any cache of Search answers lives inside OntOS and never counts
toward the uncached budgets. The gate admits exactly one exception bound to one fact, and it cannot be used for a
read whose selectors are not typed text.

## Amendment of 11 December 2026: scoped Content and the host binding read

> **Status.** Built, not yet confirmed. Both changes are additive and stay inside `/storefront/v1`: no route, field or
> answer of the v1 that shipped changes its meaning, and the compatibility baseline accepts both as additive. The
> owner of this ADR confirms the exact diff before any pull request. Every contract, OpenAPI, baseline, example,
> document and edge-route change of this amendment is in commits whose subject starts with `rest:`.

**1. `contentScope` on the five Content reads (#2231).** D23 reads Content for the Tenant, a Channel or one Storefront,
and the frozen v1 reads the Tenant's only (`TENANT_CONTEXT = {}`). The five Content `GET`s gain one optional query
parameter, `contentScope`: `TENANT`, `CHANNEL` or `STOREFRONT`.

- **Absent means `TENANT`**, so the request an old client repeats is the request it always sent: same context, same
  delegation, same cursor bytes, same answer. A cursor the v1 sealed still opens.
- **The client names no application and no Channel.** The Channel is `Ontos-Channel` and the application the token's
  own; a query parameter that names either is refused as `REQUEST_INVALID`, as is an unknown, empty or repeated
  `contentScope`. A scope is read as itself: a Channel or Storefront read never falls back to the Tenant's text or to
  another scope's, and a scope with no selection is the owner's own `CONTENT_NOT_FOUND`.
- **Delegation follows the scope.** `TENANT` is delegated with the `tenant` scope as before; `CHANNEL` and `STOREFRONT`
  with the `subject` scope and the context `{channel}` or `{channel, storefrontAppId}`, the application taken from the
  verified token and the Channel from the header. Registry's Current application and Channel check runs on every
  request, before any Content call, and is not weakened.
- **Cursors bind to the scope.** A non-Tenant cursor is sealed for the scope and the Channel as well as the
  application, company, language, use and Market it already bound; a cursor of another scope, Channel or Storefront is
  `REQUEST_INVALID`. A cursor the v1 issued carries no scope and opens only for the Tenant.
- **Change positions bind to the scope too.** Content's change position is one Tenant counter and Content accepts a
  position in any context (#2230). A position a storefront kept for another Storefront or Channel must nevertheless be
  refused at the edge. For a non-Tenant scope the edge therefore issues a position as a whole number: the owner's
  position in the high bits and a 20-bit keyed check of the position, Tenant, application, company, scope and Channel
  in the low bits, keyed by the edge's cursor key. A position that does not carry the check of its own scope is
  `REQUEST_INVALID`; `0`, the start of any feed, is accepted everywhere. The Tenant's position stays the plain owner
  number. This departs from the proposal text, which kept positions plain; it is one module
  (`content-position.ts`) and one commit, so the owner can veto it without touching the rest. It is stateless: no
  position is stored. Every position-bearing answer of a scope states it in this form: a scoped list page, a scoped
  feed and each change in it, and the `changePosition` of a scoped point read (exact, Product and Variant), so the four
  agree about what the field is and none states the owner's raw counter. `0` is stated and opened as `0` everywhere, so
  "no change yet" stays recognisable. What the seal is not (review of #2231): it is a correctness guard, not
  authentication. The check is 20 bits (a guess succeeds with probability 2^-20 per request, and only the holder of the
  credential can try, to reach a state `after=0` reaches anyway); the owner's counter is the high part and stays
  visible, as the Tenant feed always showed it; the binding includes the selling legal entity, so a storefront with
  several keeps one position per entity and scope, as it keeps one cursor; and the key is `ONTOS_STOREFRONT_CURSOR_KEY`,
  so a rotation refuses every position held (`REQUEST_INVALID`, the client restarts from `0`). Beyond about 8.6e9 changes
  of one Tenant a scoped feed answers `503`.
  **Open decision for the product owner:** a position the edge cannot open is `400 REQUEST_INVALID`, as a cursor is. A
  position is durable where a cursor lives 30 minutes, so `409 CONTENT_CHANGES_RESTART_REQUIRED` ("discard it and start
  over") may be the better answer after a key rotation. Conservative default: `400`, documented for consumers as
  "restart from `0`"; changing it is one mapping in `positionsOf`.
- **A Storefront the owner no longer confirms is `403` `STOREFRONT_NOT_CURRENT`.** For a scoped list page or change
  feed, the owner's `404` means the Storefront is no longer confirmed for the Channel; the storefront stops serving that
  scope. For the Tenant the mapping is as before. An unavailable owner is `503` `CONTENT_UNAVAILABLE` for every scope
  and never reads as missing.
- **B2B is not opened.** The Content routes stay `B2C`; a B2B request of any scope is `403`
  `STOREFRONT_CHANNEL_FORBIDDEN` before an owner is called.

**2. `GET /storefront/v1/host-bindings` (#1568).** A storefront backend must prove that the hostname it serves, its
configuration and the client credential the API verified all name the same application and Tenant, and no public field
says so. The new read, route key `host-bindings.read`, takes no parameter and uses the authentication and headers of
the other business reads, for `B2C` and `B2B`.

- It answers only the caller's own application: `storefrontAppId`, `storefrontApplicationId`, `tenantId` and its Current
  bound hosts, each with its binding `revision`, ordered by `host`. A released host is not listed; there is no history,
  no other application and no other Tenant. `tenantId` is an addition to the proposal's field list: the
  same-Tenant leg of the proof needs it, and it is the Tenant of the verified credential.
- The edge relays the credential's own identity to the Storefront Registry's `storefront-application-hosts` read with
  the `tenant` delegation (the read states no Legal Entity). The Registry read gains the `accessActor` declaration that
  admits only this edge; without it the Registry answers `read_permission_denied`, which the composed test shows.
- An answer about another Tenant or application than the verified token's is never relayed
  (`503` `AUTHORIZATION_UNAVAILABLE`). An application that is not ACTIVE, or a client with no binding, is `403`
  `STOREFRONT_NOT_CURRENT`; a Registry that cannot answer is `503` `AUTHORIZATION_UNAVAILABLE`, never an empty list.
  The typed failures are the existing catalogue; nothing is cached. The read has no selector, so any query member is
  `REQUEST_INVALID` (as on the Content routes), and `host` is the Registry's normalized form (lower-case ASCII labels,
  no port), which the schema states as a pattern and the answer orders by code unit.
- The edge cannot tell a suspended from a retired, draft or never-bound application: all are `STOREFRONT_NOT_CURRENT`,
  as the Registry read gives no lifecycle to a caller and the public API deliberately hides it. **Open decision for
  the product owner:** adding `lifecycle` to the answer would let the gate say "suspended" and "retired" apart; without
  it the gate says "not admitted" (a configuration answer, never retried) apart from "owner unavailable" (undecided).
- The storefront side (`@app/storefront-foundation/host`, `/d24`) serves a host only when the profile approves it, the
  answer's application and Tenant are the profile's own, and the host is listed as Current. Any other answer, and any
  failure to answer, admits nothing and fails before data. A host the profile does not approve is refused without a
  call. The gate keeps two failures apart: the API refusing the client (`STOREFRONT_NOT_CURRENT`,
  `STOREFRONT_AUTHENTICATION_FAILED`) is a refusal, answered as a configuration problem and kept with the API's own code
  for the diagnostic, and only an owner that could not answer is unavailable (undecided, retried).

**Options considered.**

1. A new versioned route set for scoped Content (`/storefront/v2/...`). Rejected: a second surface of five routes to
   keep equal to the first, for a field a v1 client can ignore.
2. A scope in the path (`/scopes/{scope}/contents/...`). Rejected: it renames existing routes and their cursor and
   caching behaviour for every client, where an optional parameter changes none.
3. Let the client state `storefrontAppId` and `channel`. Rejected: the application and Channel are the credential's
   and the header's, and a stated one is a selector the owner would have to distrust (ADR-0039).
4. Leave change positions plain. Rejected for the reason above: Content accepts a position in any context, so only
   the edge can refuse another Storefront's.
5. For the host proof, deployment configuration supplied by the operator. Rejected: it cannot show that the hosts belong
   to the verified client, and F15 would stay partial.

**Consequences.** Five operations gain an optional parameter and one operation is added; OpenAPI, the baseline, the
examples and both Storefront API documents change with them. A non-Tenant change position cannot be compared or
incremented by a storefront, only kept and returned. The Registry owner reviews the added `accessActor`.

## Amendment, 20 December 2026: the Guest preview question

> **Status.** `accepted` by the product owner on 20 December 2026, as the answer to question 1 of the #1599 delivery
> (Commerce Search): ship the Guest preview route in this pull request, built with Effect HttpApi and documented in the
> REST documentation Effect generates. Nothing is posted on GitHub. This is the approval of a new route that this ADR
> requires.

A staff member preparing a search configuration draft sees what a Guest would be answered under the draft next to what
Guests are answered now, on the real storefront, without any key leaving its service. Commerce Search issues the staff
member a single-use receipt for one exact request; only the storefront edge presents it, as the storefront backend's
Guest question.

- **Route.** `POST /storefront/v1/search-previews`, operationId `search.preview`, a question in the form of
  [decision 8](#amendment-questions-proposed): `publicRead`, actor `guest`, Channel `B2C` only, the whole question as
  one strict JSON body (`executionNonce`, `revisionId`, `receipt`, `query`, `locale`, optional `limit` and `explain`),
  answering `200` with `empty_query`, `comparison` (live and proposed: group order, Product ids, total) or
  `explanation`.
- **No new problem code, header or status.** A receipt Commerce Search refuses (foreign, used, expired or issued for
  another request) answers the existing `403` `STOREFRONT_NOT_PERMITTED`; the route declares the existing anonymous
  Search codes.
- **Not a storefront search read.** The edge relays it to Commerce Search's `guest-preview` read on a fresh
  delegation, never on the short-lived read assertion of the
  [ADR-0034 amendment of 11 December 2026](0034-commerce-storefront-api-edge.md#amendment-11-december-2026-the-storefront-search-read).
  Nothing is cached; the answer carries `cache-control: no-store`.
- **The receipt.** It lives 30 seconds, is used once and is sealed to the Tenant, the selling company, the release and
  the exact request, not to a correlation id: the edge generates its own correlation id for every question.
- **Interface.** The Storefront OpenAPI document, the released contract baseline and the consumer table are
  regenerated from the definition and gain this one operation only; every other operation is unchanged. Every
  deployment's `ONTOS_STOREFRONT_ROUTE_LIMITS` holds a `search.preview` entry with at least 2 owner attempts (the
  Current-application check at Storefront Registry and the Commerce Search read).

## Amendment, 20 December 2026: signed-in preview audiences (OD2)

> **Status.** Taken by the #1599 delivery as decision OD2 on 20 December 2026 (the preview route may serve a signed-in
> Retail shopper or business buyer) and reported to the owner. It widens the preview question of the amendment above
> by optional members only.

- **Audiences.** `search.preview` serves the Guest and a signed-in Retail shopper on `B2C` and a business buyer on
  `B2B` (actors `guest`, `retail`, `b2b`). The body gains the optional `retail` (`marketId`, `retailProfileId`) or
  `b2b` (`counterpartyId`, `marketId`) selection of Full Search, never both; the route gains the optional
  `Ontos-Customer-Session`, required with either, and the Customer Context codes of Full Search. A body without them is
  the Guest question, answered as before; the B2B Channel has no Guest question.
- **The selection is the customer's, never staff authority.** Commerce Search seals the selection's channel, Market and
  profile or company into the receipt. The edge proves the selection under the presented session through Customer
  Context, as for Full Search, and Commerce Search admits that proof only for the sealed profile or company.
- **Refusals.** A receipt Commerce Search refuses still answers `403` `STOREFRONT_NOT_PERMITTED` for every audience; a
  session that does not hold the selection answers the `403` `PROFILE_ACCESS_DENIED` of Full Search.
- **Interface.** `search.preview` needs at least 3 owner attempts (Storefront Registry, the Customer Context proof,
  Commerce Search); a deployment set to 2 raises it before this release starts.

## Amendment, 25 December 2026: warehouse display

> **Status.** Accepted by the product owner on 25 December 2026 for the v1 OpenAPI definition and released baseline.

The `storefront-catalog-reads.inventory-on-hand` request body gains an optional `display`. The shared catalogue
answer used by `storefront-merchandise.records`, `records-currency`, `customer-orders` and `customer-orders-currency`
gains an optional `warehouseDisplay` telling the storefront which display to request. Both fields accept only
`availability` (show availability without counts), `quantity` (show counts) or `hidden` (omit warehouse stock).
No route or required field changes. The catalogue reports the effective choice, not the shop's settings.

## Amendment, 26 December 2026: catalogue reads for the demo storefronts

**Scope.** The move from the demo Merchandise copy to the owning modules needs four additive B2C questions
on the demo branch. This does not change the main branch's published interface or authorize a shop cutover.
Each is a `POST` below `/storefront/v1/catalog-reads/` with a strict JSON body. Existing routes are unchanged.

- `product-facts` returns the displayable facts and links for up to 24 exact Products. Catalog must confirm
  readiness and Assortment must allow visibility. Never substitute staff data for a missing display fact.
- `product-groups` keeps a curated public grouping separate from Product and Variant ownership. A scan covers
  at most 24 members. Return only eligible selections, not the membership of a hidden group. A continuation
  can follow an empty page. Discard earlier fragments on `SEARCH_RESTART_REQUIRED`.
- `prices` asks Pricing and Tax for display amounts for up to 30 selections. A personal question requires
  the portal session; no anonymous price substitutes for failed customer authorization.
- `stock` asks Availability about up to 30 selections. Missing evidence is `UNKNOWN`, never a numeric balance.

These questions do not grant purchase authority, reserve stock or supply an Order price. The deadline stays
at ten seconds per question. Batch by owner, not one call per Variant. Registry admission counts towards the
four owner attempts for each facts, grouping or stock page and the nine attempts for a personal price page.

## Amendment, 29 December 2026: AKROS checkout on the demo branch

**Scope.** The AKROS acceptance criteria for pricing, delivery and payment (§§9, 15–19) require the following
extensions to the existing demo Merchandise and Orders operations. This is a demo-branch contract, not a
change to the main branch's published interface or authorization to switch a live shop. No route, status,
header or error code changes. Existing request shapes remain valid.

- The `records` and `customer-orders` answers, including their currency-aware versions, can carry the offered
  `parcelTariffs` and `pickupBranches`. An order can retain a `pickupBranch`, a shipment `requiresReview`
  flag and the customer's `shipTogether` instruction. Both `place` operations accept the branch and delivery
  instruction. The owner checks the offered branch, carrier availability and charges at placement.
- `customer-carts` and `save-carts` can retain `lengthMm`, `parcelWeightGrams` and `priceGroupStamp` per line.
  They are not order claims: the server requotes from current item measurements and customer pricing.
- A `storefrontPaymentOrder` lookup on either `records` operation can identify the transaction by `providerRef`
  as well as the order number. A previous attempt must belong to that order and match its currency and amount.
  The private attempt history is not part of the answer. A lookup never confirms payment.
- Cart saves and order requests accept up to 200 lines, so imported carts can be requoted and placed intact.
  A tariff's `weightLimitScope` distinguishes a shipment from a parcel; a parcel limit needs packing evidence.
- A TOPTRANS `fromMinor` is an estimate, not a charge. The order result carries `shippingFromMinor` with
  `shippingPriceMinor` zero. Placement must acknowledge the estimate (`expectedShippingFromMinor`) and
  the quoted shipping and payment charges. A pending order shows goods only; `toptrans` on the status
  answer distinguishes that subtotal from a final total once the agreed freight is booked.
- The existing order operations accept `ChangeStorefrontPayment` after a registered failed or cancelled
  Comgate attempt. The original guest proof or the proven customer account is required in the same market.
  With no `confirmation`, the owner quotes `paymentAlternatives` without writing. Confirmation repeats the
  method, fee and total; the owner checks the order again before booking. A verified late card settlement
  before handoff replaces the unpaid COD and removes only its booked fee. After handoff or cancellation
  the owner records the receipt for accounting without changing the sale or initiating a refund.

## Amendment, 29 December 2026: the Cart Voucher on the demo branch

The requested Guest Cart fix needs one optional response field on the existing `GET /carts/current` route.
The held `choices.vouchers.cartVoucherId` identifies a choice, not a saving. Only the freshly verified
`amounts.voucher` states its effect: `NOT_APPLIED` or `APPLIED` with a positive exact `discount` (`amount`,
`currencyCode` and `amountBasis`: `GROSS` or `NET_TAX_EXCLUSIVE`). The amount is the allocation for the
whole-Cart Voucher alone. It is already reflected in the priced lines, total and applicable Tax. The storefront
must neither deduct it again nor estimate it from successive Cart totals. No statement means no verified
outcome, not a zero discount. No typed code or internal proof is returned.

This addition is scoped to the demo branch. No route, request, existing field, role, error, signed-in
Voucher switch or production rollout changes.

## Amendment, 30 December 2026: header-search suggestions on the demo branch

> **Status.** Approved by the product owner in chat on 30 December 2026: after the change was explained as a yes or
> no question, the owner answered that it had not needed asking.

A storefront answers its header search from memory instead of asking OntOS for every typed word. To fill that
memory, `storefrontCatalog.mode` of the `storefront-merchandise.records` and `records-currency` requests also
accepts `suggestions`. The shared records answer of `records`, `records-currency`, `customer-orders` and
`customer-orders-currency` gains an optional `suggestions` array: one page of the products the storefront's
listing shows, each with its active priced variants. `productsNextOffset` continues the page and `total` counts
all of them. Only a `suggestions` request fills the field.

This addition is scoped to the demo branch. No route, permission, grant, header, error or required field changes,
and existing requests and answers stay as they are.

## Amendment, 1 January 2027: homepage sections on the demo branch

> **Status.** `accepted`. Product owner Petr Glaser approved the route on 1 January 2027; the approval was relayed to the
> implementing agent in its task for issue #2466.

`GET /storefront/v1/merchandise/homepage-sections` (`storefront-merchandise.homepage-sections`) answers the sections of
stock-variant cards a storefront's homepage shows now in the market named by `marketId`. The edge states the domain
from the admitted storefront application and the customer from the portal session it has proven; the storefront names
neither. Without `Ontos-Customer-Session` the answer is a guest's, and a presented session the realm does not admit
answers `401` `CUSTOMER_SESSION_INVALID`, never a guest's answer. Merchandise resolves every request anew.

A company's buyer uses the same shop, so there is no B2B answer: the cards, their order and the stated price are the
public ones for every caller. The storefront reads a signed-in customer's or company's own price from the existing
`portal-account/catalog-page-prices` and shows no amount where that price is withheld.

This addition is scoped to the demo branch. No existing route, field, permission, header or error changes.

## Amendment, 1 January 2027: parcel measurements from the ERP on the demo branch

> **Status.** Follows the product owner's decision of 1 January 2027 on issue #2511 that Symmy sends weights and
> lengths and that delivery limits use them.

The shared records answer of `storefront-merchandise` states `weightGrams` of a product and of a variant with decimals
(7.07 g), where it was a whole number. A variant gains an optional `lengthMm`, and products and variants gain the
optional `sourceLength` and `sourceWeight`, which mark a value the ERP owns. No route, permission, header, error or
required field changes.

## Amendment, 1 January 2027: category SEO texts and product feeds on the demo branch

> **Status.** Approved by the product owner, Petr Glaser, on 1 January 2027 (#2524, #2530).

**Category SEO texts.** A category in the shared records answer of `records`, `records-currency`, `customer-orders`
and `customer-orders-currency` gains the optional `seoTitle` and `seoDescription`: the texts staff or the ERP saved.
A missing field means none is saved and the storefront uses its automatic text.

**Feed settings.** The `view` of the `storefront-merchandise.records` and `records-currency` requests also accepts
`storefrontFeeds` (`marketId`, `storefrontAppId`). The same shared answer gains an optional `storefrontFeeds` array with
the settings in force of each product feed: whether it is on, its refresh interval, link origin, excluded items and
category mapping, and when staff last asked for a run. Only a `storefrontFeeds` request fills the field.

**Feed runs.** The B2C route `POST /storefront/v1/merchandise/feed-runs` (`storefront-orders.record-feed-run`) records the
last build of one feed in one market for its administration. The storefront is the authenticated one, never one the
request names, and a run that started before the recorded one changes nothing.

This addition is scoped to the demo branch. Existing requests and answers stay as they are.

## Amendment, 2 January 2027: staff sign-in as a customer on the demo branch

> **Status.** `accepted`. Product owner Petr Glaser decided on 2 January 2027 that staff can sign in to the shop as a
> customer from the administration, fully logged; the decision was relayed to the implementing agent in its task for
> pull request #2612.

**Sign-in.** `POST /storefront/v1/portal-sessions` also accepts `staffCode` alone, in place of `email` and
`password`: the one-time code the administration opened the shop with. The realm redeems it once, within 60 seconds, for
a session of 30 minutes that is never renewed. A used, late or unknown code is the same `401` as a wrong password.

**Account.** The `authenticated` answer of `GET /storefront/v1/portal-account` gains the optional `impersonation`
(`staffName`, `expiresAt`, `testOrders`). It is present exactly while a staff member acts as the customer, and the
storefront says so on every page. The account, its company and its prices are the customer's own.

This addition is scoped to the demo branch. No route, permission, header, error or required answer field changes, and
existing requests stay as they are.

## Amendment, 2 January 2027: publication time and order-time availability on the demo branch

> **Status.** `accepted`. Product owner Petr Glaser approved both fields on 2 January 2027: `publishedAt`, merged in pull
> request #2550 (issue #2522), and `availabilityAtOrder`, merged in pull request #2558 (issue #2556).

**Publication time.** A `PUBLISHED` entry of `GET /storefront/v1/contents` (`contents.list`) gains the optional
`publishedAt`: the UTC time its published revision was last published. A storefront sorts articles by it.

**Order-time availability.** An order line in the shared records answer of `records`, `records-currency`,
`customer-orders` and `customer-orders-currency` gains the optional `availabilityAtOrder` (`inStock`, `backordered`):
how the ordered quantity split when the order was accepted. Lines without a recorded split omit it.

This addition is scoped to the demo branch. No route, permission, header, error, request or required answer field
changes, and existing answer fields stay as they are.

## Considered options

1. **Keep the generator as the source.** Rejected: a route would be stated in command-line flags, the HttpApi it
   emits and a hand-kept inventory, three places that drift.
2. **Make the owners REST as well, so the storefront token authorizes owner calls directly.** Rejected: owners would
   either trust the edge without proof of the caller, or every owner module would have to accept the storefront
   token, a security rewrite of all of them. The internal hop is what keeps each owner deciding for itself who is
   asking.
3. **Publish a `/v2` beside `/v1`.** Rejected: nothing depended on `/v1`.

## Consequences

- The Storefront API is REST while the modules inside keep `/reads` and `/actions`. A module that later moves to
  REST does so through its own generators, not through this edge.
- A route change is a change of the HttpApi definition and shows up in the committed OpenAPI document, which
  review sees.
- A Product page asks up to three resources (Product, price, availability) where one request answered before.

## Amendment, 28 December 2026: B2B customer registration company details

> **Status.** Approved by the Product Owner in the HITL decision on issue #2457 (28 December 2026) for the v1
> OpenAPI definition and released baseline.

The `customer-enrollments.start` request gains an optional `company` object with `name` (required, 1 to 300 characters),
`ico` (required Czech IČO as 8 digits) and `dic` (optional Czech VAT ID `CZ` followed by 8 to 10 digits). It is valid
only for `journey: RETAIL_SELF_ENROLLMENT`; when absent (a B2C registration) the request is unchanged. The edge
forwards the declared company details to the Commerce Portal realm with the rest of the Retail registration intent.
No route, status, header or response changes.
