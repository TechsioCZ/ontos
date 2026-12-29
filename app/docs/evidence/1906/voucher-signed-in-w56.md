# A signed-in customer's Voucher choice (design (a)), result of the w56 lane

Commits, in order: `df21a36d69` (Promotion), `3932ae437c` (Pricing), `77d6a4fb7a` (edge, switch, reference Storefront comment),
`47f78e03c1` (runbook), `40eb1f694f` (access catalog artifact). Environment: throwaway native PostgreSQL 17.11 (Homebrew, port
5956, database `ontos`, migrated with `pnpm db:migrate`), native SpiceDB (the shared v1.57 binary, memory datastore, own ports),
`CI=true`, one worker for integration.

## What was built

| Lane       | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Promotion  | Read `admit-purchase-candidate` (customer's own first hop, no `accessActor`, no calls); Read `confirm-voucher-choices` (storefront workload, one declared call to Customer Context); two short-lived FORCE-RLS tables; verify Read refuses a choice or handle for a customer relayed over the display pair and a non-Guest choice without a current confirmation of exactly those choices of that holder; `resolve-voucher-code` needs the admission of a signed-in holder. No input was added to the verify Read. |
| Pricing    | `admitVoucherChoices` for the Storefront workload; the verification asks Pricing's own admission when a signed-in candidate holds a choice. The request to Promotion is unchanged; the display pair still refuses a choice before any owner call.                                                                                                                                                                                                                                                                  |
| Edge       | Promotion admit (customer credential) then confirm (workload) before Pricing, for a signed-in candidate that holds a choice; typed code route enters the read candidate first; default-off switch `ONTOS_STOREFRONT_SIGNED_IN_VOUCHERS`.                                                                                                                                                                                                                                                                           |
| Storefront | The reference Storefront already offers the code entry to a signed-in customer and says one thing for every refusal; no behaviour change, one stale comment corrected.                                                                                                                                                                                                                                                                                                                                             |

## Defect found by a failing test first

A signed-in direct `SET_CART_VOUCHER`, `SET_PRODUCT_VOUCHER` or `SET_SHIPPING_VOUCHER` that carries a Voucher identity was **not**
refused by the edge (only `ENTER_VOUCHER_CODE` was): the existing test "sets a Voucher choice through the same composition" is a
signed-in request and answered 200 against scripted owners. What stopped such a choice in a deployment was whatever owner refused to
price it. With the three new edge tests run against the edge source of `079d16add8` the six switch tests fail (200 instead of 403, no
Promotion calls); at `77d6a4fb7a` they pass.

## The four outcome classes (#2000)

The classes were already typed in Pricing's contract (`APPLIED`, `LOST_ON_PRIORITY`, `NO_APPLICABLE_OFFER`,
`PROMOTION_BASIS_MISSING`) and are unchanged. Their proof, by what stood in for an owner:

| Class               | Proof                                                                                                                                                    | Verdict                                                               |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| basis missing       | Pricing unit tests `classes the owner BASIS_MISSING answer…`; Promotion `pricing-handoff.test.ts` (real owner, no basis source, answers `BASIS_MISSING`) | PASS (real Promotion owner, production wiring has no basis publisher) |
| applied             | Promotion `evaluation.test.ts` and Pricing `purchase-purpose-pricing.test.ts`, with the B2B basis facts **supplied by the test**                         | SUBSTITUTED: the source of the monetary basis is a test double        |
| lost on priority    | Promotion `selection.test.ts`, Pricing `states a valid Voucher that lost on priority…`, basis facts supplied by the test                                 | SUBSTITUTED: as above                                                 |
| no applicable offer | Pricing `promotionStatementOf` unit test; Promotion `pricing-handoff.test.ts`                                                                            | PASS at each owner; not composed                                      |

## Commands and results (all under `mise exec -- pnpm`, from `app/`)

| Command                                                                                | Result                               |
| -------------------------------------------------------------------------------------- | ------------------------------------ |
| `typecheck` in promotion, pricing, commerce-storefront-api                             | clean                                |
| promotion `rstest --project unit`                                                      | 121 passed                           |
| promotion `test:integration -- --pool.maxWorkers 1` (native PostgreSQL, request role)  | 28 passed, including the 6 new tests |
| promotion `db:verify`                                                                  | 13 typed tables verified             |
| pricing `rstest --project unit`                                                        | 1048 passed                          |
| commerce-storefront-api `rstest --project unit`                                        | 948 passed                           |
| commerce-storefront-api-contracts `rstest --project unit`                              | 269 passed                           |
| `module-entrypoints:check`, `authorization:inventory:check` (after regeneration)       | valid, artifact current              |
| `api:check`, `contract:check`, `lean-core:check`, `lint:suppressions`, `quality:check` | passed (knip 0, no new suppression)  |

## Not proven

- **The composed proof (Shell, real owners).** It cannot be built on this branch: the signed-in Retail add stops at the Cart's own
  Action in the composed world (503, `commerce-storefront-cart-journey.test.ts`), so a signed-in open Cart does not exist, and the
  typed code and every `SET_*_VOUCHER` need one. Owner: the signed-in Cart write (lane w53, #1906 Retail/Buyer). Until then these
  stay unproven end to end: the three open questions of the design note (that a storefront client relayed through Pricing reaches
  Promotion with a trusted Storefront; that one `gateway-context` entry serves the workload's and the customer's credential; that
  Promotion's declared call to Customer Context needs no `delegation-revalidate` entry). The runbook states the intended entries.
- The B2C GROSS basis and the B2B basis facts have no publisher: with production wiring a held Voucher answers
  `PROMOTION_BASIS_MISSING`. Owner: Product Owner with the Pricing, TAX and Promotion owners (#1957, #894, #1808).

## Admissions for the owner and security review (Q2, ADR-0041)

1. Promotion `commerce.promotion.api.admit-purchase-candidate` (customer capability, Commerce Portal session, trusted company and
   Storefront, no actor, no calls).
2. Promotion `commerce.promotion.api.confirm-voucher-choices` (storefront workload, one declared call to Customer Context).
3. Promotion `commerce.promotion.api.verify-promotion-proof`, narrowed (two new refusals, no new input), and
   `resolve-voucher-code`, which a signed-in holder passes only with the admission.
4. Pricing's own existing admission, now also asked by the verification when a signed-in candidate holds a choice.
   The display pair list is unchanged; `pricing-delegation-surface.test.ts` passes unchanged.
