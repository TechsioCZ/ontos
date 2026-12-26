# Visibility, restore, idempotency and call-count proofs of the Cart (lane w59)

Issues: #1979 (visibility), #1980 (diagnostics), #1977 (restore), #1973 (idempotency), #1974 (one public request per
intent), #1925 (concurrency), root #1906.

**Code state.** Branch `feat/e29-w59-visibility-proofs` from `feat/e29-cart` at `1130f243df`; the suites are in `ba9eeaf649`
(tests only: no production file changed). Every run below was made on `1130f243df` plus the content of that commit
(`ULTRAMODERN_SOURCE_REVISION=1130f243df`, a full `pnpm build` of the clean tree first, the Shell and the reference
Storefront built after the tree was clean).

**Environment.** Docker did not answer. Throwaway native services of this lane only: PostgreSQL 17.11 (Homebrew), private data
directory, port 5959, database `ontos_ci`, migrated with `pnpm db:migrate`; SpiceDB v1.57.0 memory datastore with the
repository bootstrap file and the local TLS pair, ports 50959/8959, restarted before every suite; `docker exec ... pg_dump |
pg_restore` served by a shim onto port 5959; `CI=true`, `nice -n 19`, one worker, `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse`
for the suite that serves the reference Storefront. One suite per invocation, from `app/apps/shell-super-app`:

`pnpm exec rstest --project integration tests/integration/cart-visibility-<suite>.test.ts`, `<suite>` = `guest`, `retail`,
`concurrency`, `bff-calls`. Result of the final runs: 4 of 4 pass (exit 0). Each writes what it observed to
`app/.cache/cart-visibility/<suite>.json` (not committed).

The world is the one of `commerce-storefront-cart-journey.test.ts`: the production Shell (in the suite's process), the real D24
edge, Commerce Cart, Customer Context, Catalog, Market Catalog, Assortment, Availability, Inventory, Pricing, Payment Term
Catalog, TAX and Storefront Registry as processes over one case database. **Substituted in every suite:** the owner seeds
(written by SQL: one purchasable Variant, its price, stock, Quantity rule, TAX state, Assortment policy and the Tenant's
Cart population authority), and the loopback origins. Named again where a proof also uses an aged clock or a written session.

## Verdict per bullet

| Bullet                                                                                 | Verdict                                            | Real / substituted                                                                                  |
| -------------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| #1979 read/prepare matrix, Guest                                                       | PASS                                               | real calls; the Guest session expiry is written by SQL                                              |
| #1979 read/prepare matrix, Retail Customer                                             | PASS                                               | real calls and Customer Context's own revoke routine                                                |
| #1979 read/prepare matrix, Counterparty Buyer                                          | BLOCKED                                            | no B2B Storefront application, Market association or Buyer in the world (see Gaps)                  |
| #1979 replay after revocation                                                          | PASS (Retail)                                      | real                                                                                                |
| #1979 another visitor's line or Cart = a nonexistent one                               | PASS (Guest)                                       | real                                                                                                |
| #1979 Cache-Control / ETag / Vary on read, error, replay                               | PASS                                               | real responses                                                                                      |
| #1979 acknowledgement-only answers                                                     | PASS (add)                                         | real                                                                                                |
| #1980 no protected value in logs, metrics, stored diagnostics (success/refusal/replay) | PASS (Guest)                                       | real process logs, Shell console, metric snapshot, stored Cart diagnostic records                   |
| #1980 one effect, two correlation ids = one accepted diagnostic record                 | PASS (stored records)                              | real; the records are read by SQL, not by the operator Read                                         |
| #1980 operator Read with the permission                                                | NOT PROVEN                                         | the operator Read of `commerce.cart.api.cart-diagnostics` is not reachable from the world's helpers |
| #1977 second device, lost continuity, another visitor, expired                         | PASS                                               | real; the Cart is aged by SQL, as the Cart's own harness does                                       |
| #1973 428 key, 428 If-Match, 412 stale, 422 conflict                                   | PASS                                               | real                                                                                                |
| #1973 retry of an **add** across later changes returns the stored reply                | PASS                                               | real                                                                                                |
| #1973 retry of a **change** or a **removal** after the Cart moved                      | **FAIL (defect)**                                  | real; D24 answers 412 where the spec wants the stored reply (see Defects)                           |
| #1973 seven-day window, recorded invocation without a body                             | PASS                                               | real; the completion time is written by SQL on `core.action_invocations`                            |
| #1974 one public D24 request per intent (BFF to D24)                                   | PASS                                               | real served reference Storefront, real BFF, real D24; no browser (the page's requests are written)  |
| #1974 D24 to owners = declared composition                                             | PASS for the owners; NOT PROVEN for the hop counts | real                                                                                                |
| #1925 two overlapping first adds, one OPEN Cart (Guest, Retail)                        | PASS                                               | real; the Guest session is written where Customer Context's Action records one                      |
| #1925 two Buyers of one company                                                        | BLOCKED                                            | no Buyer in the world                                                                               |

## Observed, by suite

### `cart-visibility-guest.test.ts` (one world, sections that fail separately)

- **PREPARE.** The first add answers `{cartId, guest, outcome, revision}` and nothing else: no line, price or profile. Its
  `Cache-Control` is `no-store`; `ETag` `"1"`; no `Set-Cookie`; `Vary` empty.
- **READ.** With the issued continuity: `OPEN_CART`, one line, quantity `2`, `ETag` `"1"`, `no-store`. Without it, and with a
  well-formed Guest reference nobody issued: `{"state":"NO_OPEN_CART"}` (200, `no-store`, no `ETag`).
- **Another visitor.** A second visitor's Cart holds its own line only. Changing A's line id from B, and changing a random
  line id from B, answer the same status and the same body once identifiers are masked (412 `ACTION_REVISION_CONFLICT`, `no-store`,
  no `ETag`): neither says that A's line exists.
- **Idempotency at D24.** No `Idempotency-Key`: 428 `ACTION_IDEMPOTENCY_KEY_REQUIRED`. No `If-Match`: 428
  `ACTION_REVISION_REQUIRED`. A stale `If-Match` with a new key: 412 `ACTION_REVISION_CONFLICT`. The same key with another body at
  the Cart as it is now: 422 `ACTION_IDEMPOTENCY_CONFLICT`, revision unchanged. Every refusal: `no-store`, no `ETag`, no `Set-Cookie`.
  A change replaces the line (a new line id), so a retry names the old one (see the defect).
- **Replay of an add.** After two later changes the same key and body answer the stored reply (`CREATED`, revision 1) and write no
  revision. Completed 7 days minus 120 s ago: 200 with the stored reply. 7 days plus 120 s: 409 `ACTION_ALREADY_COMMITTED`
  (`no-store`, no Cart id, no session in the body). A recorded invocation whose saved body was removed, inside the window:
  409 `ACTION_ALREADY_COMMITTED`. None of these wrote a revision.
- **Restore.** A second device that presents the continuity reads the same Cart, exact quantity `3`, revision 2. Without the
  continuity: nothing. The Cart aged to 30 days minus 60 s is still `OPEN_CART`; aged to 31 days the read is `NO_OPEN_CART` (the
  Cart's reason `CART_EXPIRED` is the Cart's own `restore` outcome and is not exposed by D24; it is proven in
  `cart-lifecycle-postgres.test.ts`, which this suite does not repeat).
- **A Guest session Customer Context no longer holds current** (its expiry written by SQL): the read gives `NO_OPEN_CART`, no
  content, not storable by a shared cache.
- **One effect, two correlation ids.** The same add under key K sent with correlation ids `visibility-corr-one` and
  `visibility-corr-two`: both 200 with the same Cart; the Cart's stored diagnostic records hold exactly one `ACCEPTED` record
  for the effect (the second request leaves only a read record).
- **Redaction.** 39 protected values (access token and signature, client secret and basic credential, module keys, database
  and SpiceDB settings, Guest session reference and id, line id, owner receipts, context and evidence references the owners
  answered) were looked for in the transcript of each of the 12 processes (stdout and stderr, unredacted), the Shell's console,
  the Shell's metric snapshot and every stored Cart diagnostic record: none found. The Cart reference of a Cart appears only
  in the Cart's own `commerce.cart.diagnostic` record. The logs of D24, the Cart and the Shell hold no `unitPrice`, `lineTotal`
  or `total` field and neither the Product id nor the Variant id. The scans are live: the edge's log holds its request
  records, every other process its response records.

### `cart-visibility-retail.test.ts`

Both rights are granted at the start. READ with the right: 200 `NO_OPEN_CART`, `no-store`. The storefront client alone (no
customer session) gets no Cart. The add with the right: 200, `ETag` `"1"`, `no-store`, one Cart, one revision. After Customer Context's
own routine revoked `retail.cart.read` (grant `REVOKED`): the read is 403 `PROFILE_ACCESS_DENIED` (`no-store`, no `ETag`) and the
replay of the stored add is 403 `ACTION_PERMISSION_DENIED` with no Cart content. After it revoked `retail.cart.prepare`: a new
add is 403 `ACTION_PERMISSION_DENIED` and the Cart, OPEN Cart and revision counts are the same as before.

### `cart-visibility-concurrency.test.ts`

Two truly overlapping adds under two keys in one Guest scope: answers 409 `ACTION_REVISION_CONFLICT` and 200; one Cart, one
OPEN Cart; the quantity held is the quantity of the add that answered 200. The same key twice in one Guest scope: 200 and 200,
one revision written, one OPEN Cart. Two visitors arriving at once: two Carts. A signed-in Retail Customer under two keys:
409 and 200, one OPEN Cart, quantity equal to the add that answered 200.

### `cart-visibility-bff-calls.test.ts`

The reference Storefront Application is served by its own `modern serve`. Its real BFF is asked, as a visitor's page would,
for eight requests: the empty read, add, read, change, read, price confirmation, read, removal. Each reached D24 as exactly
one request through the recording pass-through (8 of 8, the confirmation included although the owner refused it: 412, no
price terms were proposed in the world). D24 wrote 8 request records for them; each names only owners of the declared
composition (`storefront-registry`, Customer Context, Cart, Catalog, Assortment, Availability, Pricing, TAX): the add, the
change and the confirmation name all eight, the removal three, the reads one to eight.

## Defects

**#1973, found, not fixed.** The lost-reply retry of a **versioned change** or of a **removal** is answered 412
`ACTION_REVISION_CONFLICT` once the Cart has moved on, where #1973 asks for the original result ("operace K vytvořila revizi 6 a
Cart je již v revizi 7 … získá původní výsledek"). Cause, from the owner calls the suite records: a change of a held line makes
a new line id, so the retry (same key, same body, same line id, original `If-Match`) names a line the Cart no longer holds;
D24's candidate verification (`verify-purchase-candidate`) judges `CONFLICT`, and D24 refuses it (`refuseCandidate`, 412) before the Cart's Action, which would look the key up and answer its stored reply, is ever asked. An add is not affected
(no held line). A fix reaches the order of D24's change route and the Cart's verification (the recorded effect has to be looked up
before the candidate is judged, as the Customer Context change routes do with `customer-change-commit`); it is not a minimal
change and it is not made here. Owner: the D24 edge (`verticals/commerce-storefront-api`, `cart-operations.ts`) with the Cart,
issue #1973. The Guest suite asserts the observed 412 and lists both under `defects`, so that the day it is fixed the suite
names what to change.

## Not proven, and gaps

| What                                                                                                              | Why                                                                                                                                                                                                                          | Owner / issue                             |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Counterparty Buyer (matrix, replay after revocation, two Buyers of one company, the shared-link example of #1979) | the world has no B2B Storefront application, Market association or Buyer; its fixtures (`grantCounterpartyCartRead`, `revokeCounterpartyCartRead`) exist but no journey builds the Buyer                                     | lane w53, #1906 / #1979 / #1925           |
| Operator Read of the Cart diagnostics with the permission, and that the operator permission grants no Cart read   | the Read needs a staff Principal with `commerce.cart.cart-diagnostics.read` called through the Shell; no helper of the world does it. The stored records were read by SQL instead                                            | #1980 (w35 Read), lane w53 or a follow-up |
| Redaction on the Retail path and on the refusal of a revoked right                                                | the Retail suite does not capture the process logs; the scan covers the Guest success, refusal, replay and expiry paths                                                                                                      | #1980                                     |
| Voucher code in logs                                                                                              | no voucher in this world (lane w56)                                                                                                                                                                                          | lane w56, #1980                           |
| Spans                                                                                                             | the processes export none (the native tracer keeps none); only the Shell's metric snapshot was scanned                                                                                                                       | #1980                                     |
| D24 to owner hop **counts** per intent                                                                            | the Shell relays the owners' calls to one another under one credential, so D24's own hops cannot be told apart (148 or 149 relayed calls per add or change, 18 per removal). D24's own record names the owners, not the hops | #1974                                     |
| Price confirmation the owners accept                                                                              | no proposed price terms are seeded; the confirmation sent is refused by the owner (one request regardless)                                                                                                                   | #1974, #1976 lane                         |
| Exact-second boundaries at D24 (seven days, thirty days)                                                          | proved at ±120 s and −60 s here; the exact second is proved by the Cart's own tests (`cart-lifecycle-postgres.test.ts`, Core's saved-reply tests)                                                                            | #1973, #1977                              |
| Guest replay that presents the session the first reply issued                                                     | known from the w49 report: Customer Context refuses it (`action_request_hash_conflict`); not repeated here                                                                                                                   | edge and Customer Context, #1973          |

A shared Storefront Client plus a key reproduces a Guest's stored add acknowledgement (including the Guest session reference),
because the Guest has nothing but the key to present on a lost-reply retry; the key is a random UUID the visitor holds. Recorded
as a property of the design, not as a defect.

## Gates (on `ba9eeaf649`, tree clean, build outputs removed first)

- `pnpm typecheck`, scoped (`--filter ./apps/shell-super-app`) and in `pnpm check`: passed.
- `pnpm quality:check` (`quality:audit`, `quality:audit:gate`, `lint:suppressions`; `NODE_OPTIONS=--max-old-space-size=10240`):
  passed; no new suppression.
- `pnpm check` once: 19 lanes passed (`check:module-contracts`, `typecheck`, `quality:audit`, `api:check`, `api:check:ontos`,
  `module-entrypoints:check`, `contract:check`, `database-access:check`, `lean-core:check`, `format:check`, `i18n:boundaries`,
  `action:test:unit`, `skills:check`, `performance:readiness`, `typecheck:lint-rules`, `test:lint-rules`,
  `lint:repository-policy`, `quality:audit:gate`, `lint:suppressions`); the `lint` lane is **red** on the two known
  findings of `commerce-storefront-cart-journey.test.ts` (`TS2304 Cannot find name 'expectProblem'` at line 405 and the
  `TS2345` that follows from it), the Retail block that lane w53 repairs. oxlint reports no other finding. The steps behind
  it in that lane did not run, so they were run alone: `pnpm lint:effect-diagnostics` (0 errors) and `pnpm lint:semantic`
  (0 findings in 13,948 files). Build outputs left in a worktree make `check:module-contracts` fail (`stale relative to its
  authored module contract`); the first `pnpm check` was stopped for that reason, the outputs removed, and the run above made.
