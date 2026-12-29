# Product detail, price, availability and content, 26 December 2026

For #2354 (RD-03, RD-04, RD-05, ID-06) and #2357 (RD-07). The original lane recorded local runs against
`be0dfc465e` on top of `99656a3056`. The [review runs](#verification-runs) identify the exact tested trees.
These runs provide no deployment, rollout or owner approval. All [acceptance grades](../acceptance.md) stay unchanged.
Paths without a directory are composed suites in `apps/shell-super-app/tests/integration/`.

The **Origin** column identifies which component the test exercised.

- _owner_ calls the owner's real process over PostgreSQL through Shell.
- _stopped_ terminates that process.
- _substitute_ supplies the response at the Shell boundary to test D24's translation.
- _registered read_ runs the Pricing read in the test process over PostgreSQL with the collaborators described below.
- _persistence_ exercises the Customer Context session store directly in a PostgreSQL transaction.
- _unit_ runs without an owner process.

Records marked _SQL_ were written by test setup because no owner path was used to make them.

## RD-03: one component missing

| Component    | Answer proved                                                                                                                                    | Origin     | Assertion                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | ---------------------------------------------------------------------------------------------------- |
| Catalog      | list `503 PRODUCT_DATA_UNAVAILABLE`, no Product                                                                                                  | substitute | `commerce-storefront-diagnostics.test.ts:384`                                                        |
| Assortment   | list and detail `503 ASSORTMENT_VERIFICATION_UNAVAILABLE`                                                                                        | stopped    | `commerce-storefront-api-context.test.ts:1037`, `:1041`                                              |
| Pricing      | Product stays `200`; price `INDETERMINATE` with `PRICE_TEMPORARILY_UNAVAILABLE`; a signed-in customer's own price is refused                     | stopped    | `commerce-storefront-detail-components.test.ts:171`, `:173`; `commerce-storefront-price.test.ts:483` |
| Availability | Product stays `200`; `INDETERMINATE` with `AVAILABILITY_INDETERMINATE`                                                                           | stopped    | `commerce-storefront-detail-components.test.ts:157`, `:162`                                          |
| Content      | Product page stays `200` with its Product; the note asked for is not in `texts` and `product.notices` states `OPTIONAL_CONTENT_UNAVAILABLE` once | stopped    | `commerce-storefront-content.test.ts:338`                                                            |
| Content      | a note that is not selected, withdrawn, not translated or about a hidden Product is left out without a notice                                    | unit       | `verticals/commerce-storefront-api/tests/unit/localized-resources.test.ts:1090`                      |
| Content      | a note refused with `CONFIGURATION_CONFLICT` or `422` is left out without a notice as well (a limit, see below)                                  | unit       | `verticals/commerce-storefront-api/tests/unit/localized-resources.test.ts:1090`                      |

The Content row was a defect. Before `4fa267adbc` the page left out a note it could not read and said nothing; the unit
case failed with `notices: []` on the old code and passes on the new one.

D24 maps both `CONFIGURATION_CONFLICT` and Content's `422` to `CONTENT_NOT_FOUND`, so those notes are
left out silently. Conflict and unpinned `LANGUAGE_MISSING` are synthetic controls. The composed missing-translation
read pins the Content id.

## RD-04: price

`PRE_TAX` is the basis of a display price. It is neither the final Tax nor the payable price, and every price answer is
`DISPLAY_ONLY`.

| Case                                 | Answer proved                                                                           | Origin                                        | Assertion                                                                                                                                     |
| ------------------------------------ | --------------------------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Price                                | `PRICED`, `200` CZK for 2 units, `PRE_TAX`                                              | owner; price written by Pricing's own fixture | `commerce-storefront-price.test.ts:297`                                                                                                       |
| No price                             | `NO_PRICE`, no amount                                                                   | owner                                         | `commerce-storefront-price.test.ts:296`                                                                                                       |
| Configuration error, conflict, stale | each keeps its own outcome and notice, no amount                                        | substitute                                    | `commerce-storefront-price.test.ts:647`                                                                                                       |
| Pricing indeterminate, at the edge   | `INDETERMINATE` with `PRICE_TEMPORARILY_UNAVAILABLE`, no amount                         | substitute                                    | `commerce-storefront-price.test.ts:651`                                                                                                       |
| Superseded Catalog evidence          | `PRICING_INDETERMINATE` after Catalog changes its Unit rule and rejects the old handoff | registered read                               | [Pricing test](../../../../verticals/pricing/tests/integration/whole-candidate-tier-groups-public-read-postgres.test.ts), `stale` at line 165 |
| Tier still bound to the old rule     | `PRICING_INDETERMINATE` with a fresh Catalog handoff until Pricing reproduces the Tier  | registered read                               | Same test, `unbound` at line 183                                                                                                              |
| Pricing outage                       | as in RD-03                                                                             | stopped                                       | `commerce-storefront-detail-components.test.ts:171`                                                                                           |
| All five outcomes without a price    | outcome, notice and no amount                                                           | unit                                          | `verticals/commerce-storefront-api/tests/unit/product-price.test.ts:67`                                                                       |

The [Pricing harness](../../../../verticals/pricing/tests/support/public-pricing-read-harness.ts) runs the registered
read in process and calls the Catalog receiver through a Shell fixture. It substitutes Core admission, gateway issuance,
Market evidence, Customer Context and price-group collaborators. The Shell test supplies the typed Pricing answer
to D24 separately. Neither run observed an indeterminate answer from a running Pricing owner during a D24 call.

## RD-05: availability

`AVAILABLE` is neither a reservation nor a promise of delivery.

| Case                            | Answer proved                                                                 | Origin  | Assertion                                                                       |
| ------------------------------- | ----------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------- |
| Enough stock (2 of 3)           | `AVAILABLE`, without `informationalOutcome`                                   | owner   | `commerce-storefront-detail-components.test.ts:134`                             |
| Current shortage (5 of 3)       | `INDETERMINATE` with its notice, and `informationalOutcome: UNAVAILABLE`      | owner   | `commerce-storefront-detail-components.test.ts:146`                             |
| Owner outage, for 2 and for 5   | `INDETERMINATE` without `informationalOutcome`: an outage never says shortage | stopped | `commerce-storefront-detail-components.test.ts:158`, `:161`                     |
| Negative decision for exact use | `UNAVAILABLE`                                                                 | unit    | `verticals/commerce-storefront-api/tests/unit/product-availability.test.ts:138` |

`informationalOutcome` is **Proposed, not approved**. The assertions record what the code answers, not a decision of the
Product Owner. No exact-use decision is proved over a running owner.

## ID-06: guest

| Case                                                              | Answer proved                                                       | Origin                | Assertion                                                                                                               |
| ----------------------------------------------------------------- | ------------------------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Session of another shop, unknown, revoked or expired              | no Current record, including after forced expiry. No HTTP assertion | persistence           | [Guest session store](../../../../verticals/commerce-customer-context/tests/integration/guest-session-postgres.test.ts) |
| Revoked, expired, unknown or malformed session at the price route | `400 REQUEST_INVALID`                                               | owner, sessions _SQL_ | `commerce-storefront-price.test.ts:594`                                                                                 |
| Customer Context unavailable                                      | price `INDETERMINATE`; no session is called invalid                 | substitute            | `commerce-storefront-price.test.ts:604`                                                                                 |

The [price route](../../../../apps/shell-super-app/tests/integration/commerce-storefront-price.test.ts) also checks
a valid SQL-seeded session. Customer Context verifies that same Guest session and returns a Guest evidence reference
to Pricing. The resulting price remains for display only.

## RD-07: content and media

| Case                                        | Answer proved                                                                            | Origin       | Assertion                                  |
| ------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------ | ------------------------------------------ |
| Text of one exact Variant                   | its Tenant and its Channel text, each for its own scope                                  | owner        | `commerce-storefront-content.test.ts:275`  |
| No text for that Variant, scope or language | refused; no Product, sibling, scope or language answers for it                           | owner        | `commerce-storefront-content.test.ts:288`  |
| Variant of another Product, or a hidden one | refused as not found                                                                     | owner        | `commerce-storefront-content.test.ts:303`  |
| Product page with a note                    | the note is in `texts`, no notice                                                        | owner        | `commerce-storefront-content.test.ts:316`  |
| Content stopped                             | page `200` with the notice; Product and Variant text routes `503 CONTENT_UNAVAILABLE`    | stopped      | `commerce-storefront-content.test.ts:340`  |
| Media address                               | application grant first, then the Tenant's; none without a grant; `404` after revocation | owner, _SQL_ | `commerce-storefront-public-media.test.ts` |

The fixture reserves the host through SQL and publishes the page address through Registry staff Actions.

What this separates:

- **Composed**: the calls above, between real processes on one machine.
- **Absent storage**: the media suite stores no byte. A live media address answers `503` there, so delivery of an image
  is not proved.
- **Target deployment**: not run, not proved.

## Evidence and remaining decisions

- **#895 and #1803.** The [display verification path](../../../../verticals/commerce-customer-context/src/api/pricing-purchase-context-verification.read.ts)
  works independently of the [unavailable generic authority](../../../../verticals/commerce-customer-context/api/commerce-customer-context-production-layers.ts).
  The [D24 stale-session case](../../../../verticals/commerce-storefront-api/tests/unit/localized-resources.test.ts)
  rejects the request before Pricing or Availability. A foreign, invalid, stale or unavailable session grants no
  purchase authority. End-to-end issuance and internal continuity on the first Cart operation remain with #1931.
  This requires no preliminary public request.
- **#874 and #1805.** The [Availability suite](../../../../apps/shell-super-app/tests/integration/commerce-storefront-availability.test.ts)
  uses real owners with a fixture-sealed Customer Context reference and no Pricing. It distinguishes visibility
  from purchase eligibility, checks denial and restoration and finds zero commitments. Signed-in and Cart decisions
  bound to the exact buyer, use and selection remain unproved here. See [ADR-0041](../../../../../docs/adr/0041-storefront-principle-of-one-endpoint.md#customer-bound-purchase-composition)
  and #1954. Purchase verification stays with #1930, #1931, #1954, #1974 and #2171.
- **#1462.** D23 still needs C4-08 delivery evidence in its [Content handoff](../../../architecture/CONTENT_HANDOFF.md).
- **#1577.** D25 needs acceptance with delivered bytes, a revoked URL and retained page text. The [historical local
  probe](../../1562/1574.md) saw a PNG 200 with matching hash through Shell and MinIO, then a 404 and the text on
  reload. This lane's [media suite](../../../../apps/shell-super-app/tests/integration/commerce-storefront-public-media.test.ts)
  checks grants, intact text and HEAD 503 to 404 without stored bytes. Target delivery remains untested.
- **#1718.** [D27](../../1710/d25-integration.md#remaining-acceptance-work) needs exact offer URLs and anonymous
  page agreement, joint publication with real owners, withdrawal and restore evidence, Controller decisions and
  approved retention versions. No D23, D25 or D27 acceptance follows from D24.
- **Registration.** Content and Security still need to review the registration UUID binding before rollout
  ([ADR-0038](../../../../../docs/adr/0038-storefront-registry-owns-public-addresses.md), [#2244](../../1562/2244-verification.md)).
- **Price and availability.** Catalog still needs to review the 5 to 10 minute lease for all consumers.
  Pricing must recheck Catalog before publishing. No Cart or Quotation reliance follows
  ([ADR-0036](../../../../../docs/adr/0036-display-price-before-a-cart.md)). The Product Owner, D24 and D27
  still need to decide the [proposed shortage hint](../../../architecture/CHANNEL_PUBLICATION_GAPS.md).
  Removing it would leave page agreement for Google's `out_of_stock` unconfirmed
  ([#1745](../../1710/1745.md#page-agreement-2026-12-14-deleted)).

## Review verification

The earlier tables retain the original lane’s line references. These checks cover the revised code.

- **RD-03.** [The owner record](../../../../apps/shell-super-app/tests/integration/commerce-storefront-owner-record.test.ts)
  starts with a served detail. After Assortment permits it, Shell substitutes a 503 for just Catalog's
  `customer-product-detail`. D24 identifies Catalog in the operation record and returns `503 PRODUCT_DATA_UNAVAILABLE`
  without the Product id or Variants. Catalog stays up. The hidden-detail 404 and the separate list failure are in
  [diagnostics](../../../../apps/shell-super-app/tests/integration/commerce-storefront-diagnostics.test.ts).
- **RD-03 and RD-07.** [D24 wire tests](../../../../verticals/commerce-storefront-api/tests/unit/localized-resources.test.ts)
  hold streamed notes or links past the optional cutoff. A completed note survives an ordinary sibling failure.
  A refusal of a registered context removes all of its notes in either completion order. Unaffected contexts
  remain. D24 returns the visible Product with one warning for unreadable notes. A late destination alone leaves
  the text intact. The reference storefront does not display the API warning.
- **RD-04.** [The Shell price tests](../../../../apps/shell-super-app/tests/integration/commerce-storefront-price.test.ts)
  validate each substitute against the Pricing response schema and record one supplied outcome per anonymous
  and signed-in request. They check exact notice codes and provenance. Pricing's `NO_PRICE` and Catalog's refusal
  to prepare 1.5 whole units name different suppliers. A disabled signed-in relay returns
  `503 CUSTOMER_DATA_UNAVAILABLE`. A Pricing outage through Customer Context gives `503 AUTHORIZATION_UNAVAILABLE`.
- **RD-05.** [The component test](../../../../apps/shell-super-app/tests/integration/commerce-storefront-detail-components.test.ts)
  checks the same Variant, Unit and five units against three, then with Availability stopped. Only the Current
  shortage carries the hint and evaluation time. Both have one notice. The outage names only the visibility
  supplier. On the informational GET a substituted `CURRENT_EXACT_USE` answer also leaves the decision
  `INDETERMINATE` without a hint. The exact-use unit row above exercises the projector directly.
- **RD-07.** [The composed Content test](../../../../apps/shell-super-app/tests/integration/commerce-storefront-content.test.ts)
  reads public Variants, checks the Content, editorial Variant and revision ids for each scope and refuses a
  sibling pin. A once-visible Variant after denial, a foreign Variant and fresh unknown ids have the same
  404 body and stable headers with no Content call, both online and offline. When Content is stopped, the
  allowed read attempts one Content call and gives `503 CONTENT_UNAVAILABLE`.

### Verification runs

The pre-fix wire run on tree `9fe68b589355f2ee2a77aa2dd55b4399f72f947b` (tests added to
`efa6e4a8ee`) failed 18 cases. Two streamed reads took the page down with 504, two context refusals left
a sibling in the page and 14 substituted publications escaped the required 503. All 18 passed on the revised tree.

From `app/` with the harness slot, `mise exec -- pnpm --filter <package> exec rstest --project <project> <files> --pool.maxWorkers 1`.
No test timeout override. Each Shell file ran in its own PostgreSQL and SpiceDB slot with the Storefront API
built at `20ac18c8db8b225af09f349cf2c2d9797a591043` and the other unchanged outputs from `99656a3056`.
The tested tree is committed as `5e3456831ead790f6ee7128d696718ff08049fa9`. Only the private test marker
changed between the build and this commit.
The original in-process Pricing and Guest persistence runs were not repeated.

| Input tree                                 | Project and files                                                                                                                                                                                                                                            | Passed |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -----: |
| `14e571d456aa067367d303afd3062ef086decfed` | `@app/commerce-storefront-api` unit files `localized-resources`, `content-scope`, `content-and-change-routes`, `content-owner-compatibility`, `product-price`, `product-availability`, `owner-outcome-mapping`, `contract-baseline` and `storefront-openapi` |    228 |
| `14e571d456aa067367d303afd3062ef086decfed` | Shell integration files `commerce-storefront-*.test.ts` in `./apps/shell-super-app` with suffixes `content` (2), `owner-record` (1), `detail-components` (1), `availability` (1), `public-media` (1), `diagnostics` (1), `api-context` (1), `price` (9)      |     17 |

All listed reruns passed with zero skipped. On the first nine-file run a private test detail matched part of the
public 403 title. A unique private marker fixed that assertion.

## Original lane runs

The original summaries contain no immutable checkout id. Counts and limits below are the original report.

One PostgreSQL and SpiceDB slot per run, from the lane's worktree.

| Suite                                                      | Result                |
| ---------------------------------------------------------- | --------------------- |
| `commerce-storefront-api` unit suite, 4 workers            | 1032 passed, 0 failed |
| `commerce-storefront-content`                              | 2 passed, 0 failed    |
| `commerce-storefront-detail-components`                    | 1 passed, 0 failed    |
| `commerce-storefront-diagnostics`                          | 1 passed, 0 failed    |
| `commerce-storefront-api-context`                          | 1 passed, 0 failed    |
| `commerce-storefront-public-media`                         | 1 passed, 0 failed    |
| `commerce-storefront-price`                                | 9 passed, 0 failed    |
| Pricing `whole-candidate-tier-groups-public-read-postgres` | 2 passed, 0 failed    |
| Customer Context `guest-session-postgres`                  | 1 passed, 0 failed    |

After a review the notes withheld by visibility, by a conflict and by `422` were added to the unit case at `:1090`, and the
unit suite ran again. At a load of about 40 to 170 every run with the repository's test time limit failed 1 to 3 other
tests on that limit, not always the same ones; with the limit raised to 30 seconds on the command line 1032 passed and 0
failed. The changed file passed alone with the normal limit, 49 of 49. Without the hidden Product in the note's title that case fails. The composed
suites were not repeated: only a comment changed in product code since `be0dfc465e`.

What went wrong on the way:

- The first full unit run failed one untouched test on its time limit, on a machine with a load of about 77 to 105. The
  run with 4 workers passed.
- The Pricing suite failed twice before its first assertion. It needs Catalog's output built from the tested commit; it
  passed after Catalog and Pricing were built at `be0dfc465e`.
- The first run of the whole `commerce-storefront-price` file was stopped by the 1500 second limit without a result. The
  run listed above is a later one, on a less loaded machine.
- The machine has no `psql`, which the composed fixtures start. A local wrapper ran it inside the slot's own database
  container. The wrapper is not in the repository.

### Not run

- The browser suites of the reference storefront (E0, E1), and the Content suite over object storage.
- A CI run of these commits: they were not pushed.
