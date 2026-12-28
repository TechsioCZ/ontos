# D24 downstream handoff

**26 December 2026 · `99656a3056` · development use.** [D24 acceptance](acceptance.md#acceptance-of-d24),
[production readiness](deployment-and-core-contracts.md) and [Guest purchase](#blocked-scope) are each
**BLOCKED**. Use the [matrix](acceptance.md#matrix) for observed outcomes and the
[suite map](run-output/2026-12-26-suite-map.md) for the executing CI jobs. Publication in the contract
does not establish tenant activation or a successful deployed call.

## Published routes

The [definition](../../../packages/commerce-storefront-api-contracts/src/storefront-api.ts) and its
[OpenAPI document](../../../packages/commerce-storefront-api-contracts/openapi/storefront-v1.json)
(`GET /storefront/v1/openapi.json`) describe **59 operations**. Use each `operationId` for configuration
and diagnostics. Check its audience, permission, scope, owner calls, schemas and errors before use.

- The 35 reads include context, Markets, Product list and detail, Variant display price and availability,
  public B2B detail, price and availability, localized Content, Search, enrollment attempt, profile, addresses,
  payment terms, Consent, Counterparty access, invitation state and the buyer's invoices. The four Search
  POSTs (`search.list`, `search.full`, `search.suggestions`, `search.preview`) are reads without a change key.
- The 24 changes cover addresses and defaults, access grants, payment preference, own Consent, invitation
  lifecycle and enrollment start. All take `Idempotency-Key`. Only the 17 versioned changes require
  `If-Match`. Use the resource `ETag`, the payment terms `ETag` for a preference and the item's `revision`
  for Consent. A missing required revision gives 428. Re-read after 412 before making a new decision.
- See the [consumer guide](../../architecture/COMMERCE_STOREFRONT_API_CONSUMER.md),
  [mechanics](../../architecture/COMMERCE_STOREFRONT_API.md), [native edge decision](../../../../docs/adr/0034-commerce-storefront-api-edge.md#decision)
  and [REST decision](../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md#decision).
  No Medusa facade, generic Action path or separate change-resolution endpoint is published.

## For D25 (storefront backend, #896)

1. The browser calls its own storefront backend. Only that backend obtains a Shell OAuth2 client-credentials
   token and calls the native API. Keep the secret and 300-second access token there, one token per seller.
   Send Bearer and `Ontos-Channel`. Keep the customer's Commerce Portal session separate. Supply it as
   `Ontos-Customer-Session` where required. A refused customer operation must never fall back to Guest.
2. On ordinary server calls omit `Origin`. This skips only the origin check. Credentials, registration,
   module state and owner authority still apply. For `POST /storefront/v1/customer-enrollments`, forward
   the actual browser origin after the backend's own origin and CSRF checks. Both Registry and the Portal
   realm must trust it. [`EXISTING_ACCOUNT`](../../../verticals/commerce-storefront-api/api/ingress/customer-enrollments-ingress.ts#L103-L124)
   additionally requires a separate valid Portal session. Any supplied origin must be registered.
   A preflight confers no authority.
   [ADR-0039](../../../../docs/adr/0039-storefront-access-is-allowlisted-by-registry-registration.md)
   is proposed. Do not infer further enrollment operations from it.
3. Public browsing requires no customer session. Keep the exact seller, Market, Channel, locale, Product,
   Variant, Unit and quantity together. A Product list has no total. It returns a complete page or the
   proven last page. Scan exhaustion gives 503 without items or cursor. Restart an invalid cursor at page
   one. Keep `PRE_TAX` distinct from the optional public gross price supplied by Tax. Neither establishes the
   final amount due. Informational stock reserves no units.
   Recheck scoped Content and media access. Respect [cache boundaries](deployment-and-core-contracts.md#cache-and-diagnostics).
4. Read `GET /storefront/v1/me` under the selected company. Handle zero, one or several authorised subjects.
   Do not assume a default profile. Owner checks apply again on each protected operation. Show no Retail
   payment term choice without a held term. A preference cannot grant one.
5. Where a body is declared, send JSON with `Content-Length`. Follow `code`, `messageKey`, `recovery`,
   `retryCommand` and `Retry-After`. A lost reply or an unconfirmed commit may require the identical
   request under the same key. **A retryable `503 ACTION_SERVICE_UNAVAILABLE` can follow account creation
   during enrollment.** Use the [operation rules](acceptance.md#repeating-a-change) before repeating a change.
   Keep the returned correlation ID for authorised support. Do not log request content.

## Blocked scope

**26 December 2026 · recheck at `bb4ed29119`.** [RD-03](acceptance.md#product-components) passes at the API.
[Exact Variant text and #2372 selection](acceptance.md#stock-and-content) have separate checks.

| Work                | Evidence required before use                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Product and pricing | Verify [Pricing](acceptance.md#pricing-outcomes), [exact use and target media](acceptance.md#stock-and-content). D25 routing and minimal profile (#2371) remain BLOCKED. [Category discovery](../1562/2373-category-discovery.md) remains PARTIAL (#2373).                                                                                                                                                                                                           |
| Customer access     | [#325 and #332](acceptance.md#owner-gates) need original per-right and provisioning evidence, including actual Privacy authority. PO and #332 decide Retail eligibility. #328 must sign off scoped B2B delegation and its exclusions. #327 needs the real Party producer and a retiring-correlation decision.                                                                                                                                                        |
| Invitations         | [#326 and D21–D24](acceptance.md#invitation-evidence) need the same authorised intent, real handoff and returned outcome. Reading `PROVIDER_ACCEPTED` never proves receipt. D25 needs a served claim page.                                                                                                                                                                                                                                                           |
| Guest purchase      | [#1997](https://github.com/TechsioCZ/ontos/issues/1997) must prove anonymous Cart creation and recovery, [#2171](https://github.com/TechsioCZ/ontos/issues/2171) the Checkout handoff and submission, and [#341](https://github.com/TechsioCZ/ontos/issues/341) the attributed Accepted Order without registration or Portal login. v1 exposes none of these purchase operations. An existing Guest reference for display or a buyer invoice read cannot prove them. |
| Production          | The [deployment record](deployment-and-core-contracts.md), [owner acceptance](acceptance.md#owner-gates) and [release decisions](acceptance.md#release-decisions) remain open. Carry-over of the December scope and deployment exceptions is **not confirmed**.                                                                                                                                                                                                      |

## Deployment prerequisites

**SEC-04 · BLOCKED.** For the first deployment, each owner below must attach evidence to the same
[release record](deployment-and-core-contracts.md#deployed-composition). Every target check in the table
is **NOT_RUN** here. Follow the [credentials runbook](../../../../docs/runbooks/commerce-storefront-client-credentials.md)
and [Deployment](../../architecture/DEPLOYMENT.md). Record configuration revisions and grant scopes only.
Never publish secret values, customer data or raw diagnostics.

| Owner                                                 | Required configuration and evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operations and Platform                               | Record topology, releases, PostgreSQL and SpiceDB revisions, migrations, active modules, worker subscriptions and rollback readiness. Check the [token-only transition](../../../../docs/runbooks/commerce-storefront-client-credentials.md#before-the-first-deployment-of-this-release) before rollout and [revocations before rollback](../../../../docs/runbooks/commerce-storefront-client-credentials.md#roll-back). Confirm each service's Shell URL, module credential and per-release `ONTOS_GATEWAY_MODULE_BINDINGS`.  |
| Shell, Storefront Registry and Market Catalog (#1417) | Per tenant register the application, origins, Channels, sellers and Markets. Enrol a dedicated service Principal with the client and lookup workloads using `pnpm storefront:client` and provision its managed key. Verify issue, exchange, rotation, revocation and suspension. Record trusted proxy hops, ingress and Shell token limits.                                                                                                                                                                                     |
| Edge and Operations                                   | Supply `ONTOS_STOREFRONT_CURSOR_KEY` and all 59 [route budgets and client limits](deployment-and-core-contracts.md#limits-and-load). Prove positive and boundary requests, per-instance sizing and safe rotation.                                                                                                                                                                                                                                                                                                               |
| Customer Context and Identity                         | Check `COMMERCE_PORTAL_AUTH_*`, trusted origins, `COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS` and `ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT`. Verify `ONTOS_GUEST_SESSION_LIFETIME`, `ONTOS_PURCHASING_CONTEXT_KEY` and company Purchase Currency policy against supported currencies. Adopt current Retail and Counterparty role capabilities, change lookup, user binding, profile grants and operator revoke authority. Verify the three [Consent capabilities](acceptance.md#owner-gates) through actual provisioning. |
| Shell and Security                                    | Confirm the storefront's `gateway-context` grant and exact per-tenant `delegation-revalidate` pairs with `sourceAudience`. Pricing to Customer Context, Catalog and Market Catalog requires relay review. Keep Promotion off until its [separate review](../../../../docs/adr/0035-delegation-for-signed-in-shop-customers.md#amendment-19-december-2026-pricing-to-promotion). Customer Context calls Payment Term Catalog and Party Registry. Privacy calls Customer Context. A grant without its source admits no pair.      |
| Product owners                                        | Verify active Catalog, Assortment visibility rules, separate `PURCHASE` authority, Pricing, applicable Promotion and Tax dependencies, an Inventory customer configuration per tenant in `ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS`, Search data and the current Storefront registration. Check Content publication, Core media grants and object bytes. Check Order's buyer-invoice read independently.                                                                                                                      |

### Invitation delivery

**Production invitation email remains BLOCKED on OD-6.** [#2379](../2378/2379.md#ac1-operator-and-workload-boundaries)
checks seven invitation bindings locally. Core must decide whether the [operator procedure](../../architecture/DEPLOYMENT.md#module-credentials-and-bindings)
satisfies OD-6. **Leave `COMMERCE_INVITATION_PROOF_SEAL_KEY` unset until OD-6 is resolved and the relay is bound.**
Verify the [seal and worker prerequisites](../../architecture/DEPLOYMENT.md#counterparty-invitation-proof-seal-key)
before enabling delivery.

- Customer Context must deploy the `commerce.customer-context.request-counterparty-invitation-communication`
  worker before issuance. Core does not backfill `commerce.customer-context.counterparty-invitation-delivery-requested.v1`
  for a late subscriber. Verify existing system enrollment, relay credentials per tenant, Shell and Customer
  Context URLs, the issuing company's scope, current grantor and verified original Party contact at its revision.
- Privacy must approve a current pre-verification policy for that tenant, company, purpose and resource.
  Communications needs its handoff enrollment after Party activation, the sender and approved company display
  name, and tenant preparation and activation of approved CS/EN v1. The claim template
  needs a working page and exactly one each of `{invitationId}`, `{proofReference}` and `{proof}`, with proof
  in the fragment. Leave it unset without the page.
- D21 and D22 must join the original intent and attempt through the adapter to a real provider response and
  return the observed result to Customer Context. Record inbox evidence independently. The [CI doubles](acceptance.md#invitation-evidence)
  exercise only the stated hops.

## Proposed error texts

**BLOCKED for PO approval.** These 13 codes are marked `proposed` in the
[error catalogue](../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts).
Approve or replace the Czech text per entry. Keep codes, statuses and recovery unchanged.
The invitation email approval is separate.

- `ACTION_IDEMPOTENCY_KEY_REQUIRED`, `CUSTOMER_DATA_NOT_FOUND`, `CUSTOMER_ENROLLMENT_NOT_FOUND`
- `CUSTOMER_SESSION_INVALID`, `CUSTOMER_SESSION_REQUIRED`, `MARKET_UNAVAILABLE_FOR_SELECTION`
- `ORIGIN_NOT_ALLOWED`, `SEARCH_RESTART_REQUIRED`, `SEARCH_UNAVAILABLE`
- `STOREFRONT_CHANNEL_FORBIDDEN`, `STOREFRONT_CONFIGURATION_UNAVAILABLE`, `STOREFRONT_NOT_CURRENT`, `STOREFRONT_NOT_PERMITTED`

## Earlier handoff notes

The records below describe the December reviews and requester answers at the time. For present route
behaviour, owner decisions and limits use the sections above. In particular, #327 now has both owner
answers in PostgreSQL and the 3, 8 and 9 December decisions remain confined to the historical assessment.

<details>
<summary>December review, risks and requester answers</summary>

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

</details>
