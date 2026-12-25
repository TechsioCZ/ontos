# D24 downstream handoff

The route list is the [Storefront API definition](../../../packages/commerce-storefront-api-contracts/src/storefront-api.ts)
and the OpenAPI document generated from it,
[`openapi/storefront-v1.json`](../../../packages/commerce-storefront-api-contracts/openapi/storefront-v1.json), served by
the edge at `/storefront/v1/openapi.json`: 48 published operations: the 47 designed ones (41 after the REST rework of 7 December 2026; on 8 December the preference set, invitation create and new delivery, the own Consent read and change, and invitation acceptance) and, on 9 December, the invitation read with its delivery state (`counterparty-invitation-detail.read`), which the design did not name
([ADR-0037](../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md)). Before the rework the list
was a route inventory of 35 routes. Test revisions are those of the [acceptance evidence](acceptance.md), and what ran
on the final tree of the rework is stated by its [run output](run-output/2026-12-07.md). Development input only: no
route is accepted, deployed or ready for production exposure.

## Published routes

Each operation of the OpenAPI document states its method, path, actor, Channel, permission, owner operations, request
and response schemas, public errors and examples; its operation id is the route key that limits, records and
configuration name. The document holds `GET /storefront/v1/context`; the anonymous `GET /storefront/v1/products`,
`/products/{productId}`, and a Variant's display price and availability under
`/products/{productId}/variants/{variantId}/price` and `.../availability`; the anonymous `B2C` Content reads (a text
by use key, a Product's and a Variant's text, the list of uses and the change feed); and `GET /storefront/v1/me`. For a
signed-in Retail customer it holds profile and saved address reads and changes, the display price read, the payment
term read, the payment term preference set and clear, and the list and change of their own marketing Consent (since
8 December 2026). For a signed-in B2B representative it holds the Counterparty
profile, shared address book, access list, grant and revocation, the payment term read, and an invitation's create,
new delivery and revoke (create and delivery since 8 December 2026). The signed-in customer an invitation was sent to
accepts it with `PUT /storefront/v1/invitations/{invitationId}/acceptance` (`B2B`, since 8 December 2026), also without
a portal role in the inviting company yet.

The rework removed the three `change-resolutions` routes: a client that lost an answer repeats the change with the
same `Idempotency-Key`
([design](../../architecture/COMMERCE_STOREFRONT_API.md#repeating-a-change)). Every designed operation is
published: invitation acceptance was the last, on 8 December 2026
([acceptance](acceptance.md#invitation-acceptance-8-december-2026)). The Consent read and change were published on
8 December 2026 ([acceptance](acceptance.md#own-marketing-consent-8-december-2026)). The payment
term preference set was published on 8 December 2026, but no owner Action grants a Retail profile a payment term
(`change-customer-payment-terms` takes Counterparty profiles only), so in production every set answers `422`
`ACTION_INVALID_INPUT` until a staff or owner path for that exists. The
[consumer reference](../../architecture/COMMERCE_STOREFRONT_API_CONSUMER.md) states the context and owners of each
route, caching, diagnostic records, access, retention and limits, and what each operation without a route waits on.
Mechanics: [Commerce Storefront API](../../architecture/COMMERCE_STOREFRONT_API.md); decisions:
[ADR-0034](../../../../docs/adr/0034-commerce-storefront-api-edge.md) and ADR-0037.

## For D25 (storefront backend, #896)

- Call server to server only. The browser never holds the client secret or access token; the edge
  offers no browser caching or CORS contract. No Medusa-shaped route exists.
- Get a token from the Shell token endpoint with OAuth2 client credentials. It names one Selling
  Legal Entity and expires in 300 s without a refresh token; a storefront with several sellers holds
  one per seller. Honour `Retry-After`.
- Send `Ontos-Channel`. Send `Ontos-Customer-Session` only on customer routes; public routes ignore
  a presented session and answer as they answer none, so no header needs stripping. Sign-in and sign-out go to the Commerce Portal Auth realm, not the edge.
- Browse Products without any customer session
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)): `B2C`
  only, `locale` required. A Variant's display price (ADR-0036) and its availability are their own reads
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#availability-of-a-variant)); availability is
  `INDETERMINATE` in production. The list states no total. `limit` is
  the most Products a page lists. A page is full, or the proven last one without `nextCursor`; when the
  request's scan budget ends first the whole request is a retryable 503 `PRODUCT_DATA_UNAVAILABLE`
  with no Product and no cursor. A
  cursor lives 30 minutes and belongs to its exact request context; on `REQUEST_INVALID` for a cursor
  start again from the first page. A listed Product may later answer 404. Show nothing on a 503.
- Start a Retail flow with `GET /storefront/v1/me`: it lists the `profileId` and `state` of each
  profile the signed-in customer may currently read in the token's company. Handle none, one and
  several; no default is chosen. Do not keep the list as authority: each later route is decided again.
  Meanings and refusals:
  [design](../../architecture/COMMERCE_STOREFRONT_API.md#signed-in-customers-profiles). A customer
  without portal access in the company receives `PROFILE_ACCESS_DENIED`, not an empty list.
- Send `Idempotency-Key` on every change and keep it for the same intent. The edge never retries a
  change. Without an answer, send the same request again with the same key: a recorded change answers again with
  `Idempotent-Replayed: true`, and `ACTION_COMMIT_UNCONFIRMED` (`RETRY_READ`) means repeat it or read Current state.
- Send `If-Match` with the `ETag` of the resource on every versioned change (`PATCH`, `PUT`, and the `DELETE` of a
  saved address, a default address, an invitation or the preference). Without it the answer is 428
  `ACTION_REVISION_REQUIRED`; with a stale one it is 412 `ACTION_REVISION_CONFLICT`.
- Read Content anonymously, with `language` on a text read. A block, row or other unit that names a Product or
  Variant the storefront does not show is left out; a text whose title names one is not answered at all
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#content)).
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

On 3 December 2026 the Product Owner (the user, in chat) decided that scope owned by other issues does not block D24
acceptance: ID-06, the Guest half of RD-04, RD-05 (#874), RD-07 and the Content part of RD-03 (#1460/#1462), ACT-02
(#332), ACT-06 (#326/#1405) and the owner-backed Guest reader (#895/#1419). Each stays BLOCKED in the
[acceptance evidence](acceptance.md#acceptance-of-d24) and re-enters acceptance only when its owner delivers. On
8 December 2026 the Product Owner ordered the customer's own Consent (ACT-02) built, and it is implemented
([acceptance](acceptance.md#own-marketing-consent-8-december-2026)); that order brought it back into D24's scope, and
it was re-graded to PASS the same day. The same
day RD-10, SEC-03 and SEC-04 were accepted without a deployment; the handoff link from #1427 is a GitHub write left to
the user.
On 9 December 2026 the Product Owner accepted ACT-06 on tests alone (no real delivery in development, no storefront claim page); it is PASS in the
[acceptance evidence](acceptance.md#acceptance-of-d24), and real provider delivery stays a pre-production deployment check.

| Scope                                  | Blocked on                                                                                                                                             | Who decides or delivers |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| Staff administration of visibility     | Moved out of D24 (AD-7): no staff Action, routine or screen is delivered here; the anonymous routes read policy the owner seeds                        | Assortment, PO          |
| Signed-in customer browsing            | Customer-specific visibility is undecided; public routes ignore a session                                                                              | PO, Assortment          |
| Guest Quotation                        | Quotation use of a price is not published on the storefront                                                                                            | not D24                 |
| Availability                           | Production Catalog selection meaning and Assortment `PURCHASE` eligibility, so the answer is `INDETERMINATE`                                           | #874 and its owners     |
| Content and media                      | Content reads are published since 7 December 2026; no media is served                                                                                  | #1460/#1462             |
| Invitations                            | Create, deliveries, revoke, acceptance and the read of the recorded delivery are published; no state is a delivery, and none is sent before #1405 runs | #326, #1405             |
| Reconciliation completion              | `APPROVAL` and `CONNECTOR_CORRELATION` evidence                                                                                                        | Their owners, #327      |
| Production exposure of customer routes | #325, #327, #328, #332 (and #326 for invitations) accepted and closed per #253                                                                         | Owner issues, PO        |

## Kept against the answer "move out"

On 2 December 2026 the user answered "move out" for the extras the audit found (AD-3, AD-6 to AD-10). Moved out and
kept on local branches: the own Consent Action (`d24/privacy-own-consent`), the customer relay pairs other than
Pricing's (`d24/customer-delegation`) and staff visibility administration (`d24/assortment-policy-routines`). Seven
items were **not** moved, because a published route or a repository check depends on them. The user's answer
stands until they decide again; each row says plainly what depends on the item.

| Item                                                                                                                            | Why it stays                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #874 Availability: the `availability` owner, its migration and reads, five Inventory Reads, `availability-contracts` (AD-10)    | The Product detail's `availability` field calls it, and the module-entrypoint check expects it. Without it the field has no owner to ask. Row RD-05 stays BLOCKED on #874 either way: only `INDETERMINATE` is observable in production.                                     |
| #327 reconciliation completion: four new Actions and the Customer Context migration `profile-reconciliation-completion` (AD-10) | The migration mixes persistence and routine changes (it redefines about twenty existing routines that live Retail and Counterparty routes also use), so it cannot be lifted out without rewriting them. The four new Actions are called by nothing in the edge.             |
| The Catalog selection-assessment engine rewrite (AD-8)                                                                          | The anonymous Product list and the display price are proven on the set-based assessment; the one-row-at-a-time engine did not meet the list's measured cost. An equivalence suite and four named behaviours pin it.                                                         |
| The Core commit lookup, `ActionCommitLookup` (AD-9)                                                                             | It backs Customer Context's `customer-change-commit` Read, which the edge asks before it repeats a change (since 7 December 2026; until then it backed `RESOLVE_COMMIT` and three `change-resolutions` routes). Without it the edge cannot tell a repeat from a new change. |
| The permanent token-only status of a Principal that ever held the storefront workload (AD-9)                                    | It stops the generic API-key ingress, which the Symmy API uses, from accepting a storefront client's key. Moving it out would let that key act as an ordinary API key again.                                                                                                |
| The channel-ingress generator and its repository boundary rule (AD-9)                                                           | Replaced on 7 December 2026 by the Storefront API definition (ADR-0037); the generator is gone. The boundary rule stays (`scripts/channel-ingress-boundary.mts`): a public route not declared by the definition fails it.                                                   |
| The staff Consent withdrawal and Notice acknowledgement rewiring in Privacy, from #325 (AD-6)                                   | Both now read the Retail Binding through Customer Context's `retail-consent-binding` read, and their tests were rewritten for it. Reverting them means restoring the earlier authority code and tests outside D24 and removing that read.                                   |

None of these is a Product Owner decision. Each can be peeled later with the dependency stated to its owner.

## Deployment prerequisites

The steps and settings are owned by the
[Storefront Client credentials runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md)
and [Deployment](../../architecture/DEPLOYMENT.md). An operator must, before first use:

1. Rebase, pass CI, and run the runbook's pre-deployment query: Principals with the storefront
   workload become token-only. Follow its rollback step before ever rolling Shell back.
2. Apply every Customer Context migration this branch adds (among them Permission grants with
   backfill, reconciliation, the customer's profile list and index and Counterparty subjects), the two new
   Storefront Registry migrations (client bindings and their routines) and the seven new Assortment
   migrations (guest browse context and its guards, candidate read, decision evidence write, evidence
   identity and reuse, candidate read without lock) before the new builds start; they need them
   all. A not yet replaced
   deployment refuses a Binding with a narrowed Permission set during rollout. In a Tenant that
   already has the Retail portal role, adopt its new capabilities
   ([runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md#deployment-configuration-signed-in-customer-routes)).
3. Provision the new `commerce-storefront-api` service, its module credential and its entry in the
   gateway module bindings (updated every release). Product routes also need Assortment's module
   credential and binding: Assortment calls three owners while it answers.
4. Set on Shell `ONTOS_STOREFRONT_TOKEN_LIMITS` (clients are Storefront Registry records, enrolled with
   `pnpm storefront:client`); on the edge
   `ONTOS_STOREFRONT_ROUTE_LIMITS`, with an entry for **every published** route key, and the new secret
   `ONTOS_STOREFRONT_CURSOR_KEY`. A route without its key answers 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`, and no
   other route is affected. The REST rework adds `products.price` (`maxOwnerAttempts` at least 6),
   `products.availability` (at least 5), `contents.read`, `contents.list` and `contents.changes` (at least 4),
   `contents.product-read` and `contents.variant-read` (at least 6), `counterparty-invitation.create` and
   `counterparty-invitation.deliver` (at least 3 each: the delivery record is read after the change),
   `counterparty-invitation-detail.read` and `counterparty-invitation.revoke` (at least 2 each),
   `retail-payment-term-preference.clear` and `retail-payment-term-preference.set` (at least 3),
   `invitation-acceptance.accept` (at least 2), and drops the three `change-resolution` keys.
   `products.list` needs at least 49, and its deadline also bounds its candidate scan
   ([runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md#deployment-configuration-commerce-storefront-api-edge)).
   A Tenant that already has the Retail or Counterparty portal role adopts the change lookup capability into it
   ([runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md#repeated-changes)). Content routes
   need Content installed and active
   ([runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md#content-routes)).
5. For customer routes also set the Commerce Portal realm (`COMMERCE_PORTAL_AUTH_*`),
   `COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS` and `ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT`.
   `zerops.yaml` supplies neither the realm values nor the external identity deployment.
6. Per Tenant: register the service Principal, its two workload bindings and key; activate
   `commerce.storefront-api`; register the application, Channels and Market association; give
   administrators the Retail grant and revoke permissions where needed. Product browsing also needs
   `commerce.storefront-registry`, `commerce.market-catalog`, `commerce.catalog` and
   `commerce.assortment` active, and visibility rules with at least one `ALLOW`; D24 delivers no
   way for staff to publish them ([runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md#visibility-rules)).
7. For invitation create and delivery: set Customer Context's `COMMERCE_INVITATION_PROOF_SEAL_KEY`, and per Tenant
   grant `delegation-revalidate` for the `party-registry` destination with `"sourceAudience":
   "commerce-customer-context"` (ADR-0035 amendment of 8 December 2026,
   [runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md#invitation-contact-customer-context-to-party-registry)).
   A grant that names no source admits no relay of any pair: replace any unnamed `delegation-revalidate` entry left
   from an earlier release with one that names its source, or remove it. Without the grant Shell refuses the relay
   and Customer Context cannot ask Party Registry, so a create or delivery is expected to answer 503
   `ACTION_SERVICE_UNAVAILABLE`; that case is not composed. Nothing sends the message until Communications and its
   worker run (#1405). An invitation lives at most 7 days (Product Owner decision of 8 December 2026). For a customer
   to accept one, each claim link template of `ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES` states `{invitationId}`,
   `{proofReference}` and `{proof}` exactly once ([Deployment](../../architecture/DEPLOYMENT.md)); a template without
   them releases nothing.
8. Limit requests without a valid token at the ingress, verify the trusted proxy hop count, size
   `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT` and `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT` for the
   number of edge instances, and replace placeholder limits with measured values.

Behaviour change to announce: every Commerce-namespace gateway context now requires the session
credential. No production caller was found in this repository.

## Fixed since the review of 2 December 2026

Landed after `06670481f4` on this branch; they replace the open items they touch below.

- **Replay window (T3-6).** A repeated change key inside Core's seven days no longer answers the saved reply after the
  caller's owner-held Permission was revoked: Core asks the owner's authorization again and answers
  `ACTION_PERMISSION_DENIED` like a new call (`ee3297e385`). Question 23 below describes the earlier behaviour.
- **Contract gaps (review finding 3).** Pricing states when it decided (`evaluatedAt`), Product detail publishes Variant
  display facts and answers a Product with no recorded Variant, and each component of a Product detail and Retail price
  answer names the owner capability that supplied it (provenance); a quantity Catalog finds unpriceable is `NO_PRICE`.
- **Retry-After for owner limits** is implemented per the Product Owner's note of 3 December 2026; this handoff's token
  guidance ("Honour `Retry-After`") stands.
- **Review findings 6, 8 and 10 (Registry hardening).** A Registry binding is not rotated once it is no longer active; a
  refused Registry Read of a workload holder is reported as unavailable; the Registry's limits are documented
  (`2404a94436`, `7f6d2a87da`, `609ba02375`).
- **ADR-0035 and ADR-0036 are `accepted`**: approved by the user as Product Owner on 3 December 2026. No separate
  security review of the Pricing relay is on record; its residual risks stay open.
- **Shell changes of 8 December 2026 signed off.** The Product Owner signed off on 8 December 2026 (chat approval in
  the implementing session) the customer-delegation pairs Customer Context to Payment Term Catalog, Customer Context to
  Party Registry and Privacy to Customer Context
  ([ADR-0035 amendments](../../../../docs/adr/0035-delegation-for-signed-in-shop-customers.md#amendment-8-december-2026-the-payment-term-preference-pair)),
  and the operation-bound customer assertion for invitation acceptance
  ([ADR-0034 amendment](../../../../docs/adr/0034-commerce-storefront-api-edge.md#amendment-8-december-2026-a-customer-with-no-portal-role-may-accept-an-invitation)).
  It is a Product Owner sign-off, not an independent security audit; agents reviewed each lane's change. Each pair
  stays off until the operator grants its `delegation-revalidate` entry.

## Residual security risks

Stated without reproduction detail; the repository is public.

- Review of 2 December 2026. Fixed the same day: the lookup read no longer locks the invocation row; the price group
  resolution of a relayed customer answers only ACTIVE profiles; `OPEN` now means "no commit is recorded yet", not "nothing is committed"; a test keeps the route
  limits of `.env.example` complete (it was missing a budget: `products.detail` needs 7 attempts). Still open, none leaks
  data across customers, Tenants or profiles:
  - Catalog's 5 to 10 minute lease for a Pricing-purpose meaning with no scheduled end applies to every Pricing
    caller, not only the display price (ADR-0036). The user decided on 2 December 2026 to keep it as a rule for
    all consumers and to record it in Catalog's contract
    ([Catalog's validity lease](../../architecture/COMMERCE_STOREFRONT_API.md#catalogs-validity-lease)); the
    Catalog owner has not reviewed it and must before release. The owner final fence still replays Catalog before
    a decision is published. Limiting it needs a display-only flag through Pricing's decision request, the Catalog
    read and their contracts; do it before a Cart or Quotation uses this read.
  - The limits of a route are read before the token is verified (the body limit is judged before it), so a missing
    or unusable entry answers that route 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE` to anonymous callers too; only
    a deployment readiness check could prevent it. Other routes are not affected; a missing or unparsable value as a
    whole, and an unusable per-client limit, fail every route.
  - A price request for another customer's profile answers 200 without an amount while the Market question is
    unanswered, instead of `PROFILE_ACCESS_DENIED`; no data is disclosed. The profile check needs the Market context.
  - The change-commit lookup reads do not recheck the Counterparty grant; they answer only the caller's own commit.
  - The relayed Pricing credential is admitted per application pair, not per read (ADR-0035).
- A customer assertion names no channel actor, so owners cannot limit a protected call to the edge's
  routes ([design](../../architecture/COMMERCE_STOREFRONT_API.md#session-handoff)).
- The request rate and in-flight limits count per client and per edge instance, are not measured and
  do not count requests without a valid token; token endpoint counters are per instance. All visitors
  of a storefront share its allowance. One anonymous Product list request may cost up to 44 Catalog
  reads and 4 Assortment listings, each listing with Assortment's own owner reads. Size any front
  limiter from these figures.
- The anonymous Product list answers a complete page or a declared 503 `PRODUCT_DATA_UNAVAILABLE`
  when its scan budget (200 candidates) ends first. Whether a request completes, and its response time,
  still vary with the hidden candidates, so a storefront that shows few Products of a long Catalog cannot
  be listed from there
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)).
- Shell requires only a readable edge module for a token and its exchanges; the edge's own gate and
  the owner's Action enforce the write class
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#module-state-gate)). A suspended
  application still obtains tokens, which the edge refuses.
- Later owner-to-owner hops recheck the credential only.
- Redaction was checked locally on the published routes only. No retention rule or diagnostic access
  Permission exists, and there is no metrics export or rate view. The platform request log no longer writes
  the URL paths of storefront routes (d24r-08).
- A refused or failed change is found in the owner's log; Core's invocation stays open without an
  outcome. An owner Read is found by the owner's log record; Core's read evidence carries no
  correlation id.
- On storefront paths an unexpected failure is logged without what it states
  ([errors](../../architecture/ERRORS.md)); the process-wide redaction is the product owner's choice.
- A JSON body is read only after authentication, up to the route limit. Nothing bounds how slowly a
  client sends it except the server's own timeout.
- The operator command for Storefront Client workload bindings was not run in this evidence.
- No independent security review of the final revision is recorded here; the Product Owner's sign-off of the Shell
  changes of 8 December 2026 (above) is not one. Shell availability bounds all public traffic.

## Questions for the Product Owner (answered by the requester)

**Who answered.** Every answer below is the requester's: the user, in chat in the implementing session on
2 December 2026. No answer is recorded as a Product Owner decision on GitHub or in a document that names the Product
Owner (AD-4), and none is posted there. The one thing the user approved as Product Owner, the Shell issuer of
[ADR-0034](../../../../docs/adr/0034-commerce-storefront-api-edge.md), is not one of these questions. Where a
question was changed or withdrawn by the remediation, its entry says so. Of the 24 questions 4 (19 to 22) moved out of
D24 with staff visibility administration and are not answered for D24; the rest carry the requester's answer, and
three of those answers (2, 4 and 7) no longer describe the delivered code.

Design decisions ([ADR-0034](../../../../docs/adr/0034-commerce-storefront-api-edge.md#open-domain-decisions)).
Only that anonymous visitors see Products is settled there; the list's page filling is the
implementer's design.

1. Should a signed-in customer browse Products, and with which visibility? **Answered by the requester, 2 December 2026: later, not Launch.**
2. How does a Customer Context consent grant authorize a Privacy Action? **Answered by the requester, 2 December 2026: as built. Withdrawn: the own Consent Action and its grant were removed (AD-6); the question returns with the owner's Consent Self-Service Action (#332).**
3. A selling company without an applicable visibility rule gets 503 on both Product routes, also for
   an empty Catalog, not an empty list. Accept as the public behaviour? **Answered by the requester, 2 December 2026: accepted.**
4. Confirm the anonymous list's page filling and its stated limitation, or ask for another mechanism
   (ADR-0034, open domain decision 3). **Answered by the requester, 2 December 2026: confirmed, then changed the same day by AD-5, a default of the remediation that nobody was asked: a page is complete or a declared error, never a short page with a cursor.**

Wording and error contract:

5. Approve or change every entry marked `proposed` in the
   [error catalogue](../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts).
   **Answered 2 December 2026 by the requester; that is not a Product Owner approval (AD-4). The entries keep the `proposed` marker in code and wait for Product Owner approval:** `ACTION_IDEMPOTENCY_KEY_REQUIRED`, `CUSTOMER_DATA_NOT_FOUND`, `CUSTOMER_SESSION_INVALID`, `CUSTOMER_SESSION_REQUIRED`, `MARKET_UNAVAILABLE_FOR_SELECTION`, `STOREFRONT_CHANNEL_FORBIDDEN`, `STOREFRONT_CONFIGURATION_UNAVAILABLE` (added 2 December 2026, d24r-07, never asked), `STOREFRONT_NOT_CURRENT`, `STOREFRONT_NOT_PERMITTED`.
   Added 25 December 2026 (#2355), marked `proposed` in the same catalogue and never asked: `CUSTOMER_ENROLLMENT_NOT_FOUND`, `ORIGIN_NOT_ALLOWED`, `SEARCH_RESTART_REQUIRED`, `SEARCH_UNAVAILABLE`. **All 13 are open, each waiting for the Product Owner to approve its Czech text or give another one.** The catalogue is the only source of the wording, so no text is copied here; the codes, statuses and recovery stay as they are whatever the answer.
6. A repeated key whose commit is stored answers the original success again; #1423/#1427 describe
   `ACTION_ALREADY_COMMITTED`, which now appears only when the owner cannot replay. Accept? **Answered by the requester, 2 December 2026: accepted.**
7. "Read Current state" replaces resolving the original invocation. Accept for Launch? **Answered by the requester,
   2 December 2026: accepted, when no public commit resolution existed. That premise is withdrawn: three
   `change-resolutions` routes are published (`retail-change-resolution.resolve`,
   `counterparty-change-resolution.profile`, `counterparty-change-resolution.access`). They look a change up by
   its `Idempotency-Key` and the same content, not by `invocationId` as #1423 describes; whether that is acceptable
   is not answered. On 7 December 2026 the REST rework (ADR-0037) removed the three routes: a client repeats the change
   with the same key instead, so the question no longer applies.**
8. A foreign and an unknown profile answer alike with 403 (`PROFILE_ACCESS_DENIED` on reads,
   `ACTION_PERMISSION_DENIED` on changes), not 404. Accept? **Answered by the requester, 2 December 2026: accepted.**

Permission and reconciliation behaviour:

9. Binding recovery restores no Permission; each is granted again one by one. Accept the operator work? **Answered by the requester, 2 December 2026: accepted.**
10. A Permission withdrawn on a retired profile stays withheld when that person binds the survivor. **Answered by the requester, 2 December 2026: accepted.**
11. Reconciliation revokes the losing profile's bindings and moves none, so a person bound only there
    loses access until bound again. **Answered by the requester, 2 December 2026: accepted.**
12. An operator may leave retired address facts on the losing profile. Confirm who may decide that. **Answered by the requester, 2 December 2026: accepted, the operator decides.**
13. Existing open cases drop the retired `CURRENCY_PREFERENCE` requirement, and no case needing
    `APPROVAL` or `CONNECTOR_CORRELATION` can complete until they publish. Accept for Launch? **Answered by the requester, 2 December 2026: accepted for Launch.**
14. A storefront client Principal permanently loses direct API-key calls, including enrollment
    Actions the edge does not publish. Is a replacement path needed? **Answered by the requester, 2 December 2026: no replacement path needed.**

Current-user profiles (`GET /storefront/v1/me`):

15. A profile is listed only with `retail.profile.read`. A customer holding, say, only address book
    grants on it is not told its identifier. Accept? **Answered by the requester, 2 December 2026: accepted.**
16. One profile under reconciliation withholds the whole list for that company, including the
    customer's unaffected profiles. Accept? **Answered by the requester, 2 December 2026: accepted.**
17. A customer with no portal access in the company is answered 403, indistinguishable from another
    seller or Tenant. Should a storefront instead be able to tell "signed in, no profile yet"? **Answered by the requester, 2 December 2026: accepted.**
18. For a profile in an open reconciliation case `/me` answers `PROFILE_RECONCILIATION_REQUIRED`,
    while the per-profile routes answer `PROFILE_ACCESS_DENIED` (the owner gate refuses first), although
    the inventory lists the former for the profile read. Which meaning should those routes give? **Answered by the requester, 2 December 2026: accepted as built; the inventory keeps declaring the code as a possible answer of those routes.**

Staff visibility administration was moved out of D24 on 2 December 2026 (AD-7); questions 19 to 22 about it
moved with it to `d24/assortment-policy-routines` and are not answered for D24.

Observed on 1 December 2026:

23. **Fixed on 3 December 2026 (T3-6): a repeated key now re-asks the owner and is refused once the Permission is revoked; the question no longer applies.** Earlier: a repeated change key still answered the original reply after the Retail manage Permission was
    revoked, within Core's seven days; it added nothing and a new key was refused. Accept? **Answered by the requester, 2 December 2026: accepted.**
24. **Answered by the requester, 2 December 2026: keep `CUSTOMER_SESSION_INVALID` for Launch.** An idle-expired session is reported as invalid, not expired. Is `CUSTOMER_SESSION_EXPIRED`
    required for it? The portal realm would have to keep evidence of removed sessions, with retention
    under #509.
