# Run environment of the evidence files in this folder (defect lane w42)

The evidence files `I1`–`I5` were regenerated on code commit `f340d3b6c1` (clean tree; the evidence commit that follows touches
only this folder). Their header line "PostgreSQL 18 in a private container" is the harness's fixed text and is **not true for this
run**: Docker did not answer, so throwaway native services ran instead:

- PostgreSQL 17 (Homebrew), private data directory, port 5742, database `ontos_ci`, migrated with `pnpm db:migrate`.
- SpiceDB v1.57.0 (the pinned version), memory datastore, the repository bootstrap file and local TLS pair, ports 50062/8462,
  restarted before every composed suite.
- `docker exec ... pg_dump|pg_restore` served by a shim that runs the Homebrew 17 tools against that port.
- `CI=true`, one test file at a time, `nice -n 19`, after one `pnpm build` at `f830701e56` (the composed world runs the packaged
  output of each vertical; the later commits touch only tests and the acceptance plan).

Command (from `app/`): `mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts`

Result: 0 FAIL in every scenario. I1 7 BLOCKED_UPSTREAM; I2 6; I3 5; I4 5; I5 1 BLOCKED_UPSTREAM + 1 SUBSTITUTED + 1 PASS. Every step
still holds a "Composed run, browser to owners" part that needs a browser and the reference Storefront's BFF, which the world does
not host, so no step is PASS by this lane's journeys.

What the composed journeys (`commerce-storefront-cart-journey.test.ts`) really ran:

- Guest: `GET carts/current` is `NO_OPEN_CART`; the first add issues a Guest session, the Guest's Commerce Quantity evidence,
  Assortment's PURCHASE decision (ELIGIBLE), Availability's stock decision, and stops at Pricing (`purchase-purpose-pricing`
  answers NOT_PRICED / PRICING_INDETERMINATE; the edge answers 422 `ACTION_INVALID_INPUT`). TAX and the Cart write are never reached.
- Retail: sign-in, the current Cart read with the customer's own assertion (200, `NO_OPEN_CART`), the first add runs the same
  owners and stops at Pricing after Customer Context refuses Pricing `customer-price-group-resolution` (403).
- Buyer: not run (no B2B Storefront, Market association or Buyer in the world).
