# Commerce Storefront API for storefront backends

What a storefront backend (D25) needs to call the edge. Mechanics and their limits are owned by
[Commerce Storefront API](./COMMERCE_STOREFRONT_API.md); this page does not repeat them.

## Contract

| Part                                                                                                                         | Source in `packages/commerce-storefront-api-contracts`                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Routes: method, path, fields, and as annotations purpose, actor, Channel, permission, owner operations, errors, state, tests | the HttpApi group modules in `src/`, annotated with [`src/annotations.ts`](../../packages/commerce-storefront-api-contracts/src/annotations.ts)                                                                                                |
| OpenAPI 3.1 of every route, with the annotations as `x-ontos-*` extensions                                                   | [`openapi/storefront-v1.json`](../../packages/commerce-storefront-api-contracts/openapi/storefront-v1.json), served at `/commerce-storefront-api-api/storefront/v1/openapi.json`; Swagger at `/commerce-storefront-api-api/storefront/v1/docs` |
| Request and response schemas                                                                                                 | one HttpApi module per route group in `src/`                                                                                                                                                                                                   |
| Error and notice codes, `messageKey`, cs-CZ text, status, recovery                                                           | [`src/error-catalogue.ts`](../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts)                                                                                                                                            |
| Request, success and refusal examples of every route, and the token exchange                                                 | [`examples/storefront-v1.json`](../../packages/commerce-storefront-api-contracts/examples/storefront-v1.json)                                                                                                                                  |

The HttpApi definition is the only statement of the API (ADR-0037). The annotations of each endpoint are
the authorization matrix: `actors`, `channels`, `permission` and `ownerOperations`; its success schema
holds the safe fields. Unit tests compare the definition with the mounted routes, the committed OpenAPI
document with the definition, and the examples with the schemas, the annotations and the catalogue.
The examples are fictional and are not evidence that a route works in a deployment.

## Calling

1. Call from the storefront backend only. A browser never receives the client secret or an access
   token.
2. Get an access token from Shell ([token endpoint](./COMMERCE_STOREFRONT_API.md#token-endpoint)).
   It names one Selling Legal Entity and lasts 300 s.
3. Call `/commerce-storefront-api-api/storefront/v1/...` with `Authorization: Bearer <token>` and
   `Ontos-Channel`. Customer routes also need `Ontos-Customer-Session`
   ([session handoff](./COMMERCE_STOREFRONT_API.md#session-handoff)); public routes ignore it.
4. Every change needs `Idempotency-Key` (1 to 200 characters, no control characters); a read takes none, the four
   search questions sent as `POST` included. Keep the key for the same intent. Only `POST`, `PUT` and `PATCH` carry a
   JSON body, with `Content-Length`, and a new invitation delivery carries none.
5. A `PATCH`, `PUT` or `DELETE` of a versioned resource (a saved address, the default addresses), the set and
   clear of the payment term preference, the change of a Consent, and a new delivery or the revoke of an invitation
   need `If-Match` with the `ETag` the read or the change of that resource answered, for example `"3"`; for the
   payment term preference that is the `ETag` of the payment terms read, and for a Consent the `revision` of its item
   in the Consent list, which has no `ETag`
   ([REST conventions](./COMMERCE_STOREFRONT_API.md#rest-conventions),
   [what the OpenAPI document does not tell you](#what-the-openapi-document-does-not-tell-you)).
6. `x-correlation-id` and `traceparent` are optional. Quote the answered `x-correlation-id` when
   reporting a request.
7. A server call sends no `Origin`, which skips only the origin check: the application, Channel, session and
   permission checks still apply. The one published exception is
   `POST /storefront/v1/customer-enrollments`: your backend forwards the `Origin` the shopper's browser sent it, and a
   start without one is `403` `ORIGIN_NOT_ALLOWED`. Any request that carries an `Origin` is admitted only when the
   Storefront application's registration lists it (`allowedOrigins`), otherwise `403` `ORIGIN_NOT_ALLOWED` without
   CORS headers ([browser origins](#browser-origins)).
8. `GET /storefront/v1/markets` lists the storefront's Current Markets with what a storefront offers them by: the
   primary and supported locales, the display currency a visitor is priced in (absent while the Market has no Current
   Purchase Currency), the Market's state and the interval it is the storefront's. Select one with
   `GET /context?marketId=`. A storefront of more than 10 Current Markets is `503`
   `STOREFRONT_CONFIGURATION_UNAVAILABLE`.
9. Content is the Tenant's unless a read says otherwise. `contentScope=CHANNEL` or `contentScope=STOREFRONT` on the
   five Content reads opts into the Content selected for the request's Channel, or for your application in it; you send
   no application or channel value, and a read answers its own scope or a typed failure, never another scope's text.
   Keep one cursor and one change position for each scope (and for each selling legal entity) and carry neither to
   another: the edge refuses it with `400` `REQUEST_INVALID`. A scoped `changePosition`, on a point read as on a list
   page and a feed, is yours to keep and return and never to compare or add to; a `400` on `after` means discard it and
   start again from `0`, which is also what a rotation of the edge's cursor key asks of every scoped position. A scoped list page or feed answered `403` `STOREFRONT_NOT_CURRENT` means stop serving that scope.
   Without `contentScope` every Content request and answer is what it was in v1.
10. A shopper who is signed in to the Commerce Portal with an account it already holds enrolls it with
    `{"email": …, "journey": "EXISTING_ACCOUNT"}` and its portal session in `Ontos-Customer-Session`: the edge hands
    only the portal cookies to the realm, which proves the session. Without one the start is `401`
    `CUSTOMER_SESSION_INVALID`.
11. Use the B2C operation matching the storefront view. For a product send
    `GET /storefront/v1/products/%2Fprodukt%2Fvrtacka?host=obchod.example.cz`.
    For an article send `GET /storefront/v1/contents/%2Fclanky%2Fo-nas?host=obchod.example.cz`.
    Encode the full public path once as the item key. The generated client handles encoding.
    For the content collection at the site root send `GET /storefront/v1/contents?host=obchod.example.cz&path=%2F`.
    An unknown result ends the lookup. Never probe other routes.
    Authenticate with the storefront's Client Credentials token. Supply an explicit Market and seller together
    when needed. Use `context.status` to distinguish a required choice from a resolved Market. A localized `FOUND` response includes `canonicalUrl` and `alternates` alongside the requested
    `product`, `content` or collection `entries`. No preliminary Market, host, language or identity request is required.
    For required homepage texts, filter the collection with `uses=TENANT:about-us,STOREFRONT:notice`.
    The edge accepts up to 14 distinct homepage scope and use pairs. It derives the channel and application
    from the authenticated request. Missing mandatory text hides the homepage. If verifying the
    primary and all translations would exceed 15 text reads, only the primary is returned with
    `LIMIT_REACHED`. The first 16 distinct product references share a link batch across texts.
    For item reads, supply the breadcrumb requirements in `homepageUses` and request `includeHomepage=true` to receive `homepage` for a breadcrumb. Use its host and
    path only when present. The edge checks the required homepage texts in the same language
    and drops the link if the routing revision differs or the destination cannot be verified.
    For optional product notes, include up to eight distinct pairs in `productUses` using the same syntax.
    The reference storefront requests the first eight distinct configured pairs. Render only entries
    in `texts` matching the requested scope, use, language and subject. A missing or unverifiable
    optional note is omitted. Do not fetch it separately or infer that it was withdrawn.
    For a known resource use `host` and `language` with the product UUID or use key in the path.
    For a known content use also supply `contentId` and `contentScope`. Without `host`, product UUID
    reads with `locale`, content reads with `language` and paginated collection reads keep their original response schemas.
    Render verified `alternates.entries` only for `COMPLETE` at the page revision. For
    `LIMIT_REACHED` or `UNAVAILABLE` keep the primary and omit alternate links.
    Product list items may carry a verified `url`. Use the `destinations` of scoped content to render
    product links. Leave a missing link as plain text.
    Emit `x-default` only if `xDefaultLanguage` names a verified member of a reciprocal alternate set.
    For an exact Product selection pass `variantId`. Require the same id in the answer and use
    `variantParameter` for the query on the Product page. A different or retired Variant
    has no exact link. For an optional suggestion, send only `hintVariantId` and inspect
    `navigationHint`. Neither selection changes the Product canonical.
    A campaign alias outside the requested resource namespace can return `REDIRECT` after the destination
    passes disclosure checks. Follow its `canonicalUrl` on an approved origin using the stated disposition.
    This response carries no target identity or representation. Published D23 content can contain
    tenant-qualified resource references. Keep those references on the authenticated backend.
    A `FOUND` answer contains a target, language, assigned host, canonical path and revision.
    Changing the preferred host leaves existing canonicals on their current hosts until they move. Follow
    `PERMANENT` or `TEMPORARY` directly to the returned canonical address only after confirming the exact
    selection. `UNKNOWN` covers hidden and absent pages. `GONE` means explicit withdrawal. A failed owner
    call cannot establish either of those states.

    For the public purchase decision send `quantity` with the exact `variantId`. Render
    `purchase.price` and `purchase.availability` independently, respecting notices.
    A variant without a known unit has no purchase. A hint alone never requests a purchase.
    Use the returned `catalogLocale` for the selected language. Only the admitted `hostRevision`
    and public rendering settings accompany the result. No routing inventory is exposed.

The OpenAPI 3.1 document of the API is served at `/commerce-storefront-api-api/storefront/v1/openapi.json` and a
Swagger UI at `/commerce-storefront-api-api/storefront/v1/docs`; the same document is committed as
[`storefront-v1.json`](../../packages/commerce-storefront-api-contracts/openapi/storefront-v1.json).

### Headers and answers

| Request header           | When                                                                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `Authorization`          | always, `Bearer <access token>`                                                                                                     |
| `Ontos-Channel`          | always, `B2C` or `B2B`; it must be one the route admits                                                                             |
| `Ontos-Customer-Session` | customer routes, an explicit `retail` Product search and every `B2B` Search question: the Commerce Portal session cookie            |
| `Ontos-Guest-Session`    | optional on public Variant price, availability and localized product purchases                                                      |
| `Idempotency-Key`        | every change method but a Search question; `428` `ACTION_IDEMPOTENCY_KEY_REQUIRED` without it                                       |
| `If-Match`               | a change of a versioned resource; `428` `ACTION_REVISION_REQUIRED` without it                                                       |
| `x-correlation-id`       | optional, at most 128 of `A-Z a-z 0-9 _ . : -`; answered back, generated when absent; a Search question always gets a generated one |
| `traceparent`            | optional, W3C Trace Context version 00                                                                                              |

| Answer                           | Meaning                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `200` with `ETag`                | a read of a versioned resource, or a `PUT` or `PATCH` that changed one: its revision for the next `If-Match`             |
| `201` with `Location`            | created; `Location` is the path to read it at, and a created saved address also answers its first `ETag`                 |
| `204`, no body                   | removed or cleared, also when it was already gone                                                                        |
| `Idempotent-Replayed: true`      | a repeat the owner had already recorded, on some change routes only: nothing more changed ([which](#repeating-a-change)) |
| `412` `ACTION_REVISION_CONFLICT` | the resource changed since the `ETag` sent; read it again before deciding                                                |

### Product search as a signed-in customer

On the `B2C` Channel every Search question (`product-searches`, `searches`, `search-suggestions`) can name the
signed-in customer's Retail profile: include `retail` with both `marketId` and `retailProfileId` in the JSON body and
send `Ontos-Customer-Session` on **every page**. Omitting `retail` asks the public Guest question, even with a session
header. The answer holds only the Products Assortment discloses for that profile; Categories and Content stay the
public ones. This B2C selection alone grants no private access or prices. A profile the session does not hold, or
access revoked meanwhile, answers `403` `PROFILE_ACCESS_DENIED`; do not retry a refused signed-in question as Guest.
If the result includes an `exactTarget`, use that precise Variant or Package Option; a text match alone does not
select either.

For one-unit display prices, add `"pricing": "one_unit"` inside `retail` on this route only. Omit `cursor`;
all results must fit one page of 1–24 Products with at most 30 owner selections. At launch this includes price orders and
ranges: count all visible matches before `filters.price`. On HTTP 413 `REQUEST_TOO_LARGE` there are more than 24
matches: tell the shopper to narrow the search with other filters to see prices or sort or filter by price. Do not
silently drop the range or change the order; to list all matches, ask again without `retail.pricing`, a price order
or `filters.price` and show that list as unpriced. Offer only orders in `sorts` for this answer; unpriced pages offer
neither price order. Display only authorized entries
returned in each item's `prices[]`: the prices of the Product's relevant Variants and packages, and of an `exactTarget`
that choice alone. Each entry identifies `variantId`, optional
`packageId`, `quantity: "1"`, `unitId`, `amount`, `currencyCode` and `evaluatedAt` (`DISPLAY_ONLY`, `PRE_TAX`,
`PRICED`). Never substitute zero for a missing price or infer a minimum or availability yourself. The same priced
request may add `filters.price` (`{ "min": "150", "max": "500" }`, either bound optional) and `sort: "PRICE_ASC"` or
`"PRICE_DESC"` where the storefront offers them: each Product is compared by the lowest of exactly the prices it
shows, those showing none come last (ties and those by Product id) and never match a range, so an answer where no
Product shows a price is ordered by Product id and a range then matches nothing. Under a range or a stock filter
each facet count is the number of Products the answer would have with that value added under the same filters; a
group listed in `facets.uncounted` has no exact count from this answer: show its values as filters without a number,
never as zero. A Product that has no price for this customer answers `prices: []` beside the priced ones (Pricing
proved none, or none of its relevant choices can be priced): show it without a price, never as zero. No match
answers empty results; more matches, or more Variants and packages you may see, than one priced page holds answers
`REQUEST_TOO_LARGE`, so narrow the question rather than retry. The same priced question may also ask
`stock: { marketId }` in the selected Market, with `filters.stock`: the stock filter applies first and the price range
and order after it, under the answer's `metricScope` (under `MATCHING_SELECTIONS` an item then shows only the prices of
its Variants that pass the stock filter, never of a package). When Pricing alone refuses,
is out or does not answer in time, the answer is the same verified Products without any `prices[]` and with
`pricing: { "state": "unavailable" }`, whatever the cause: show them without a price and ask again later for prices.
A price range, a price order or facets with the Price facet cannot be answered then and are refused
(`CUSTOMER_DATA_UNAVAILABLE`); a refused profile, customer context or discovery proof is never answered this way.

Build the sort menu from the answer's `sorts`: the orders this storefront offers for this very question, in its
configured order. Offer exactly those and ask the chosen one as `sort`; `sort` names the order the answer has. A price
order is listed only on a signed-in `retail.pricing: "one_unit"` answer whose prices were released, so a Guest, an
unpriced question, an answer without Products or `pricing: { "state": "unavailable" }` never lists one. A question that asks `retail.pricing` or
`stock` also answers `metricScope`, the storefront's price and stock policy: under `MATCHING_SELECTIONS` the prices
and stock belong to the Variants and packages that match the question, so a Variant name can label them; under
`PRODUCT_LEVEL` they belong to the whole Product, so show the lowest price as "from" and never present a price or a
stock state as that of the Variant a filter names. Each price and each stock line names its own Variant or package,
and an `exactTarget` shows that choice's price alone under either policy.

### Search as a business buyer

On the `B2B` Channel every Search question (`product-searches`, `searches`, `search-suggestions`) names the one
company the signed-in representative acts for: include `b2b` with `counterpartyId` and `marketId` in the JSON body and
send `Ontos-Customer-Session` on **every page**. The B2B Channel has no anonymous question, and `b2b` is refused on
`B2C`. The company is only a selection: Customer Context proves on each request that this session acts for it on this
storefront and Market, and a company it does not hold, or a grant revoked meanwhile, answers `403`
`PROFILE_ACCESS_DENIED`; never retry it as Guest or as another company. The answer holds only what that company may
see; Categories and Content stay the public ones. There are no prices, so `b2b` never combines with `retail`, a price
range or a price order. A cursor issued for another company, or for a result no longer served, answers
`SEARCH_RESTART_REQUIRED`; an unavailable verification answers `SEARCH_UNAVAILABLE`, never an empty result.

### Preview of a search configuration draft

A staff member authorizes one exact request through `staff-preview-authorize` in Commerce Search.
On `B2C`, the storefront backend sends the receipt and the same request to `POST /storefront/v1/search-previews`
without a customer session for Guest. For signed-in tests, authorize `audience` with `channel: "B2C"` and the
`retail` fields (`marketId`, `retailProfileId`), or `channel: "B2B"` and the `b2b` fields (`marketId`, `counterpartyId`).
Send the matching `retail` or `b2b` object and `Ontos-Customer-Session` of the test account. The session must hold
that profile or company now; staff permission never substitutes for it. No prices or stock are requested. The receipt works once within 30 seconds. A second use returns `403 STOREFRONT_NOT_PERMITTED`.
The answer compares live and draft results, explains one Product on both sides, or reports `empty_query`.

### Browser origins

A browser calls the storefront's own backend (BFF), and the backend calls this API with its registered identity. That
is the only supported path. The client secret and the access token stay on the backend, which also keeps the
customer's portal session apart from its own credential. Calling this API straight from a browser would need the token
there, so it is not supported, whatever origins are registered.

The edge accepts an `Origin` only when the Storefront application's registration lists it
([ADR-0039](../../../docs/adr/0039-storefront-access-is-allowlisted-by-registry-registration.md), still proposed; this
section states what the edge does). An operator states the list with `register-storefront-application` or
`revise-storefront-application` (each revise states the whole set), as normalized `https://host[:port]` origins, at
most 20; `http://` only for `localhost` and `127.0.0.1`. A revised list applies to the next change; a read
can use the previous one for up to five seconds.

| Operation                                                                                         | Published                      | `Origin`                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /storefront/v1/customer-enrollments`                                                        | yes                            | Required: forward the one the shopper's browser sent. The edge relays it to the Commerce Portal realm, which checks it again against its own trusted origins, so a listed origin the realm does not trust is still `403` `ORIGIN_NOT_ALLOWED`. |
| Every other operation of this API, `GET /storefront/v1/customer-enrollments/{attemptId}` included | yes                            | Send none. It is not needed, and the edge relays it to no owner.                                                                                                                                                                               |
| Read, resume and restart of the customer's current enrollment, profile edits, password change     | no, ADR-0039 only expects them | Not decided. Do not build on it.                                                                                                                                                                                                               |

Forward the header of the request you are answering, after your own origin and CSRF checks. Never build it from the
host name, a configured value or another header a browser can set. An `Origin`, a CORS header and a successful preflight
are no authentication and grant no permission: the token, the client binding, the customer's session and the owner's
permissions still decide.

```http
GET /commerce-storefront-api-api/storefront/v1/markets
Authorization: Bearer <access token held by the backend>
Ontos-Channel: B2C

200 OK, without CORS headers
```

```http
POST /commerce-storefront-api-api/storefront/v1/customer-enrollments
Authorization: Bearer <access token held by the backend>
Ontos-Channel: B2C
Idempotency-Key: <key of this enrollment>
Origin: https://obchod.example.cz
Content-Type: application/json
Content-Length: <byte length, set by your HTTP client>

{"displayName": "Jana Ukázková", "email": "jana@example.cz", "password": "fictional-password-1"}
```

The password has 12 to 128 characters. A start for an existing account also needs the customer's portal session.

| `Origin` of that enrollment                         | Answer                                                                             |
| --------------------------------------------------- | ---------------------------------------------------------------------------------- |
| listed in the registration and trusted by the realm | `201` with `Location` and `Access-Control-Allow-Origin: https://obchod.example.cz` |
| not listed, for example `https://evil.example`      | `403` `ORIGIN_NOT_ALLOWED`, without CORS headers; the realm is not asked           |
| missing                                             | `403` `ORIGIN_NOT_ALLOWED`; the realm is not asked                                 |

An admitted request that carried an `Origin` is answered with `Access-Control-Allow-Origin: <origin>`, `Vary: Origin`
and `Access-Control-Expose-Headers: ETag, Location, Idempotent-Replayed, x-correlation-id`; there is no credentials
mode. An `OPTIONS` preflight of a published path answers any well-formed origin with the path's methods, the request
headers above and `Access-Control-Max-Age: 600`. It carries no token and checks no registration; only the real request
does.

### Repeating a change

Repeat a change only when it got no answer at all, or when the answer's `code` says so. `ACTION_COMMIT_UNCONFIRMED`
(`503`, `resolution: "RETRY_READ"`, `retryCommand: true`) says it: the change may or may not have happened. Status `503`
alone does not; read the `code`. The repeat is the same request in every part: the original `Idempotency-Key`, body,
path and selectors, Channel, customer and selling company, and the same `If-Match` where the first send had one
([mechanics](./COMMERCE_STOREFRONT_API.md#repeating-a-change)). It is never applied twice.

| Answer                                      | Next step                                                                                                                                                                                                            |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| none, or `503` `ACTION_COMMIT_UNCONFIRMED`  | Repeat the same request with its original key.                                                                                                                                                                       |
| `409` `ACTION_ALREADY_COMMITTED`            | `resolution: "REFRESH_GOVERNED_READS"`, `retryCommand: false`: read the Current state and do not send the change again.                                                                                              |
| `503` or `504` `ACTION_SERVICE_UNAVAILABLE` | Do not conclude that nothing changed: an enrollment can have created the account already. Repeat with the original key when `retryable` is `true`. A `504` was not forwarded, so repeat it also without `retryable`. |
| `422` `ACTION_IDEMPOTENCY_CONFLICT`         | The key already belongs to another content. Nothing ran. A new intent takes a new key.                                                                                                                               |
| `412` `ACTION_REVISION_CONFLICT`            | The `If-Match` is stale. Read the resource again and let the customer decide; that is a new intent with a new key.                                                                                                   |
| `409` `ACTION_REVISION_CONFLICT`            | On a repeat, the owner restates the refusal it recorded. Do as for `412`.                                                                                                                                            |

On the 16 saved address and access routes the edge first asks the owner what it recorded under the key: a recorded
change is answered from that record, with `Idempotent-Replayed: true`; one it never recorded is forwarded, and applied
at most once; one still running is waited for. On the other eight the owner, or the Commerce Portal realm for an enrollment, decides from its
own idempotency.

The key's content is not always compared first. A withdrawn permission, an invitation secret that opens nothing
(`404` `INVITATION_NOT_FOUND`), and the edge's read for the payment term preference (`412`, `422`
`ACTION_INVALID_INPUT`, or `204` of a clear) can decide before `ACTION_IDEMPOTENCY_CONFLICT` does. A recorded change is
not answered again to a customer who has since lost the permission: the repeat is `403` `ACTION_PERMISSION_DENIED`, or
`409` `ACTION_ALREADY_COMMITTED` where Core withholds the saved reply.

No published change answers a proposal waiting for approval. A customer who may only propose the change is refused `403`
`ACTION_APPROVAL_REQUIRED`, and nothing changes.

**Do not rely on `Idempotent-Replayed` alone.** Eight of the 24 change routes are not on that list, and the header
means something different on each (the table is under
[what the OpenAPI document does not tell you](#idempotent-replayed-on-each-change-route)):

- The repeat of an invitation create, a new delivery, a revoke or a Consent change is answered by the owner from its own
  idempotency and carries no `Idempotent-Replayed`, although the definition declares the header on the Consent change.
- The repeat of a preference clear carries none either. While no preference is held, as after a clear that committed,
  the edge answers `204` itself without asking the owner about the key. If one was set since, a stale `If-Match` is
  `412`; otherwise the owner decides.
- The repeat of an invitation acceptance carries it only when the owner says it replayed the claim.
- The repeat of an enrollment start under its key is `200` `EXISTING` with it: the realm answers the enrollment its
  first send started and starts nothing. An equivalent start under another key is `200` `EXISTING` without it.
- The repeat of a preference set that changed something is the owner's saved reply and carries it while that term is
  still the preference; a set that answered `UNCHANGED` never does. The edge's read decides first: a term no longer held
  is `422`, and one still held but no longer preferred is `412` when the revision is stale.
- On the 16 looked-up routes the header is set before the change is forwarded, so an answer that ends in `429`, `503`
  or `504` can carry it although nothing was replayed in that answer. A recorded reply that Core no longer keeps answers `409`
  `ACTION_ALREADY_COMMITTED`, not the original outcome.
- The key is scoped to one owner Action: the same key on a route of another Action is a new change, not a conflict.
- A stale `If-Match` is `412` on the first send, and its repeat is `409` `ACTION_REVISION_CONFLICT` when the owner
  recorded the first as refused.
- A `504` `ACTION_SERVICE_UNAVAILABLE` for a deadline before the change was sent carries no `retryable`; repeat it with
  the same key anyway.

A new intent takes a new key.

An invitation create answers `200`, not `201`, with `outcome` `ALREADY_PENDING` when the Counterparty already has a
pending invitation to the same Contact Point revision: nothing is created, and `Location` and `ETag` name that
invitation (the `Location` carries no `scope`, which the invitation read requires). It is matched by the contact alone, so its `permissions`, `scope` and `expiresAt` can differ from the
request's and it can have been made through another storefront; send its own `scope` to resend or revoke it. An
invitation lives at most 7 days: an `expiresAt` that is not in the future, or that is more than 7 days from now, is
`422` `ACTION_INVALID_INPUT`. A resend keeps the invitation's expiry.

An invitation's `delivery` (in a create, a new delivery and `GET /counterparties/{counterpartyId}/invitations/{invitationId}?scope=`)
is `{ "state", "observedAt" }`: what the owner recorded for the invitation's newest message, and nothing more.
`NOT_OBSERVED` has no `observedAt`; `PROVIDER_ACCEPTED` is the provider taking the message over, never a delivery;
`NOT_SENT`, `FAILED` and `UNCERTAIN` say the message did not leave or its fate is unknown; `UNKNOWN` says only that the
record could not be read just after the change, so read the invitation again. A new delivery starts `NOT_OBSERVED`
again. No answer ever carries the recipient, the secret or the reason behind a state, and the
`INVITATION_DELIVERY_UNCONFIRMED` notice stays on every answer.

## One-request acceptance evidence

For [ADR-0041](../../../docs/adr/0041-storefront-principle-of-one-endpoint.md), look up each operation ID in
[OpenAPI](../../packages/commerce-storefront-api-contracts/openapi/storefront-v1.json). The description,
parameters, request body and responses describe the intent, inputs and outcomes. `x-ontos-owner-operations`
and `x-ontos-owner-attempt-budget` identify the dependencies and ceiling. `x-ontos-acceptance` points
to the relevant cases. A ceiling includes retries and is not a measured call count.

The [localized resource tests](../../verticals/commerce-storefront-api/tests/unit/localized-resources.test.ts) exercise
the HTTP boundary, scoped routing, alternate limits and a replacement service layer. The
[reference request test](../../apps/storefront-reference/tests/unit/page-call-budget.test.ts)
counts public requests for a product and a homepage with two required texts. The collection test
checks one Registry batch at both one and 50 visible products. Acquiring the OAuth token is separate.

The generated inventory below maps every operation to its positive and negative cases.
The 21 available and 38 owner-gated labels describe release status. The tests exercise the
mounted routes under both labels. They do not grant approval to release an owner capability.

| ADR-0041 check                           | Executable evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Caller input and complete reply          | The [Shell exchange check](../../apps/shell-super-app/tests/support/storefront-operation.ts) matches each successful API request to one declared method and path, checks authorization, rejects redirects and validates status, headers and the complete response. The [composed acceptance run](../../apps/shell-super-app/tests/integration/storefront-e0-acceptance.test.ts) records the deployment's actual calls for localized pages, route changes, scope refusals and owner faults.                                                                  |
| Application dispatch and owner isolation | [Route inventory](../../verticals/commerce-storefront-api/tests/unit/channel-route-table.test.ts), [mounted groups](../../verticals/commerce-storefront-api/tests/unit/storefront-group-lists.test.ts), [replacement page services](../../verticals/commerce-storefront-api/tests/unit/localized-resources.test.ts) and [recording transport](../../verticals/commerce-storefront-api/tests/unit/storefront-wire-edge.ts) check the same operation definitions at separate boundaries.                                                                      |
| Product and content collections          | [Product scan](../../verticals/commerce-storefront-api/tests/unit/product-scan.test.ts) and [page wire tests](../../verticals/commerce-storefront-api/tests/unit/localized-resources.test.ts) cover one and 50 products. [Content lists and changes](../../verticals/commerce-storefront-api/tests/unit/content-and-change-routes.test.ts) check one and 100 products, at most two batches of 50 and refusal before visibility reads on over-delivery.                                                                                                      |
| Other bounded reads                      | [Search](../../verticals/commerce-storefront-api/tests/unit/search-routes.test.ts) checks one and 24 hits with one Search read, including suggestions. Every hit has a destination or a reason it is unavailable. [Markets](../../verticals/commerce-storefront-api/tests/unit/storefront-registered-access.test.ts) checks one and ten distinct markets, one currency decision per market and refusal before currency reads for eleven. Customer lists use the owner collection read identified by their operation, without fetching each item separately. |
| Scope, failures and interruption         | [Composed refusals](../../apps/shell-super-app/tests/integration/commerce-storefront-refusals.test.ts) and [boundary limits](../../verticals/commerce-storefront-api/tests/unit/channel-boundary-limits.test.ts) cover admission, failure mapping, deadlines and cancellation.                                                                                                                                                                                                                                                                              |
| Changes                                  | [Wire characterization](../../verticals/commerce-storefront-api/tests/unit/storefront-wire-characterization.test.ts), [change semantics](../../verticals/commerce-storefront-api/tests/unit/change-semantics.test.ts) and the operation-specific Shell cases exercise preconditions, replay and owner invocation counts.                                                                                                                                                                                                                                    |

## What the OpenAPI document does not tell you

The document states the request headers (`Ontos-Channel` and the correlation headers on all 111 operations,
`Ontos-Customer-Session` on 80 routes, `Ontos-Guest-Session` on 17, `Idempotency-Key` on the 50 changes and
`If-Match` on 24 of them), one Bearer scheme, and the `x-ontos-*` facts of each route. These counts include Cart,
Checkout and the demo operations the AKROS and N1 shops call (see the
[ADR-0041 audit](./COMMERCE_STOREFRONT_ADR0041_AUDIT.md#demo-trunk-operations)).
[Ten changes](./COMMERCE_STOREFRONT_API.md#definition-seam) read an undeclared `If-Match` without comparing it
as a resource revision. A malformed one is `400`. This is what the document still leaves out.
Product details, articles and homepages each resolve their own public address. This release removes standalone host and address reads and public Guest session
issuance. These changes break clients using the old routes. Before release, apply the compatibility
and versioning decision in [ADR-0037](../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md).

**Which statuses a route can answer.** All 111 operations declare the same 13 error statuses (`400`, `401`, `403`,
`404`, `409`, `412`, `413`, `422`, `428`, `429`, `500`, `503`, `504`) as `application/problem+json`, the public reads
included. Read the operation's `x-ontos-error-codes` instead: it lists the codes the route can answer, and the
[catalogue](../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts) gives each code its status.
The 35 reads, the four search questions sent as `POST` included, list none of the `ACTION_*` revision, idempotency or commit codes. The 23 changes of a signed-in customer all list the idempotency, commit and `ACTION_REVISION_CONFLICT` codes, and 17 of them `ACTION_REVISION_REQUIRED` (the saved address
and default address changes, a new delivery and a revoke of an invitation, the payment term preference set and
clear, and the Consent change). A path or method the API does not publish is answered by the framework with an empty
`404`, no body and no `Content-Type`, which is no Problem Details and in no operation.

**Headers an answer carries that no response declares.** The document declares no header on any error response.

| Header                              | On                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `x-correlation-id`, `Cache-Control` | every answer of a published route; `Cache-Control` is `no-store`                                                          |
| `WWW-Authenticate`                  | every `401` problem: `Bearer`, or `OntosCustomerSession` for a customer session code and `ACTION_AUTHENTICATION_REQUIRED` |
| `Retry-After`                       | a client over its request-rate or in-flight limit (`429`), and another answer only when it is retryable and a delay known |
| `Idempotent-Replayed`               | a problem answer too: `409` `ACTION_ALREADY_COMMITTED` and a restated refusal ([repeating a change](#repeating-a-change)) |

**Which `Location` can be read.** A `Location` is the path of a resource, not always one the storefront can `GET`:

| Route                                          | `Location`                                                                                                            |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Saved address add (Retail and Counterparty)    | readable, and also answered when the owner reused an address (`201` for `REUSED`)                                     |
| `POST …/access-grants`                         | `201` for every outcome, `ALREADY_ACTIVE` and `CONFLICT` too; the `Location` has only a `DELETE`, no read             |
| `POST …/invitations`                           | the invitation, without the `scope` its read requires: followed as it is, the read is refused `400` `REQUEST_INVALID` |
| `POST …/invitations/{invitationId}/deliveries` | the invitation, not the delivery (a delivery has no address), also without `scope`                                    |
| Every other route                              | none                                                                                                                  |

Add `?scope=` of the invitation to read it. The `Location` of an invitation answered `200` `ALREADY_PENDING` is the
existing invitation's, with the same gap.

**Where an `If-Match` value comes from.** A Consent has no read of one and its list carries no `ETag`: send the `revision`
of the list item as `If-Match`; the answer's `ETag` is that revision plus one. The payment term preference has no read
of its own: send the `ETag` of `GET …/payment-terms`, which is another URL's validator.

### `Idempotent-Replayed` on each change route

The definition declares `Idempotent-Replayed` on 20 of the 24 change routes; it can be sent on 19 of them.

| Change routes                                                                                            | Looked up first | `Idempotent-Replayed: true` is sent                                                     |
| -------------------------------------------------------------------------------------------------------- | --------------- | --------------------------------------------------------------------------------------- |
| The 16 saved address and access routes (Retail 7, Counterparty 9)                                        | yes             | when the owner's record is `COMMITTED` or `REJECTED`                                    |
| `PUT invitations/{invitationId}/acceptance`                                                              | no              | only when the owner answers that it replayed the claim                                  |
| `POST customer-enrollments`                                                                              | no              | only when the realm answers that it replayed the start under this key                   |
| `PUT retail-profiles/{profileId}/payment-term-preference`                                                | no              | when the owner reports a change whose revision the edge's read just before already held |
| Invitation create, new delivery and revoke; `DELETE retail-profiles/{profileId}/payment-term-preference` | no              | never; the definition declares none                                                     |
| `PUT retail-profiles/{profileId}/consents/{consentId}`                                                   | no              | never, although the definition declares it                                              |

## Versions and compatibility

The path carries the major version (`/storefront/v1`). The OpenAPI document has `info.version` and the
error catalogue `STOREFRONT_ERROR_CATALOGUE_VERSION`. A change to a published route changes its
definition, and with it the committed OpenAPI document, in the same change; the document is regenerated with
`UPDATE_STOREFRONT_OPENAPI=true pnpm exec rstest --project unit tests/unit/storefront-openapi.test.ts` in
`verticals/commerce-storefront-api`. A change must not break the meaning a client already relies on;
an incompatible change needs a new path version, decided on its own (#1413).

The released request and response fields of every route are committed as a
[baseline](../../packages/commerce-storefront-api-contracts/baseline/storefront-v1.json). The
`contract-baseline` unit test of the edge fails when a field is removed, renamed, retyped, made required in a
request or made optional in a response, and when a request enumeration loses a value or a response enumeration
gains one. Adding an optional request field or any response field passes. A deliberate change is a reviewed
step: decide that it is compatible or needs a new path version, regenerate the baseline with
`UPDATE_STOREFRONT_CONTRACT=true pnpm exec rstest --project unit tests/unit/contract-baseline.test.ts` in
`verticals/commerce-storefront-api`, and review the diff of the baseline file with the change. Catalogue entries marked
`proposed` still await product-owner approval of their wording. There is no Medusa-compatible route
or format (#1415).

## What is published

| Customer function                                      | State                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Business context (Seller, Channel, Market)             | Published                                                                                                                                                                                                                                                                                                                                    |
| Product list and detail                                | Published for anonymous `B2C` visitors only                                                                                                                                                                                                                                                                                                  |
| Product browsing of a signed-in customer               | Not published; visibility for it is undecided                                                                                                                                                                                                                                                                                                |
| Display price (before Tax, no Quotation)               | Routes published, `B2C` only; owner gate #895 open; no `B2B`                                                                                                                                                                                                                                                                                 |
| Guest session                                          | Existing reference, `B2C`; optional on Variant price, availability and localized product purchases ([Guest session](./COMMERCE_STOREFRONT_API.md#guest-session))                                                                                                                                                                             |
| Guest Quotation                                        | Not published                                                                                                                                                                                                                                                                                                                                |
| Availability                                           | Own route per Variant (`…/variants/{variantId}/availability`), `B2C`; needs `locale`, `quantity` and `unitId`; production is `INDETERMINATE`                                                                                                                                                                                                 |
| Content and media                                      | Content reads published for anonymous `B2C` visitors (a text by use key, a Product's and a Variant's text, uses, changes); no media                                                                                                                                                                                                          |
| The signed-in customer's subjects (`/me`)              | Published                                                                                                                                                                                                                                                                                                                                    |
| Retail profile and saved addresses                     | Published, including the seven address changes                                                                                                                                                                                                                                                                                               |
| Retail Consent                                         | The customer's own marketing Consent: list and change published (`B2C`); Privacy owns both                                                                                                                                                                                                                                                   |
| Payment terms                                          | Read published for `B2C` and `B2B`; Retail preference set and clear published (`B2C`); no Retail profile can hold a term yet, so a set answers `422`                                                                                                                                                                                         |
| Counterparty profile, address book and access          | Published, including access grant and revocation                                                                                                                                                                                                                                                                                             |
| What happened to an unconfirmed change                 | No route: repeat the change with the same `Idempotency-Key` (ADR-0037 removed the `change-resolutions` routes)                                                                                                                                                                                                                               |
| Counterparty invitations: create, resend, read, revoke | Published; the owner's recorded delivery is shown, never a confirmed delivery (notice)                                                                                                                                                                                                                                                       |
| Counterparty invitation acceptance (claim)             | Published (`B2B`); the signed-in customer the invitation was sent to                                                                                                                                                                                                                                                                         |
| Search (Product listing, full search, suggestions)     | Published as questions: `POST` of the whole question as JSON, `200`, no `Idempotency-Key` (ADR-0037 amendment, proposed). Every `B2C` question accepts a signed-in [Retail selection](#product-search-as-a-signed-in-customer), only the Product listing with prices; every `B2B` question names [one company](#search-as-a-business-buyer). |
| Cart, Checkout, Order, Approval, history               | Not part of this API version; later roadmap steps (some owner capabilities exist: [see below](#owner-capability-exists-not-routed))                                                                                                                                                                                                          |

Published does not mean released. Publication decision (AD-11): all routes stay mounted; per-Tenant
module activation (inactive by default) is the publication gate; approved by the user on 2026-12-02
(chat); owner acceptance of #325/#327/#328/#332/#895 remains a separate gate that no test here closes.

## Availability of each route

Every route is called at the mount prefix plus its path: `/commerce-storefront-api-api/storefront/v1/...`.
The state is stated by the endpoint annotations, not here: `Available` routes have no open owner issue;
`Blocked on owner` routes are mounted and tested but wait on the open issue named in the table, and a
storefront must not treat them as accepted. An available route may still answer a notice for an optional
component that waits on an owner (Product price, availability). A test path names the composed test
and the #1427 acceptance rows it asserts; the last entry of each route is its negative test.

<!-- storefront-route-tables:start (generated from the Storefront API definition) -->

| Route                                               | Call                                                                                                                              | Channels | State            | Waits on                                            | Composed tests (acceptance rows)                                                                                                                                                                                                                                             |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cart-changes.add`                                  | POST `/commerce-storefront-api-api/storefront/v1/carts/current/lines`                                                             | B2C, B2B | Blocked on owner | #1931, #1971, #1972                                 | `verticals/commerce-storefront-api/tests/unit/carts.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                   |
| `cart-changes.change`                               | PATCH `/commerce-storefront-api-api/storefront/v1/carts/current/lines/:lineId`                                                    | B2C, B2B | Blocked on owner | #1972, #1973                                        | `verticals/commerce-storefront-api/tests/unit/carts.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                   |
| `cart-changes.confirm-price`                        | POST `/commerce-storefront-api-api/storefront/v1/carts/current/price-confirmation`                                                | B2C, B2B | Blocked on owner | #898, #1972                                         | `verticals/commerce-storefront-api/tests/unit/carts.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                   |
| `cart-changes.remove`                               | DELETE `/commerce-storefront-api-api/storefront/v1/carts/current/lines/:lineId`                                                   | B2C, B2B | Blocked on owner | #1972                                               | `verticals/commerce-storefront-api/tests/unit/carts.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                   |
| `cart-changes.repeat-order`                         | POST `/commerce-storefront-api-api/storefront/v1/carts/current/repeat-order`                                                      | B2C, B2B | Blocked on owner | #295, #1974, #1976                                  | `verticals/commerce-storefront-api/tests/unit/carts.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                   |
| `cart-changes.set-choice`                           | POST `/commerce-storefront-api-api/storefront/v1/carts/current/choices`                                                           | B2C, B2B | Blocked on owner | #1957, #1960, #1972                                 | `verticals/commerce-storefront-api/tests/unit/carts.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                   |
| `cart-changes.transfer`                             | POST `/commerce-storefront-api-api/storefront/v1/carts/current/transfer`                                                          | B2C, B2B | Blocked on owner | #1934, #1974                                        | `verticals/commerce-storefront-api/tests/unit/carts.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                   |
| `carts.checkout-entry`                              | GET `/commerce-storefront-api-api/storefront/v1/carts/current/checkout-entry`                                                     | B2C, B2B | Blocked on owner | #1956, #1995                                        | `verticals/commerce-storefront-api/tests/unit/carts.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                   |
| `carts.read`                                        | GET `/commerce-storefront-api-api/storefront/v1/carts/current`                                                                    | B2C, B2B | Blocked on owner | #1971                                               | `verticals/commerce-storefront-api/tests/unit/carts.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                   |
| `checkout-changes.consent-price`                    | POST `/commerce-storefront-api-api/storefront/v1/checkouts/current/price-consent`                                                 | B2C, B2B | Blocked on owner | #341, #342, #343, #1147, #1476, #1966, #1989, #2177 | `verticals/commerce-storefront-api/tests/unit/checkout.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                |
| `checkout-changes.review`                           | PUT `/commerce-storefront-api-api/storefront/v1/checkouts/current/choices`                                                        | B2C, B2B | Blocked on owner | #341, #342, #343, #1147, #1476, #1966, #1989, #2177 | `verticals/commerce-storefront-api/tests/unit/checkout.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                |
| `checkout-changes.submit`                           | POST `/commerce-storefront-api-api/storefront/v1/checkouts/current/submissions`                                                   | B2C, B2B | Blocked on owner | #341, #342, #343, #1147, #1476, #1966, #1989, #2177 | `verticals/commerce-storefront-api/tests/unit/checkout.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                |
| `checkout.read`                                     | GET `/commerce-storefront-api-api/storefront/v1/checkouts/current`                                                                | B2C, B2B | Blocked on owner | #341, #342, #343, #1147, #1476, #1966, #1989, #2177 | `verticals/commerce-storefront-api/tests/unit/checkout.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                |
| `checkout.submission`                               | GET `/commerce-storefront-api-api/storefront/v1/checkouts/:cartId/submissions/:submissionId`                                      | B2C, B2B | Blocked on owner | #341, #342, #343, #1147, #1476, #1966, #1989, #2177 | `verticals/commerce-storefront-api/tests/unit/checkout.test.ts` (RD-08, ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                |
| `contents.article-image`                            | GET `/commerce-storefront-api-api/storefront/v1/article-image`                                                                    | B2C      | Available        | none                                                | `commerce-storefront-detail-components.test.ts` (RD-07); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                                               |
| `contents.changes`                                  | GET `/commerce-storefront-api-api/storefront/v1/content-changes`                                                                  | B2C      | Available        | none                                                | `commerce-storefront-detail-components.test.ts` (RD-07); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                                               |
| `contents.list`                                     | GET `/commerce-storefront-api-api/storefront/v1/contents`                                                                         | B2C      | Available        | none                                                | `commerce-storefront-detail-components.test.ts` (RD-07); `verticals/commerce-storefront-api/tests/unit/localized-resources.test.ts` (RD-07); `commerce-storefront-localized-resources.test.ts` (ID-02, ID-03); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)         |
| `contents.product-read`                             | GET `/commerce-storefront-api-api/storefront/v1/products/:productId/contents/:useKey`                                             | B2C      | Available        | none                                                | `commerce-storefront-detail-components.test.ts` (RD-07); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                                               |
| `contents.read`                                     | GET `/commerce-storefront-api-api/storefront/v1/contents/:useKey`                                                                 | B2C      | Available        | none                                                | `commerce-storefront-detail-components.test.ts` (RD-07); `verticals/commerce-storefront-api/tests/unit/localized-resources.test.ts` (RD-07); `commerce-storefront-localized-resources.test.ts` (ID-02, ID-03); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)         |
| `contents.variant-read`                             | GET `/commerce-storefront-api-api/storefront/v1/products/:productId/variants/:variantId/contents/:useKey`                         | B2C      | Available        | none                                                | `commerce-storefront-detail-components.test.ts` (RD-07); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                                               |
| `context.read`                                      | GET `/commerce-storefront-api-api/storefront/v1/context`                                                                          | B2C, B2B | Available        | none                                                | `commerce-storefront-api-context.test.ts` (ID-09); `commerce-storefront-identity.test.ts` (ID-02, ID-03); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                              |
| `counterparty-access-change.grant`                  | POST `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/access-grants`                                    | B2B      | Blocked on owner | #328                                                | `commerce-storefront-counterparty.test.ts` (ACT-03, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                            |
| `counterparty-access-change.revoke`                 | DELETE `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/access-grants/:grantId`                         | B2B      | Blocked on owner | #328                                                | `commerce-storefront-counterparty.test.ts` (ACT-03, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                            |
| `counterparty-access.list`                          | GET `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/access-grants`                                     | B2B      | Blocked on owner | #328                                                | `commerce-storefront-counterparty.test.ts` (ID-08, RD-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                      |
| `counterparty-address-book.add`                     | POST `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses`                    | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-counterparty.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                            |
| `counterparty-address-book.clear-default-billing`   | DELETE `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/default-addresses/billing`  | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-counterparty.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                            |
| `counterparty-address-book.clear-default-delivery`  | DELETE `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/default-addresses/delivery` | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-counterparty.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                            |
| `counterparty-address-book.remove`                  | DELETE `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses/:addressId`       | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-counterparty.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                            |
| `counterparty-address-book.set-default-billing`     | PUT `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/default-addresses/billing`     | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-counterparty.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                            |
| `counterparty-address-book.set-default-delivery`    | PUT `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/default-addresses/delivery`    | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-counterparty.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                            |
| `counterparty-address-book.update`                  | PATCH `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses/:addressId`        | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-counterparty.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                            |
| `counterparty-invitation-detail.read`               | GET `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/invitations/:invitationId`                         | B2B      | Blocked on owner | #328                                                | `commerce-storefront-invitations.test.ts` (ACT-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                             |
| `counterparty-invitation.create`                    | POST `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/invitations`                                      | B2B      | Blocked on owner | #328                                                | `commerce-storefront-invitations.test.ts` (ACT-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                             |
| `counterparty-invitation.deliver`                   | POST `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/invitations/:invitationId/deliveries`             | B2B      | Blocked on owner | #328                                                | `commerce-storefront-invitations.test.ts` (ACT-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                             |
| `counterparty-invitation.revoke`                    | DELETE `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/invitations/:invitationId`                      | B2B      | Blocked on owner | #328                                                | `commerce-storefront-invitations.test.ts` (ACT-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                             |
| `counterparty-payment-terms.read`                   | GET `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/payment-terms`                 | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-payment-terms.test.ts` (RD-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                            |
| `counterparty-profile.address-defaults.read`        | GET `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/default-addresses`             | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-counterparty.test.ts` (ID-08, RD-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                      |
| `counterparty-profile.address.list`                 | GET `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses`                     | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-counterparty.test.ts` (ID-08, RD-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                      |
| `counterparty-profile.address.read`                 | GET `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses/:addressId`          | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-counterparty.test.ts` (ID-08, RD-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                      |
| `counterparty-profile.read`                         | GET `/commerce-storefront-api-api/storefront/v1/counterparties/:counterpartyId/profiles/:profileId`                               | B2B      | Blocked on owner | #327, #328                                          | `commerce-storefront-counterparty.test.ts` (ID-08, RD-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                      |
| `customer-enrollment-detail.read`                   | GET `/commerce-storefront-api-api/storefront/v1/customer-enrollments/:attemptId`                                                  | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-registered-access.test.ts` (RD-09); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                           |
| `customer-enrollments.start`                        | POST `/commerce-storefront-api-api/storefront/v1/customer-enrollments`                                                            | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-registered-access.test.ts` (ACT-01, ACT-05); `verticals/commerce-customer-context/tests/integration/enrollment-journeys-http.test.ts` (ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)               |
| `invitation-acceptance.accept`                      | PUT `/commerce-storefront-api-api/storefront/v1/invitations/:invitationId/acceptance`                                             | B2B      | Blocked on owner | #328                                                | `commerce-storefront-invitation-acceptance.test.ts` (ACT-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                   |
| `invoices.list`                                     | GET `/commerce-storefront-api-api/storefront/v1/me/invoices`                                                                      | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/account-invoices.test.ts` (RD-08); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                |
| `markets.list`                                      | GET `/commerce-storefront-api-api/storefront/v1/markets`                                                                          | B2C, B2B | Available        | none                                                | `commerce-storefront-price.test.ts` (ID-09); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                                                           |
| `me.read`                                           | GET `/commerce-storefront-api-api/storefront/v1/me`                                                                               | B2C, B2B | Blocked on owner | #325, #328                                          | `commerce-storefront-api-context.test.ts` (ID-04, RD-06); `commerce-storefront-counterparty.test.ts` (ID-08); `commerce-storefront-permission-context.test.ts` (ID-07); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                         |
| `portal-account-changes.address-book`               | POST `/commerce-storefront-api-api/storefront/v1/portal-account/address-book/commands`                                            | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-91); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account-changes.consent`                    | PUT `/commerce-storefront-api-api/storefront/v1/portal-account/consent`                                                           | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-95); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account-changes.email-verification`         | POST `/commerce-storefront-api-api/storefront/v1/email-verifications`                                                             | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-99); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account-changes.email-verification-request` | POST `/commerce-storefront-api-api/storefront/v1/email-verification-requests`                                                     | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-98); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account-changes.enrollment-restart`         | POST `/commerce-storefront-api-api/storefront/v1/portal-account/enrollment/restarts`                                              | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-93); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account-changes.enrollment-resumption`      | POST `/commerce-storefront-api-api/storefront/v1/portal-account/enrollment/resumptions`                                           | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-92); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account-changes.password`                   | PUT `/commerce-storefront-api-api/storefront/v1/portal-account/password`                                                          | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-96); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account-changes.password-reset`             | POST `/commerce-storefront-api-api/storefront/v1/password-resets`                                                                 | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-97); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account-changes.password-reset-request`     | POST `/commerce-storefront-api-api/storefront/v1/password-reset-requests`                                                         | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-90); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account-changes.profile`                    | PUT `/commerce-storefront-api-api/storefront/v1/portal-account/profile`                                                           | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-94); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account-changes.sign-in`                    | POST `/commerce-storefront-api-api/storefront/v1/portal-sessions`                                                                 | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-88); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account-changes.sign-out`                   | DELETE `/commerce-storefront-api-api/storefront/v1/portal-sessions/current`                                                       | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ACT-89); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                           |
| `portal-account.addresses`                          | GET `/commerce-storefront-api-api/storefront/v1/portal-account/addresses`                                                         | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (RD-95); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                            |
| `portal-account.consent`                            | GET `/commerce-storefront-api-api/storefront/v1/portal-account/consent`                                                           | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (RD-94); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                            |
| `portal-account.enrollment`                         | GET `/commerce-storefront-api-api/storefront/v1/portal-account/enrollment`                                                        | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (RD-92); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                            |
| `portal-account.prices`                             | POST `/commerce-storefront-api-api/storefront/v1/portal-account/catalog-page-prices`                                              | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (RD-96); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                            |
| `portal-account.profile`                            | GET `/commerce-storefront-api-api/storefront/v1/portal-account/profile`                                                           | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (RD-93); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                            |
| `portal-account.session`                            | GET `/commerce-storefront-api-api/storefront/v1/portal-account`                                                                   | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (RD-91); `verticals/commerce-storefront-api/tests/unit/portal-routes.test.ts` (ID-03, RD-08)                                                                                                            |
| `products.availability`                             | GET `/commerce-storefront-api-api/storefront/v1/products/:productId/variants/:variantId/availability`                             | B2C      | Available        | none (availability: #874)                           | `commerce-storefront-availability.test.ts` (RD-05); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                                                    |
| `products.b2b-availability`                         | GET `/commerce-storefront-api-api/storefront/v1/b2b-products/:productId/variants/:variantId/availability`                         | B2B      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/product-availability.test.ts` (RD-05); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                   |
| `products.b2b-detail`                               | GET `/commerce-storefront-api-api/storefront/v1/b2b-products/:productId`                                                          | B2B      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/product-projection.test.ts` (RD-02); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                     |
| `products.b2b-price`                                | GET `/commerce-storefront-api-api/storefront/v1/b2b-products/:productId/variants/:variantId/price`                                | B2B      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/public-b2b-price.test.ts` (RD-04); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                       |
| `products.detail`                                   | GET `/commerce-storefront-api-api/storefront/v1/products/:productId`                                                              | B2C      | Available        | none                                                | `commerce-storefront-api-context.test.ts` (ID-05, RD-01, RD-02); `verticals/commerce-storefront-api/tests/unit/localized-resources.test.ts` (RD-07); `commerce-storefront-localized-resources.test.ts` (ID-02, ID-03); `commerce-storefront-refusals.test.ts` (ID-03, RD-08) |
| `products.list`                                     | GET `/commerce-storefront-api-api/storefront/v1/products`                                                                         | B2C      | Available        | none                                                | `commerce-storefront-api-context.test.ts` (ID-05, RD-01, RD-02); `commerce-storefront-identity.test.ts` (ID-02); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                       |
| `products.price`                                    | GET `/commerce-storefront-api-api/storefront/v1/products/:productId/variants/:variantId/price`                                    | B2C      | Available        | none (price: #895)                                  | `commerce-storefront-price.test.ts` (ID-06, RD-04); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                                                    |
| `retail-address-book.add`                           | POST `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/addresses`                                            | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-actions.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                 |
| `retail-address-book.clear-default-billing`         | DELETE `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/default-addresses/billing`                          | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-actions.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                 |
| `retail-address-book.clear-default-delivery`        | DELETE `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/default-addresses/delivery`                         | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-actions.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                 |
| `retail-address-book.remove`                        | DELETE `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/addresses/:addressId`                               | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-actions.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                 |
| `retail-address-book.set-default-billing`           | PUT `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/default-addresses/billing`                             | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-actions.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                 |
| `retail-address-book.set-default-delivery`          | PUT `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/default-addresses/delivery`                            | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-actions.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                 |
| `retail-address-book.update`                        | PATCH `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/addresses/:addressId`                                | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-actions.test.ts` (ACT-01, ACT-04, ACT-05); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                 |
| `retail-consent-change.change`                      | PUT `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/consents/:consentId`                                   | B2C      | Blocked on owner | #325, #332                                          | `commerce-storefront-consent.test.ts` (ACT-02); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                                 |
| `retail-consents.list`                              | GET `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/consents`                                              | B2C      | Blocked on owner | #325, #332                                          | `commerce-storefront-consent.test.ts` (ACT-02); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                                 |
| `retail-payment-term-preference.clear`              | DELETE `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/payment-term-preference`                            | B2C      | Blocked on owner | #325, #332                                          | `commerce-storefront-payment-terms.test.ts` (ACT-01); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                           |
| `retail-payment-term-preference.set`                | PUT `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/payment-term-preference`                               | B2C      | Blocked on owner | #325, #332                                          | `commerce-storefront-payment-terms.test.ts` (ACT-01, ACT-04); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                   |
| `retail-payment-terms.read`                         | GET `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/payment-terms`                                         | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-payment-terms.test.ts` (RD-06); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                            |
| `retail-product-price.read`                         | GET `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/products/:productId/variants/:variantId/price`         | B2C      | Blocked on owner | #325, #332, #895                                    | `commerce-storefront-price.test.ts` (ID-06, RD-04); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                                                                                                                             |
| `retail-profile.address-defaults.read`              | GET `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/default-addresses`                                     | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-api-context.test.ts` (RD-06); `commerce-storefront-diagnostics.test.ts` (RD-06); `commerce-storefront-permission-context.test.ts` (ID-07); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                 |
| `retail-profile.address.list`                       | GET `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/addresses`                                             | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-api-context.test.ts` (RD-06); `commerce-storefront-diagnostics.test.ts` (RD-06); `commerce-storefront-permission-context.test.ts` (ID-07); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                 |
| `retail-profile.address.read`                       | GET `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId/addresses/:addressId`                                  | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-api-context.test.ts` (RD-06); `commerce-storefront-diagnostics.test.ts` (RD-06); `commerce-storefront-permission-context.test.ts` (ID-07); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                 |
| `retail-profile.read`                               | GET `/commerce-storefront-api-api/storefront/v1/retail-profiles/:profileId`                                                       | B2C      | Blocked on owner | #325, #327, #332                                    | `commerce-storefront-api-context.test.ts` (RD-06); `commerce-storefront-diagnostics.test.ts` (RD-06); `commerce-storefront-permission-context.test.ts` (ID-07); `commerce-storefront-refusals.test.ts` (ID-03, ID-04, RD-08)                                                 |
| `search.full`                                       | POST `/commerce-storefront-api-api/storefront/v1/searches`                                                                        | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/search-routes.test.ts` (RD-01); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                          |
| `search.list`                                       | POST `/commerce-storefront-api-api/storefront/v1/product-searches`                                                                | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/search-routes.test.ts` (RD-01); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                          |
| `search.preview`                                    | POST `/commerce-storefront-api-api/storefront/v1/search-previews`                                                                 | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/search-routes.test.ts` (RD-01); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                          |
| `search.suggestions`                                | POST `/commerce-storefront-api-api/storefront/v1/search-suggestions`                                                              | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/search-routes.test.ts` (RD-01); `commerce-storefront-refusals.test.ts` (ID-03, RD-08)                                                                                                                                          |
| `storefront-catalog-reads.inventory-on-hand`        | POST `/commerce-storefront-api-api/storefront/v1/catalog-reads/inventory-on-hand`                                                 | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-catalog-reads.test.ts` (RD-03); `verticals/commerce-storefront-api/tests/unit/storefront-catalog-reads.test.ts` (ID-03, RD-08)                                                                                      |
| `storefront-catalog-reads.market-catalog`           | POST `/commerce-storefront-api-api/storefront/v1/catalog-reads/market-catalog`                                                    | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-catalog-reads.test.ts` (RD-01); `verticals/commerce-storefront-api/tests/unit/storefront-catalog-reads.test.ts` (ID-03, RD-08)                                                                                      |
| `storefront-catalog-reads.media`                    | POST `/commerce-storefront-api-api/storefront/v1/catalog-reads/media`                                                             | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-catalog-reads.test.ts` (RD-02); `verticals/commerce-storefront-api/tests/unit/storefront-catalog-reads.test.ts` (ID-03, RD-08)                                                                                      |
| `storefront-catalog-reads.prices`                   | POST `/commerce-storefront-api-api/storefront/v1/catalog-reads/prices`                                                            | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/catalog-prices.test.ts` (RD-04); `verticals/commerce-storefront-api/tests/unit/catalog-prices.test.ts` (ID-03, RD-08)                                                                                                          |
| `storefront-catalog-reads.product-facts`            | POST `/commerce-storefront-api-api/storefront/v1/catalog-reads/product-facts`                                                     | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/catalog-product-facts.test.ts` (RD-02); `verticals/commerce-storefront-api/tests/unit/catalog-product-facts.test.ts` (ID-03, RD-08)                                                                                            |
| `storefront-catalog-reads.product-groups`           | POST `/commerce-storefront-api-api/storefront/v1/catalog-reads/product-groups`                                                    | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/catalog-product-groups.test.ts` (RD-02); `verticals/commerce-storefront-api/tests/unit/catalog-product-groups.test.ts` (ID-03, RD-08)                                                                                          |
| `storefront-catalog-reads.stock`                    | POST `/commerce-storefront-api-api/storefront/v1/catalog-reads/stock`                                                             | B2C      | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/catalog-stock.test.ts` (RD-05); `verticals/commerce-storefront-api/tests/unit/catalog-stock.test.ts` (ID-03, RD-08)                                                                                                            |
| `storefront-inquiries.submit`                       | POST `/commerce-storefront-api-api/storefront/v1/inquiries`                                                                       | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-inquiries.test.ts` (ACT-01); `verticals/commerce-storefront-api/tests/unit/storefront-inquiries.test.ts` (ID-03, RD-08)                                                                                             |
| `storefront-live-changes.changes`                   | GET `/commerce-storefront-api-api/storefront/v1/live-changes`                                                                     | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-live-changes.test.ts` (RD-01); `verticals/commerce-storefront-api/tests/unit/storefront-live-changes.test.ts` (ID-03, RD-08)                                                                                        |
| `storefront-merchandise.customer-carts`             | GET `/commerce-storefront-api-api/storefront/v1/merchandise/customer-carts`                                                       | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (RD-10); `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (ID-03, ID-04)                                                                                          |
| `storefront-merchandise.customer-orders`            | GET `/commerce-storefront-api-api/storefront/v1/merchandise/customer-orders`                                                      | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (RD-06); `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (ID-03, ID-04, RD-08)                                                                                   |
| `storefront-merchandise.customer-orders-currency`   | GET `/commerce-storefront-api-api/storefront/v1/currency-aware/merchandise/customer-orders`                                       | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (RD-06); `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (ID-03, ID-04, RD-08)                                                                                   |
| `storefront-merchandise.homepage-sections`          | GET `/commerce-storefront-api-api/storefront/v1/merchandise/homepage-sections`                                                    | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (RD-11); `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (ID-03, ID-04, RD-08)                                                                                   |
| `storefront-merchandise.media`                      | POST `/commerce-storefront-api-api/storefront/v1/merchandise/media`                                                               | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (RD-02); `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (ID-03, RD-08)                                                                                          |
| `storefront-merchandise.order-document`             | POST `/commerce-storefront-api-api/storefront/v1/merchandise/order-document`                                                      | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (RD-09); `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (ID-03, RD-08)                                                                                          |
| `storefront-merchandise.records`                    | POST `/commerce-storefront-api-api/storefront/v1/merchandise/records`                                                             | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (RD-01); `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (ID-03, RD-08)                                                                                          |
| `storefront-merchandise.records-currency`           | POST `/commerce-storefront-api-api/storefront/v1/currency-aware/merchandise/records`                                              | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (RD-01); `verticals/commerce-storefront-api/tests/unit/storefront-merchandise.test.ts` (ID-03, RD-08)                                                                                          |
| `storefront-orders.place`                           | POST `/commerce-storefront-api-api/storefront/v1/orders`                                                                          | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-orders.test.ts` (ACT-01); `verticals/commerce-storefront-api/tests/unit/storefront-orders.test.ts` (ID-03, ID-04, RD-08)                                                                                            |
| `storefront-orders.place-currency`                  | POST `/commerce-storefront-api-api/storefront/v1/currency-aware/orders`                                                           | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-orders.test.ts` (ACT-01); `verticals/commerce-storefront-api/tests/unit/storefront-orders.test.ts` (ID-03, ID-04, RD-08)                                                                                            |
| `storefront-orders.save-carts`                      | POST `/commerce-storefront-api-api/storefront/v1/merchandise/customer-carts`                                                      | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-orders.test.ts` (ACT-10); `verticals/commerce-storefront-api/tests/unit/storefront-orders.test.ts` (ID-03, ID-04)                                                                                                   |
| `storefront-orders.withdraw`                        | POST `/commerce-storefront-api-api/storefront/v1/withdrawals`                                                                     | B2C, B2B | Available        | none                                                | `verticals/commerce-storefront-api/tests/unit/storefront-orders.test.ts` (ACT-01); `verticals/commerce-storefront-api/tests/unit/storefront-orders.test.ts` (ID-03, ID-04, RD-08)                                                                                            |

<!-- storefront-route-tables:end -->

To change a state, an owner gate or a test path, change the endpoint's facts in its group's `storefrontEndpoints`
annotation and regenerate this table with
`UPDATE_STOREFRONT_CONTRACT=true pnpm exec rstest --project unit tests/unit/storefront-definition.test.ts` in
`verticals/commerce-storefront-api`, then format the document with `pnpm exec oxfmt`.

Operations a storefront may need that have no route, and what each waits on:

- A payment term for a Retail profile: waits on Customer Context. No owner Action grants one
  (`change-customer-payment-terms` takes Counterparty purchasing profiles only) and no staff path does. Until one
  exists, the Retail payment terms read lists no term and every preference set
  (`PUT retail-profiles/{profileId}/payment-term-preference`) answers `422` `ACTION_INVALID_INPUT`, which makes that
  route's only production outcome a refusal; the clear answers `204`.
- The Contact Point ids an invitation names: wait on Party Registry, which owns the Contact Points. No route publishes
  them, so a storefront that invites a person gets them from outside this API.
- Product visibility for a signed-in or B2B customer: waits on a product-owner decision; Assortment decides visibility
  and only the anonymous B2C read exists.
- A B2B price: waits on that decision and on #895; a customer with an assigned price group has no amount (a second
  hop ADR-0035 refuses).
- A Guest Quotation or standalone price: deferred; no owner is named for it in the sources of this API, and no route
  in this API version.

### Owner capability exists, not routed

These operations are declared in the authorization catalogue
([`topology/authorization-catalog.json`](../../topology/authorization-catalog.json)) and no Storefront route calls
them. They are not an owner wait: no route exists because this API version publishes none. Whether #1412's scope
excludes them is not decided here, and the product owner decides later whether they are in scope. Customer Context:
Retail and Counterparty order history (`retail-order-history.*`, `counterparty-order-history.*`), the repeat-order
Actions (`repeat-retail-order`, `repeat-counterparty-order`) and the `repeat-order-preparation` read, purchase
approvals (`submit-`, `decide-` and `reroute-purchase-approval-request`) and purchase limits
(`change-counterparty-purchase-limit`, `purchase-limit-policy.read`), and the
`counterparty-commerce-access.read-detail` read (the grant list is routed, its detail is not). Cart: `create-cart-draft`,
`revise-cart-draft`, `close-cart-draft` and `finalize-cart-candidate`. Order: `prepare-order-commitment`, `commit-order`,
`cancel-order-commitment` and the other order commitment Actions. Whether a customer Principal may call each one, and
what a storefront route for it would state, was not examined.

## Context of each route

Tenant, Storefront Application and Selling Legal Entity always come from the access token, and the
Channel from `Ontos-Channel`; Storefront Registry confirms the application and Channel on every
request. Every owner decides from its Current facts at the time of the request. A client identifier
is a selector the owner checks, never proof.

| Routes                                                   | Acting person      | Subject and Market selectors                                                  | Deciding owners                                                                                 |
| -------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `context.read`                                           | None (Guest)       | Market selection                                                              | Registry, Customer Context, Market Catalog                                                      |
| `products.detail`                                        | None (Guest)       | Public product path or reference, optional variant and quantity               | Registry, Customer Context, Market Catalog, Assortment, Catalog, Content, Pricing, Availability |
| `contents.read`                                          | None (Guest)       | Public article path or reference                                              | Registry, Customer Context, Market Catalog, Content, Assortment, Catalog                        |
| `contents.list`                                          | None (Guest)       | Public homepage path or reference and required uses                           | Registry, Customer Context, Market Catalog, Content, Assortment, Catalog                        |
| `products.list`                                          | None (Guest)       | optional `marketId`, `locale`                                                 | Assortment (with Market Catalog), Catalog                                                       |
| `products.availability`                                  | None (Guest)       | `productId`, `variantId`; `locale`, `quantity`, `unitId`; optional `marketId` | Availability (with Inventory)                                                                   |
| `products.price`                                         | None (Guest)       | the same                                                                      | Customer Context, Catalog, Pricing                                                              |
| `retail-product-price.read`                              | Customer Principal | `profileId`, `productId`, `variantId`, the same                               | Assortment, Catalog, Customer Context, Pricing                                                  |
| `me.read`                                                | Customer Principal | none                                                                          | Customer Context                                                                                |
| `retail-profile.*`, `retail-address-book.*`              | Customer Principal | `profileId`, `addressId`                                                      | Customer Context                                                                                |
| `counterparty-*` except payment terms                    | Customer Principal | `counterpartyId`, `profileId` or `grantId`                                    | Customer Context                                                                                |
| `retail-payment-terms.*`, `counterparty-payment-terms.*` | Customer Principal | `profileId`, `counterpartyId`                                                 | Customer Context, then Payment Term Catalog                                                     |

A Market is chosen only on the context and Product routes. No route takes a Cart or Order reference.
For `products.price`, `products.availability` and a purchase requested with `products.detail`, the caller
may supply an existing `Ontos-Guest-Session`. If Customer Context rejects the reference, the API returns
`400` `REQUEST_INVALID`.

## Errors and recovery

A refusal is RFC 9457 Problem Details with `code`, `messageKey`, `correlationId`, `severity` and,
only when the same request may be repeated, `retryable: true`. Localize by `messageKey`. Never derive
the meaning from the status alone. `recovery` is stated by the
[catalogue](../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts) per code, not by
the response:

| `recovery`                       | Next step of the storefront backend                                                |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| `CORRECT_REQUEST`                | Fix the request.                                                                   |
| `REDUCE_REQUEST`                 | Send a smaller request.                                                            |
| `REFRESH_APPLICATION_CREDENTIAL` | Get a new access token. Do not ask the customer to sign in.                        |
| `SIGN_IN`                        | Have the customer sign in again.                                                   |
| `SELECT_CONTEXT`                 | Select another Market.                                                             |
| `RETRY_READ`                     | Repeat the same request; a change keeps its `Idempotency-Key`.                     |
| `RETRY_AFTER_DELAY`              | Wait (`Retry-After` where answered); repeat only when the answer says `retryable`. |
| `FOLLOW_OWNER_RECOVERY`          | Repeat with `retryable: true`, or after a `504`, with the same `Idempotency-Key`.  |
| `REFRESH_GOVERNED_READS`         | Read the Current state before any new change.                                      |
| `OWNER_RECONCILIATION`           | An operator or owner must resolve it; show the message.                            |
| `NONE`                           | Do not repeat.                                                                     |

A commit the owner could not confirm (`ACTION_COMMIT_UNCONFIRMED`) is `RETRY_READ`: follow
[repeating a change](#repeating-a-change). Reading the Current state does not show whether that change committed.

A partial notice accompanies a successful answer
only; the ones published routes answer are `PRODUCT_TRANSLATION_MISSING`, for a Variant's
[availability](./COMMERCE_STOREFRONT_API.md#availability-of-a-variant)
`AVAILABILITY_INDETERMINATE` and `PRODUCT_NOT_AVAILABLE`, and for a Variant's
[price](./COMMERCE_STOREFRONT_API.md#price) the `PRICE_*` codes, and for an invitation's create, new delivery and read
`INVITATION_DELIVERY_UNCONFIRMED`. Show `INDETERMINATE` as unknown, never as sold out, a missing price as no price,
never as zero, and an invitation as sent but not known to be delivered, whatever its `delivery.state`.

Product detail, the Variant price and availability and the Retail price answer carry `provenance`: which owner
operation supplied the Product facts, the visibility, a stated availability and a stated price. A component that was not verified has no
entry; do not read an absent entry as a failure of the answer.

To ask availability or a price, take `variantId` and its `unitId` from the Variants of the Product
detail and call `products/{productId}/variants/{variantId}/availability` or `.../price` (signed in:
`retail-profiles/{profileId}/products/{productId}/variants/{variantId}/price`) with `locale`, that `unitId` and an
exact `quantity`; none of the three is optional, and Product detail takes only `locale` and `marketId`.

## Caching

The edge shares no cache and offers none: every answer of a published route is
`Cache-Control: no-store`. Browser and CDN caching are not offered.

| Data                                                                                          | Kept by the edge                                                                                      | Ends                                                         |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Token, session, Permission and module-state decisions; Product, customer and other owner data | Not kept; asked on every request, outbound calls use `no-store`                                       | with the request                                             |
| Current Storefront application, for reads only                                                | Shared by the reads of one instance; a change asks it again                                           | 5 s at most; refusals and failures are not kept              |
| Active Application Composition snapshot                                                       | One value per instance, to check the token's release                                                  | 30 s at most, never past its validity; failures are not kept |
| Public token verification keys                                                                | Imported once per instance from deployment configuration                                              | with the instance                                            |
| Product list cursor                                                                           | Not kept: the client holds it, sealed to its exact request context, with a position and a Market only | 30 minutes                                                   |

A withdrawn grant therefore applies to the next request; a suspended application or a revoked client to the next
change, and to reads within five seconds.
Idempotency is no cache: repeating the key of an already recorded
change changes nothing more; what it answers depends on the route and the customer's permission now
([repeating a change](#repeating-a-change)). Owners' own caching is theirs. A storefront that keeps an answer holds an observation, not a
Permission, a visibility decision or a price.

## Diagnostic records

| Record                                                                                                          | Written by           | Holds                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Log `Commerce storefront request`                                                                               | Edge, per request    | route key, Tenant, Storefront Application, client Principal, Channel, actor kind, outcome code and class, notice codes, status, latency, owners called, failed owner and its capability, Composition revision, correlation id, invocation id |
| Logs `A governed Read was served`, `A governed Read did not succeed`                                            | Core, per owner Read | read key, correlation id, failure tags and codes                                                                                                                                                                                             |
| Logs `Commerce storefront client limit reached`, `Unexpected Commerce storefront defect`                        | Edge                 | correlation and trace identifiers; for a defect the route key and reason classes                                                                                                                                                             |
| Logs of a refused or failed change ([design](./COMMERCE_STOREFRONT_API.md#correlation-and-redaction))           | Core and the owner   | identifiers, failure tags and codes                                                                                                                                                                                                          |
| Data Access Events, Action Invocations, Audit Events ([Data access](./DATA_ACCESS.md), [Actions](./ACTIONS.md)) | Core                 | governed evidence of owner Reads and Actions under each owner's evidence policy                                                                                                                                                              |
| Assortment Decision Evidence of a Product detail                                                                | Assortment           | the visibility decision facts                                                                                                                                                                                                                |
| Audit Event of `pnpm storefront:client`                                                                         | Core                 | operator Principal, reason, database login, binding identifiers                                                                                                                                                                              |

**Guest Search latency.** The private request record can also report four non-overlapping waits in whole
milliseconds once the request is identified as Guest Search. `searchPreRegistryMillis` runs from the edge
boundary to the start of the Current application check or earlier admission failure.
`searchRegistryMillis` measures that check, including any Registry credential exchange. `searchDelegationMillis`
measures obtaining the Search credential, and `searchOwnerMillis` covers the Search client call through response
decoding. A shared answer measures only this request's wait. A phase that fails or times out still counts; a phase
not reached or outside 0–60,000 ms is omitted. Total latency also includes work outside these phases. These times
are not owner-internal measurements, metric labels or response fields.

**Rates.** The request record is the only operational measure. Its outcome class (`success`,
`partial`, `accepted`, `rejected`, `limit`, `owner_unavailable`, `commit_unconfirmed`, `defect`),
route key and Composition revision allow refusals, limit failures, owner outages and partial answers
to be counted per published operation and release in the deployment's logs. The request record holds no
customer identifier. `ownersCalled` lists every owner the request asked, in order; `failedOwner` names the owner whose
answer ended a failed request (its delegation audience, such as `catalog` or `assortment`), and `ownerCapability`
adds that owner's declared capability where the route declares exactly one for it. A defect, a refusal the edge decides
itself and a success name no failed owner. The platform exports no metrics and this repository has no rate view or
alert over them.

**BLOCKED on the platform owner (#1426 AC-07, AC-08, OBS-07; #1427 SEC-03).** Neither this tree nor `main` has a
platform Metric or diagnostic-access facility: no `Metric` instrument is created anywhere and no Permission governs
reading operational records. OntOS does not build a monitoring product for this API. The platform owner has to provide
(1) a metric export that counts, per route key and Composition revision, each outcome class of the request record and
the request-rate and in-flight limit refusals, with no customer identifier as a label; (2) a diagnostic-access
Permission, declared in the authorization catalogue, that a lookup of these records by correlation id must check and
that refuses an unauthorised caller; (3) the retention rule of the records below; (4) for any tracer a deployment
configures, the redaction of the platform's server span, which takes the request URL path (`url.path`, `url.full`) when
it ends and so would carry Retail profile and Counterparty identifiers: this edge cannot change it from inside a route,
and no tracer or exporter is configured in this repository, so it is not scanned. Until then the rate view, the
unauthorised-lookup rejection and the retention rule have no code to prove.

**Access.** No Storefront or edge route returns any of these, and knowing a correlation or invocation
identifier grants no lookup. A storefront or its customer quotes the identifier to the operator. Logs
are read only by whoever the deployment gives log access, and database evidence only through its
database and owner controls; OntOS adds no Permission or screen for either. Failures of an unexpected
kind are logged without what they state ([Errors](./ERRORS.md)).

**Retention inventory.** This API defines and enforces no retention period and deletes nothing. No
Retention Rule, legal hold or disposition in this repository covers the records below, and none is
inferred ([Privacy language](../../../docs/contexts/privacy/CONTEXT.md#retention-and-disposition)).
They remain Privacy's (#509) and have to be decided before production use. "Kept today" states
behaviour, not an approved period.

| Record                                               | Identifies a person by                                                                                                          | Kept today                                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Process logs of the edge, Shell, Core and the owners | client Principal, Tenant, correlation, trace and invocation identifiers                                                         | as long as the deployment's log store keeps them; the repository sets none |
| Platform request log of the edge                     | URL paths of requests outside the storefront routes only; storefront routes are logged by their route key in the request record | as long as the deployment's log store keeps it; the repository sets none   |
| Action Invocations and Audit Events                  | acting Principal (the customer or the client) and Tenant                                                                        | never deleted; a saved reply answers a repeated change key for seven days  |
| Data Access Events                                   | acting Principal and Tenant                                                                                                     | never deleted; one row for each admitted owner Read                        |
| Assortment Decision Evidence                         | no person: company, anonymous browse context, Product and decision facts                                                        | append-only, never deleted                                                 |
| Audit Event of `pnpm storefront:client`              | operator Principal, database login                                                                                              | never deleted                                                              |

## Limits

Body size, deadline and owner attempts per route, the request rate and requests in flight per client
and the token endpoint limits are deployment configuration
([runbook](../../../docs/runbooks/commerce-storefront-client-credentials.md)). Their meaning is in
[Limits](./COMMERCE_STOREFRONT_API.md#limits). Product pages hold at most 50 Products. The rate and in-flight
limits count one Storefront Application of one Tenant on one edge instance: all its visitors share one allowance, and a revoked but unexpired
token still spends it. Either answers 429 `REQUEST_LIMIT_EXCEEDED`: wait the
`Retry-After` seconds, then the request, a change with its same `Idempotency-Key`, can be sent again.

## Not covered by this API

Guest Checkout without registration or Commerce Portal login remains a Launch requirement for later
steps (#341). A [Guest session](./COMMERCE_STOREFRONT_API.md#guest-session) serves the price and availability only; it
is no Guest Checkout. Browser
sessions, cookies and customer screens belong to the storefront (D25).
