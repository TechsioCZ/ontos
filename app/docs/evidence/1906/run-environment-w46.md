# Run environment of the evidence files in this folder (browser lane w46)

The evidence files `I1`–`I5` were regenerated on code commit `419b45c2b235645211647de5f282e935b1a80025` (clean tree; the
evidence commit that follows touches only this folder). Their header says the run's database and SpiceDB are named here:
Docker did not answer, so throwaway native services ran instead:

- PostgreSQL 17.11 (Homebrew), private data directory, port 5791, database `ontos_ci`, migrated with `pnpm db:migrate`.
- SpiceDB v1.57.0 (the pinned version), memory datastore, the repository bootstrap file and the local TLS pair, ports
  50091/8491, restarted before every harness run.
- `docker exec ... pg_dump|pg_restore` served by a shim that runs the Homebrew 17 tools against that port.
- `CI=true`, one test file at a time, one build: `pnpm build` at `99f14b60a8`, which stopped at the reference Storefront's
  typecheck on a duplicate key left by two merges (`cart-bff-paths.ts`, TS1117); the one-line fix `df5ee24573` followed, and
  the rest of the build (storefront-reference build with `test:served` 7/7, `mf:types`, `performance:readiness`) ran after it.
  Commits after that touch only `apps/shell-super-app/tests/**`, which no build packages. The browser suite ran with
  `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse` over that build output.

Command (from `app/`, with `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse`):
`mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts`

Result: 0 FAIL in every scenario. I1 6 BLOCKED_UPSTREAM + 1 SUBSTITUTED; I2 6 BLOCKED_UPSTREAM; I3 5; I4 5;
I5 1 BLOCKED_UPSTREAM + 1 SUBSTITUTED + 1 PASS. No step is PASS by a journey: each step also holds parts that only
substitutes or an owner that has not delivered can answer.

## What is new: the browser part is a real composed part

Each "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24)" part of the plan is now answered by
`apps/shell-super-app/tests/integration/commerce-storefront-cart-browser.test.ts`:

- The reference Storefront Application is served by its own `modern serve` (the build of `apps/storefront-reference`), as
  one deployment with the credentials of the world's storefront client, a profile for the plain-http host `localhost` (a
  profile admits `http` only there) and `/cart` reserved. Its real BFF asks the real D24 of the composed world through a
  recording pass-through of the harness that changes nothing (it can lose one reply when a journey arms it).
- Storefront Registry's host, language and address Actions publish the Product's address through a staff credential.
- Chromium (Playwright, `playwright-cart-browser.config.mts`, one spec run per journey) opens the pages. The specs only
  write down what a visitor saw; the Effect side places the faults (an owner out when Add is pressed, a lost reply, a
  revoked grant) and judges the facts against what D24 and the owners answered.
- Real: Shell, D24, Customer Context, Market Catalog, Catalog, Assortment, Availability, Inventory, Pricing, Payment Term
  Catalog, TAX, Commerce Cart, Storefront Registry, PostgreSQL, SpiceDB, the reference Storefront's server and BFF, Chromium.
- Substituted (named on every browser part): the owner seeds written by SQL (display price, stock, Quantity rule, TAX state),
  the plain-http `localhost` origin, and the customer's session, which the browser holds as the BFF's cookie after the
  realm's own sign-in (the reference Storefront has no sign-in page).

## What the journeys showed (the record is `app/.cache/cart-browser/journeys.json`, never evidence itself)

| Journey                                                                 | Result           | What the visitor saw / who blocks                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| I1 browse (Guest)                                                       | PASSED           | the Product page names the Product; the Cart screen says "Košík je prázdný. Přidejte produkt."; D24 answered 200 NO_OPEN_CART                                                                                                                                                                                |
| I1 first add (Guest)                                                    | BLOCKED_UPSTREAM | the page says "Produkt se nepodařilo přidat. Košík zůstal, jak byl."; the browser got 422, D24 answered 422 ACTION_INVALID_INPUT because Pricing answers PRICING_INDETERMINATE; no Cart                                                                                                                      |
| I1 refused add (denied Variant)                                         | BLOCKED_UPSTREAM | Assortment answers INELIGIBLE, but D24 goes on to Availability and answers 503 ACTION_SERVICE_UNAVAILABLE; the page says the Cart cannot be changed now, not that the Variant was refused                                                                                                                    |
| I1 change/reload/remove, second session, lost cookie, I4 stale revision | BLOCKED_UPSTREAM | no Cart exists to work on (the first add is refused at Pricing); written and run when a Cart exists, not exercised                                                                                                                                                                                           |
| I2 Retail sign-in and add                                               | BLOCKED_UPSTREAM | the session works (the Cart screen reads the customer's own empty Cart, 200); the add is refused at Pricing with the same 422                                                                                                                                                                                |
| I2 revoked right                                                        | BLOCKED_UPSTREAM | no stored `retail.cart.read` grant exists to revoke (#1932, #2113)                                                                                                                                                                                                                                           |
| I2 Buyer                                                                | BLOCKED_UPSTREAM | no B2B Storefront application, B2B Market association or Buyer in the world (w45); the journey runs when `BrowserWorld.buyer` is supplied                                                                                                                                                                    |
| I4 lost reply                                                           | BLOCKED_UPSTREAM | the page says it cannot confirm and offers "Zopakovat přidání"; D24 saw two POSTs with the same Idempotency-Key and body; the repeat is refused at Pricing, so "applies once" cannot be shown                                                                                                                |
| I4 owner outage                                                         | BLOCKED_UPSTREAM | with Assortment, Availability, Pricing out in turn the add says "Košík teď nelze změnit. Nic se nepřidalo." (503); with the Cart owner out a signed-in customer's Cart screen says "Košík teď nelze načíst ani změnit.", never an empty Cart; recovery shows the Cart again; TAX and Catalog are not reached |
