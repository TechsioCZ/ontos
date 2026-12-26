# D24 acceptance evidence — #1427

## Acceptance of D24

**26 December 2026 · #2358 · BLOCKED.** On `99656a3056`, 19 of the 30 scenarios pass at the stated CI boundary
and 11 are blocked. The [matrix](#matrix) grades observed behaviour. A passing test with a substituted owner
proves only the part it exercised. The [original December grades](#historical-evidence) apply to their dated runs.

**26 December 2026 · recheck at `bb4ed29119` · 20 PASS, 10 BLOCKED.** RD-03 moved to PASS on the
[local runs](run-output/2026-12-26-d24-detail-and-content.md#verification-runs) for #2354 and #2357.
They used the D24 build at `20ac18c8db` with other outputs from `99656a3056`. The CI column still
identifies the earlier build. Neither record is a run of the combined branch.

- **D24 acceptance is BLOCKED.** [Pricing](#pricing-outcomes), [stock and Content](#stock-and-content),
  [owner gates](#owner-gates) and [invitation handoff](#invitation-evidence) remain open.
  No December exception has been applied to this release.
- **Production readiness is BLOCKED.** Operations, Platform, Security and Privacy have no approved target
  [load, Composition, correlation and privacy record](deployment-and-core-contracts.md) here. No deployment
  can be inferred from the workflow name.
- **Guest purchase is BLOCKED downstream.** The [v1 inventory](../../../packages/commerce-storefront-api-contracts/openapi/storefront-v1.json)
  has a buyer invoice read, but no Cart, Checkout or order submission. [#1997](https://github.com/TechsioCZ/ontos/issues/1997)
  needs the anonymous first add, isolated recovery and Cart readiness. [#2171](https://github.com/TechsioCZ/ontos/issues/2171)
  needs the BFF and D24 Checkout path through submission. [#341](https://github.com/TechsioCZ/ontos/issues/341)
  needs an Accepted Order with the correct Party and Retail Profile attribution, safe correlation, idempotency
  and anonymous recovery. No such trace was produced. Launch still requires purchase without registration or
  Portal login. [Guest continuity](../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md#amendment-19-december-2026-guest-continuity-and-purchase-operations)
  belongs inside the purchase operation. Leave verification to #1930, #1931, #1954, #1974 and #2171.
  A display price or a technical Guest session cannot satisfy those gates.

## Matrix

The [#1427 scenarios](https://github.com/TechsioCZ/ontos/issues/1427#issuecomment-7113153994) include the
[invitation](https://github.com/TechsioCZ/ontos/issues/1427#issuecomment-7253939847) and
[Content](https://github.com/TechsioCZ/ontos/issues/1427#issuecomment-7586908137) amendments.
[Merge queue 51858629857](https://github.com/TechsioCZ/ontos/actions/runs/51858629857) succeeded by reusing
[51854685576](https://github.com/TechsioCZ/ontos/actions/runs/51854685576) on the identical Git tree.
The [suite map](run-output/2026-12-26-suite-map.md) links each job to its log and pinned test files.
O is integration, U is unit. Shell test names omit `commerce-storefront-` and `.test.ts`. Numbers after
a test name are source lines. The Shell suites use the map's seeded, isolated CI environment with
a fixture Composition and a staff authentication double. Additional substitutions are stated below.
PASS concerns the named scenario. BLOCKED means a required result or decision is missing even if the cited tests passed.

### Identity and context

| Row   | Status  | CI at `99656a3056`                                                                     | Observed result and substitutions                                                                                                                                                                                                                                        | Owner and remaining scope                                                                                            |
| ----- | ------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| ID-01 | PASS    | [O10] api-context 50–121, [O09] storefront-client-token 648–688                        | Shell-issued client token reaches Registry and the selected company. A raw key or delegated assertion returns 401. Only the separate token suite substitutes Registry.                                                                                                   | Shell and Registry #1417 own deployed enrolment.                                                                     |
| ID-02 | PASS    | [O04] identity 134–276, [O10] api-context 125–164                                      | Two seeded applications have separate Markets, products and cursors. Foreign Market 422, cursor 400, forbidden Channel and unregistered tenant 403, rewritten claim 401.                                                                                                 | Registry and Shell #1417                                                                                             |
| ID-03 | PASS    | [O04] identity 257–276, 512–576, [O09] storefront-client-token 980–996, [O07] refusals | Missing or expired token and disabled key give 401, suspension or removed Channel 403. Re-signed expiry control and injected Shell outage distinguish 503. Old token exchange after binding revocation gives 401 with Registry double.                                   | Shell #1417. See RD-09 for Guest Search reuse.                                                                       |
| ID-04 | PASS    | [O04] identity 367–427, [O10] api-context 545–568                                      | Real Portal sign-in works. Missing, forged, expired, deleted and signed-out sessions fail on protected paths. A Portal cookie renamed for staff and an app token fail. No live staff session was used. SQL-revoked principal binding gives 403 without a Guest fallback. | Portal and Customer Context #1418                                                                                    |
| ID-05 | PASS    | [O10] api-context 796–845                                                              | Anonymous list and detail with just the client token match those with a synthetic Guest cookie. Detail sets no cookie. No login, profile or grant is required.                                                                                                           | Catalog and Assortment #1422. Cookie equivalence tests browsing only.                                                |
| ID-06 | BLOCKED | [O06] price 544–615, [O18] guest-session-postgres                                      | SQL-seeded session rechecked by Customer Context yields Guest evidence for display. Revoked, expired, unknown and malformed references give 400. Injected authority outage yields no amount. Wrong shop is refused at owner level.                                       | #895, #1803 and #1419 need the [purchase authority](#owner-gates) and a composed protected path. No Guest Quotation. |
| ID-07 | PASS    | [O11] permission-context 245–366, [O20] retail-portal-permission-grant-postgres        | Published revocations deny address add and profile read separately in the same session. Address read and the second profile survive. Sign-in and routine-driven binding recovery restore no revoked right.                                                               | Customer Context #325 and #332 own the full grant catalogue.                                                         |
| ID-08 | PASS    | [O11] counterparty 154–225, 400–606                                                    | Seeded representative sees only permitted companies. Granting address use opens no management. Revoke denies the colleague immediately. Replacing a wide grant narrows access to one storefront.                                                                         | Customer Context #328                                                                                                |
| ID-09 | PASS    | [O11] permission-context 459–534, 657–739, [O07] price                                 | B2C and B2B keep seller and Market separate. Ambiguity requires selection, foreign choice gives 422. SQL-injected overlapping Markets give 503. Only the chosen Market is priced.                                                                                        | Market Catalog, Registry and Customer Context #1419                                                                  |

### Reads, errors, cache and load

| Row   | Status  | CI at `99656a3056`                                                                                                                               | Observed result and substitutions                                                                                                                                                                                             | Owner and remaining scope                                                                                                                         |
| ----- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| RD-01 | PASS    | [O10] api-context 796–854, 919–994, [O11] permission-context 615–635                                                                             | Seeded Catalog and Assortment return visible pages, exact Variant IDs and units, requested translation or a notice. A cursor cannot move to another tenant.                                                                   | Catalog and Assortment #1422                                                                                                                      |
| RD-02 | PASS    | [O10] api-context 854–859, 919–971, 1029–1043                                                                                                    | Hidden and absent detail have the same 404 body. Hidden rows leave visible pages unchanged. Exhausted scan returns 503 without items or cursor. Stopping Assortment yields 503 without Product data.                          | D24 and Assortment #1422                                                                                                                          |
| RD-03 | PASS    | [O11] owner-record, [O08] detail-components, [U08] localized-resources                                                                           | Required owner faults fail closed. Optional price and stock failures leave detail available. The [local Content case](#product-components) now returns the missing warning.                                                   | D24 #2354 and Content #2357. This checks the API response.                                                                                        |
| RD-04 | BLOCKED | [O06] [O07] [O08] price, [O20] Pricing, [U08] product-price                                                                                      | Display price and no price from Pricing. Four substituted outcomes locally. [Owner indeterminacy and outages](#pricing-outcomes) are separate.                                                                                | Pricing #895, Catalog and D24 #2354 need the missing end-to-end decisions and lease review.                                                       |
| RD-05 | BLOCKED | [O05] availability 259–337, 459–473, [O08] detail-components 128–166, [U08] product-availability 105–162                                         | Two of three units give informational AVAILABLE. The local [shortage and outage comparison](#stock-and-content) distinguishes the two INDETERMINATE answers.                                                                  | Availability #874, #1805 and D24 #2354 need [exact use and the hint decision](#stock-and-content).                                                |
| RD-06 | PASS    | [O10] api-context, [O11] counterparty, [O04] consent, [O05] payment-terms, [O07] refusals                                                        | Real profile, address, default, grant, term and Consent reads with seeded rights. Foreign subjects refused, stopped term catalogue gives 503 without the term. Retail entitlement and Privacy capabilities supplied directly. | #325, #328, #332 and Privacy. Provisioning remains separate.                                                                                      |
| RD-07 | BLOCKED | [O03] content 109–150, 223–252, 399–414, [O06] public-media 280–341, [O22] content-acceptance #2293                                              | Exact Variant text and masked refusals pass locally. The grant test stores no bytes. The separate Core byte test uses MinIO.                                                                                                  | Content and Security must review registration. Verify [media and private link handling](#stock-and-content) on the target.                        |
| RD-08 | PASS    | [O07] refusals 401–460, [O09] diagnostics, [O12] actions, [U08] error-catalogue and storefront-definition                                        | Mounted-route refusals plus typed body checks distinguish app and session challenges, status, Czech detail, key, retry and recovery. Unit checks compare declarations and catalogue.                                          | D24 #1425. PO approval of 13 texts is separate from matching their current values.                                                                |
| RD-09 | PASS    | [O10] api-context, [O11] permission-context and counterparty, [O09] diagnostics 296–348, [O06] price, [U08] search-read-shares and search-routes | No-store, cross-scope refusals and fresh permission, visibility and Guest checks. An unavailable owner supplies no cached private answer. Guest Search reuse is bounded in clock and owner doubles.                           | D24 and Search own the [five-second exception](deployment-and-core-contracts.md#cache-and-diagnostics). Verify caches on the target under SEC-04. |
| RD-10 | BLOCKED | [O09] diagnostics 459–554, [O10] configuration, [U08] channel-boundary-limits                                                                    | Fixture budgets, forced deadlines and saturation produce 413, 504 and 429. Missing `me.read` budget gives 503 while context still succeeds.                                                                                   | Operations and PO must [measure and approve route limits](deployment-and-core-contracts.md#limits-and-load).                                      |

### Actions, diagnostics and handoff

| Row    | Status  | CI at `99656a3056`                                                                                                                      | Observed result and substitutions                                                                                                                                                                                                                                                      | Owner and remaining scope                                                                                                                  |
| ------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| ACT-01 | PASS    | [O10] api-context 290–403, [O12] actions 444–556, [O11] counterparty                                                                    | Address changes commit, return the governed version and leave audit events. Invalid input, stale revision, foreign or revoked rights change no address. Seeded Retail and B2B bindings.                                                                                                | Customer Context #1423                                                                                                                     |
| ACT-02 | PASS    | [O04] consent 244–395, 433–440                                                                                                          | Privacy records one Consent with Notice across a grant and repeat. Withdrawal works. Concurrent changes return 200 and 412. Foreign profile denied. Three capabilities granted directly.                                                                                               | Privacy and #332. Technical result only. [Scope carry-over](#release-decisions) is not confirmed.                                          |
| ACT-03 | BLOCKED | [O11] counterparty 400–606, [O05] payment-terms 332–432                                                                                 | Scoped grant and revoke work. Retail set, read, replay and clear work with an injected term and explicit permission. An unheld term gives 422.                                                                                                                                         | #328 owns delegation. PO and #332 must decide Retail Launch scope and prove a real entitlement if required.                                |
| ACT-04 | PASS    | [O12] actions 307–437, [O11] counterparty, [O05] payment-terms, [U08] content-and-change-routes                                         | Concurrent address retries add one row. Changed intent at comparison gives 422. A repeated clear gets 204 at the edge only while no preference is held. With a preference, stale `If-Match` gives 412, otherwise the owner decides. Neither clear nor an `UNCHANGED` set marks replay. | D24 and Core #1423. [Operation rules](#repeating-a-change) include fixture-backed preference cases.                                        |
| ACT-05 | PASS    | [O12] actions 563–705, 717–785, [U08] change-semantics, [U07] change-retry                                                              | Lost owner reply and lost database acknowledgement each give `503 ACTION_COMMIT_UNCONFIRMED`. Retry leaves one invocation and one address. Aged commit gives 409, proposal-only caller 403. A retryable `ACTION_SERVICE_UNAVAILABLE` can follow account creation during enrollment.    | D24 and Core #1423. Use the [recovery code](#repeating-a-change). No published proposal response.                                          |
| ACT-06 | BLOCKED | [O04] invitations, [O05] invitation-chain, [O07] invitation-claim-recovery, [O09] invitation-acceptance, [O16] transport, [O22] release | Real lifecycle and claim effects. Delivery state injected, proof passed directly and provider doubled. Inbox receipt unknown.                                                                                                                                                          | #326, #1405, D22 and D24 must satisfy the [four distinct results](#invitation-evidence).                                                   |
| ACT-07 | PASS    | [O10] api-context 429–499, 577–601                                                                                                      | Unknown methods, generic Action and Medusa paths return 404. Medusa body on a published change returns 400. No new customer invocation.                                                                                                                                                | D24 #1415 and #1423                                                                                                                        |
| SEC-01 | PASS    | [O09] diagnostics 229–252, 686–771 and owner-refusal, [O11] owner-record                                                                | Trace and correlation join tenant, Composition revision, failed owner, rejection, uncertain commit and recovery. Wrong issuer forces real Read refusal. Injected outages identify the failed owner.                                                                                    | Core and #1426. Action authentication refusal is not composed here. Deployed build lookup belongs to SEC-03.                               |
| SEC-02 | BLOCKED | [O09] diagnostics 843–862 and storefront-client-token, [O16] transport, [U08] channel-boundary-limits 1361–1426                         | Fixture log and telemetry scans pass. A reused correlation grants no access. Negative control detects the profile ID in an unredacted server span. No real exporter or complete Guest and invitation trace.                                                                            | Platform and Security #1426 must show redacted host spans, restricted access and end-to-end canary scans.                                  |
| SEC-03 | BLOCKED | [O07] refusals 401–460, 489–493, [O11] owner-record 166–217, [O10] configuration                                                        | The two CI suites correlate 36 foreign-subject refusals and four successes with the owners called. Missing Shell URL or module key produces configuration 503. No target build or route traces.                                                                                        | Operations and Platform owe the [deployed Composition](deployment-and-core-contracts.md#deployed-composition) and one trace per operation. |
| SEC-04 | BLOCKED | [U08] storefront-definition and storefront-openapi, [O07] refusals                                                                      | Mounted definition matches OpenAPI. Boundary refusals exercise the inventory. Neither proves all positive paths, operational prerequisites or approvals.                                                                                                                               | PO and #1427 need the [handoff](handoff.md), owner acceptance and H6–H9 evidence.                                                          |

### Product components

RD-03 distinguishes the required visibility path from optional reads. The job references cover the CI baseline. The [local recheck](run-output/2026-12-26-d24-detail-and-content.md#rd-03-one-component-missing) covers all five components.

| Component    | Evidence and result                                                                                                                                                                                                                                                                                                              | Verdict for that case                                              |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Catalog      | [O11] owner-record 64–100, 179–218 injects 503 on `customer-product-detail` specifically. Detail returns 503 naming Catalog in the record. [O09] diagnostics 374–386 sees `PRODUCT_DATA_UNAVAILABLE` on list. [O01] E1-14 intercepts all Catalog calls, so Assortment fails first and the page returns 503 without Product data. | PASS for required failure                                          |
| Assortment   | [O10] api-context 1029–1043 stops the process. Both list and detail give 503 `ASSORTMENT_VERIFICATION_UNAVAILABLE`. A verified hidden item gives 404 instead.                                                                                                                                                                    | PASS                                                               |
| Pricing      | [O06] price 477–508 and [O08] detail-components 152–166 stop Pricing. Detail remains 200. Public price returns 200 `INDETERMINATE` with `PRICE_TEMPORARILY_UNAVAILABLE` and no amount.                                                                                                                                           | PASS on separate REST reads                                        |
| Availability | [O08] detail-components 145–152 stops Availability. Detail remains 200 and two units still cost 200. Stock returns 200 `INDETERMINATE` with `AVAILABILITY_INDETERMINATE`.                                                                                                                                                        | PASS on separate REST reads                                        |
| Content      | [O03] and [O01] show 503 for required text. The CI stub lost an optional note silently. In the [local recheck](run-output/2026-12-26-d24-detail-and-content.md#review-verification), stopping Content leaves the Product at 200 with no note and one `OPTIONAL_CONTENT_UNAVAILABLE`. An unpublished note alone gives no warning. | PASS for the API. The reference page does not display the warning. |

### Pricing outcomes

For RD-04 the public answer is for the same Variant, Unit and quantity. Display data authorizes no purchase
and establishes neither final tax nor a payable amount. [U08] product-price 57–83 checks all five unpriced
projections without an amount. [O08] price 618–655 substitutes three decisions. The
[local Shell test](run-output/2026-12-26-d24-detail-and-content.md#rd-04-price) adds a fourth,
`PRICING_INDETERMINATE`, for both anonymous and Retail calls. Each mapping passes.
The four decisions from a running Pricing owner through D24 remain BLOCKED.

| Owner result or fault         | Source and public observation                                                                                                                                                                                                                                                               | Verdict for that case                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `PRICE_RESOLVED`              | [O07] price 189–223, 286–324. Real Pricing on seeded data, two units at 100 yield `PRICED`, 200 CZK, `PRE_TAX`, `DISPLAY_ONLY`. Anonymous and Retail authority checked separately.                                                                                                          | PASS for display                                                 |
| `NO_APPLICABLE_PRICE`         | [O07] price 286–309. Real unpriced Variant gives `NO_PRICE` with `PRICE_NOT_APPLICABLE`. [O06] price 518–535 separately attributes an unpreparable fractional quantity to Catalog.                                                                                                          | PASS                                                             |
| `PRICING_CONFIGURATION_ERROR` | [O08] Shell answer maps to `CONFIGURATION_ERROR` and `PRICE_CONFIGURATION_ERROR`.                                                                                                                                                                                                           | PASS mapping, BLOCKED owner path                                 |
| `PRICING_CONFLICT`            | [O08] Shell answer maps to `CONFLICT` and `PRICE_CONTEXT_CONFLICT`.                                                                                                                                                                                                                         | PASS mapping, BLOCKED owner path                                 |
| `PRICING_STALE`               | [O08] Shell answer maps to `STALE` and `PRICE_STALE`.                                                                                                                                                                                                                                       | PASS mapping, BLOCKED owner path                                 |
| `PRICING_INDETERMINATE`       | [O20] whole-candidate-tier-groups-public-read-postgres 155–187 revises a Catalog Unit rule. Real Pricing returns indeterminate with Market, purchase context and price-group substitutes. [U08] maps a synthetic result to `INDETERMINATE` and `PRICE_TEMPORARILY_UNAVAILABLE`.             | PASS mapping locally, BLOCKED owner path                         |
| Service or authority outage   | [O06] price 477–508, 604–615 stops Pricing or injects Customer Context failure. Anonymous answer is indeterminate without an amount. Retail with Pricing down gets 503 `AUTHORIZATION_UNAVAILABLE`. [O08] price 675–687 disables the relay and gets Retail 503 `CUSTOMER_DATA_UNAVAILABLE`. | PASS for failure handling. No substantive Pricing decision here. |

### Stock and Content

- **RD-05.** [O05] availability uses real Catalog, Assortment, Inventory and Availability with no Pricing process
  and a fixture-sealed Customer Context reference. Without `PURCHASE` authority the owner is indeterminate.
  With it, three usable units cover two and the owner reports `UNAVAILABLE` for five. Inventory outage is
  indeterminate. No reservation or delivery follows. In [O08] the public shortage and outage both stay
  `INDETERMINATE`. The [local comparison](run-output/2026-12-26-d24-detail-and-content.md#rd-05-availability)
  requests five units against three, then repeats with Availability stopped. Only the shortage carries
  `informationalOutcome=UNAVAILABLE`. Publication is **proposed** pending PO, D24 and D27. A binding negative requires
  current `CURRENT_EXACT_USE`. #874 and #1805 must prove that authority for the exact selection.
- **RD-07.** [O03] shows default and explicit Tenant text agree, Channel is explicit and two storefronts
  receive different text for the same language and use. The [local Variant test](run-output/2026-12-26-d24-detail-and-content.md#rd-07-content-and-media)
  checks `GET products/{productId}/variants/{variantId}/contents/{useKey}` against Tenant and Channel publications.
  A pinned missing translation gives `CONTENT_LANGUAGE_MISSING`. Foreign, hidden and unknown selections
  have matching 404 responses even with Content down. Content and Security must confirm the registration UUID binding.
  [O06] prefers the application's media grant, then the tenant's. A grant
  only for A supplies no public ID to B. Check the absence of private links on the target. After final
  revocation the text remains, the public ID disappears and the old URL is 404. Before revocation the seeded
  asset has no object (503). [O22] separately proves PNG 200, matching bytes and then 404 through Core with
  MinIO and a test relay in place of D24. Target media delivery is NOT_RUN. [#1462](https://github.com/TechsioCZ/ontos/issues/1462)
  owns Content acceptance, [#1577](https://github.com/TechsioCZ/ontos/issues/1577) served pages and
  [#1718](../1710/d25-integration.md#remaining-acceptance-work) exact offer agreement, publication, withdrawal and restore.

**D25 · 26 December 2026.** The [#2372 served test](../../../apps/storefront-reference/tests/served/product-page.test.ts)
uses a scripted Storefront API. It checks exact Variant selection through redirects, masked 404s for
invalid links and 503 without a redirect for unconfirmed membership. #2371 by-path routing and minimal
profile remain BLOCKED. [#2373](../1562/2373-category-discovery.md) is PARTIAL. No public Category page was composed.

### Repeating a change

ACT-04 and ACT-05 follow the [REST decision](../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md#decision-4-as-built-which-routes-ask-the-owner-first)
and the [per-route rules](../../architecture/COMMERCE_STOREFRONT_API_CONSUMER.md#idempotent-replayed-on-each-change-route).

- After a lost reply or `503 ACTION_COMMIT_UNCONFIRMED` with `RETRY_READ` and `retryCommand: true`, repeat
  the identical request with the original key, body, path, selectors, company, Channel, customer and `If-Match`.
  [O12] actions 563–639 verifies the original invocation and exactly one new address after retry.
  A deadline **before** dispatch gives 504 without forwarding.
  For `409 ACTION_ALREADY_COMMITTED` (`REFRESH_GOVERNED_READS`, `retryCommand: false`), refresh reads and stop.
  [U07] checks the BFF choice. The old resolution routes are gone. No published change offers 202.
  [O12] sees 403 `ACTION_APPROVAL_REQUIRED` for a caller who can only propose. A proposal proves no commit.
- **503 alone says nothing about whether an effect occurred.** In particular,
  [enrollment](../../../verticals/commerce-customer-context/api/portal-auth/enrollment/http.ts#L921-L959)
  can create an account before recording its outcome fails. The
  [edge](../../../verticals/commerce-storefront-api/api/ingress/customer-enrollments-ingress.ts#L69-L73)
  can then return retryable `503 ACTION_SERVICE_UNAVAILABLE`. This is a source trace. If retrying, keep the
  original key and intent. Never infer rollback from that response. [Production verification replay](../1598/acceptance.md#auth-and-privacy)
  remains BLOCKED on #2349.
- On 16 saved-address and access routes [the edge](../../../verticals/commerce-storefront-api/api/ingress/change-semantics.ts#L86-L107)
  asks Customer Context first. It sets `Idempotent-Replayed: true` for `COMMITTED` or `REJECTED`, then
  forwards to the owner under the original key. An open or absent record sets no marker. An open record
  leaves the outcome uncertain. Changed intent at comparison gives `422 ACTION_IDEMPOTENCY_CONFLICT`.
  A revoked permission (403), unrecognised invitation secret (404) or preference check can decide first.
  A stale revision can give 412 and a stored refusal can replay as 409 ([U08] change-semantics).
- The other eight changes skip this lookup. Consent omits the marker even though the contract declares it.
  Invitation create, resend and revoke also omit it. Invitation acceptance and enrollment mark only
  owner-confirmed replays.
- For a [preference](../../../verticals/commerce-storefront-api/api/ingress/retail-payment-term-preference-ingress.ts#L136-L189)
  a clear never marks replay. A repeated clear gets 204 at the edge only while no preference is held.
  If one was set since, stale `If-Match` gives 412, otherwise the owner decides. Set checks held terms
  first (422 if unheld). If the term is held but no longer preferred, a stale revision gives 412. Only a change
  with a returned revision at or below the one just read is marked. `UNCHANGED` is never marked.
  See [U08] content-and-change-routes 1339–1399, 1541–1572 and [O05] for the seeded preference.

### Invitation evidence

ACT-06 needs all four results. A created invitation, release of one delivery request, provider acceptance,
receipt by a person and granting access are distinct observations. D24 issues no mail.

1. **Customer Context #326 · lifecycle and release PASS in CI, binding BLOCKED.** [O04] invitations 334–452
   creates, resends, rejects a stale revision (412) and revokes (204) through the owners. The test writes
   `NOT_OBSERVED`, `PROVIDER_ACCEPTED` and `FAILED` itself and checks reset on resend. [O22]
   counterparty-invitation-release-postgres 91–355 allows the committed issuer, invitation and proof.
   Pending stays unconfirmed. Rollback, lost authority, revocation, expiry and supersession prevent release.
   [#2380](../1598/acceptance.md#invitation-handover) adds an optional signed check for intent, issuing Action
   and proof. Signing defaults off. The owner still echoes the attempt. I25 remains BLOCKED.
2. **D21 Communications #1405 · preparation PASS in isolation, deployed preparation BLOCKED.**
   [O16] invitation-communications-transport 45–60, 455–530, 857–915 prepares and activates Czech text
   directly through the domain. The handler and worker check subject, original recipient, company and proof
   link in plain text and HTML. The fixture supplies workload and grant checks, Privacy references, company
   name, original address and claim URL. Missing Privacy evidence stops dispatch. The
   [Czech and English v1 wording](../../architecture/DEPLOYMENT.md#L1308-L1312) was approved on 9 December.
   [#2379](../2378/2379.md) verifies relay registration and revocation locally. Its public resend is Portal
   Auth with a provider double. #2352 still needs the target relay, company, policy, locale, activation and claim page.
3. **D22 #1682 · provider handoff and returned result BLOCKED.** [O16] #1680 exercises the Messaging Adapter
   against `CONTROLLED_DOUBLE` over HTTP. One accepted attempt stays one after redelivery and grants nothing.
   A lost answer stays unknown across restart without automatic resend. [O13] invitation-communication-outcome-reading
   projects synthetic `SENT` then `FAILED` after bounce. [#2381](../2378/2381.md#scenarios) checks late events
   on controlled attempts. [#2382](../2378/2382.md#what-the-ledger-checks) establishes no external effect.
   **Real inbox receipt is unknown.** After [OD-6](handoff.md#invitation-delivery), current Privacy authority and tenant activation,
   [#1682](https://github.com/TechsioCZ/ontos/issues/1682) and [#2383](https://github.com/TechsioCZ/ontos/issues/2383)
   must correlate the real handoff and returned outcome to the original intent and attempt. Record any
   independent receipt evidence separately.
4. **D24 · claim and recovery PASS in CI.** [O05] invitation-chain 91–164, 207–268, 315–337 passes proof
   directly with fixture workload, grant checks and original-address evidence. [O09] invitation-acceptance
   197–237 starts from a seeded invitation. Mismatch or lost grantor authority gives 403, wrong, rotated,
   revoked or another person's spent proof 404 and expiry 422. The same principal recovers the same result
   on the same or a new key. [O07] invitation-claim-recovery 122–198 forces a database failure on grant two.
   Verification survives separately, both grants roll back, retry creates exactly the two #300 rights
   `counterparty.profile.read` and `counterparty.address_book.use` once. A dropped 200 surfaces as 503 and
   recovers the same invocation. No served claim page or transport was exercised.

## Owner gates

A CI result below supplies evidence to the original owner. Each owner must record its own acceptance under
#253. An open issue, a contract or passing D24 projection alone cannot close that gate.

| Owner                                                                | What the build proves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Gate and condition to resume                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#325](https://github.com/TechsioCZ/ontos/issues/325) Retail access  | [O11] permission-context 245–366 checks the privileged published revoke of `retail.address_book.manage` and `retail.profile.read` on one of two profiles. Same-session denial, sibling access and no regrant on sign-in or binding recovery. [O20] retail-portal-permission-grant-postgres 552–615, 713–815 checks the ledger, including history and Consent revocation.                                                                                                                                                              | BLOCKED for owner acceptance. Supply per-right entrypoint evidence with the recovered binding, explicit regrant only and unaffected sibling. Two composed revokes cannot stand for every right.                                                                                                      |
| [#326](https://github.com/TechsioCZ/ontos/issues/326) invitations    | Lifecycle, release and recovery are separate from Communications and transport. See the [four results](#invitation-evidence).                                                                                                                                                                                                                                                                                                                                                                                                         | BLOCKED until #2380 and the joined #2352 and #1682 evidence identify the same authorised delivery and outcome. Record #326 acceptance separately.                                                                                                                                                    |
| [#327](https://github.com/TechsioCZ/ontos/issues/327) reconciliation | [O20] profile-reconciliation-postgres 765–785, 1016–1075, 1584–1624 runs the real ten-owner checks on a constructed merge. Two profiles retain ResourceRefs and a durable alias without grant union. Restart preserves one case. `APPROVAL` and `CONNECTOR_CORRELATION` both answer `NOT_APPLICABLE` for Retail and `RESOLVED` on the Counterparty survivor. A retiring external correlation stays unavailable and the case open. [O11] permission-context 371–425 denies affected reads and changes while unrelated access survives. | BLOCKED from [Party Registry](../../../verticals/party-registry/src/merge/party-merged-publication.ts#L87-L98). No real merge event is published. Resolve [retiring correlations](../1773/1802.md#L50-L70), then demonstrate delivery from the producer, replay, restart and preservation of rights. |
| [#328](https://github.com/TechsioCZ/ontos/issues/328) Counterparty   | [O11] counterparty 400–606 demonstrates exact delegation, narrower replacement, immediate revocation, foreign refusal and last administrator protection. Address use gives no management. [The catalogue](../../../verticals/commerce-customer-context/shared/domain/permission-catalog.ts#L166-L181) reserves `counterparty.approval.request.manage` for submitted request lifecycle and handoff within a storefront. It is neither customer-delegable nor internally grantable. Decision and hierarchy rights are separate.         | BLOCKED until owner acceptance covers the grantable set and exclusions. Retain CZK for Launch. No exchange-rate or multi-currency proof.                                                                                                                                                             |
| [#332](https://github.com/TechsioCZ/ontos/issues/332) Retail rights  | [U03] maps [ten rights](../../../verticals/commerce-customer-context/shared/domain/profile-contracts.ts#L184-L339). [O20] covers baseline profile read, address use and management, history, repeat order, aftercare, claim creation and Consent. Notifications and payment preference are optional. [O04] proves the actual Privacy change with fixture grants. [O05] seeds Retail payment eligibility.                                                                                                                              | BLOCKED for provisioning, per-right owner acceptance and the Retail Launch decision below.                                                                                                                                                                                                           |

[O04] consent 433–440 grants `commerce.customer-context.retail-consent-binding.read`,
`privacy.core.consent.self-service` and `privacy.core.own-consent.read` directly. Privacy and Customer Context
must prove real role provisioning, exact binding and loss of Consent access under the same session.
In [O04] consent 352–376 a forced Customer Context outage gives 503. Privacy history is unchanged in
that specific fault and one withdrawal is recorded after service returns and the same request is repeated.
The [payment term assignment](../../../verticals/commerce-customer-context/shared/actions/change-customer-payment-terms.ts#L11-L16)
takes Counterparty profiles only. Without a held Retail term, a set returns 422 and no preference can confer
eligibility. PO and #332 must decide whether Launch needs that choice. If required, prove a real Retail
assignment, set, governed read and clear.

Other dependencies stay **BLOCKED** at their owners.

- Shell and Registry #1417 must enrol and rotate a client on the target and demonstrate revocation, including
  the Guest Search window. See the [operator handoff](handoff.md#deployment-prerequisites).
- [#895](https://github.com/TechsioCZ/ontos/issues/895), [#1803](https://github.com/TechsioCZ/ontos/issues/1803)
  and #1419 must exercise protected Guest Pricing and Quotation with current, foreign, stale and
  unavailable evidence. The [general production authority](../../../verticals/commerce-customer-context/api/commerce-customer-context-production-layers.ts#L57-L63)
  remains unavailable. [ID-06](run-output/2026-12-26-d24-detail-and-content.md#id-06-guest) covers display only.
  Catalog must review the
  [five to ten minute validity lease](../../architecture/COMMERCE_STOREFRONT_API.md#catalogs-validity-lease)
  across consumers before release.
- [#874](https://github.com/TechsioCZ/ontos/issues/874), [#1805](https://github.com/TechsioCZ/ontos/issues/1805),
  Catalog, Assortment and Content must supply the [selection and publication proofs](#stock-and-content).
  The [Pricing](#pricing-outcomes) owner paths remain open.

## Release decisions

The December decisions below are recorded for earlier work. The cited chat register is outside this checkout.
No release-specific confirmation was found in the [#1427 record](https://github.com/TechsioCZ/ontos/issues/1427).
PO and the named owners must record the build, scope and decision for each exception they want to carry over.

| Earlier decision                               | Carry-over to this release | Consequence                                                                           |
| ---------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------- |
| 3 December, exclude externally owned scope     | not confirmed              | #1427 must identify any excluded work. RD-04 remains open independently.              |
| 3 December, accept RD-10 without deployed load | not confirmed              | Operations and PO still owe measurements and thresholds.                              |
| 3 December, accept SEC-03 without a deployment | not confirmed              | Platform still owes the build, configuration and route correlations.                  |
| 3 December, waive missing SEC-04 outputs       | not confirmed              | #1427 still needs H6, H8 and H9, including owner decisions.                           |
| 8 December, bring ACT-02 back into scope       | not confirmed              | Retain its technical PASS. PO, #1427 and Privacy must record release scope.           |
| 9 December, accept ACT-06 on tests alone       | not confirmed              | PO, #1427, #326 and #1405 must record any exception. Real transport remains unproved. |

## Required outputs (#1427 H1–H9)

- **H1–H3.** [OpenAPI](../../../packages/commerce-storefront-api-contracts/openapi/storefront-v1.json),
  [examples](../../../packages/commerce-storefront-api-contracts/examples/storefront-v1.json) and
  [error catalogue](../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts) give operations,
  actors, permissions, schemas and errors. The [13 proposed texts](handoff.md#proposed-error-texts)
  await PO approval.
- **H4–H5.** [Matrix](#matrix), [job records](run-output/2026-12-26-suite-map.md) and
  [owner gates](#owner-gates). Owner closure remains BLOCKED.
- **H6–H7.** [Deployment, load, cache and privacy](deployment-and-core-contracts.md) remain BLOCKED.
- **H8–H9.** [Handoff](handoff.md) and [draft for #1427](acceptance-package.md#draft-for-1427) are ready
  for review. Posting, required positive and negative evidence and original owner acceptance remain BLOCKED.

[O01]: run-output/2026-12-26-suite-map.md#o01
[O03]: run-output/2026-12-26-suite-map.md#o03
[O04]: run-output/2026-12-26-suite-map.md#o04
[O05]: run-output/2026-12-26-suite-map.md#o05
[O06]: run-output/2026-12-26-suite-map.md#o06
[O07]: run-output/2026-12-26-suite-map.md#o07
[O08]: run-output/2026-12-26-suite-map.md#o08
[O09]: run-output/2026-12-26-suite-map.md#o09
[O10]: run-output/2026-12-26-suite-map.md#o10
[O11]: run-output/2026-12-26-suite-map.md#o11
[O12]: run-output/2026-12-26-suite-map.md#o12
[O13]: run-output/2026-12-26-suite-map.md#o13
[O16]: run-output/2026-12-26-suite-map.md#o16
[O18]: run-output/2026-12-26-suite-map.md#o18
[O20]: run-output/2026-12-26-suite-map.md#o20
[O22]: run-output/2026-12-26-suite-map.md#o22
[U03]: run-output/2026-12-26-suite-map.md#u03
[U07]: run-output/2026-12-26-suite-map.md#u07
[U08]: run-output/2026-12-26-suite-map.md#u08

## Historical evidence

The following records keep the earlier branch, test environments, exceptions and grades in their original
scope. In particular, [9 December](run-output/2026-12-09-final.md) covers local `279a8c88e7`. The corrections
of 25 December cite CI on `6c8fa4eee`. For the release assessment use the [current matrix](#matrix).

<details>
<summary>Earlier verdict, decisions and run notes</summary>

**Verdict: every in-scope row is PASS, and the five BLOCKED rows are owned by other issues and do not block D24 acceptance. Nothing here is production ready. ACT-06 is PASS on tests only: no real delivery was sent and no transport result is proven, and the #1427 rule "without a proven transport the delivery acceptance stays `BLOCKED`" is overridden by the Product Owner's decision of 9 December 2026, which the Product Owner confirmed again on 9 December 2026 (the user, in chat, during the audit remediation). The grade stands.**
Of the 30 rows of the #1427 matrix, 25 are PASS (ID-01 to ID-05, ID-07 to ID-09, RD-01, RD-02, RD-06, RD-08 to RD-10,
ACT-01 to ACT-07, SEC-01 to SEC-04), none is FAIL and 5 are BLOCKED and out of D24's scope (ID-06, RD-03,
RD-04, RD-05, RD-07; see [Acceptance of D24](#historical-acceptance-of-d24)). ACT-02 was re-graded from BLOCKED to PASS on
8 December 2026: the Product Owner's order of that day brought it back into D24's scope, and it is implemented and
composed ([own marketing Consent](#own-marketing-consent-8-december-2026)). Eleven of the 25 PASS rows carry a
caveat that is written in the row (ID-01, RD-02, RD-08, RD-09, ACT-05, ACT-06, SEC-01, SEC-02, and RD-10, SEC-03, SEC-04, which are accepted
without a deployment by the Product Owner decision of 3 December 2026). None is "not run" as a whole row. Statuses are the
#1427 model's: PASS, FAIL, BLOCKED, not run; the decisions of 3 December 2026 invent no other. The earlier header claim
that 23 rows pass and that no row is partial, blocked or failing is withdrawn: it rested on a status, `ACCEPTED` (shown as
"Was" below), that the #1427 acceptance model does not have, and the commits that introduced it (`3eeb354bb2`,
`b06b668c46`, `9daaac8267`, ids of the branch before its rebase) changed only documents. This re-grade is provisional; it
follows the audit (spec vs code audit, unavailable in this checkout, acceptance matrix) and is
redone after the final run, whose output is committed as [run output of 2 December 2026](run-output/2026-12-02.md). This
is delivery evidence for the stated revisions, not current guidance. It changes no GitHub state. Related:
[roll-ups and per-issue verdicts](rollups.md), [downstream handoff](handoff.md).

### REST rework, 7 December 2026

The Storefront API became REST, defined by one Effect HttpApi definition
([ADR-0037](../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md), branch
`feat/storefront-rest-api`). The route inventory is replaced by the
[definition](../../../packages/commerce-storefront-api-contracts/src/storefront-api.ts) and the
[OpenAPI document](../../../packages/commerce-storefront-api-contracts/openapi/storefront-v1.json) generated from it,
which the edge serves at `/storefront/v1/openapi.json`. **The rework of 7 December changes no row status**: a status is changed only by a
re-grade, and none was made that day. The re-grades that followed are ACT-02 (PASS, 8 December) and ACT-06 (PASS on tests
only, 9 December); the rows of the table below describe the state of the date they name. What the rework changes in the
evidence:

| Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Rows it touches |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 41 published operations instead of 35. Added: `products.price`, `products.availability`, the five `contents.*` reads, `counterparty-invitation.revoke`, `retail-payment-term-preference.clear`. Removed: the three `change-resolution` routes. Every other route key is unchanged. On 8 December 2026 `retail-payment-term-preference.set`, `counterparty-invitation.create` and `counterparty-invitation.deliver` were published too, so 44, and the customer's own Consent read and change (`retail-consents.list`, `retail-consent-change.change`), so 46, and invitation acceptance (`invitation-acceptance.accept`), so 47: every designed operation. On 9 December 2026 the invitation read with its delivery state (`counterparty-invitation-detail.read`) was added, which the design did not name: 48 published, 47 designed. | H1, H3, SEC-04  |
| A lost answer is recovered by repeating the change with the same `Idempotency-Key`; a recorded change answers again marked `Idempotent-Replayed`. The LOOKUP evidence of ACT-05 described the removed routes; the actions suite now proves the repeat. `ACTION_COMMIT_UNCONFIRMED` now states `RETRY_READ` and `retryCommand: true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | ACT-04, ACT-05  |
| Versioned changes take `If-Match` (`428` `ACTION_REVISION_REQUIRED` without it, `412` `ACTION_REVISION_CONFLICT` when stale); success answers are `201` with `Location`, `200` with `ETag`, or `204`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | ACT-01, RD-08   |
| The five Content reads are published; four are composed (content suite), the Variant's text read is not. RD-07 stays BLOCKED on its owner issues until a re-grade.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | RD-03, RD-07    |
| Invitation revoke is published and composed only as refusals: no invitation can be created on this path (Party Registry). On 7 December 2026 create, deliveries and acceptance were not yet published (they were on 8 December, below), and ACT-06 was BLOCKED then; it was re-graded to PASS on tests only on 9 December 2026.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | ACT-06          |
| The payment term preference clear is published and composed for a profile without a preference and for another profile. On 8 December the preference set was published too, with the Shell pair Customer Context to Payment Term Catalog restored (ADR-0035 amendment). It is composed for a term seeded by test setup: set, replayed repeat, refusals, and a successful clear ([run output](run-output/2026-12-08-payment-term-preference.md)). No owner Action grants a Retail profile a payment term (`change-customer-payment-terms` takes Counterparty profiles only), so in production every set answers `422` until a staff or owner path exists. Both Consent operations were published the same day ([own marketing Consent](#own-marketing-consent-8-december-2026)). ACT-02 was re-graded to PASS later on 8 December 2026. | ACT-02          |
| 8 December 2026: invitation create and new delivery are published, and create, a new delivery and a successful revoke are composed with Party Registry running (invitations suite). No owner read confirmed a delivery then, and ACT-06 was BLOCKED. 9 December 2026: the owner's recorded delivery state is read and shown ([invitation delivery state](#invitation-delivery-state-9-december-2026)); it is at most a provider acceptance. ACT-06 is PASS on tests only since the Product Owner's decision of 9 December 2026 (see its row).                                                                                                                                                                                                                                                                                          | ACT-06          |
| 8 December 2026: invitation acceptance (`invitation-acceptance.accept`) is published and composed over the real owners on an invitation seeded through Customer Context's routines ([invitation acceptance](#invitation-acceptance-8-december-2026)). ACT-06 is invitation delivery, which was BLOCKED then and is PASS on tests only since 9 December 2026 (see its row).                                                                                                                                                                                                                                                                                                                                                                                                                                                             | ACT-06          |

Run output of the rework: [run output of 7 December 2026](run-output/2026-12-07.md), for the preference set
[run output of 8 December 2026](run-output/2026-12-08-payment-term-preference.md), and for the invitation create and
new delivery [run output of 8 December 2026](run-output/2026-12-08-invitations.md), for the 7-day invitation
lifetime [run output of 8 December 2026](run-output/2026-12-08-invitation-lifetime.md), and for invitation acceptance
[run output of 8 December 2026](run-output/2026-12-08-invitation-acceptance.md); every storefront composed suite on
the merged branch: [final run of 8 December 2026](run-output/2026-12-08-final.md), and after the delivery state and invitation chain lanes and their review fixes, [final run of 9 December 2026](run-output/2026-12-09-final.md). The dated sections and matrix
cells below describe the tree they name.

### Own marketing Consent, 8 December 2026

On 3 December 2026 the Product Owner put ACT-02 out of D24's scope and left it BLOCKED on #332. On 8 December 2026 the
Product Owner ordered the customer's own Consent built (lane srest-10 of the REST rework, branch
`srest/10-own-consents`, local and unpushed). Under #1412 it is now implemented:

- `GET /storefront/v1/retail-profiles/{profileId}/consents` lists the customer's own marketing Consent, the offered
  channels they have not decided, and every other own Consent they can still withdraw.
- `PUT /storefront/v1/retail-profiles/{profileId}/consents/{consentId}` gives a not given marketing Consent with the
  Notice shown, or withdraws any listed Consent.
- Privacy owns both: its own-Consent Read and its Consent Self-Service Action, which #332's `retail.consent.manage`
  gates on the customer's own Retail binding. Rules:
  [Commerce Storefront API](../../architecture/COMMERCE_STOREFRONT_API.md#own-marketing-consent) and the
  [Privacy context](../../../../docs/contexts/privacy/CONTEXT.md).
- The Shell pair Privacy to Customer Context that this needs is the
  [ADR-0035 amendment](../../../../docs/adr/0035-delegation-for-signed-in-shop-customers.md#amendment-8-december-2026-privacy-to-customer-context).
  The Product Owner signed it off on 8 December 2026 (chat approval in the implementing session); that is a Product
  Owner sign-off, not an independent security audit. The operator's opt-in grant stays the production switch.

The composed suite
[commerce-storefront-consent.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-consent.test.ts)
proves the list with opaque Consent ids, a give with the shown Notice, the same give repeated under its Idempotency-Key
(the same answer, no second decision), `404` for giving it again, a withdrawal, `428` without `If-Match`, `412` on a
stale one, two simultaneous changes on one revision (one `200`, one `412`, one decision), and `403` for a profile the
customer is not bound to. The refusals suite now refuses both routes for a foreign subject through
Privacy itself: [run output of 8 December 2026](run-output/2026-12-08-own-consents.md).

**Re-graded on 8 December 2026: ACT-02 is PASS.** The lane itself changed no status. ACT-02 is no longer blocked by a
missing owner Action, and the Product Owner's order of 8 December 2026 supersedes the 3 December decision that put it
out of D24's scope, so it is back in D24's scope. `commerce-storefront-consent` passes in the
[lane's run](run-output/2026-12-08-own-consents.md) and in the
[final run of 8 December 2026](run-output/2026-12-08-final.md).

### Invitation delivery state, 9 December 2026

Lane srest-12 (branch `srest/12-delivery-state`, product owner: "do whatever you need to unblock it", 9 December 2026)
adds what ACT-06 lacked on the owner side of delivery: **the recorded result is readable.**

- Customer Context's `counterparty-access-invitation-read` now also answers `delivery`, the outcome the observer
  recorded for the invitation's newest message (`NOT_OBSERVED`, `NOT_SUBMITTED`, `PENDING`, `PROVIDER_ACCEPTED`,
  `NOT_SENT`, `FAILED`, `UNCERTAIN`) with its observation instant, through the new routine
  `read_invitation_delivery_state`. It never carries the recipient, the claim proof, the delivery reference or the
  codes. A resend rotates the proof, so an earlier message's outcome is never stated for the later one.
- The storefront states it: create, new delivery and the new `GET invitations/{invitationId}?scope=` answer
  `delivery`; the hard-coded "unconfirmed" is gone, and the notice `INVITATION_DELIVERY_UNCONFIRMED` stays on every
  answer because no state is a delivery (the stored `SENT` only means at least provider-accepted).
- The composed invitations suite now reads the delivery through the storefront: nothing observed after create, resend
  and read; `PROVIDER_ACCEPTED` and then `FAILED` once the owner's routine records them (the test is the writer, not
  the Communications worker; the composed suites still run no worker and no provider); a new delivery starts
  `NOT_OBSERVED` again whatever the message before it came to; an invitation of another scope or one that does not
  exist is `404`, one of a Counterparty the customer does not administer `403`, none carrying a delivery.

**ACT-06 was re-graded to PASS on 9 December 2026** by the Product Owner's decision of 9 December 2026 (the user, in chat, as Product Owner and invitation owner), on tests alone (see its row), and the Product Owner confirmed on 9 December 2026 that the grade stands. What a real transport result needs, and what is therefore left to a pre-production deployment check: a Communications worker and a provider that
record a result from a message that left, composed with a deployed Privacy binding policy (none exists; the Privacy
owner decides its values). Run output:
[invitation delivery state, 9 December 2026](run-output/2026-12-09-delivery-state.md).

### Invitation acceptance, 8 December 2026

One more operation is published: `invitation-acceptance.accept`,
`PUT /storefront/v1/invitations/{invitationId}/acceptance` (lane srest-09, branch `srest/09-invitation-acceptance`,
product owner decision of 8 December 2026). The signed-in customer an invitation was sent to accepts it with the secret
its link carried. A composed suite proves it over the real owners:

- accept, then read the Counterparty;
- another signed-in customer holding the right secret is refused as another address;
- a wrong secret and an invitation already used are one neutral `404`;
- a repeat under the same key is replayed;
- the Retail profile stays;
- a storefront invitation is accepted only on its own storefront.

The refusals suite covers the route as it covers every published route. **This operation changed no row status.** ACT-06 is invitation
delivery, which was BLOCKED on #1405 and #326 at that date and is PASS on tests only since 9 December 2026. The invitation in the composed proof is seeded through Customer
Context's own routines, because creating one needs Party Registry's contact reads. Run output:
[invitation acceptance, 8 December 2026](run-output/2026-12-08-invitation-acceptance.md).

### Status changes in this re-grade

| Row    | Was      | Now     | Gate                                                                                                                                                                                                                                              |
| ------ | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ID-06  | PASS     | BLOCKED | #895, #1419: no owner Guest reader; display price kept (AD-1)                                                                                                                                                                                     |
| RD-02  | PASS     | PASS    | AD-5: a complete page or a declared error instead of a disclosed bound                                                                                                                                                                            |
| RD-03  | PASS     | BLOCKED | RD-07 (#1460, #1462, AD-12); no owner outage injected                                                                                                                                                                                             |
| RD-04  | PASS     | BLOCKED | AD-8, #1419: 3 of 7 Pricing outcomes composed; no owner Guest reader                                                                                                                                                                              |
| RD-05  | ACCEPTED | BLOCKED | #874                                                                                                                                                                                                                                              |
| RD-07  | ACCEPTED | BLOCKED | #1460, #1462 (AD-12)                                                                                                                                                                                                                              |
| RD-10  | ACCEPTED | PASS    | accepted without a deployment, Product Owner decision of 3 Dec 2026 (measured numbers are laptop relative cost)                                                                                                                                   |
| ACT-02 | PASS     | PASS    | BLOCKED on 2 Dec 2026 (AD-6, #332: Consent Self-Service Action not delivered); PASS again by the re-grade of 8 Dec 2026: back in D24 scope by Product Owner order of 8 Dec 2026, consent suite passes                                             |
| ACT-06 | ACCEPTED | PASS    | BLOCKED until 9 Dec 2026 (#326, #1405, AD-12); PASS by Product Owner decision of 9 Dec 2026, tests only (no real delivery, no claim page, transport not proven; the #1427 rule is overridden), confirmed again by the Product Owner on 9 Dec 2026 |
| SEC-01 | ACCEPTED | PASS    | Core record of a refused owner authentication delivered (d24r-08b)                                                                                                                                                                                |
| SEC-02 | ACCEPTED | PASS    | Metric surface and the edge's own spans scanned (d24r-14); the platform's server span with `url.path` is not controlled, see the row below; invitation secret case N/A                                                                            |
| SEC-03 | ACCEPTED | PASS    | accepted without a deployment, Product Owner decision of 3 Dec 2026; route records composed                                                                                                                                                       |
| SEC-04 | PASS     | PASS    | H6, H8, H9 waived by Product Owner decision of 3 Dec 2026; handoff link from #1427 left to the user                                                                                                                                               |

ID-01, RD-08, RD-09 and ACT-05 stay PASS with the caveat written in their rows. The other 13 rows are unchanged by the re-grade. The decisions of 3 December 2026 then moved RD-10, SEC-03 and SEC-04 from BLOCKED to PASS (caveat in each row) and left the seven out-of-scope rows BLOCKED. The re-grade of 8 December 2026 moved ACT-02 back to PASS, and the decision of 9 December 2026 moved ACT-06 to PASS on tests alone, so five rows stay BLOCKED.

## Historical acceptance of D24

Decisions of the Product Owner (the user, in chat in the implementing session, 3 December 2026; recorded in the
decision register `docs/pr-1826-d24-audit-decisions.md`, a local file that is not committed): "what is out of D24's
scope does not block acceptance", and "no real deployment now; the deployment-owned rows can be accepted without a
deployment".

**D24 acceptance requires all rows in D24's scope to be PASS.** The rows below are owned by other issues. Apart from
ACT-02 and ACT-06, they stay BLOCKED, do not block D24 acceptance, and re-enter acceptance only when their owner delivers. ACT-02
is back in D24's scope by the Product Owner's order of 8 December 2026 and is PASS.

| Row    | Status  | Owner issue                                                  | What stays in D24's scope                                                                            |
| ------ | ------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| ID-06  | BLOCKED | #895, #1419 (owner-backed Guest reader)                      | nothing                                                                                              |
| RD-03  | BLOCKED | #1460, #1462 (the Content part)                              | an owner outage injected for Catalog and Assortment facts is not composed                            |
| RD-04  | BLOCKED | #895, #1419 (the Guest half)                                 | the 4 of 7 Pricing outcomes not composed and the Catalog lease review (AD-8) for the signed-in half  |
| RD-05  | BLOCKED | #874                                                         | nothing                                                                                              |
| RD-07  | BLOCKED | #1460, #1462                                                 | nothing                                                                                              |
| ACT-02 | PASS    | #332; back in D24 scope by Product Owner order of 8 Dec 2026 | the whole row: implemented and composed (consent suite)                                              |
| ACT-06 | PASS    | #326, #1405; PASS by Product Owner decision of 9 Dec 2026    | the whole row, on tests alone: no real delivery, no claim page, confirmed again 9 Dec 2026 (its row) |

RD-03 and RD-04 are named only in part by the decision (the Content part, the Guest half). Their remainders are in
D24's scope and are not proven; the decision does not say they are accepted, so they are listed above and not hidden.
SEC-02 is PASS (span and metric surface scanned, scope in its row). RD-10, SEC-03 and SEC-04 are PASS by the decision of 3 December 2026 (accepted without a
deployment): measured numbers, committed run output and the locally derivable deployment-impact plan stand as evidence;
the handoff link from #1427 is a GitHub write left to the user.

## Pinned revision and limits of this evidence

- Branch `feat/d24-commerce-storefront-api`, pull request #1826 (open, not merged). The matrix rows describe the
  tree the [run output](run-output/2026-12-02.md) names; the dated sections below keep what was true when they were
  written. No deployment has run: there is **no deployment snapshot**.
- Commit ids in the dated sections below are those of the local branch before it was rebased onto `main`; none of
  them resolves in the pull request's history. They say when something was run, not what the pull request
  contains. The test files the rows name and the run output are the evidence.
- Rows ID-09, RD-01 to RD-10, ACT-02, ACT-03 and SEC-01 to SEC-04 were reviewed again in the afternoon
  of 1 December ([row runs](#row-runs-1-december-2026-afternoon)). The earlier sections below keep what
  was true when they were written, the payment term preference routes included.
- Rows ID-08, RD-02, RD-06, RD-08 to RD-10, ACT-01 to ACT-05, SEC-01 and SEC-02 were rewritten on
  1 December 2026 from
  [composed changes, diagnostics and bounds](#composed-changes-diagnostics-and-bounds-1-december-2026).
  RD-08, SEC-01 and SEC-02 were updated again from
  [edge defects](#edge-defects-1-december-2026) and from
  [codes, owner records and redaction](#codes-owner-records-and-redaction-1-december-2026).
- The matrix rows were written over several revisions. "Final tree runs" states what was repeated on
  `cf99765a64`, [the latency section](#anonymous-product-list-latency-30-november-2026) on
  `541cbf6211`, [set-based assessment](#set-based-catalog-assessment-30-november-2026) on
  `0a74896646` and
  [staff visibility administration](#staff-visibility-administration-30-november-2026) on
  `4597eebacb`; rows resting on other tests keep their earlier run. IDENT and PERMCTX are described
  under [identity, permission and context proofs](#identity-permission-and-context-proofs-30-november-2026).
- The dated sections below record earlier local developer runs whose logs were not kept. They are provenance, not
  evidence of the final tree; which suites ran on it, and what they answered, is stated by the
  [run output](run-output/2026-12-02.md) alone.
- The composed test is not a deployed environment. Shell runs in-process with a staff-authentication
  test double; edge and owners are built processes on loopback with a fixture Composition and local
  route limits. Storefront, Market, portal account and profile are seeded by SQL or owner routines;
  registry, credential, module and Permission changes are made the same way, not by published Actions.

Statuses are those of the #1427 acceptance model and no others. `PASS`: a test on this branch asserts the row on
the composed HTTP path and the row names that test and its run output. `FAIL`: behaviour that contradicts the
row was observed and is named. `BLOCKED`: a required owner capability, Product Owner decision or proof is
missing; the row names it and its gate. `not run`: no composed test; unit or stub tests do not count. There
is no accepted, partial or accepted-on-a-contract status. Naming what an owner must deliver, or the
requester accepting a row, does not change a status. A Product Owner's decision is recorded in the row with
the name, date and source of the answer (AD-4); until then it does not exist. The committed run output is
[run-output/2026-12-02.md](run-output/2026-12-02.md). Every row below cites it in its run output cell, except RD-07, which was not run and says so; ACT-06 cites the run outputs of 8 and 9 December 2026.

## Tests relied on

| Key          | Test                                                                                                                                                                                                                              | Earlier local run, CET (history only)                                              |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| E2E          | [composed edge](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts)                                                                                                                          | pass, 28 Nov 06:01; changed since²                                                 |
| TOKEN        | [token endpoint](../../../apps/shell-super-app/tests/integration/storefront-client-token.test.ts)                                                                                                                                 | pass, 28 Nov 04:51                                                                 |
| EXT          | [external identity](../../../apps/shell-super-app/tests/integration/external-identity-http.test.ts)                                                                                                                               | pass, 28 Nov 04:51; changed since¹                                                 |
| SESSION      | [portal verification](../../../verticals/commerce-customer-context/tests/integration/portal-auth-verification-http.test.ts)                                                                                                       | pass, 28 Nov 06:03                                                                 |
| GRANT        | [Retail grants](../../../verticals/commerce-customer-context/tests/integration/retail-portal-permission-grant-postgres.test.ts)                                                                                                   | pass, 28 Nov 06:03                                                                 |
| BACKF        | [grant backfill](../../../verticals/commerce-customer-context/tests/integration/retail-portal-permission-backfill-migration.test.ts)                                                                                              | pass, 27 Nov 23:54                                                                 |
| RECON        | [reconciliation](../../../verticals/commerce-customer-context/tests/integration/profile-reconciliation-postgres.test.ts)                                                                                                          | pass, 28 Nov 02:07                                                                 |
| CAT          | [Catalog customer reads](../../../verticals/catalog/tests/integration/customer-product-reads-postgres.test.ts)                                                                                                                    | pass, 27 Nov 23:03                                                                 |
| IDENT        | [composed identity](../../../apps/shell-super-app/tests/integration/commerce-storefront-identity.test.ts)                                                                                                                         | pass, 30 Nov                                                                       |
| PERMCTX      | [composed permissions](../../../apps/shell-super-app/tests/integration/commerce-storefront-permission-context.test.ts)                                                                                                            | pass, 30 Nov                                                                       |
| ACTIONS      | [composed changes](../../../apps/shell-super-app/tests/integration/commerce-storefront-actions.test.ts)                                                                                                                           | pass, 1 Dec³                                                                       |
| DIAG         | [composed diagnostics](../../../apps/shell-super-app/tests/integration/commerce-storefront-diagnostics.test.ts)                                                                                                                   | pass, 1 Dec³                                                                       |
| B2B          | [composed Counterparties](../../../apps/shell-super-app/tests/integration/commerce-storefront-counterparty.test.ts)                                                                                                               | pass, 1 Dec³                                                                       |
| TERMS        | [composed payment terms](../../../apps/shell-super-app/tests/integration/commerce-storefront-payment-terms.test.ts)                                                                                                               | pass, 1 Dec³                                                                       |
| PRICE        | [composed price](../../../apps/shell-super-app/tests/integration/commerce-storefront-price.test.ts)                                                                                                                               | undated; the package notes `INDETERMINATE` answers under load that passed on rerun |
| AVAILABILITY | [composed availability](../../../apps/shell-super-app/tests/integration/commerce-storefront-availability.test.ts)                                                                                                                 | undated                                                                            |
| REFUSALS     | [composed refusals](../../../apps/shell-super-app/tests/integration/commerce-storefront-refusals.test.ts)                                                                                                                         | pass, 1 Dec ([row runs](#row-runs-1-december-2026-afternoon))                      |
| OWNERREC     | [owner refusals and defects](../../../apps/shell-super-app/tests/integration/commerce-storefront-owner-refusal.test.ts); [owner record](../../../apps/shell-super-app/tests/integration/commerce-storefront-owner-record.test.ts) | pass, 2 Dec (d24r-08b); refusals and diagnostics repeated, pass                    |

The key of a test that moved out of D24 is gone from this table: the composed Consent suite (AD-6, on the local
branch `d24/privacy-own-consent`) and the composed staff suite (AD-7, on `d24/assortment-policy-routines`). Since
8 December 2026 a new composed suite, `commerce-storefront-consent`, proves the own Consent routes; row ACT-02 links it.
Which of these suites ran on the final tree, and with which result, is stated by the
[run output](run-output/2026-12-02.md) alone; the "Earlier local run" column is not read as evidence of it.

¹ Repeated on the final tree, see below.

³ Also E2E, IDENT and PERMCTX passed on 1 December (the staff suite then run moved out, AD-7), see
[composed changes, diagnostics and bounds](#composed-changes-diagnostics-and-bounds-1-december-2026).

² Repeated on `4597eebacb`, see
[staff visibility administration](#staff-visibility-administration-30-november-2026).

## Later runs

_The dated sections below are the history of earlier local runs, kept for provenance. They mention the composed
Consent suite and the composed staff suite, which moved out of D24 (AD-6, AD-7); their links are removed. They do
not describe the delivered code where the code has changed since._

On the final tree these passed: composed edge 1/1, token endpoint 1/1, external identity 13/13 and
Catalog customer reads 1/1; typecheck, lint, format, contract, boundary, authorization, database and
generation checks. **The unit and script suites are not green**: 11 Customer Context and 1 Tax unit
tests read absent build outputs, and one script test runs this machine's global git hook inside its
temporary repository. The 11 Customer Context failures also occur on unmodified `main` at
`666edb33f7`; the other two were not compared with `main`.

### Current-user route, 29 November 2026

Code commit `ea068d169e`, local developer runs against a throwaway PostgreSQL and SpiceDB; logs are not
committed. It adds `GET /storefront/v1/me` and one Customer Context Read with its owner routine.

- Passed: composed edge 1/1, token endpoint 1/1 and external identity 13/13; Customer Context Retail
  grants, reconciliation, purchasing subject, database security catalog and portal verification
  integration tests; edge (82), edge contracts and Customer Context contracts unit tests; typecheck,
  lint, format, contract, module contract, API, boundary, authorization catalog, quality and database
  checks.
- Not green: the 11 Customer Context unit tests above and the one script test running a global git
  hook. The Retail grant backfill integration test (BACKF) fails in an earlier membership migration,
  identically with the new migration removed.
- Not run: the full `pnpm check` and `test:integration`, any deployment, and role Adoption in a Tenant
  that already holds the Retail portal role.

### Anonymous Product routes, 29 November 2026

Code commit `9a3c59dea0`, local developer runs against a throwaway PostgreSQL and SpiceDB; logs are
not committed. It adds `GET /storefront/v1/products` and `/products/{productId}`.

The composed test now also runs the real Catalog and Assortment processes. Products are made by
Catalog's own producer and rules by Assortment's own persistence with the administrative login,
because the runtime role cannot write them (see below); retired and draft states are set by SQL.

- Passed: composed edge 1/1; Assortment storefront visibility, candidate read and guest context
  integration 7/7; Customer Context Retail grants integration 1/1; edge (92), edge contracts (18) and
  Assortment (215) unit tests; generator, local environment and Zerops script tests; the full
  `pnpm check` and the database checks.
- Gap at that revision: staff could not create Assortment rules through Actions. Closed for the
  whole shop by [staff visibility administration](#staff-visibility-administration-30-november-2026).
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, any deployment.

### Anonymous Product hardening, 30 November 2026

Code commits `8a798a71f2`, `dce7d68a81` and `a2f779e275`, local developer runs against a throwaway
PostgreSQL and SpiceDB; logs are not committed.

- Decision Evidence is one record per distinct decision facts, not per request; anonymous reads no
  longer lock the Assortment or Catalog fences; the rule set is proved once per request; rule and
  Binding writes require canonical reference identities
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-assortment-visibility)).
- Passed: composed edge 1/1; Assortment unit and integration, including the database verifier;
  Catalog classification batch integration; Catalog and Symmy unit tests.
- Not run: any deployment or load measurement.

### Anonymous Product page filling, 30 November 2026

Code commit `222c1febfd`, local developer runs against a throwaway PostgreSQL and SpiceDB; logs are
not committed.

- A list page now depends on visible Products, within a bounded candidate scan
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)). The
  page filling is the implementer's design, not confirmed by the product owner.
- Composed: with four hidden active candidates before, between and after two visible Products, `limit=1`
  answers one Product per page, no empty page and no cursor after the last; first pages and their
  continuations at three limits are byte-equal, cursor values aside, to those of a Catalog without
  the hidden ones. With 210 active, not Catalog-ready candidates on each side, the pages are: empty
  with a cursor, the first Product, the second with a cursor, empty without one. Detail answers
  unchanged with a technical session cookie. A UUID-shaped non-UUID selector is 400.
- That budget case runs with a 60 s list deadline, so only the page budget ends a scan. The time bound,
  a page Catalog ends early and a Market change within a traversal are proven by unit tests only.
- Passed: composed edge 1/1; the full `pnpm check`; unit tests of the edge (99), Assortment (217),
  Catalog (1833) and the three changed contract packages; Assortment storefront visibility, candidate
  read and guest context integration 9/9; Catalog customer reads integration 1/1; local environment
  and channel generator script tests.
- Composed setup on a loaded machine took most of the test's 600 s limit, and one such run exceeded
  it. On the same machine, quieter, the run took about 90 s.
- Latency was measured once with a temporary, uncommitted probe (figures in the design). It is not
  load evidence.
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, any deployment.

### Policy administration routines deferred, 30 November 2026

Code commits `d897f7274f` and `8e0079b885`, local developer runs against a recreated throwaway
PostgreSQL and a throwaway SpiceDB; logs are not committed.

- Owner routines that gave the policy Actions a database write path under the runtime role
  (`8c1c6992bc`) were removed again before publication. They are deferred and kept on the unpublished
  branch `d24/assortment-policy-routines`. Earlier runs on a tree that contained them do not describe
  the delivered code where they concern policy administration.
- Gap at that revision: staff could not create, replace, end or retire Assortment visibility policy.
  Closed for the whole shop by
  [staff visibility administration](#staff-visibility-administration-30-november-2026); the routines
  were restored there.
- The Binding configuration read answers the Market and Storefront identities that writes require,
  except for a historical fixture. Proven by unit and persistence tests with the administrative
  login; the runtime role cannot execute that read.
- Passed: `pnpm check`; `db:check`; Assortment database verifier; database trust audit (0 unaccepted);
  Assortment unit 217/217 and integration 18/18; composed edge 1/1.
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, any deployment.

### Final tree runs, 30 November 2026

Code commit `cf99765a64`, local developer runs against a throwaway PostgreSQL and SpiceDB; logs are
not committed.

- Passed: `pnpm check`, `db:check`, 236 generator tests, component and type tests, composed edge,
  token endpoint and external identity integration tests.
- Unit tests: 14239 pass, 13 fail. 11 Customer Context and 1 Tax test read absent build outputs;
  1 Core S3 adapter test timed out under load and passes alone.
- Script tests: 3351 pass, 2 fail. One runs this machine's global git hook inside its temporary
  repository; one module entrypoint test failed under load and passes alone.
- Not run: the full `test:integration`, `pnpm build`, CI, any deployment or load test.

### Anonymous Product list latency, 30 November 2026

Code commits `378f9f10f8` and `541cbf6211`, local developer runs; logs are not committed.

- The list now has Catalog assess only the Products Assortment names, as far as the page needs them
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)), and
  Assortment repeats its three owner reads at the same time. No permission, visibility decision,
  revalidation, Decision Evidence or cache rule changed. Core records a data access event per admitted
  read as before, so a list request records more of them, and the one of the candidate read counts
  Product ids that were not yet assessed. Catalog's list read changed its request and answer; the
  public routes did not.
- Machine: one developer machine, 10 processors, PostgreSQL 18 and an in-memory SpiceDB in Docker,
  Node 26. The composed test processes (Shell in the test process, edge and owners as built
  processes) with a temporary, uncommitted probe. 60 active Catalog-ready Products with one Variant
  each, one ALLOW rule, one Product DENY and one Category DENY, both within the first 25 Products.
  Other work ran on the machine throughout.
- Comparison with other containers idle and load average between 5 and 12. Milliseconds, median with
  the range in brackets. "Before" is `c94dab3eb7` with a 60 s list deadline, so no scan was cut short;
  "after" is `541cbf6211` with the 10 s local deadline.

  | Request                | Before (6 repeats) | After (10 repeats) |
  | ---------------------- | ------------------ | ------------------ |
  | Default page (24)      | 6529 (6453–6793)   | 1304 (1270–1818)   |
  | `limit=20`             | 3361 (3274–3483)   | 1438 (1325–1577)   |
  | `limit=50`             | 8789 (7666–9588)   | 3195 (3058–3902)   |
  | Detail                 | 870 (828–930)      | 635 (589–878)      |
  | First request, default | 9083               | 2250               |
  | Second, `limit=50`     | 10205              | 3647               |

  "First request" is the first one to freshly started edge and owner processes, once. Three further
  after runs under load averages of 7 to 25 had default page medians of 1368 to 1599 ms.

- One default request runs 6361 SQL statements across all processes instead of 12047, and Catalog
  assesses 25 Products instead of 50.
- Where a warm default page spends its 1.3 s: the edge's storefront check 65 ms, Catalog candidate
  ids 55 ms, the Assortment listing 370 ms (six delegated owner reads, three of them together), and
  five concurrent Catalog summary calls 740 ms. Each owner call costs about 20 ms for its Shell
  delegation. Catalog needs about 200 SQL statements, one after another, to assess one Product: the
  Current basis is read and read again, and its parts re-read themselves, by design.
- Concurrent default requests, all answered 200 with a 60 s deadline: 4 at once finished in 3.7 s
  (before 10.4 to 13.1 s), 8 at once in 7.1 to 7.8 s (before 13.9 to 14.0 s). One list request now
  holds up to five Catalog connections of that process's pool of ten; further reads wait for one.
- **The deadline is still reachable under load.** With a load average above 40 from other work, the
  default page took 2.6 to 9.6 s and 8 of 10 `limit=50` requests were 504. Before the change, at a
  load average near 20 and the 10 s deadline, 5 of 8 default requests were 504.
- Production mode without instrumentation in the owner processes was not faster. The
  Shell ran inside the test process, and PostgreSQL behind Docker's port forwarding (about 0.4 ms a
  round trip); a deployment has its own values for both.
- Passed: composed edge 1/1; edge (103), Assortment (217), Catalog (1833) and Catalog customer
  contract (5) unit tests; Assortment integration 19/19; Catalog customer reads integration 1/1; local
  environment script tests; the full `pnpm check`.
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, database checks (no database
  change), `pnpm build`, CI, any deployment or load test.
- A local `.env` that states `products.list` `maxOwnerAttempts` below 49 answered every route 503 then; since d24r-07 each route reads only its own entry, so only `products.list` answers 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`.
- [Set-based Catalog assessment](#set-based-catalog-assessment-30-november-2026) replaces the
  statement counts, call shape and timings of this section.

### Set-based Catalog assessment, 30 November 2026

Code commits `e77f551b16` to `0a74896646`, local developer runs; logs are not committed.

- Catalog's selection rules are unchanged; they are answered from rows loaded in sets for all asked
  Products, the customer reads read candidates and localized facts in sets, and the edge asks about up
  to 25 Products in one summary call
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)). No
  permission, visibility decision, revalidation, response, route limit or cache rule changed. Each
  admitted read still records its data access event, so a list request, which makes fewer summary
  reads, records fewer. The edge asks about the same Products as before; Catalog now assesses each
  one's first Variant, and later ones five at a time, before it walks them, so it can assess some that
  one at a time would have left out.
- Equivalence: [a PostgreSQL suite](../../../verticals/catalog/tests/integration/catalog-selection-readiness-equivalence-postgres.test.ts)
  holds the assessments, customer readiness, detail and summary pages of 36 stored situations and
  their variations. Its expected answers were recorded, and passed, on the code before the change. It
  also compares the loaded assessment with the same rules reading one row at a time, the rows each
  leaves locked for nine situations and two purposes, and the number of queries as Products are added.
  Not covered: Core Media (no input of the assessment), a selected Configuration or Set (still read row
  by row; their own suites ran), and a controlled vocabulary value that is allowed.
- Same machine and fixture as the latency section above, other sessions' work running throughout. A
  default request runs 961 SQL statements across all processes instead of 6361, of them 103 on Catalog
  tables instead of 3502. The assessment of one Product runs about 50 statements instead of about 200,
  of 25 Products about 100.
- Milliseconds, median with the range in brackets, 10 sequential warm repeats. "Before" is the source
  of `6ddfcb2139` for Catalog and the edge. The two sides were run alternately, twice each; load
  averages are those of a ten-processor machine, and no round was quiet.

  | Request                  | Before, load 6–18 | After, load 6–12 | Before, load 15–22 | After, load 15–22 |
  | ------------------------ | ----------------- | ---------------- | ------------------ | ----------------- |
  | Default page (24)        | 3218 (2049–6268)¹ | 857 (805–1063)   | 2208 (1973–3748)   | 1630 (848–2954)   |
  | `limit=20`               | 3575 (1963–6244)  | 895 (821–1025)   | 2466 (1987–6053)   | 1239 (929–2079)   |
  | `limit=50`               | 4855 (3860–8045)  | 1525 (1457–1666) | 4417 (3621–6412)   | 2103 (1848–4597)  |
  | Detail                   | 836 (767–1298)    | 643 (603–748)    | 661 (638–812)      | 772 (689–1014)    |
  | 4 default pages at once² | 5792              | 1791             | 4476               | 2316              |
  | 8 default pages at once² | 7272              | 2913             | 8082               | 5341              |
  | First request, default   | 3279              | 1722             | 3151               | 1998              |
  | Second, `limit=50`       | 6851              | 1744             | 4575               | 2071              |
  | First detail             | 2335              | 647              | 965                | 840               |

  ¹ One further request of that round was 504. ² Time until all answered, mean of two rounds.

- An earlier "before" run at load 6–12 had default 1812, `limit=50` 3616, detail 707, 4 at once 3459
  and 8 at once 7023. **The default page is under 1 s only while the machine is not heavily loaded.**
- Of a warm default page of about 0.86 s: the Assortment listing about 0.46 s (six delegated owner
  reads), Catalog's candidate and summary reads about 0.27 s, the edge's storefront check and the
  Shell delegations the rest. A detail is mostly the Assortment decision.
- Passed: Catalog (1836), storefront edge (104) and local environment value (14) unit tests; all
  Catalog integration suites but one, 32 passed and 6 skipped; composed edge and composed staff; the
  full `pnpm check`.
- Five Catalog receiver suites (10 tests) cannot start without built Module Federation manifests, here
  and on the unchanged code. They passed with a temporary, uncommitted change of the composition
  fixture that states the shared singletons. `catalog-media-ordering-postgres` needs a build and was
  not run.
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, database checks (no database
  change), `pnpm build`, CI, any deployment or load test.

### Staff visibility administration, 30 November 2026

_Moved out of D24 on 2 December 2026 (AD-7). The commands, the routines, the composed staff test and its runs below describe work now kept on the local branch `d24/assortment-policy-routines`, not delivered code of this branch. The anonymous Product routes read policy that the owner seeds._

Code commits `04222cec10` to `4597eebacb`, local developer runs against a throwaway PostgreSQL and
SpiceDB; logs are not committed.

- Passed: `pnpm check` (with ignored build output moved aside), `db:check`, `db:verify` also after the
  integration runs; Assortment unit 236/236 and integration 27/27; Catalog Assortment and customer
  product read integration 5/5; composed edge and composed staff; access administration real gate and
  HTTP, external identity and Storefront token integration. The throwaway SpiceDB ran out of memory
  once; the two suites it failed passed after it was restarted.
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, `pnpm build`, CI, any
  deployment or load test.

- Staff publish and revoke shop-wide `ALL`, Product and Category visibility over HTTP: owner
  routines, a local Current check, Catalog existence proofs for Product and Category selectors,
  readable basis fingerprints, no scheduled instants, and an HTTP transport that accepts real
  requests ([design](../../architecture/COMMERCE_STOREFRONT_API.md#staff-administration-of-visibility-rules)).
  Before that last repair every staff Action endpoint answered 400 to any ordinary request, also on
  `main`; the earlier Action tests called the runtime directly.
- Composed, through the real access gate, with one staff person holding only the policy roles and
  their own API key; no other writer touched the policy tables. The anonymous list was: 503 before
  any rule; all three Products after "show all"; without the hidden Product; without the hidden
  Category's Product; unchanged by two refused scheduled commands; restored by each End; unchanged by
  a new Revision, changed by Replace; unchanged by Retire; 503 again after the last `ALLOW` ended.
  Refused without publishing: no role (403), no Catalog permission (403), unknown Product or Category
  (403), another company (403), a retired Rule's Revision (409).
- Staff sign-in is not part of that proof: the staff person's API key is seeded as the other
  credentials are. Key self-issue, role assignment through Access administration and Adoption were
  not run.

#### Anonymous list with many hide rules

One developer machine (10 processors), the composed test processes, a temporary uncommitted probe,
one seller, three listed Products and one `ALLOW` `ALL` rule plus the stated number of Product `DENY`
Bindings, published through the staff commands. Milliseconds, median of 9 warm requests, range in
brackets. "Not candidates": the hidden Products are drafts, so only the policy grows. "200
candidates walked": the same 200 Products are active, not Catalog-ready candidates in every variant,
hidden by a rule or not, and the page ends on its scan budget with a cursor. Load average about 6
falling to 4.

| `DENY` rules | List, not candidates | Detail        | List, 200 candidates walked |
| ------------ | -------------------- | ------------- | --------------------------- |
| 0            | 895 (853–991)        | 628 (605–797) | 3288 (3236–3347)            |
| 200          | 940 (866–1025)       | 681 (671–693) | 3403 (3380–3437)            |

- 200 hide rules added about 50 ms to a short list page and to a detail, and about 115 ms to a page
  that walks 200 candidates.
- An earlier, busier run (load average about 5, 18 over 15 minutes) also measured 50 rules: list 991,
  918 and 1044 ms and detail 721, 716 and 758 ms at 0, 50 and 200 rules; one list sample at 200 rules
  with candidates walked took 18.7 s and is not explained. A run under load averages of 23 to 52 was
  up to 60 % slower throughout.
- Not load evidence: sequential requests, one seller, nothing above 200 rules.
- Publishing is one `create-rule` and one Binding per Product, one after another: 200 Products took
  66 s in the quiet run.

### Identity, permission and context proofs, 30 November 2026

Test commit `463855ed95`, local developer runs against a throwaway PostgreSQL and SpiceDB; logs are
not committed. It adds two composed suites and test fixtures; no product code changed.

- Passed on `134bfcae24`: composed identity (IDENT), composed permissions and context (PERMCTX),
  composed edge and composed staff, all on the changed shared test world. In the batch of four the
  identity suite did not start, another process holding a loopback port; it passed run alone.
- Fixtures: the further applications, their Markets and the Market conflict (which the owner routine
  refuses to create) are written by SQL; so are application, Channel, key, session expiry, session
  removal and binding changes. Reconciliation cases are opened by the owner routine. The Permission
  revocation is the published Action, asked with a seeded staff API key and an assigned role.
- A Shell outage is the fixture Shell answering 503 to all or some paths, then closing its listener.
- Both new suites state a 60 s deadline for every route. With the 10 s local deadline a context
  request answered 504 on a machine with a load average near 100.
- Two applications of one company serve the same customer: customer records belong to the selling
  company, not to the application.
- Not run: the full `pnpm check`, `test:unit`, `test:scripts` and `test:integration`, `pnpm build`,
  CI, any deployment or load test.

### Composed changes, diagnostics and bounds, 1 December 2026

Test commit `5794f6ff9b`, local developer runs against the branch's throwaway PostgreSQL and
SpiceDB; logs are not committed. It adds two composed suites and extends the Counterparty suite. No
product code changed.

- Passed one after another on `1bec52c420` with another session's uncommitted Consent routes in the
  tree: ACTIONS, DIAG, E2E, IDENT, PERMCTX and STAFF. On `79fbccddd9`: TERMS and B2B, the latter again
  with the added repeat assertions while another session's uncommitted test support was in the tree.
- Not every run was green. The machine ran other sessions' suites (load average 8 to 50). One ACTIONS
  run and one B2B run each had a single 503 on a step expecting success and passed when repeated. Runs
  failed in setup when SpiceDB exceeded its deadline, and the in-memory SpiceDB container was killed
  for memory more than once.
- Faults are injected between the real processes: the fixture Shell loses or withholds an owner reply,
  withholds a customer credential or answers an owner as unavailable; a relay drops PostgreSQL's report
  of a completed `COMMIT` to Customer Context; a relay cuts Customer Context's SpiceDB connection; a
  temporary check constraint fails one owner write; one invocation's commit is aged past Core's reply
  window by SQL.
- ACTIONS and DIAG state a 90 s deadline for every route but the ones whose deadline they provoke
  (20 s).
- Observed fan-out of one request (credential exchanges by the edge, owner calls relayed by Shell,
  owners' own calls included): context 2 and 4, Retail profile read 2 and 2, address add 2 and 2,
  Product list over three Products 4 and 10. It is a count, not a load measurement.
- **Served edge probe**, one-off and not committed: the edge was built and run with `ultramodern serve`
  without owners, from a tree with other sessions' unfinished work. The composed receivers mount an
  owner without `server/modern.server.ts`, so only this exercises that guard. A body declared over the
  server's fixed bound, or sent without a declared length, was not read: it was answered at once,
  although it was never finished. A valid JSON body over the route limit got the catalogued 413. A body
  declared within the server bound is read completely before the route limit applies. **A malformed JSON
  body on a change route got a 400 that is not Problem Details** (no code, correlation id or
  `no-store`): the platform BFF handler answers it before any edge code.
- Edge unit tests (146) passed earlier the same day, before the Consent routes; lint, format, semantic
  lint, Effect diagnostics and typecheck passed for the changed test files.
- Not run: the full `pnpm check`, `test:unit`, `test:scripts` and `test:integration`, `pnpm build` of
  the workspace, CI, any deployment or load test.

### Edge defects, 1 December 2026

Code commits `5bb4fb4761`, `e691d1bd27`, `19448a95e1` and `6329165aad`, test commits `044c97cd38` and
`ddad994073`, local developer runs against the branch's throwaway PostgreSQL and SpiceDB; logs are not committed.

- **Malformed JSON.** The edge now parses a JSON body itself, after admission
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#request-admission)). Composed: a malformed
  change body is the catalogued 400 `REQUEST_INVALID`, 401 without a valid token, and nothing is
  recorded.
- **Served edge probe**, repeated one-off without owners and not committed: a malformed body, and a
  declared body that was never finished, both without a token, were answered at once with the
  catalogued 401, correlation id and `no-store`. So the platform no longer reads a JSON body before
  authentication. The 400 after admission was not exercised on the served build. The build's last
  `deploy` step failed (no release envelope for a workspace revision); the served `dist` was built.
- **Trace context.** Composed: every Shell and owner call of a change stays in its inbound trace, and
  Core's invocation of the change records the trace id.
- **Owner outcomes.** Composed, for a revision conflict and an owner write failure: Customer Context's
  log holds one record with the invocation, the failure code and the correlation and trace ids, and for
  the failure the routine's SQLSTATE and constraint. Both invocations stay `received`. No log of any
  process holds the failed row's value. Unit: the records carry no reason text, argument or statement,
  and a Read's own logs carry its correlation id.
- **Expired session.** Not changed. Composed: a session the provider still returns but the realm
  refuses (past its absolute lifetime, provoked by SQL) is `CUSTOMER_SESSION_EXPIRED`; an expired
  session is `CUSTOMER_SESSION_INVALID`, because the provider reports it like an unknown one.
- Passed on `044c97cd38`, one after another, with another session's test support in the tree (since
  committed in `ca72459c91`): DIAG, ACTIONS, E2E, B2B and TERMS. Passed on `ddad994073`: the
  composed Consent suite (moved out, AD-6)
  suite, TOKEN, IDENT, PERMCTX and STAFF.
- `pnpm check` on `d548d212ac` failed five steps: two because the channel-edge boundary did not admit
  the new request hook (repaired in `6329165aad`, which admits only that hook, verbatim), two on an
  ignored cache file left by an earlier integration run, and the quality audit on analyzer timeouts.
  All five passed on `6329165aad` with that file moved aside; the whole command was not repeated.
- Every package's `test:unit` on `d548d212ac`: 14441 pass, 13 fail. The 11 Customer Context and 1 Tax
  tests read absent build outputs, as recorded above; 1 Core S3 adapter test timed out and passes
  alone. Channel-ingress generator tests 12/12 on `6329165aad`.
- Not run: the full `test:scripts` and `test:integration`, component and type tests on their own,
  `pnpm build` of the workspace, CI, any deployment or load test.

### Codes, owner records and redaction, 1 December 2026

Code commits `5d73be171c`, `e9e3995c64` and `600d89b796`, test commit `5e45623c8b`; local developer runs
against the branch's throwaway PostgreSQL and SpiceDB, logs not committed.

- **Partial answers.** A successful answer stating a notice or an unavailable section is recorded
  `PARTIAL` with its notice codes; it was recorded `SUCCESS` before. Unit, through the real boundary and
  published read wrapper; no composed assertion.
- **Rates (#1426 AC-08).** Request records can be counted by route, Composition revision and outcome
  class. The platform exports no metrics and no rate view or alert exists in the repository.
- **Edge diagnostics.** The defect and client-limit logs carried no trace identifier although the
  reference said so; they do now. Unit.
- **Leak found and fixed.** Drizzle's query error states every bound value in its message, so a logged
  cause printed them, also when wrapped. In a process on a storefront request path (the redacting loggers)
  the message now keeps the statement only; other processes are unchanged. Unit through the real Action runtime and Action HTTP seam; a one-off statement against the
  database, not committed, printed no bound value.
- **Owner Read records.** A served, refused or unavailable owner Read left nothing under its correlation
  id. Core's governed-read HTTP seam now logs one record per Read, in every vertical. Composed: Storefront
  Registry, Customer Context, Catalog and Assortment for the context, Product list, address list and a
  refused profile Read; Payment Term Catalog for Counterparty terms; Privacy and Party Registry for the
  Consent list. Market Catalog's records were not asserted.
- **Error codes.** Composed: `ACTION_APPROVAL_REQUIRED` from Core's gate, for an account that may propose
  but not run a saved address addition; `ACTION_INVALID_INPUT` 400, for a blank label the owner trims
  away; `INTERNAL_ERROR`, with the owner's declared internal problem substituted at the Shell relay,
  because no request makes an owner fail unexpectedly.
- **Codes nothing produces.** `ACTION_RATE_LIMITED`: only Customer Context's invitation claim raises
  `invitation_rate_limited`, and no invitation route is published. The grant and revoke Action contracts
  declare that 429, which nothing raises there and the edge's consumer view does not decode.
  `INVITATION_EXPIRED` and `INVITATION_NOT_AUTHORIZED`: no route is an invitation operation, so the edge
  never maps with the invitation wording.
- **Leak scan.** The Counterparty, payment term and
  Consent (moved out, AD-6) suites
  now scan the logs of every composed process and Shell, and their storefront refusals, for tokens,
  sessions, keys and e-mails, and for the Counterparty address values and the consenting persons' names.
  No leak was found.
- Passed on `d9a4856bb0`: DIAG, IDENT, PERMCTX, STAFF, TOKEN and E2E. E2E first failed in the fixture's
  access bootstrap while the SpiceDB container restarted, and passed alone. ACTIONS, B2B, TERMS and the
  composed Consent suite passed on the content committed as `5e45623c8b`.
- Unit: edge 175/175, Core 2237/2237, channel-ingress generator 12/12. Every package's `test:unit` on
  `600d89b796` less its last test change: only the 11 Customer Context tests that read absent build
  outputs failed.
- `pnpm check` on `d9a4856bb0` failed four steps. Formatting: these evidence files, not yet formatted.
  Quality audit: `knip=3`, an unused export and two unused types in Privacy's own Consent files of an
  earlier commit, **still open**. Database access and semantic lint: an ignored bundle cache of
  30 November under Market Catalog; both passed with it moved aside. The whole command was not repeated.
- Not run: the full `test:scripts` and `test:integration`, `pnpm build` of the workspace, CI, any
  deployment or load test.

### Row runs, 1 December 2026, afternoon

Local developer runs against the branch's throwaway PostgreSQL and SpiceDB on a heavily loaded
machine (load average 15 to 100); logs are not committed. Other sessions' availability, price and
commit lookup work, partly uncommitted at the time, was in the tree and in the built processes. These
runs cover the rows that cite them; the other composed suites were not repeated.

- Composed Consent: 1/1, on `ecb8de3185` plus that work.
- Composed Counterparties: 1/1, with the preference publication removed (the content of
  `e720fbbfc2`).
- Composed refusals (`0d36579c80`, strengthened: another representative's existing Counterparty,
  profile, address and grant; row contents of Customer Context and Privacy unchanged): 1/1.
- Composed payment terms: 1/1 alone, with the catalog outage; its first run beside another
  session's suite failed on an occupied port.
- Composed diagnostics (DIAG): 1/1, with another session's uncommitted Core commit lookup in the
  tree.
- Unit: Core runtime loggers 3/3.
- Unit, after the preference left publication (`e720fbbfc2`): edge 179/179, edge contracts 53/53,
  Customer Context payment term consumer view 3/3; edge typecheck.

</details>

<details>
<summary>Earlier row observations, limitations and run references</summary>

**ID-01 · PASS**

E2E: token from the Shell endpoint, Current Registry application, owner answer; API key and non-access-token assertions refused at the edge. TOKEN: issuance.

Caveat: the issuer was approved by the user as Product Owner on 2 December 2026 ([ADR-0034](../../../../docs/adr/0034-commerce-storefront-api-edge.md)). There is still no deployed issuer or validator (#1417 AC-7) and no deployment snapshot.

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [storefront-client-token.test.ts](../../../apps/shell-super-app/tests/integration/storefront-client-token.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**ID-02 · PASS**

E2E: other Tenant, unregistered application and a Channel not allowed are refused. TOKEN: two applications of one Tenant get distinct identities. IDENT: two Current applications of one Tenant: neither client’s secret authenticates the other; each token answers only its own Markets, Channels, Product visibility and list cursors; the other’s Market is 422, B2B on the B2C one is 403, a rewritten application claim is 401; suspension and a disabled key stop only that application.

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [storefront-client-token.test.ts](../../../apps/shell-super-app/tests/integration/storefront-client-token.test.ts); [commerce-storefront-identity.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-identity.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**ID-03 · PASS**

E2E: missing or wrong credential, disabled key, suspended application, inactive module, owner outages. TOKEN: expired and revoked keys; outage is not 401. IDENT: an expired access token is 401 on every route form (the same claims with unchanged times are accepted); a Channel withdrawn after a success is 403 and served again once restored; a Shell that answers 503, or refuses connections, is 503 `AUTHORIZATION_UNAVAILABLE` on every route form, never 401, and records no Action.

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [storefront-client-token.test.ts](../../../apps/shell-super-app/tests/integration/storefront-client-token.test.ts); [commerce-storefront-identity.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-identity.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**ID-04 · PASS**

E2E: real portal sign-in; no, forged and signed-out session refused; no Principal in another Tenant; never answered as Guest. `/me`: forged and signed-out session refused. IDENT: no session, an expired, removed or signed-out session and a revoked Principal Auth Binding refuse `/me`, profile, address list and an address add, with no Action recorded; public routes answer the same session as they answer none; a portal cookie under another realm’s name and the storefront token as a session are refused. Staff sign-in is a test double, so no live staff session was presented.

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [commerce-storefront-identity.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-identity.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**ID-05 · PASS**

E2E: list and detail with the storefront token alone, without Account, login or cookie, and unchanged with a technical session cookie of the visitor; current Catalog and Assortment answers; allowlisted fields; no cookie set; a presented customer session changes no answer (the public routes ignore it).

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**ID-06 · BLOCKED**

PRICE (`95b8433af5`): a Guest visitor and a signed-in Retail customer are answered `PRICED` with Pricing’s own Current decision (seeded 100 for 2 units: `200` CZK, `PRE_TAX`, `DISPLAY_ONLY`); a Product with no price is `NO_PRICE`; a hidden Product is 404 for everyone; another person’s profile is 403 `PROFILE_ACCESS_DENIED`; while Pricing’s relay is not opted in by name, a signed-in customer gets no amount (`INDETERMINATE`, 200). REFUSALS: a forged, missing or expired token or session is refused on the price route like every route.

**Out of D24 scope: owned by #895 and #1419 (the owner-backed Guest reader); does not block D24 acceptance (Product Owner decision, 3 December 2026).** BLOCKED on the owner Guest reader (#895, #1419); AD-1 (the requester, 2 Dec 2026; no PO approval on record) keeps the anonymous display price. PROVEN: that price (composed, left); the context is display-only and names no Guest session or owner evidence; a foreign Storefront, company, Market, Channel or Tenant, a tampered and an expired context are refused (unit `storefront-purchasing-context.test.ts`). NOT PROVEN: foreign or stale Guest evidence rejected by an owner; no reader exists, the preflight reports BLOCKED. No Quotation use.

[commerce-storefront-price.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-price.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**ID-07 · PASS**

E2E: revoking one Permission stops the next request of the same session, others still work. GRANT (owner only): recovery restores nothing. `/me`: a revoked read Permission, then a revoked binding, each drop only their profile (owner routines). PERMCTX: one customer with two bound profiles; an administrator revokes by the published Action (403 without the role) while the session stays live: the next address add, then the next profile read, of that profile alone are refused; neither code is granted again after a new sign-in. PERMCTX, explicit steps: the owner revokes and recovers the first profile’s binding and recovery restores no Permission (that profile stays refused for the unchanged session and a new sign-in) while the second profile after recovery is listed, read and changed; with the Permission owner unavailable a read is 503 `CUSTOMER_DATA_UNAVAILABLE` and a change 503 `ACTION_COMMIT_UNCONFIRMED`, nothing is saved, and the same decisions stand once it answers.

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [retail-portal-permission-grant-postgres.test.ts](../../../verticals/commerce-customer-context/tests/integration/retail-portal-permission-grant-postgres.test.ts); [commerce-storefront-permission-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-permission-context.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**ID-08 · PASS**

B2B: `me` names only the representative’s Counterparties of this storefront, with their permissions; each read needs its exact permission on the named Counterparty; another Counterparty’s profile named under this one answers nothing (exactly: profile read 404 `CUSTOMER_DATA_NOT_FOUND`, address list 503 `CUSTOMER_DATA_UNAVAILABLE`, which is an owner inconsistency, no data given); using a shared address book is not managing it; a published grant opens exactly that permission to a colleague’s live session and the published revocation closes it on the next request; only delegable permissions within the administrator’s own Counterparty; the last access administrator is kept; Retail requests open no Counterparty; reconciliation withholds the subjects.

— (#328 owner acceptance is a separate gate.)

[commerce-storefront-counterparty.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-counterparty.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**ID-09 · PASS**

E2E: sole eligible and explicit Market, half or unavailable selection refused, owner outage 503. PERMCTX: two B2C and two B2B Markets require a selection and default none; Product reads are 409 until one is chosen; a storefront of two companies names the company at the token endpoint and each token sees only its Markets and profiles; a suspended Market leaves the choice; two Current associations of one seller, Market and Channel are 503 without a Market. PRICE: the price route is published and composed (`95b8433af5`); the price comes from Pricing for the verified Market, never from the Storefront application. PRICE (composed, price suite): with two B2C Markets a price without a choice is 409 `MARKET_SELECTION_REQUIRED` on the Product detail and on the signed-in route; the chosen Market's seeded price is answered (`200` CZK) and the other Market, holding none, is `NO_PRICE`; nothing the Storefront application states chooses money.

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [commerce-storefront-permission-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-permission-context.test.ts); [commerce-storefront-price.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-price.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**RD-01 · PASS**

E2E: Catalog list and detail under Assortment visibility; allowlisted fields, exact locale and missing translation notice; sealed cursor traversal; only the recorded active Variant beside a retired and an unreleased one; draft and retired Products absent. CAT: owner readiness. PERMCTX: allowing a Variant combination that no Variant records changes neither detail nor list; the recorded Variants alone are named and no availability is stated.

Accepted by the requester on 2 December 2026 (handoff question 4): no total or count of the visible set, and the page filling as built. Variant display facts (decided 3 December 2026, superseding the earlier identifiers-only decision): the Variant's name in exactly the requested locale and its Unit's label, only where Catalog holds them; a Product with no recorded Variant answers an empty list.

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [customer-product-reads-postgres.test.ts](../../../verticals/catalog/tests/integration/customer-product-reads-postgres.test.ts); [commerce-storefront-permission-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-permission-context.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**RD-02 · PASS**

E2E: Product, Category, Market-narrowed and storefront-narrowed DENY, retired, draft and unknown Product answer the same 404; omitted ids in no answer or cursor; within the scan budget list pages equal those of a Catalog holding only the visible Products, with no empty page and no cursor after the last one; with more than one request's scan budget of Catalog candidates around the visible Products the list answers 503 `PRODUCT_DATA_UNAVAILABLE` for the first page, the default page and a page from a cursor, with no Product, no `nextCursor`, no `listing` and no hidden identifier in the answer, and once the candidates are gone the pages are those of before; no applicable rule and Assortment down are 503 without Product data; tampered, foreign and mismatched cursors and other storefronts refused. DIAG: a cursor handed out before a Product was hidden lists only what remains, and that Product’s detail is the ordinary 404.

PASS with a caveat. The requester decided on 2 December 2026 (AD-5) that the anonymous list returns a complete page or a declared error; since no bound is disclosed any more, no Product Owner ratification of a disclosure is needed. A page is full or the proven last one; when the scan budget ends first the whole request is the retryable 503 `PRODUCT_DATA_UNAVAILABLE`, with no Product, cursor, count or bound of omitted candidates. Caveat: whether a request completes, and its response time, still depend on the hidden candidates, because the budget is 4 candidate pages of 50. A visitor can tell that a stretch of the Catalog holds too few visible Products for the budget, not which Products or why. A storefront that shows under about one Product in eight of a long Catalog (fewer than 25 of 200 candidates for the default page) cannot be listed from there.

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [commerce-storefront-diagnostics.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-diagnostics.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**RD-03 · BLOCKED**

E2E: a visible Product answers its own facts; the only component notice is a missing translation. AVAILABILITY: an owner that cannot answer is `AVAILABILITY_INDETERMINATE` with 200 (availability suite). PRICE: a Pricing decision that cannot be verified is `PRICE_TEMPORARILY_UNAVAILABLE` with 200 and no amount; the Product still answers.

**Out of D24 scope: owned by #1460/#1462 for the Content part only; the remainder, an owner outage injected for Catalog and Assortment facts, stays in D24 scope and unproven; does not block D24 acceptance (Product Owner decision, 3 December 2026).** BLOCKED, gates RD-07 (#1460, #1462, AD-12) and lane d24r-05. No owner outage is injected for Product facts (Catalog, Assortment); the availability case is `AVAILABILITY_INDETERMINATE` only. Content, the optional component whose degradation RD-03 names, is not published on this branch (RD-07), so its degradation is not exercised.

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [commerce-storefront-availability.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-availability.test.ts); [commerce-storefront-price.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-price.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**RD-04 · BLOCKED**

PRICE (`95b8433af5`): a Guest visitor and a signed-in Retail customer are answered `PRICED` with Pricing’s own Current decision (seeded 100 for 2 units: `200` CZK, `PRE_TAX`, `DISPLAY_ONLY`); a Product with no price is `NO_PRICE`; a hidden Product is 404 for everyone; another person’s profile is 403 `PROFILE_ACCESS_DENIED`; while Pricing’s relay is not opted in by name, a signed-in customer gets no amount (`INDETERMINATE`, 200). REFUSALS: a forged, missing or expired token or session is refused on the price route like every route.

**Out of D24 scope: owned by #895 and #1419 for the Guest half only; the remainder, the 4 of 7 Pricing outcomes not composed and the Catalog lease review (AD-8), stays in D24 scope and unproven; does not block D24 acceptance (Product Owner decision, 3 December 2026).** BLOCKED, gates AD-8 (the composed `PRICED` answer depends on the Catalog 5 to 10 minute validity lease, T2-12) and the owner Guest reader (#895, #1419); AD-1 keeps the display-only price. 3 of the 7 required Pricing outcomes are composed. The `INDETERMINATE` case is produced by Pricing's relay not being opted in by name, not by a Pricing answer. The stale, configuration and conflict outcomes are unit tests only (`owner-outcome-mapping.test.ts`): not run composed. The standalone price route degrades like an optional component instead of preserving the Pricing owner outcome (T2-6).

[commerce-storefront-price.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-price.test.ts); [commerce-storefront-refusals.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-refusals.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**RD-05 · BLOCKED**

AVAILABILITY (composed suite, test file below): the owner Read answers available, shortage and unknown with controlled Catalog and Assortment answers; the storefront answers `INDETERMINATE` with a notice.

**Out of D24 scope: owned by #874; does not block D24 acceptance (Product Owner decision, 3 December 2026).** BLOCKED until #874 (spec: RD-05 stays BLOCKED until #874; AD-10 if the Product Owner decides owner work stays in this PR). Production Catalog selection meaning and Assortment `PURCHASE` eligibility are not delivered; only `INDETERMINATE` is observable through the storefront. The #874 owner work (the `availability` owner, its migration and reads, five Inventory Reads) is in this branch although the row is accepted outside D24; it stays because the edge's `availability` field and the module-entrypoint check depend on it ([kept against "move out"](handoff.md#kept-against-the-answer-move-out)). The consumer contract `@app/availability-contracts/current-availability-values` and the owner ports `AvailabilityCatalogOwner` and `AvailabilityAssortmentOwner` are prepared; that is not a pass, and no acceptance by the requester changes the status (AD-4).

[commerce-storefront-availability.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-availability.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**RD-06 · PASS**

E2E: Retail profile, address list, detail and defaults; foreign profiles refused alike on profile and list; revoke. `/me`: none, one and several own profiles; sibling company and other Tenant refused alike. DIAG: foreign detail and defaults answer like an unknown profile; another customer’s address under one’s own profile is the same 404 as an unknown one; with Customer Context answering unavailable or stopped, a profile, address list, detail and defaults served just before answer 503 without data. B2B: Counterparty profile, addresses, defaults and access list under the exact permission. TERMS: Counterparty terms under the exact permission; Retail reads its own (empty) terms and another profile is refused. Later, 1 December ([later runs](#row-runs-1-december-2026-afternoon)): with Payment Term Catalog gone, terms it named just before are 503 `CUSTOMER_DATA_UNAVAILABLE`. A Consent read is not part of this row any more (the composed Consent suite moved out, AD-6, ACT-02).

— (No owner operation grants a Retail profile a payment term, so a Retail answer holds none and no Retail preference; the term and preference fields are asserted on the Counterparty. #325, #327, #328 and #332 owner acceptance are separate gates.)

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [commerce-storefront-diagnostics.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-diagnostics.test.ts); [commerce-storefront-counterparty.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-counterparty.test.ts); [commerce-storefront-payment-terms.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-payment-terms.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**RD-07 · BLOCKED**

—

**Out of D24 scope: owned by #1460 and #1462; does not block D24 acceptance (Product Owner decision, 3 December 2026).** BLOCKED until #1460 (read) and #1462 (handoff) are delivered by D23_CONTENT (spec; AD-12). Nothing is consumed from them, nothing is implemented or composed and the optional-Content degradation is not exercised. [product-content.ts](../../../packages/commerce-storefront-api-contracts/src/product-content.ts) was a draft pinned only by a unit test. Superseded on 7 December 2026: the five Content reads are published and four of them composed ([REST rework](#rest-rework-7-december-2026)); the status waits for a re-grade.

Not run. No test. Run output: none.

**RD-08 · PASS**

ACTIONS and DIAG assert the whole body (code, status, message key, cs-CZ text, retry and recovery members, no other member), headers and challenge for: invalid request, too large, request limit, owner timeout, revision and idempotency conflicts, invalid input (422), saved address reconciliation, permission denied, authentication required, already committed, commit unconfirmed, action unavailable (503 retryable, 504), customer data unavailable and not found, profile access denied, session invalid, Product unavailable and not found. DIAG: a malformed change body is the catalogued 400 after the token and 401 before it ([served probe](#edge-defects-1-december-2026) before authentication only); a session the portal realm refuses is `CUSTOMER_SESSION_EXPIRED`. [Later](#codes-owner-records-and-redaction-1-december-2026): ACTIONS asserts the whole body for approval required, the 400 invalid input and internal error. E2E, IDENT and PERMCTX assert status and code for the application, Market, Assortment, authorization, session, reconciliation and idempotency-key refusals.

Caveat (T2-13): `ACTION_RATE_LIMITED` and the invitation codes are never produced by a published route and `INTERNAL_ERROR` is composed only with a substituted owner answer, so the catalogue is proven only for codes that can occur ([why](#codes-owner-records-and-redaction-1-december-2026)). The `proposed` entries keep that marker in code and wait for Product Owner approval; the requester's answer to question 5 is not that approval. The requester also answered an idle-expired session staying `CUSTOMER_SESSION_INVALID` for Launch (question 24; `EXPIRED` would need removed-session evidence in the portal realm, retention under #509); no record shows that the requester is the Product Owner (AD-4).

[commerce-storefront-actions.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-actions.test.ts); [commerce-storefront-diagnostics.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-diagnostics.test.ts); [commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [commerce-storefront-identity.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-identity.test.ts); [commerce-storefront-permission-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-permission-context.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**RD-09 · PASS**

E2E: `no-store`; revocation and suspension apply to the next request; cross-Tenant and cross-profile refusal. `/me`: another person’s and another company’s profiles are never listed. IDENT: two applications of one Tenant are answered their own Products and cannot use each other’s cursor. B2B: cross-Counterparty refusal and a revoked grant under a live session. DIAG: an old cursor after a visibility change; customer data not served again while its owner cannot answer. The edge has no cache. PRICE: the display context is issued by Customer Context per request (five minutes), never taken from the client; a Guest and a signed-in customer are priced through it. PRICE (composed): a second application of the Tenant is refused the first application's Market (422 `MARKET_UNAVAILABLE_FOR_SELECTION`, no identifier or amount in the answer) and its own Market holds none of the first application's prices (no amount).

Caveat: the edge has no cache, so isolation of cached data between Tenants and profiles is true by absence and is not exercised; `no-store` is asserted, for B2B reads and refusals that answer two people differently under one URL and credential, with no validator (`etag`, `last-modified`, `expires`, `age`, `set-cookie`). A technical Guest cookie is only shown to change nothing (E2E); the client names no display context, so no input exists to mix two Guests.

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [commerce-storefront-identity.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-identity.test.ts); [commerce-storefront-counterparty.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-counterparty.test.ts); [commerce-storefront-diagnostics.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-diagnostics.test.ts); [commerce-storefront-price.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-price.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**RD-10 · PASS**

DIAG: a body at the route limit is judged by its content, one byte over and 1 MiB are 413 with no Action and no address; an over-limit declared length is refused before the token is verified, with no call; with two requests of one client in flight (configured), a third read and a change are 429 with `Retry-After`, reach no owner and are not applied, another Tenant’s application is not limited, and the same key then commits once; a read at its deadline is 504 without data; the observed fan-out of four routes is within their attempt budgets. ACTIONS: deadlines before and after an Action is sent. Served edge probe for reading bounds. Unit: attempt budget and limit configuration. Request rate per client (`d490659ffd`, `bb640c5def`): unit boundary and limit tests.

**PASS, accepted without a deployment by Product Owner decision of 3 December 2026; evidence: the measured numbers and the committed run output ([run-output/2026-12-02.md](run-output/2026-12-02.md), the limits measurement), with the composed proofs below.** The measured numbers are laptop relative cost, not capacity and not an SLA; D24 sets no business limit, TTL or SLA from them, and the first deployment's operator still sets and approves its own values. Proven composed: body bound and 413, per-client request limit and 429, 504 at the deadline. Not done, and waived by the decision: a load test of a deployment (T2-8; #1427 RD-10; #1426 AC-07). [The deployment and Core contracts](deployment-and-core-contracts.md#rd-10-measured-limits-and-load-owner-the-operator-of-the-first-deployment) state what a deployment owner would deliver.

[commerce-storefront-diagnostics.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-diagnostics.test.ts); [commerce-storefront-actions.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-actions.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**ACT-01 · PASS**

E2E: all seven Retail saved address Actions, governed reads, stale revision, foreign profile and revoked Permission. B2B: the seven Counterparty ones with governed reads; use without manage refused. ACTIONS: the change is read back; Core audit of the customer in the selling company, without address values, and one published event; the owner refuses a purpose-ineligible and an unknown default, an equivalent address and an unknown one, saving nothing; a schema-invalid body records no Action.

— (Audit content was asserted for the Retail add only.)

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [commerce-storefront-counterparty.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-counterparty.test.ts); [commerce-storefront-actions.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-actions.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**ACT-02 · PASS**

Composed consent suite (8 December 2026, by the Product Owner's order of that day; [own marketing Consent](#own-marketing-consent-8-december-2026)): the customer's own Consent list and change are published and composed over Privacy and Customer Context, with the customer bound by Customer Context's own routine; Customer Context's binding activation does not run, so the test grants the customer the three capabilities it would assign (`retail-consent-binding.read`, `privacy.core.consent.self-service`, `privacy.core.own-consent.read`) directly (`apps/shell-super-app/tests/integration/commerce-storefront-consent.test.ts:406-417`): the list with opaque Consent ids; a give with the shown Notice; the same give repeated under its Idempotency-Key (the same answer, no second decision, and no `Idempotent-Replayed`, which the route declares and never sends); `404` for giving it again; a withdrawal; `428` without `If-Match`; `412` on a stale revision; two simultaneous changes on one revision (one `200`, one `412`, one decision); `403` for a profile the customer is not bound to. REFUSALS refuses both routes for a foreign subject through Privacy itself. Before 8 December: blocked on the owner's Consent Self-Service Action (#332; AD-6 removed the branch's own Action, kept on `d24/privacy-own-consent`).

— (Back in D24 scope by the Product Owner's order of 8 December 2026, which supersedes the decision of 3 December 2026 that put it out. #332's own acceptance is a separate gate; the Privacy to Customer Context relay stays off until an operator grants it.)

[commerce-storefront-consent.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-consent.test.ts), [commerce-storefront-refusals.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-refusals.test.ts). Run output: [run-output/2026-12-08-own-consents.md](run-output/2026-12-08-own-consents.md) (`commerce-storefront-consent` passes), [run-output/2026-12-08-final.md](run-output/2026-12-08-final.md) (passes on the merged branch).

**ACT-03 · PASS**

B2B, 1/1 on 1 December ([later runs](#row-runs-1-december-2026-afternoon)): Counterparty access granted and revoked by exact permission and scope through the owner's Actions, once per key; only delegable permissions within the administrator's own Counterparty, no implicit permission, the last access administrator kept; wrong scope and a foreign or unknown grant refused. Payment term preference (corrected 25 December 2026, #2355; the cell said no route changes it): set and clear are published since 8 December 2026. TERMS composes a set with read back, its repeat marked `Idempotent-Replayed`, a term not held `422`, a stale `If-Match` `412`, another profile `403`, and a clear. **The test puts the Retail permission and the held term directly into the store, so it proves the routes and not that a Retail customer can use the choice.** Reachable in production: the owner's grant Action `change-customer-payment-terms` takes Counterparty profiles only and nothing else grants a Retail profile a term, so the Retail payment terms read lists none, every set is `422` `ACTION_INVALID_INPUT` and a clear is `204` without a change ([guide](../../architecture/COMMERCE_STOREFRONT_API_CONSUMER.md#availability-of-each-route)). A preference states a choice among terms already held; it grants none.

— (**Open, no decision recorded (#2355):** the Product Owner with Customer Context (#332) decides whether Launch requires an ordinary Retail customer to set a payment term. Recommended: do not offer the choice without a granted term and keep the `422`. If it is required, the owner first proves a real grant, set, read and clear. #328 own acceptance is a separate gate.)

[commerce-storefront-counterparty.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-counterparty.test.ts); TERMS: [commerce-storefront-payment-terms.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-payment-terms.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md), [run-output/2026-12-08-payment-term-preference.md](run-output/2026-12-08-payment-term-preference.md). CI on `6c8fa4eee`, 25 December 2026: B2B [job 11/26](https://github.com/TechsioCZ/ontos/actions/runs/51845804474/job/160288920843), TERMS [job 5/26](https://github.com/TechsioCZ/ontos/actions/runs/51845804474/job/160288920783), both pass.

**ACT-04 · PASS**

ACTIONS: all seven Retail saved address Actions: the same key and content answer the same reply and add no invocation, event or row; changed content is `422` `ACTION_IDEMPOTENCY_CONFLICT` and adds nothing (corrected 25 December 2026, #2355; `409` before the REST rework); one succeeded invocation and one event per key; every key still answers its original reply after later changes; two simultaneous requests of one key commit once. B2B: the same repeat and conflict for the seven Counterparty address Actions and for access grant and revoke. Who answers a repeat: on these 16 routes the edge first asks Customer Context what it recorded for the key and content, and sends `Idempotent-Replayed: true` when that is `COMMITTED` or `REJECTED`. On the other eight there is no lookup. The owner decides an invitation create, new delivery and revoke and a Consent change, never marked; an acceptance is marked only when the owner says it replayed the claim, an enrollment start only when the Commerce Portal realm does. For the payment term preference the edge reads the held terms first: a set is marked only when the owner reports a change at or below the revision just read. An `UNCHANGED` set is never marked. A repeated clear gets `204` from the edge itself only while no preference is held. With a preference present a stale `If-Match` gives `412`, otherwise the owner decides. A clear is never marked ([table per route](../../architecture/COMMERCE_STOREFRONT_API_CONSUMER.md#idempotent-replayed-on-each-change-route)). The content is not always compared first: a missing permission, an invitation secret that opens nothing (`404`) or the preference's own read (`412`, `422` `ACTION_INVALID_INPUT`, `204`) can answer before `ACTION_IDEMPOTENCY_CONFLICT`.

— (Consent withdrawal belongs to ACT-02. The preference commits only in the composed test, on a seeded term; in production no Retail set can commit, see ACT-03.)

[commerce-storefront-actions.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-actions.test.ts) (`commitsOnce`); [commerce-storefront-counterparty.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-counterparty.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass). CI on `6c8fa4eee`, 25 December 2026: ACTIONS [job 12/26](https://github.com/TechsioCZ/ontos/actions/runs/51845804474/job/160288920869), B2B [job 11/26](https://github.com/TechsioCZ/ontos/actions/runs/51845804474/job/160288920843), both pass.

**ACT-05 · PASS**

ACTIONS (corrected 25 December 2026, #2355, to the REST rework): a lost owner reply and a deadline after sending are `503` `ACTION_COMMIT_UNCONFIRMED` with `RETRY_READ` and `retryCommand: true`, one forward and one effect. The client repeats the same request with its original key, content, context and `If-Match`; `503` alone is no reason to. The repeat answers the first outcome, marked `Idempotent-Replayed`, under the same invocation, with exactly one new address (`survivesALostReply`). A lost PostgreSQL commit report makes Customer Context answer its own `ActionCommitIndeterminate`, passed on with its invocation id, with one committed effect; its repeat answers that commit, and another content under the key is `422` `ACTION_IDEMPOTENCY_CONFLICT` (`survivesALostCommit`). A deadline before sending is `504` and forwards nothing. A reply past Core’s seven-day window is `409` `ACTION_ALREADY_COMMITTED` with `REFRESH_GOVERNED_READS` and `retryCommand: false`: read the Current state, do not send again. Revision conflict: a stale `If-Match` is `412` and changes nothing (`act01-stale`); the repeat of a refusal the owner recorded is `409` (unit, `change-semantics`). After the Retail manage Permission is revoked a repeat is `403` `ACTION_PERMISSION_DENIED`, not the original answer, and nothing runs again (`act05-revoked`). There is no lookup route: the three change-resolution routes of the earlier evidence (`COMMITTED` with `retryCommand: false`) were removed on 7 December 2026 (ADR-0037, see [REST rework](#rest-rework-7-december-2026)). The D25 `change-retry` tests prove only what the storefront backend decides to send, not what an owner committed.

Caveat (T2-7, gate AD-6): no published operation returns a proposal, so ACT-05 states no answer for one. Core parks a change only for an explicit `x-action-intent: propose`, the edge never sends it and the OpenAPI document declares no `202`; a customer who may only propose is refused `403` `ACTION_APPROVAL_REQUIRED` (ACTIONS, `rd08-approval`). Should Privacy ever answer a Consent change with a proposal, the edge answers `ACTION_COMMIT_UNCONFIRMED`, never a change made. This rests on Core's gate and the edge's source; no composed test asserts it for every change route.

[commerce-storefront-actions.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-actions.test.ts); [change-semantics.test.ts](../../../verticals/commerce-storefront-api/tests/unit/change-semantics.test.ts); [change-retry.test.ts](../../../packages/storefront-foundation/tests/unit/change-retry.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md), [run-output/2026-12-07.md](run-output/2026-12-07.md). CI on `6c8fa4eee`, 25 December 2026, all pass: ACTIONS [job 12/26](https://github.com/TechsioCZ/ontos/actions/runs/51845804474/job/160288920869), `change-semantics` [unit 8/8](https://github.com/TechsioCZ/ontos/actions/runs/51845804474/job/160288920492), `change-retry` [unit 7/8](https://github.com/TechsioCZ/ontos/actions/runs/51845804474/job/160288920486).

**ACT-06 · PASS**

Composed invitations and invitation acceptance suites (8 December 2026): create, new delivery, revoke and acceptance are published and composed over the real owners. The invitations suite creates an invitation with Party Registry running, sends a new delivery and revokes one; the acceptance suite accepts an invitation seeded through Customer Context's routines (another verified address `403`, a wrong or used secret `404`, a replayed repeat, `/me` shows the Counterparty with exactly the invited permissions, no secret in the logs). No delivery result is proven: since 9 December 2026 the owner's recorded delivery state is read and shown (`PROVIDER_ACCEPTED` at most, never a delivery; see [invitation delivery state](#invitation-delivery-state-9-december-2026)), but the Communications worker does not run in the composed suites, so no message is sent and no real provider result is recorded.

**PASS on tests alone, by the Product Owner's decision of 9 December 2026 (the user, in chat, as Product Owner and invitation owner): "there will be no real delivery in the development, accept it based on tests only"; "the storefront claim page is outside of the scope, so accept it without it"; the atomic claim satisfies "partial grant recovery"; invitation email copy v1 approved. The transport is not proven and the #1427 rule that a delivery acceptance stays `BLOCKED` without a proven transport is overridden by that decision; the Product Owner confirmed on 9 December 2026 (the user, in chat, during the audit remediation) that this PASS stands.** Proven in composed suites over the real owners: create, new delivery, resend, revoke, claim and a repeated claim, the recorded delivery state read and shown (`PROVIDER_ACCEPTED` at most, never a delivery), a claim by a customer whose verified address differs refused, and a claim that fails midway leaving nothing granted. **Not proven (written in [the chain run output](run-output/2026-12-09-invitation-chain.md#not-proven-transport) and left to a pre-production deployment check):** no message was sent, no Communications worker, real provider or inbox ran, the claim secret goes from the owner's release output to the request by test code, `email_verified` is a seeded flag, and real provider delivery and webhooks (#1651) are not exercised. Final run: [run-output/2026-12-09-final.md](run-output/2026-12-09-final.md). Earlier text of this cell: **Out of D24 scope: owned by #326 and #1405; does not block D24 acceptance (Product Owner decision, 3 December 2026).** Spec (#1427): "#326 a #1405 předají oddělené důkazy vytvoření, bezpečného předání po commitu, výsledku transportu, claimu a explicitních grantů. Pokud krok 22 neposkytl prokazatelný transport, kladná přejímka doručení zůstává `BLOCKED`." Then still blocking, and not proven now (superseded by the decision above): a proven transport result (delivery confirmation; #1405, D22, with the Communications worker running) and #326's own separate evidence of creation, safe handoff after commit, claim and grants. AD-12 confirms the deferral.

[commerce-storefront-invitations.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-invitations.test.ts), [commerce-storefront-invitation-acceptance.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-invitation-acceptance.test.ts), [commerce-storefront-refusals.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-refusals.test.ts). Run output: [run-output/2026-12-08-invitations.md](run-output/2026-12-08-invitations.md), [run-output/2026-12-08-invitation-lifetime.md](run-output/2026-12-08-invitation-lifetime.md), [run-output/2026-12-08-invitation-acceptance.md](run-output/2026-12-08-invitation-acceptance.md), [run-output/2026-12-08-final.md](run-output/2026-12-08-final.md). No delivery is proven.

**ACT-07 · PASS**

E2E: generic Action paths and an unpublished method answer 404 and record no Action for the customer. A Medusa store, auth or admin route (root, prefixed, under `/storefront/v1`) is the same 404, asks no owner and records no Action; a Medusa-shaped body is 400 `REQUEST_INVALID`; Medusa headers change no answer (#1415).

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**SEC-01 · PASS**

E2E: correlation id returned on success and refusal. DIAG: from a correlation id, the edge’s record names route, safe outcome, Tenant, storefront, client, Channel, owner capability and Composition revision for a read, a change, a refused change, an unconfirmed change, its recovery and a refused read; Core’s invocation of a change carries the same id and names the outcome of a committed one; the owner calls of a change carry its inbound trace context and Core records the trace id; for a refused and a failed change Customer Context’s log names the invocation and failure code under the correlation and trace ids, with the failed routine’s SQLSTATE; the same id from another Tenant is recorded under that Tenant. [Later](#codes-owner-records-and-redaction-1-december-2026): owners of followed Reads, Payment Term Catalog, Privacy and Party Registry included, record the Read under the correlation id, a refused one with its failure. Unit: partial answers are recorded as such, and edge defect logs carry the trace id. Later, 2 December (d24r-08b): an owner that refuses a Read at principal authentication records it under the caller's correlation and trace ids, naming its module, the Read and the class of refusal, never the credential or the reason (Core unit, the two touched files 27/27, two of them new; composed 1/1: Catalog and Assortment each trust another gateway issuer than the Shell's, so the real verifier of each real owner refuses the edge's call; the answer is the unchanged declared 503, the edge's record names the refusing owner and its capability instead of the last declared, and no credential is in any log).

PASS. The operational record lists every owner a request called and names the owner that produced a failure, on public and customer routes (d24r-08), and now the owner that refused at principal authentication ([the deployment and Core contracts](deployment-and-core-contracts.md#sec-01-attribute-a-refused-owner-authentication-owner-core), items 1 and 2 delivered). Caveats: an Action refused at principal authentication is recorded by the same helper and is proven by Core's unit test only; no composed Action refusal is possible, because the Shell resolves a customer's identity through Customer Context first and a Customer Context that refuses the Shell does so before the edge reaches the Action. No operational view or diagnostic access exists (AD-13, platform owner). The record carries no build revision (SEC-03 item 1). Proof: an outage injected in each owner of the Product reads (D24); owners refusing at principal authentication (d24r-08b).

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [commerce-storefront-diagnostics.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-diagnostics.test.ts); [commerce-storefront-owner-refusal.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-owner-refusal.test.ts); [governed-read-http.test.ts](../../../packages/core-runtime/tests/unit/governed-read-http.test.ts); [action-http-runner.test.ts](../../../packages/core-runtime/tests/unit/action-http-runner.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**SEC-02 · PASS**

E2E: refusals carry no Party id or address. TOKEN: Shell logs carry no client secret or token. DIAG: across success, refusal, retry, expired session and an owner write failure whose database error holds the row, no log of any of the six processes or Shell and no refusal contains the client secret, access or signed tokens, module keys, session cookie or token, portal password, database or engine secrets, cursor key, customer e-mail or saved address values, the new owner records of that failure included; another Tenant’s request with a known correlation id gets nothing. [Later](#codes-owner-records-and-redaction-1-december-2026): the same scan on the Counterparty, payment term and Consent routes. Unit: a failed database query’s bound values stay out of logged causes, and an edge defect logs reason classes only. Later, 2 December (d24r-08b), composed 1/1 each on the real owners: a visitor's technical Guest cookie, sent on public reads and on a refused read, is in the scan of all six processes and every refusal and appears in none; a corrupt saved address row makes Customer Context's own result validation fail, so a Read degrades to `CUSTOMER_DATA_UNAVAILABLE` and a change answers `INTERNAL_ERROR` (500, class `defect`), each recorded by the owner with its failure code and neither carrying any value of the row. Rerun 1 December ([later runs](#row-runs-1-december-2026-afternoon)). Since `666b8495e3` every process on a storefront path logs an unexpected failure without what it states (unit 3/3); access and retention are inventoried in the consumer reference. No trace or metric is exported. Later, 3 December (d24r-14): the edge opens the server span of a route itself, naming the route template and key and carrying no `url.*` attribute; the edge counts requests, errors by outcome class and limit reaches per route in three metrics tagged by route key and outcome class only. The real runtime's spans and metrics, after requests whose paths hold a profile and a Counterparty identifier and whose headers hold an access token, a customer session and an API key, repeat none of them in any metric or in any span the edge opens, and the edge's own server span carries no `url.*` attribute (unit 2/2); the negative control is a span that kept the URL path, which the same scan catches by the path identifier. **Not controlled by the edge:** the platform's own server span is opened before any edge code runs, the analyzer-governed runtime shape offers no place to switch it off, and when a host supplies a non-native tracer it receives that span with `url.path` and `url.full`, which hold the profile and Counterparty identifiers. The unit test scans that span for credentials and for identifiers outside `url.*`, and pins the `url.*` attributes as the one residual carrier. With the native tracer of this repository (no exporter configured), the platform ends the span without URL attributes, so nothing is exported; a deployment that configures a tracer must redact that span (platform-owner item in [the consumer document](../../architecture/COMMERCE_STOREFRONT_API_CONSUMER.md)). The composed DIAG scans the metric registry of the suite's process with the whole ledger and checks that the scan catches each path identifier it remembered (1/1).

PASS, with the scope stated. The six processes export no span (the native tracer keeps none in the process) and register no metric of their own, so their log scan above is their whole observable surface; the spans and metrics the edge would export are scanned at its real HTTP boundary, and a host that composes an exporter must be scanned again (AD-12, AD-13). The invitation secret case is not applicable until invitations exist (#326, #1405, AD-12). `INTERNAL_ERROR` is reached composed only through a real defect of an owner process (above); a defect of the edge's own code has no composed trigger, since every input the edge can be sent maps to a declared problem, and stays proven through the real HTTP boundary by unit tests. The platform request log and now the platform server span no longer carry the URL paths of storefront routes; the DIAG scans hold the profile and Counterparty identifiers (d24r-08, d24r-14).

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [storefront-client-token.test.ts](../../../apps/shell-super-app/tests/integration/storefront-client-token.test.ts); [commerce-storefront-diagnostics.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-diagnostics.test.ts); [commerce-storefront-owner-refusal.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-owner-refusal.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass). [channel-boundary-limits.test.ts](../../../verticals/commerce-storefront-api/tests/unit/channel-boundary-limits.test.ts) (telemetry surface); [channel-correlation-telemetry.test.ts](../../../verticals/commerce-storefront-api/tests/unit/channel-correlation-telemetry.test.ts) (edge metrics).

**SEC-03 · PASS**

E2E builds the edge and owners from this branch's release contracts. Later, 2 December (d24r-08b), composed: a request of 34 of the 35 published routes carries its own correlation id and resolves from it alone in the edge's one record, which names the route, and in the record of every owner that edge record lists as called (refusals 1/1, owner record 1/1; 30 routes by the owner's refusal of a customer who holds nothing on the subject, `me.read`, `products.list`, `products.detail` and `context.read` served). `retail-product-price.read` is not part of it: its edge record is proven (PRICE), its owners' records under the id are not. `pnpm deployment-impact:plan` was run locally for this branch against `main` (not a deployment; [summary](deployment-and-core-contracts.md#locally-derivable-evidence-2-december-2026-not-a-deployment)).

**PASS, accepted without a deployment by Product Owner decision of 3 December 2026; evidence: the committed run output ([run-output/2026-12-02.md](run-output/2026-12-02.md)), the composed route records, and the locally derived deployment-impact plan ([locally derivable evidence](deployment-and-core-contracts.md#locally-derivable-evidence-2-december-2026-not-a-deployment)).** No deployment, deployment snapshot (H6) or Composition record exists and none is claimed; E2E builds the edge and owners from this branch's release contracts only. Items 1 and 2 of the contract need a deployment and are waived by the decision; item 3 is proven composed on 34 of the 35 published routes (not the price route) and holds for a deployment only once it runs there. [The deployment and Core contracts](deployment-and-core-contracts.md#sec-03-a-deployed-composition-owner-deployment) state what an operator would deliver.

[commerce-storefront-api-context.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts); [commerce-storefront-refusals.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-refusals.test.ts); [commerce-storefront-owner-record.test.ts](../../../apps/shell-super-app/tests/integration/commerce-storefront-owner-record.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

**SEC-04 · PASS**

Handoff content is present and matches the published routes: versioned route inventory (since 7 December 2026 the [OpenAPI document](../../../packages/commerce-storefront-api-contracts/openapi/storefront-v1.json) generated from the definition) with permission, owner operations, request and response fields and errors; [error catalogue](../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts); contract-checked [examples](../../../packages/commerce-storefront-api-contracts/examples/storefront-v1.json) that cover exactly the inventory's routes (contract unit tests 53/53); [consumer reference](../../architecture/COMMERCE_STOREFRONT_API_CONSUMER.md) with context, owners, cache, diagnostics, retention and limits; [handoff](handoff.md) and this report ([runs](#row-runs-1-december-2026-afternoon)).

**PASS, accepted without a deployment by Product Owner decision of 3 December 2026; evidence: the handoff content (route inventory, error catalogue, examples, consumer reference), which matches the published routes, and the committed run output ([run-output/2026-12-02.md](run-output/2026-12-02.md)).** H6 (deployment snapshot) and H9 (completion gate) are waived by the Product Owner decision; H8 is waived except that the handoff is not linked from #1427, a GitHub write left to the user; H4 is met by the run output cited in every row. Lane d24r-12 reconciled the evidence documents with each other and with the code (T2-18), and AD-14 restored the settled documents. Not part of this row: approval of proposed wording is RD-08, a deployment snapshot is SEC-03, measured limits are RD-10.

[error-catalogue.test.ts](../../../packages/commerce-storefront-api-contracts/tests/unit/error-catalogue.test.ts); [examples.test.ts](../../../packages/commerce-storefront-api-contracts/tests/unit/examples.test.ts). Run output: [run-output/2026-12-02.md](run-output/2026-12-02.md) (final tree, 14 composed suites pass).

</details>
