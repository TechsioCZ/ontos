# D24 downstream handoff

The route list is that of `e720fbbfc2`; test revisions are those of the
[acceptance evidence](acceptance.md). Development input only: no route is accepted, deployed or ready
for production exposure.

## Published routes

The record of method, path, actor, Channel, permission, owner operations, request and response fields
and public errors is the
[route inventory](../../../packages/commerce-storefront-api-contracts/src/route-inventory.ts), with
contract-checked
[request, answer and error examples](../../../packages/commerce-storefront-api-contracts/examples/storefront-v1.json)
for each route. It holds `GET /storefront/v1/context`, the anonymous `GET /storefront/v1/products` and
`/products/{productId}` (availability on request) and `GET /storefront/v1/me`; for a signed-in Retail
customer profile and saved address reads and changes, the payment term read and own Consent list and
withdrawal; and for a signed-in B2B representative Counterparty profile, shared address book, access
list, grant and revocation, and the payment term read. No payment term preference change is published.
The [consumer reference](../../architecture/COMMERCE_STOREFRONT_API_CONSUMER.md) states the context
and owners of each route, caching, diagnostic records, access, retention and limits. Mechanics:
[Commerce Storefront API](../../architecture/COMMERCE_STOREFRONT_API.md); decision:
[ADR-0033](../../../../docs/adr/0033-commerce-storefront-api-edge.md).
[Route declarations](../../../verticals/commerce-storefront-api/api/ingress/channel-routes.ts) that
are absent from the inventory are not mounted.

## For D25 (storefront backend, #896)

- Call server to server only. The browser never holds the client secret or access token; the edge
  offers no browser caching or CORS contract. No Medusa-shaped route exists.
- Get a token from the Shell token endpoint with OAuth2 client credentials. It names one Selling
  Legal Entity and expires in 300 s without a refresh token; a storefront with several sellers holds
  one per seller. Honour `Retry-After`.
- Send `Ontos-Channel`. Send `Ontos-Customer-Session` only on customer routes; public routes refuse
  a presented session. Sign-in and sign-out go to the Commerce Portal Auth realm, not the edge.
- Browse Products without any customer session
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)): `B2C`
  only, `locale` required, no content; a detail answers its display price (ADR-0035) and availability when asked
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#availability-on-product-detail)), in
  production as `INDETERMINATE`. The list states no total. `limit` is
  the most Products a page lists. A page may be short or empty and still carry `nextCursor` when the
  request's scan budget ended first, and a followed cursor may end with an empty page, so follow the
  cursor rather than counting items. A
  cursor lives 30 minutes and belongs to its exact request context; on `REQUEST_INVALID` for a cursor
  start again from the first page. A listed Product may later answer 404. Show nothing on a 503.
- Start a Retail flow with `GET /storefront/v1/me`: it lists the `profileId` and `state` of each
  profile the signed-in customer may currently read in the token's company. Handle none, one and
  several; no default is chosen. Do not keep the list as authority: each later route is decided again.
  Meanings and refusals:
  [design](../../architecture/COMMERCE_STOREFRONT_API.md#signed-in-customers-profiles). A customer
  without portal access in the company receives `PROFILE_ACCESS_DENIED`, not an empty list.
- Send `Idempotency-Key` on every change and keep it for the same intent. The edge never retries a
  change. On `RESOLVE_COMMIT`, read Current state before doing anything else.
- Localize by `messageKey`; follow `recovery`; never derive meaning from the status alone.
- Send every change as well-formed JSON with a declared `Content-Length`. The served edge does not
  read a body without one. A malformed body is 400 `REQUEST_INVALID`.
- An idle-expired customer session answers `CUSTOMER_SESSION_INVALID`; `CUSTOMER_SESSION_EXPIRED`
  appears only when the portal realm refuses a session it still holds. Sign in again for both.
- Quote the correlation id when reporting a request. A valid `traceparent` is continued to Shell and
  owners.
- **Guest Checkout without registration or Commerce Portal login stays a Launch invariant** for D29
  and D33–D34 (#341). A technical anonymous Guest session is allowed. The edge today creates, accepts
  and forwards no Guest session or evidence, and D24 proves no Cart, Checkout or Order.
- D25 still owes the browser/BFF proof, cookie handling and customer UI. #869, #324, #344 and #891
  stay deferred.

## Blocked scope

| Scope                                  | Blocked on                                                                                                                                                                                              | Who decides or delivers           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Staff policy beyond the whole shop     | Market, Storefront, `B2B` and subject or group audiences, `PURCHASE`, closed Boundaries, list reads, scheduling and a staff screen are not built; whole-shop `VISIBILITY` rules are published over HTTP | Assortment, referenced owners, PO |
| Signed-in customer browsing            | Customer-specific visibility is undecided; public routes refuse a session                                                                                                                               | PO, Assortment                    |
| Guest Quotation                        | Quotation use of a price is not published on the storefront                                                                                                                                             | not D24                           |
| Availability                           | Production Catalog selection meaning and Assortment `PURCHASE` eligibility, so the answer is `INDETERMINATE`                                                                                            | #874 and its owners               |
| Content and media                      | Published owner contract is not consumed                                                                                                                                                                | #1460/#1462                       |
| Invitations                            | Lifecycle and real delivery                                                                                                                                                                             | #326, #1405                       |
| Reconciliation completion              | `APPROVAL` and `CONNECTOR_CORRELATION` evidence                                                                                                                                                         | Their owners, #327                |
| Production exposure of customer routes | #325, #327, #328, #332 (and #326 for invitations) accepted and closed per #253                                                                                                                          | Owner issues, PO                  |

## Deployment prerequisites

The steps and settings are owned by the
[Storefront Client credentials runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md)
and [Deployment](../../architecture/DEPLOYMENT.md). An operator must, before first use:

1. Rebase, pass CI, and run the runbook's pre-deployment query: Principals with the storefront
   workload become token-only. Follow its rollback step before ever rolling Shell back.
2. Apply every Customer Context migration this branch adds (among them Permission grants with
   backfill, reconciliation, the customer's profile list and index, Counterparty subjects and the
   Consent role backfill) and the eight new Assortment migrations (guest browse
   context, candidate read, decision evidence write, evidence identity and reuse, candidate read
   without lock, policy administration routines) before the new Assortment build starts; it needs them
   all. A not yet replaced
   deployment refuses a Binding with a narrowed Permission set during rollout. In a Tenant that
   already has the Retail portal role, adopt its new capabilities
   ([runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md#deployment-configuration-signed-in-customer-routes)).
3. Provision the new `commerce-storefront-api` service, its module credential and its entry in the
   gateway module bindings (updated every release). Product routes also need Assortment's module
   credential and binding: Assortment calls three owners while it answers.
4. Set on Shell `ONTOS_STOREFRONT_TOKEN_LIMITS` (clients are Storefront Registry records, enrolled with
   `pnpm storefront:client`); on the edge
   `ONTOS_STOREFRONT_ROUTE_LIMITS`, with an entry for **every declared** route, mounted or not, and
   the new secret `ONTOS_STOREFRONT_CURSOR_KEY`. New route keys (`products.list`, `products.detail`)
   must be in the value before or with the release: a missing key stops every route. `products.list`
   needs `maxOwnerAttempts` of at least 49, and its deadline also bounds its candidate scan
   ([runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md#deployment-configuration-commerce-storefront-api-edge)).
   The uncertain change routes add `retail-change-resolution.resolve`,
   `counterparty-change-resolution.profile` and `counterparty-change-resolution.access`
   (`maxOwnerAttempts` at least 2). A Tenant that already has the Retail, Counterparty or Consent
   Subject portal role adopts their change lookup capability into it
   ([runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md#uncertain-change-resolution)).
5. For customer routes also set the Commerce Portal realm (`COMMERCE_PORTAL_AUTH_*`),
   `COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS` and `ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT`.
   `zerops.yaml` supplies neither the realm values nor the external identity deployment.
6. Per Tenant: register the service Principal, its two workload bindings and key; activate
   `commerce.storefront-api`; register the application, Channels and Market association; give
   administrators the Retail grant and revoke permissions where needed. Product browsing also needs
   `commerce.storefront-registry`, `commerce.market-catalog`, `commerce.catalog` and
   `commerce.assortment` active, and visibility rules with at least one `ALLOW`. Staff publish them
   ([runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md#staff-publish-and-revoke-visibility-rules));
   an existing Tenant must first adopt the new Catalog permissions into a Role.
7. Limit requests without a valid token at the ingress, verify the trusted proxy hop count, size
   `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT` and `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT` for the
   number of edge instances, and replace placeholder limits with measured values.

Behaviour change to announce: every Commerce-namespace gateway context now requires the session
credential. No production caller was found in this repository.

## Residual security risks

Stated without reproduction detail; the repository is public.

- Review of 2 December 2026. Fixed the same day: the lookup read no longer locks the invocation row; the price group
  resolution of a relayed customer answers only ACTIVE profiles; the nine verticals that still used the default logger
  use the redacting one; `OPEN` now means "no commit is recorded yet", not "nothing is committed"; a test keeps the route
  limits of `.env.example` complete (it was missing a budget: `products.detail` needs 7 attempts). Still open, none leaks
  data across customers, Tenants or profiles:
  - Catalog's 5 to 10 minute lease for a Pricing-purpose meaning with no scheduled end applies to every Pricing
    caller, not only the display price (ADR-0035). The owner final fence still replays Catalog before a decision is
    published. Limiting it needs a display-only flag through Pricing's decision request, the Catalog read and their
    contracts; do it before a Cart or Quotation uses this read.
  - `ONTOS_STOREFRONT_ROUTE_LIMITS` is decoded before the token is verified (the body limit is judged before it), so a
    missing key answers 503 to anonymous callers too; only a deployment readiness check could prevent it.
  - A price request for another customer's profile answers 200 without an amount while the Market question is
    unanswered, instead of `PROFILE_ACCESS_DENIED`; no data is disclosed. The profile check needs the Market context.
  - The change-commit lookup reads do not recheck the Counterparty grant; they answer only the caller's own commit.
  - The relayed Pricing credential is admitted per application pair, not per read (ADR-0034).
- A customer assertion names no channel actor, so owners cannot limit a protected call to the edge's
  routes ([design](../../architecture/COMMERCE_STOREFRONT_API.md#session-handoff)).
- Any holder of the shared runtime database login can call the Assortment policy routines, and so
  change visibility policy of any Tenant outside the policy Actions' controls
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#residual-database-risk-of-the-policy-routines)).
  The repository is public.
- The request rate and in-flight limits count per client and per edge instance, are not measured and
  do not count requests without a valid token; token endpoint counters are per instance. All visitors
  of a storefront share its allowance. One anonymous Product list request may cost up to 44 Catalog
  reads and 4 Assortment listings, each listing with Assortment's own owner reads. Size any front
  limiter from these figures.
- The anonymous Product list can still disclose a bound on how many candidates were not listed, and
  its response time varies with them
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)).
- Shell requires only a readable edge module for a token and its exchanges; the edge's own gate and
  the owner's Action enforce the write class
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#module-state-gate)). A suspended
  application still obtains tokens, which the edge refuses.
- Later owner-to-owner hops recheck the credential only.
- Redaction was checked locally on the published routes only. No retention rule or diagnostic access
  Permission exists, and there is no metrics export or rate view. The platform request log writes URL
  paths with profile and Counterparty identifiers.
- A refused or failed change is found in the owner's log; Core's invocation stays open without an
  outcome. An owner Read is found by the owner's log record; Core's read evidence carries no
  correlation id.
- On storefront paths an unexpected failure is logged without what it states
  ([errors](../../architecture/ERRORS.md)); the process-wide redaction is the product owner's choice.
- A JSON body is read only after authentication, up to the route limit. Nothing bounds how slowly a
  client sends it except the server's own timeout.
- The operator command for Storefront Client workload bindings was not run in this evidence.
- No independent security review of the final revision is recorded here. Shell availability bounds
  all public traffic.

## Product-owner questions (all answered)

Design decisions ([ADR-0033](../../../../docs/adr/0033-commerce-storefront-api-edge.md#open-domain-decisions)).
Only that anonymous visitors see Products is settled there; the list's page filling is the
implementer's design.

1. Should a signed-in customer browse Products, and with which visibility? **Answered 2 December 2026: later, not Launch.**
2. How does a Customer Context consent grant authorize a Privacy Action? **Answered 2 December 2026: as built.**
3. A selling company without an applicable visibility rule gets 503 on both Product routes, also for
   an empty Catalog, not an empty list. Accept as the public behaviour? **Answered 2 December 2026: accepted.**
4. Confirm the anonymous list's page filling and its stated limitation, or ask for another mechanism
   (ADR-0033, open domain decision 3). **Answered 2 December 2026: confirmed by the requester.**

Wording and error contract:

5. Approve or change every entry marked `proposed` in the
   [error catalogue](../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts).
   **Answered 2 December 2026 by the requester; that is not a Product Owner approval (AD-4). The entries keep the `proposed` marker in code and wait for Product Owner approval:** `ACTION_IDEMPOTENCY_KEY_REQUIRED`, `CUSTOMER_DATA_NOT_FOUND`, `CUSTOMER_SESSION_INVALID`, `CUSTOMER_SESSION_REQUIRED`, `MARKET_UNAVAILABLE_FOR_SELECTION`, `STOREFRONT_CHANNEL_FORBIDDEN`, `STOREFRONT_NOT_CURRENT`, `STOREFRONT_NOT_PERMITTED`.
6. A repeated key whose commit is stored answers the original success again; #1423/#1427 describe
   `ACTION_ALREADY_COMMITTED`, which now appears only when the owner cannot replay. Accept? **Answered 2 December 2026: accepted.**
7. No public commit resolution exists; "read Current state" replaces resolving the original
   invocation. Accept for Launch? **Answered 2 December 2026: accepted.**
8. A foreign and an unknown profile answer alike with 403 (`PROFILE_ACCESS_DENIED` on reads,
   `ACTION_PERMISSION_DENIED` on changes), not 404. Accept? **Answered 2 December 2026: accepted.**

Permission and reconciliation behaviour:

9. Binding recovery restores no Permission; each is granted again one by one. Accept the operator work? **Answered 2 December 2026: accepted.**
10. A Permission withdrawn on a retired profile stays withheld when that person binds the survivor. **Answered 2 December 2026: accepted.**
11. Reconciliation revokes the losing profile's bindings and moves none, so a person bound only there
    loses access until bound again. **Answered 2 December 2026: accepted.**
12. An operator may leave retired address facts on the losing profile. Confirm who may decide that. **Answered 2 December 2026: accepted, the operator decides.**
13. Existing open cases drop the retired `CURRENCY_PREFERENCE` requirement, and no case needing
    `APPROVAL` or `CONNECTOR_CORRELATION` can complete until they publish. Accept for Launch? **Answered 2 December 2026: accepted for Launch.**
14. A storefront client Principal permanently loses direct API-key calls, including enrollment
    Actions the edge does not publish. Is a replacement path needed? **Answered 2 December 2026: no replacement path needed.**

Current-user profiles (`GET /storefront/v1/me`):

15. A profile is listed only with `retail.profile.read`. A customer holding, say, only address book
    grants on it is not told its identifier. Accept? **Answered 2 December 2026: accepted.**
16. One profile under reconciliation withholds the whole list for that company, including the
    customer's unaffected profiles. Accept? **Answered 2 December 2026: accepted.**
17. A customer with no portal access in the company is answered 403, indistinguishable from another
    seller or Tenant. Should a storefront instead be able to tell "signed in, no profile yet"? **Answered 2 December 2026: accepted.**
18. For a profile in an open reconciliation case `/me` answers `PROFILE_RECONCILIATION_REQUIRED`,
    while the per-profile routes answer `PROFILE_ACCESS_DENIED` (the owner gate refuses first), although
    the inventory lists the former for the profile read. Which meaning should those routes give? **Answered 2 December 2026: accepted as built; the inventory keeps declaring the code as a possible answer of those routes.**

Staff visibility administration
([design](../../architecture/COMMERCE_STOREFRONT_API.md#staff-administration-of-visibility-rules)):

19. Accept the shared-database-login risk of the policy routines, or fund a dedicated Assortment
    database identity? **Answered 2 December 2026: accepted for Launch; a dedicated identity later.**
20. #682 permits a later start and a scheduled End. Staff commands refuse both, because neither could
    be cancelled. Is scheduling needed, together with a way to cancel it? **Answered 2 December 2026: no scheduling for Launch.**
21. Is "this shop" the seller's `B2C` channel across all storefronts, or one storefront application? **Answered 2 December 2026: "this shop" is the seller's `B2C` channel across all its storefronts, as built; a rule for one storefront application or Market is a later staff command, not Launch.**
22. Is operating without a staff screen and without a list of Rules and Bindings acceptable? **Answered 2 December 2026: accepted for Launch.**

Observed on 1 December 2026:

23. A repeated change key still answers the original reply after the Retail manage Permission was
    revoked, within Core's seven days; it adds nothing and a new key is refused. Accept? **Answered 2 December 2026: accepted.**
24. **Answered 2 December 2026: keep `CUSTOMER_SESSION_INVALID` for Launch.** An idle-expired session is reported as invalid, not expired. Is `CUSTOMER_SESSION_EXPIRED`
    required for it? The portal realm would have to keep evidence of removed sessions, with retention
    under #509.
