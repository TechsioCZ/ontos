# Run environment of the evidence files in this folder (world lane w38)

The evidence files `I1`–`I5` were regenerated on code commit `960ca964701378f841325b9901c718a8060a0f4c` (clean tree; the
evidence commit that follows touches only this folder). Their header line "PostgreSQL 18 in a private container" is the
harness's fixed text and is **not true for this run**: Docker did not answer, so throwaway native services ran instead:

- PostgreSQL 17.11 (Homebrew), private data directory, port 5766, database `ontos_ci`, recreated and migrated with
  `pnpm db:migrate` before the run.
- SpiceDB v1.57.0 (the pinned version), memory datastore, the repository bootstrap file and local TLS pair, ports 50061/8453,
  restarted before every composed suite.
- `docker exec ... pg_dump|pg_restore` served by a shim that runs the Homebrew 17 tools against that port.
- `CI=true`, one test file at a time, `nice -n 19`, after one `pnpm build` at `25a344a2de` (the Cart suites and the
  composed world run the packaged `.output` of each vertical).

Command (from `app/`): `mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts`

Result: 0 FAIL in every scenario. I1 7 BLOCKED_UPSTREAM; I2 6; I3 5; I4 5; I5 1 BLOCKED_UPSTREAM + 1 SUBSTITUTED + 1 PASS.
Every step is still BLOCKED_UPSTREAM because each holds a "Composed run, browser to owners" part that needs a browser and
the reference Storefront's BFF, which the world does not host. No step is PASS by this lane's journeys.

What the composed journeys (`apps/shell-super-app/tests/integration/commerce-storefront-cart-journey.test.ts`) really ran:

- Guest: `GET carts/current` is answered `NO_OPEN_CART` by the real Cart and asks only the Storefront Registry; the first add
  issues a Guest session at Customer Context (real), the Guest's Commerce Quantity evidence (real, after the fix of this
  lane), then Assortment's `issue-purchase-eligibility` answers `INDETERMINATE` and the edge answers 503
  `ACTION_SERVICE_UNAVAILABLE`; Availability, Pricing's price, the Cart write and TAX are never reached; no Cart exists after.
- Retail: sign-in, Market, purchasing context, the purchase context for the candidate and `verify-purchase-candidate` at the
  Cart are real and answer; the Cart's `current-cart` then answers 401 (`CurrentCartAuthenticationProblem`), the edge 503
  `CUSTOMER_DATA_UNAVAILABLE`.
- Buyer: not run (no B2B Storefront, Market association or Buyer in the world).
