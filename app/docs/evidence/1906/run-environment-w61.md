# Run environment and result of the Guest recalculation and concurrency lane (w61)

Evidence `I1`, `I2`, `I4` and `I5` were regenerated on code commit `ea52f9db39` and `I3` on `c906d9843c` (clean tree; the
evidence commit that follows touches only this folder). `c906d9843c` moves the price-revision helper of the composed journeys
into Pricing's own test fixture, which no journey of I1, I2, I4 or I5 uses. One scenario per invocation:
`mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario <KEY>` with
`CI=true`, `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse`, SpiceDB restarted before every invocation.

Packaged output: `pnpm build` at clean HEAD `ee6507c004`; the reference Storefront (`apps/storefront-reference`) was rebuilt
alone at `9573e98f2f` and at `35076bf956` (its two production fixes); no other package changed after the first build, the
later commits touch only `apps/shell-super-app/tests/**`.

Throwaway native services (Docker did not answer): PostgreSQL 17.11 (Homebrew), port 5961, database `ontos_ci`, `pnpm
db:migrate`; SpiceDB v1.57.0 memory datastore, ports 50961/8961; the `docker exec ... pg_dump|pg_restore` shim.

Result (steps): I1 0 FAIL, 2 BLOCKED_UPSTREAM, 6 SUBSTITUTED; I2 1 FAIL, 5 BLOCKED_UPSTREAM; I3 0 FAIL, 4 BLOCKED_UPSTREAM,
1 SUBSTITUTED; I4 0 FAIL, 1 BLOCKED_UPSTREAM, 4 SUBSTITUTED; I5 0 FAIL, 1 BLOCKED_UPSTREAM, 1 SUBSTITUTED, 1 PASS. No browser
step is PASS: every one rests on SQL-written owner seeds and the plain-http `localhost` origin, so it stays SUBSTITUTED, and the
plan names each further substitute of a journey (an aged stored clock, a price revision written by Pricing's own persistence
under a job scope, the Catalog rule revisions of a Unit, the Guest session ended by Customer Context's own routine called
by SQL).

The one FAIL, `I2 / i2.signin-add-read`, is the signed-in customer's add answered 403 by D24 (the page says "Tento košík
pro vás není dostupný"); it is not touched by this lane's changes (D24 and Customer Context grants, lane w53 and #2113).

## Defects found and fixed

- `#2002` (foundation, `4427ca0b65`): the token route minted a new token on every ask and overwrote the one shared
  cookie, so an older tab's first change was answered 403 and the repeat met a stale revision. A token still valid for the
  host and session is handed out again (still bound to both, still compared with the cookie), and the Cart port repeats a
  change refused at the boundary once with the same key. `i4.stale-revision` now needs one attempt.
- `#1975` (reference, `460ab7f460`): the port's wire dropped `amounts.tax` and `displayMode`. The page now states the verified
  Tax and the display mode (`i1.guest-recap` PASSED against the real owners: Tax 21,00 Kč, "Cena s DPH"); a TAX rejection is
  "not established", never an outage.
- `#2000` (reference, `9573e98f2f`): D24 states PRICE_RECONFIRMATION for the whole Cart (no line named), so no line carried
  the price change and the page offered no "Přijmout cenu". It is now shown on each priced line.
- `#1950` (reference, `35076bf956`): a Czech decimal comma typed as a quantity answered "enter a quantity greater than zero".

## Gaps (owner, issue)

- A price change cannot be confirmed (`i3.guest-price-change`): the Cart owner answers `409 cart_price_terms_changed` to every
  confirmation, up or down. The confirmation re-evaluates the terms for its own candidate, whose digest holds the change
  `CONFIRM_PRICE` and the operation `PREPARE`, and Pricing binds a terms reference to the candidate digest, so the reference the
  read issued for the READ candidate never equals the one the confirmation computes (Commerce Cart and Pricing, #898, #1972).
  A returning visitor's page keeps no earlier price, so it says "Cena se změnila na …" without the price before.
- A fractional quantity (1,3 of a Unit with a Catalog step of 0,5) is refused `422 action invalid input` by D24 before any
  owner is asked to prepare it (#1949, #1950); the Gherkin "Anonymní návrat" (1,5 restored) is not driven.
- A typed Voucher Code is refused by D24 `403 STOREFRONT_NOT_PERMITTED` for a Guest; the page says the Cart cannot be changed
  now (#1957, #894, #1808). No Voucher is applied, so the GROSS basis path is not reached.
- The Market choice (`SELECTION_REQUIRED`) is not driven: the world's deployment has one Market (I1 step 7).
- A Cart past 30 days is no open Cart at the next read (the owner row is settled by the next write or the sweep); no owner
  answers `CART_EXPIRED` on the storefront read, so the page says only that the Cart is empty.
- NET, NO_TAX_ADDED and "Tax not established" are proven by unit tests of the port and the screen, not in the browser (the world
  holds one payer company's READY Cart).
