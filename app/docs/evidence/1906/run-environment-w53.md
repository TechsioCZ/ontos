# Run environment and result of the Retail and Buyer lane (w53)

Evidence files `I1`–`I5` were regenerated at `15b4eef194` (clean tree; the commits of this lane touch only
`apps/shell-super-app/tests/**`, no production code). Packaged outputs: one `pnpm build` at `079d16add8`, `commerce-storefront-api`
rebuilt at a later clean commit; production sources are identical to `079d16add8`.

Throwaway native services (Docker did not answer): PostgreSQL 17.11 (Homebrew), port 5953, database `ontos_ci`, migrated with
`pnpm db:migrate`; SpiceDB v1.57.0 memory datastore, ports 50953/8953 (one SpiceDB for the whole harness run); `docker exec ...`
served by a shim; `CI=true`, `ONTOS_CI_WORKER_SLOT=5` (fixture ports 30000+, another lane held 20000+), `nice -n 10`, one worker,
`ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse`. The machine was loaded by other lanes (load average 10–18): the browser journeys that
end `TimeoutError ... 20000ms` (`i2.retail-lifecycle`, `i2.revoked`, and Guest ones) passed on other runs of the same commit
(`i2.signin-add-read`, `i2.revoked` PASSED standalone) and failed here on the 20 s waits; they are not evidence of a defect.

## Production defects

None fixed. Proven and not fixed (owners, not minimal):

- **Buyer stops at Assortment `INDETERMINATE`.** Assortment names a Counterparty holder `party.registry.counterparty`; its
  Customer Group membership adapter (`ownerProfile`) knows only the retail profile and `counterparty-purchasing-profile`
  references, so the `purchase-customer-group-membership-set` read is never asked (absent from the owner trail, present for
  Retail). Customer Context would also refuse it: it compares the request profile with the holder's purchasing-profile id, not
  the Counterparty id. Owner: Assortment and Customer Context (E29 Q2, #1906).
- **Retail browser lifecycle**: after a change the owner accepted (PATCH answers the next revision) the page shows the earlier
  quantity after a reload and its removal is 412; a change gives the line a new identity. Not diagnosed whether BFF or D24 read.

## Journeys

| Journey                                                                       | Real, run                                                                                                                                                                                                                                             | Stops at                                                                                                                                                           |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Retail (composed, `commerce-storefront-cart-journey.test.ts`)                 | empty read, add after four 200 admissions (assortment, availability, pricing, tax), Cart Action, read back, same-key retry (stored reply), conflict 422, change, remove 204                                                                           | passes end to end                                                                                                                                                  |
| Retail transfer and merge (`commerce-storefront-cart-retail-journey.test.ts`) | Guest add; transfer with both authorities: `TRANSFERRED` into a missing Cart, `CHOICE_REQUIRED` (nothing changed), `KEPT_TARGET`, `USE_GUEST`; two adds of one Variant are one line                                                                   | a changed price after the transfer: no Pricing change fixture (needs the superseded source assertion and Current schedule)                                         |
| Buyer (composed, `commerce-storefront-cart-buyer-journey.test.ts`)            | B2B application and Market, Counterparty, two Buyers with `grant_access` grants, TAX buyer VAT declaration (RECORDED), both empty reads, four admissions 200, revoke of one Buyer's `counterparty.cart.read` refuses that Buyer 403 and not the other | Assortment `INDETERMINATE` for the Buyer's candidate: no line, so read back, change, remove, same-company separation of a held Cart and Checkout entry are not run |
| Retail (browser)                                                              | sign-in, add (PASSED), revocation at the owner                                                                                                                                                                                                        | lifecycle: see above                                                                                                                                               |
| Buyer (browser)                                                               | not driven: no B2B deployment is hosted                                                                                                                                                                                                               |                                                                                                                                                                    |

Customer capabilities: the stored `retail.cart.read`/`prepare` grants are real (the owner's binding routine); the portal
capabilities of the Cart operations, the four admissions and the purchase-context issue are SUBSTITUTED (test role access): no
owner publishes a customer portal role for them (#1932, #2113). Not proven: price confirmation after a Pricing change; the Buyer
beyond the stop; the Buyer in a browser; the declared non-payer Buyer.
