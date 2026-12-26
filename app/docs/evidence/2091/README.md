# Checkout verification for #2091 and #2177

**A complete purchase is BLOCKED.** The Cart can recheck, confirm and freeze one purchase in PostgreSQL
when given verified owner statements. No deployed owner set supplies every statement. The public Checkout
routes therefore report their dependencies, and a purchase missing proof stays open. No payment, stock
reservation or order number follows from a Cart submission alone.

## Scope of the run

The initial runs used `main` at `74e1201b172dcc0e02aa07edd94141a929cf8869` plus the
[Cart prerequisite #2442](https://github.com/TechsioCZ/ontos/pull/2442) at
`77b32f0592c1980f398800eb6fe823ab47a606d1`. The Checkout implementation was rebased onto this revision at
`7c61ea3f2ee79ca9e3f9ba0c030ccf74e7bb1443`. Run locally on Linux with Node 26.13.1 and PostgreSQL 18.6, using the repository migrations,
the restricted runtime role and disposable databases. No production service or vendor connection was used.

Cart subsequently merged into `main` at `0d1ff9d5d82130955e9b951e2b8db958e7d83633`. The merged tree
matched the final Cart branch at `d0e8b162a7`. Rebasing Checkout onto this merge preserved the tree
tested in [run 51983732252](https://github.com/TechsioCZ/ontos/actions/runs/51983732252) at `3ecc602c`.
That run did not pass the full gate. The B2B browser shard passed, then Owner Integration 8 reached the
30-minute job limit while running the last of three additional shards. Those three shards now run on
jobs 9 and 13. All 42 Shell shards remain scheduled exactly once with the same timeout.

A PASS applies only to the behavior and boundary in its row. In the Cart acceptance tests
[the harness](../../../verticals/commerce-cart/tests/support/checkout-acceptance.ts) scripts the upstream
statements and seals them with Cart's receipt implementation. It invokes the Checkout service and the actual
Cart transaction. The Storefront API unit tests run separately with scripted owner responses.

The [installed Guest journey](../../../apps/shell-super-app/tests/integration/checkout-guest.test.ts) passed on
26 December 2026 with the production build at `87153cb300ef723b647c5e2b9b57eecc69816a8d` and the test in
`2c510932071abbf48219fd29fbc6e50a2d74e651`. It uses local Shell, D24, Cart and the installed owner processes,
PostgreSQL and SpiceDB 1.57 with the repository's seeded shop and product. The visitor had no session
or Cart at first. Adding an item issued the Guest session. PUT retained the contact and one-time invoice
and destination addresses. Invoice, destination, delivery and payment each returned UNAVAILABLE. POST
and a retry with the same key returned the same review. Reopening kept the choices and revision, with
zero rows in the submission table. This proves the stop before submission. It cannot prove a positive
owner decision. Attribution, issuance of one-time address evidence and a live card payment remain blocked.

The [Chromium journeys](../../../apps/storefront-reference/tests/browser/checkout-flow.spec.ts) passed 11
cases at `faaf1159b630fb3594bfcf68f2d2ef003d2459d7` using the actual storefront page, BFF and relay with a scripted Storefront API. These include the
1,309 CZK Guest example, one submission on double click, recovery after a lost reply, an ended signed-in
session (including a session cleared elsewhere), NET labels, equal-total price changes, a change during
submission and a stale tab. The no-JavaScript project skipped these cases. There was no live B2B channel,
payment redirect or downstream order. The Czech and English checkout copy is proposed for review.

## Recovering a recorded action without a reply (#2153 and #2170)

Both new Chromium cases failed on `5cac30daea` with the regression tests added. They passed on
`faaf1159b6`. A `409 ACTION_ALREADY_COMMITTED` can follow a refusal. After one POST the page showed
an unknown outcome. Refresh and the status button each issued only a GET for the original Cart,
review ID and revision. The order number appeared only after the scripted API returned acceptance.
A recorded change to the review triggered a fresh read without a second PUT.

The [API tests](../../../verticals/commerce-storefront-api/tests/unit/checkout.test.ts) verified
`retryCommand: false`, an independent authorized recovery request and refusal to release an order
for another review. The [PostgreSQL cases](../../../verticals/commerce-cart/tests/integration/checkout-acceptance-changes-postgres.test.ts)
checked that a missing submission and a stale revision returned UNKNOWN, that only the matching review
recovered the frozen submission and that recovery left the stored rows unchanged. These runs used
scripted owner answers. They did not expire a live Core reply or demonstrate E34 acceptance.

## Customer cases

| Case                     | Local evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Complete purchase                                                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| #2173 Guest              | PASS in [Cart](../../../verticals/commerce-cart/tests/integration/checkout-acceptance-guest-postgres.test.ts). Goods 1,210 CZK plus 99 CZK home delivery give 1,309 CZK. A double click closes once. A different Guest cannot recover it. The no-owner control blocks at invoice, destination, delivery and payment.                                                                                                                                                                     | BLOCKED at #341, #342 and #343 before card payment or Order.                                                                                |
| #2174 Retail             | PASS in [Cart](../../../verticals/commerce-cart/tests/integration/checkout-acceptance-retail-firm-postgres.test.ts). The selected profile is isolated. Losing preparation or submission rights prevents the corresponding operation.                                                                                                                                                                                                                                                     | BLOCKED on live market eligibility, address, Delivery, TAX and Payment verification.                                                        |
| #2175 Counterparty       | PASS in [Cart](../../../verticals/commerce-cart/tests/integration/checkout-acceptance-retail-firm-postgres.test.ts). Two buyers remain separate. GROSS 1,210 + 121 and NET 1,000 + 100 + 231 both give 1,331 CZK. Missing whole-purchase VAT prevents submission.                                                                                                                                                                                                                        | BLOCKED on the same live owners. [ERP-sourced VAT](symmy.md) additionally depends on #1125 and #1128.                                       |
| #2176 Changes and replay | PASS for [price changes and stale tabs](../../../verticals/commerce-cart/tests/integration/checkout-acceptance-changes-postgres.test.ts), [a cent in either direction and equal totals](../../../verticals/commerce-cart/tests/unit/checkout-review.test.ts), [concurrent submission](../../../verticals/commerce-cart/tests/integration/cart-checkout-store-postgres.test.ts) and [authority on replay](../../../verticals/commerce-cart/tests/unit/checkout-replay-authority.test.ts). | NOT_RUN for a live Quotation, final TAX change, payment redirect, interruption during capture or reservation and a subsequent new purchase. |

## Owner boundaries

| Area                          | Result and limit                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #2106–#2110 Cart and Checkout | PASS for the existing Cart owner, exact source revision and separate review and submission. A review is replaceable. A submission freezes the confirmed terms, closes the Cart and fixes one server time T in the same transaction. The existing approval candidate stays separate. #2149 and #2150 remain deferred.                                                                                                                                                          |
| #2111–#2115 and #2391         | PASS for [Guest continuity and scoped authority](../../../verticals/commerce-customer-context/tests/unit/purchase-checkout-authority.test.ts) and the [Retail grant migration](../../../verticals/commerce-customer-context/tests/integration/retail-purchase-submit-permission-catalog-v3-postgres.test.ts). Existing grants are preserved. Previously enrolled customers need an explicit submit grant. The full #1930/#1931 context journey needs live Market eligibility. |
| #2125–#2128                   | PASS for [choice validation](../../../verticals/commerce-cart/tests/unit/checkout-choices.test.ts) and [Payment term origin](../../../verticals/payment/tests/integration/applicability-enablement-postgres.test.ts) in isolation. BLOCKED on #342/#343 one-time address proof, #1988–#1990 exact Delivery basis and #1147/#1476 purchase evidence. No method is selected on behalf of the customer.                                                                          |
| #2129–#2134 and #2392–#2397   | PASS for [terms arithmetic](../../../verticals/commerce-cart/tests/unit/checkout-terms.test.ts), [TAX binding and evidence origins](../../../verticals/tax/tests/unit/purchase-purpose-tax.test.ts) and [Order identity](../../../verticals/commerce-order/tests/unit/accepted-commercial.test.ts). BLOCKED on a Delivery-verified shipping source for #1966/#2132, including zero charges, and Promotion eligibility for #1965/#2295. See [buyer VAT](symmy.md).             |
| #2147 and #2148               | PASS for the [Availability database cases](../../../verticals/availability/tests/integration/availability-cart-evidence-postgres.test.ts) and [Cart verifier](../../../verticals/commerce-cart/tests/unit/cart-owner-evidence-checkout.test.ts). Only current purchase eligibility and submission availability covering every occurrence can freeze. No stock is reserved here.                                                                                               |
| #2151–#2155                   | PASS for [atomic storage](../../../verticals/commerce-cart/tests/integration/cart-checkout-store-postgres.test.ts) and [the governed handoff read](../../../verticals/commerce-cart/tests/integration/cart-handoff-direct-submission-postgres.test.ts). A caller with the original holder and scope can retrieve the frozen result. BLOCKED for E34 service consumption until #1935/#2120/#2196 supply the authorized context and recipient.                                  |
| #2168–#2172                   | PASS for [the public API wire tests](../../../verticals/commerce-storefront-api/tests/unit/checkout.test.ts), including expired Guest access, named recovery and replay with another Cart open. Each intent uses one public request. A simulated accepted response proves only the mapping. BLOCKED on #2195 and #2196 for payment and operation references bound to this submission. No customer redirect or acceptance is inferred from a payment return.                   |
| E31 Order                     | PASS for [Order storage and recovery](../../../verticals/commerce-order/tests/integration/direct-order-postgres.test.ts) with a prepared bundle. BLOCKED for #2081/#2084/#2085 with this Checkout as the live source.                                                                                                                                                                                                                                                         |
| E34 acceptance                | BLOCKED on #2196/#2202/#2208/#2210. No production acceptance, protected reservation, price commitment, final TAX at T, capture or downstream recovery was demonstrated.                                                                                                                                                                                                                                                                                                       |

## Reproduction

From `app/`, use the repository toolchain and a freshly migrated test database. Set `ONTOS_TEST_DB_CONTAINER`
to its local PostgreSQL container for the tests that clone schemas. Keep Cart sweep tests isolated from Payment's
pending outbox events. The Shell integration requires a clean build, the CI authentication and gateway
fixture settings, PostgreSQL client and the isolated SpiceDB service with its TLS certificate.

```sh
mise exec -- pnpm --filter @app/shell-super-app test:integration checkout-guest.test.ts --pool.maxWorkers 1
mise exec -- pnpm --filter @app/storefront-reference test:browser checkout-flow.spec.ts
mise exec -- pnpm --filter @app/commerce-cart test:unit
mise exec -- pnpm --filter @app/commerce-cart test:integration --pool.maxWorkers 1
mise exec -- pnpm --filter @app/commerce-storefront-api test:unit --pool.maxWorkers 3
mise exec -- pnpm --filter @app/commerce-storefront-api-contracts test:unit
mise exec -- pnpm --filter @app/availability test:integration availability-cart-evidence-postgres.test.ts
mise exec -- pnpm --filter @app/commerce-order test:integration
mise exec -- pnpm --filter @app/tax test:integration buyer-vat-status-declaration-postgres.test.ts
mise exec -- pnpm --filter @app/payment test:integration applicability-enablement-postgres.test.ts lifecycle-postgres.test.ts
```
