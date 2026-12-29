# I2-RETAIL-COUNTERPARTY — evidence for #1998 (E29 Cart, #1915)

- SHA: `9bef1a24b646e9ae5b2429459071346930c388cd` (`git rev-parse HEAD` of the clean tree the run was made on)
- Command: `cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I2-RETAIL-COUNTERPARTY`
- Scope: local run on the developer machine; no cloud, no deployment; the PostgreSQL and SpiceDB it was given are named in the run-environment file of this folder
- Steps: 0 FAIL, 2 BLOCKED_UPSTREAM, 0 NOT_RUN, 4 SUBSTITUTED, 0 PASS
- Parts: 0 FAIL, 4 BLOCKED_UPSTREAM, 0 NOT_RUN, 25 SUBSTITUTED, 0 PASS

The verdict of a step is that of its composed or browser parts (H9a). A part with a scripted neighbour is supporting
evidence, listed with its own verdict. A SUBSTITUTED step ran, but a scripted owner or transport stood in, and never
counts as a PASS. A BLOCKED_UPSTREAM part names the owner and issues that owe the missing piece.
The rules and Gherkin are those of #1998; its comments are binding.

### SUBSTITUTED — Retail Customer create, read, change, remove, return, expire

- Expected: a Retail Customer creates, reads, changes, removes and returns to a Cart bound to the Principal and profile; it expires at 90 days
- Real services: Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB; production Shell gateway and the Commerce Storefront API edge (D24, a process); Commerce Cart (Actions and Reads, PostgreSQL with RLS and the runtime role)
- Substitutes: owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost); the customer's session, which the browser holds as the BFF's cookie after the realm's own sign-in (no sign-in page exists in the reference Storefront); the customer's Cart portal capabilities (commerce.cart.*, the admit-purchase-candidate Reads, issue-purchase-purpose-context): the browser world still grants them through the test role access; the composed Retail and Buyer journeys no longer do (W66), the browser world is the Guest/browser lane's
- Observed:
  - **SUBSTITUTED** (supporting, lower level) Cart owner on PostgreSQL: the first add, the stored class and clock, and isolation of holders: 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: opens the Cart on the first admitted addition | 1 passed in cart-integration:tests/integration/cart-lifecycle-postgres.test.ts: sweeps by the stored class and clock | 1 passed in cart-integration:tests/integration/cart-scope-lifecycle-postgres.test.ts: isolates independent Buyers, Guest sessions, Storefronts and Markets
  - **SUBSTITUTED** (supporting, lower level) D24 edge: a change at the revision read now: 1 passed in edge-unit:tests/unit/carts.test.ts: changes one line at the revision read now
  - **SUBSTITUTED** (supporting, lower level) Retail grants: both Self-Service Cart permissions recorded by the owner's enrollment bootstrap, revoked alone by the owner's routine: 1 passed in composed-world:tests/integration/commerce-storefront-cart-fixtures.test.ts: holds the Retail and Counterparty Cart grants through the owners’ routines and loses each on revoke
  - **SUBSTITUTED** (supporting, lower level) Composed Retail Cart through the real edge, Customer Context and the Cart: empty read, add after the four admissions, read back, same-key retry, conflict, change, remove: 1 passed in composed-world:tests/integration/commerce-storefront-cart-journey.test.ts: adds a line after the four owners admitted the customer | 1 passed in composed-world:tests/integration/commerce-storefront-cart-retail-journey.test.ts: merges two adds of one Variant into one line
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): Retail sign-in, add, change, remove and return through the reference Storefront: Retail customer add: added; the Cart shows the line and its price (OdhlásitVáš košíkFixture product 1 cs-CZČástka: 100,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní100,00 KčDaň21,00 KčDopravaZatím není známá; není zdarmaCena s DPH (bez dopravy)121,00 KčKoš) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; GET /carts/current -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200]
  - **SUBSTITUTED** Composed run, browser to owners: the signed-in customer changes the quantity, reloads, removes the last line and returns: quantity changed to 3 and kept over a reload; a second device with the same session restored the own Cart; removing the last line left the owner’s empty Cart, also on return [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/5561d443-e4b4-4d56-9f26-f05d4622fc76 -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; DELETE /carts/current/lines/4c8eaffd-22f9-4c6b-87ef-498ddd3ee029 -> 204; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]

### SUBSTITUTED — Counterparty Buyer create, read, change, remove, return, expire, and a Buyer of the same company cannot read another Cart

- Expected: a Buyer has an own Cart per company; another Buyer of the same company cannot read or change it; it expires at 90 days
- Real services: Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state, the Assortment rules for the B2B application and Market: the world's substitutedSeeds); the B2B Storefront application, its Market and the Buyers' Counterparty rows are written by the world's seeds (no owner routine writes them); the revision that states Channel B2B public is appended by SQL because the Registry's latest revise routine stores no publicPublicationChannels (owner Storefront Registry, #2244); the Buyers' grants: Customer Context's own grant and revoke services run in the test process over Core's real portal writes, not the owner's Action through the Shell (#1932, #2113); the Buyers' sessions, which the browser holds as the BFF's cookie after the realm's own sign-in (the injected-session helper `sessionOf`; lane B3 swaps it for the portal's sign-in page)
- Observed:
  - **SUBSTITUTED** (supporting, lower level) D24 edge: each Buyer of one company holds a Cart apart: 1 passed in edge-unit:tests/unit/carts.test.ts: holds the Cart of each Buyer of one company apart
  - **SUBSTITUTED** (supporting, lower level) Cart owner on PostgreSQL: independent Buyers, and the 90 day Counterparty clock: 1 passed in cart-integration:tests/integration/cart-scope-lifecycle-postgres.test.ts: isolates independent Buyers, Guest sessions, Storefronts and Markets | 1 passed in cart-integration:tests/integration/cart-lifecycle-postgres.test.ts: a Counterparty Cart waits for 90 days
  - **SUBSTITUTED** (supporting, lower level) Composed Counterparty Buyer: both empty reads, the four admissions, add, read back, same-key retry, conflict, change, remove, the second Buyer's separation, Checkout entry while the Cart stays OPEN, NET for a declared VAT payer and GROSS for a NON_PAYER: 1 passed in composed-world:tests/integration/commerce-storefront-cart-buyer-journey.test.ts: adds, reads back, retries, changes and removes a line after the four owners admitted the Buyer
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront B2B product page and BFF, real D24 as Channel B2B): a Buyer adds from /b2b/product/<id>, the Cart shows the NET amount “bez DPH”, change, reload, a second device, remove, add again, Checkout entry: a Buyer of the B2B Storefront added from the B2B product page (the Product's public price with VAT is shown there, the Cart shows the NET amount 80,00 “bez DPH”), changed the quantity to 3, reloaded, saw it on a second device, removed the line, added again and Continue was answered “Košík lze předat k dokončení nákupu.” (D24 entry ALLOWED) while the Cart stays open [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/09e24a2a-3eb7-40e6-89ad-a8edd3cae07d -> 200; GET /carts/current -> 200; GET /carts/current -> 200; GET /carts/current -> 200; DELETE /carts/current/lines/047503ca-a4fd-434b-a16f-1f3b6f83d2f5 -> 204; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; GET /carts/current/checkout-entry -> 200; GET /carts/current -> 200]
  - **SUBSTITUTED** Composed run, browser to owners: two Buyers of one company in two browser contexts each hold their own Cart: two Buyers of one company, each in a browser of its own, added the same Product: each Cart is its own (first 1, second 4 after its own change, the first unmoved) [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/badbe27f-ae55-4814-9d6f-f89b5bdb6ece -> 200; GET /carts/current -> 200; GET /carts/current -> 200]
  - **SUBSTITUTED** Composed run, browser to owners: a Buyer of another company and the Retail customer on the B2B deployment get no Cart of the Buyers: a Buyer of another firm: add FORBIDDEN (403), Cart FORBIDDEN; the Retail customer on the B2B deployment: add FORBIDDEN (403), Cart FORBIDDEN [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403]

### SUBSTITUTED — revocation and change of rights stop access at once

- Expected: after a revoked right the operation is refused, also from an old tab or a replay; the other right and other grants stay valid
- Real services: Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost); the customer's session, which the browser holds as the BFF's cookie after the realm's own sign-in (no sign-in page exists in the reference Storefront); owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state, the Assortment rules for the B2B application and Market: the world's substitutedSeeds); the B2B Storefront application, its Market and the Buyers' Counterparty rows are written by the world's seeds (no owner routine writes them); the revision that states Channel B2B public is appended by SQL because the Registry's latest revise routine stores no publicPublicationChannels (owner Storefront Registry, #2244); the Buyers' grants: Customer Context's own grant and revoke services run in the test process over Core's real portal writes, not the owner's Action through the Shell (#1932, #2113); the Buyers' sessions, which the browser holds as the BFF's cookie after the realm's own sign-in (the injected-session helper `sessionOf`; lane B3 swaps it for the portal's sign-in page)
- Observed:
  - **SUBSTITUTED** (supporting, lower level) Cart owner on PostgreSQL: authority is verified again before a stored reply and for every change: 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: re-verifies the purchasing context and the original holder before a stored reply is returned | 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: verifies the authority again before a stored reply is returned to a retry | 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: refuses a removal of an occurrence the Cart does not hold, and any change without verified authority
  - **SUBSTITUTED** (supporting, lower level) Cart owner on PostgreSQL: one disclosure rule on the read and on every error path: 1 passed in cart-integration:tests/integration/cart-wave2b-fixes-postgres.test.ts: applies one disclosure rule on the read and on every error path
  - **SUBSTITUTED** (supporting, lower level) Revocation on real operations: the owner's routine revokes counterparty.cart.read of one Buyer (that Buyer's Cart read is refused 403, the other Buyer still reads) and counterparty.purchase.prepare of one Buyer between the owners' admission and the Cart's write (the write is refused 403, no Cart is written): 1 passed in composed-world:tests/integration/commerce-storefront-cart-buyer-journey.test.ts: refuses a revoked read right to that Buyer alone | 1 passed in composed-world:tests/integration/commerce-storefront-cart-fixtures.test.ts: holds the Retail and Counterparty Cart grants through the owners’ routines and loses each on revoke
  - **SUBSTITUTED** (supporting, lower level) Retail revocations on the roles Core assigned: the owner's routine revokes retail.cart.prepare (add, change, removal and price confirmation are refused 403 ACTION_PERMISSION_DENIED and write nothing, the read still answers the Cart) and then retail.cart.read (the read is refused 403); neither takes a role away; the person's revocation of the binding ends every role: 1 passed in composed-world:tests/integration/cart-real-roles-retail.test.ts: refuses add, change, removal and price confirmation without the prepare right and not the read
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): revocation at the owner and a stale browser tab: after the owner revoked retail.cart.read the Cart screen says “Tento košík pro vás není dostupný.” [D24 calls of the backend: GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 403]
  - **SUBSTITUTED** Composed run, browser to owners: the rights matrix of a Buyer (only counterparty.cart.read, only counterparty.purchase.prepare, neither) on real operations: the rights matrix on real operations in a browser: only read (add refused, empty Cart readable), only prepare (the write’s reply is refused and shows no content, the Cart is not shown), neither (both refused); both is the journey i2.buyer [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403]
  - **SUBSTITUTED** Composed run, browser to owners: counterparty.purchase.prepare revoked between the page and the write and from an old tab, counterparty.cart.read revoked, no Guest fallback: a prepare grant revoked between the page and the write refuses the add (no Cart written, the Cart still readable); revoked from an old tab it refuses the change with 403 and the line stays; a read grant revoked shows the Cart as forbidden and does not turn the Buyer into a Guest [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/6fd53056-659c-41cc-8943-382349ad709a -> 403; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; GET /carts/current -> 403]

### BLOCKED_UPSTREAM — Guest to Retail transition asks for a choice and merges nothing (#1934)

- Expected: Guest to Retail moves an empty target, asks for an explicit choice for two non-empty Carts, merges nothing and closes the source only on a transfer
- Real services: none
- Substitutes: none
- Observed:
  - **SUBSTITUTED** (supporting, lower level) Cart owner on PostgreSQL: the transfer, the choice, the empty cases and the price baseline: 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: moves a Guest Cart into a missing Retail Cart | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: uses an empty Retail Cart | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: asks for a choice when both Carts hold content | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: transfers nothing for an empty Guest Cart | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: keeps the price the Guest accepted as the baseline
  - **SUBSTITUTED** (supporting, lower level) Cart owner on PostgreSQL: the transfer on the receipt of the real verification: 1 passed in cart-integration:tests/integration/cart-transfer-receipt-postgres.test.ts: moves the Guest Cart on the receipt of the real verification
  - **SUBSTITUTED** (supporting, lower level) Transfer on live owners, both authorities in one request: moves into a missing Retail Cart, asks for a choice when both hold content and merges nothing, KEEP_RETAIL and USE_GUEST: 1 passed in composed-world:tests/integration/commerce-storefront-cart-retail-journey.test.ts: transfers a Guest Cart into the customer’s Cart
  - **BLOCKED_UPSTREAM** A changed price after the transfer on live owners: declared by the plan; not probed in this run. the transfer runs on live owners, but no run changes the price (through Pricing's own revise-price Action, helper commerce-storefront-price-revision.ts) between the Guest add and the transfer, so a changed price after the transfer and its confirmation are not driven
    - Blocked by: Composed-world acceptance driver (the cart browser suites of apps/shell-super-app/tests/integration) (issues #1934, #898)
  - **BLOCKED_UPSTREAM** Composed run, browser to owners: POST /carts/current/transfer with both authorities from a browser: declared by the plan; not probed in this run. no journey of the cart browser suites drives this yet: POST /carts/current/transfer with both authorities from a browser
    - Blocked by: Composed-world acceptance driver (the cart browser suites of apps/shell-super-app/tests/integration) (issues #1974, #2004)

### SUBSTITUTED — the own Cart is restored on another device

- Expected: the own Cart restores on another device by authority; a CLOSED Cart stays closed and a foreign CartRef is not found
- Real services: Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; production Shell gateway and the Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart (Actions and Reads, PostgreSQL with RLS and the runtime role); PostgreSQL; SpiceDB; Storefront Registry (host, language and address Actions)
- Substitutes: owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost); the customer's session, which the browser holds as the BFF's cookie after the realm's own sign-in (no sign-in page exists in the reference Storefront); the customer's Cart portal capabilities (commerce.cart.*, the admit-purchase-candidate Reads, issue-purchase-purpose-context): the browser world still grants them through the test role access; the composed Retail and Buyer journeys no longer do (W66), the browser world is the Guest/browser lane's
- Observed:
  - **SUBSTITUTED** (supporting, lower level) Cart owner on PostgreSQL: restoration by authority, reads write nothing: 1 passed in cart-integration:tests/integration/cart-lifecycle-postgres.test.ts: restores by authority, keeps a CLOSED Cart closed and a foreign CartRef unfound | 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: reads no Cart, an unavailable owner, and the Cart of one holder only
  - **SUBSTITUTED** Composed run, browser to owners: a second device with the same Principal: quantity changed to 3 and kept over a reload; a second device with the same session restored the own Cart; removing the last line left the owner’s empty Cart, also on return [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/5561d443-e4b4-4d56-9f26-f05d4622fc76 -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; DELETE /carts/current/lines/4c8eaffd-22f9-4c6b-87ef-498ddd3ee029 -> 204; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]

### BLOCKED_UPSTREAM — Repeat Order through the Customer Context Action, input and resulting Cart

- Expected: Repeat Order creates a Cart per source line with both quantities, replaces only a confirmed exact revision, retries to the same result and keeps the Cart on zero or conflict
- Real services: none
- Substitutes: none
- Observed:
  - **SUBSTITUTED** (supporting, lower level) Cart owner on PostgreSQL: the repeat intent, its lines, the replacement and the race: 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: creates a Cart best-effort with one result per source line | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: changes a line only through Catalog Quantity Normalization | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: inserts nothing and keeps the original Cart when no line can be repeated | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: replaces an OPEN Cart only on the confirmation of that exact Cart and revision | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: lets exactly one of two racing repeats of one intent create a Cart
  - **BLOCKED_UPSTREAM** Repeat Order from a recorded Order through the Cart's own Action: declared by the plan; not probed in this run. no composed Repeat Order run exists: production has no recorded Order history to repeat from (#336), so the line results, the replacement and the lost-reply race of a repeat are proven only by the Cart owner tests
    - Blocked by: Order history (#336): no production source of an Order to repeat; the Customer Context RepeatCartOwner is bound to the Cart's answer of the very repeat (issues #1976, #336)
  - **BLOCKED_UPSTREAM** Composed run, browser to owners: Repeat Order from the customer history through the Action and the resulting Cart: declared by the plan; not probed in this run. no journey of the cart browser suites drives this yet: Repeat Order from the customer history through the Action and the resulting Cart
    - Blocked by: Composed-world acceptance driver (the cart browser suites of apps/shell-super-app/tests/integration) (issues #1974, #2004)

```json acceptance-evidence
{
  "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I2-RETAIL-COUNTERPARTY",
  "scenario": "I2-RETAIL-COUNTERPARTY",
  "sha": "9bef1a24b646e9ae5b2429459071346930c388cd",
  "steps": [
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I2-RETAIL-COUNTERPARTY",
      "expected": "a Retail Customer creates, reads, changes, removes and returns to a Cart bound to the Principal and profile; it expires at 90 days",
      "observed": "[SUBSTITUTED, supporting] Cart owner on PostgreSQL: the first add, the stored class and clock, and isolation of holders: 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: opens the Cart on the first admitted addition | 1 passed in cart-integration:tests/integration/cart-lifecycle-postgres.test.ts: sweeps by the stored class and clock | 1 passed in cart-integration:tests/integration/cart-scope-lifecycle-postgres.test.ts: isolates independent Buyers, Guest sessions, Storefronts and Markets\n[SUBSTITUTED, supporting] D24 edge: a change at the revision read now: 1 passed in edge-unit:tests/unit/carts.test.ts: changes one line at the revision read now\n[SUBSTITUTED, supporting] Retail grants: both Self-Service Cart permissions recorded by the owner's enrollment bootstrap, revoked alone by the owner's routine: 1 passed in composed-world:tests/integration/commerce-storefront-cart-fixtures.test.ts: holds the Retail and Counterparty Cart grants through the owners’ routines and loses each on revoke\n[SUBSTITUTED, supporting] Composed Retail Cart through the real edge, Customer Context and the Cart: empty read, add after the four admissions, read back, same-key retry, conflict, change, remove: 1 passed in composed-world:tests/integration/commerce-storefront-cart-journey.test.ts: adds a line after the four owners admitted the customer | 1 passed in composed-world:tests/integration/commerce-storefront-cart-retail-journey.test.ts: merges two adds of one Variant into one line\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): Retail sign-in, add, change, remove and return through the reference Storefront: Retail customer add: added; the Cart shows the line and its price (OdhlásitVáš košíkFixture product 1 cs-CZČástka: 100,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní100,00 KčDaň21,00 KčDopravaZatím není známá; není zdarmaCena s DPH (bez dopravy)121,00 KčKoš) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; GET /carts/current -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200]\n[SUBSTITUTED] Composed run, browser to owners: the signed-in customer changes the quantity, reloads, removes the last line and returns: quantity changed to 3 and kept over a reload; a second device with the same session restored the own Cart; removing the last line left the owner’s empty Cart, also on return [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/5561d443-e4b4-4d56-9f26-f05d4622fc76 -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; DELETE /carts/current/lines/4c8eaffd-22f9-4c6b-87ef-498ddd3ee029 -> 204; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: the first add, the stored class and clock, and isolation of holders",
          "observed": "1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: opens the Cart on the first admitted addition | 1 passed in cart-integration:tests/integration/cart-lifecycle-postgres.test.ts: sweeps by the stored class and clock | 1 passed in cart-integration:tests/integration/cart-scope-lifecycle-postgres.test.ts: isolates independent Buyers, Guest sessions, Storefronts and Markets",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "D24 edge: a change at the revision read now",
          "observed": "1 passed in edge-unit:tests/unit/carts.test.ts: changes one line at the revision read now",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Retail grants: both Self-Service Cart permissions recorded by the owner's enrollment bootstrap, revoked alone by the owner's routine",
          "observed": "1 passed in composed-world:tests/integration/commerce-storefront-cart-fixtures.test.ts: holds the Retail and Counterparty Cart grants through the owners’ routines and loses each on revoke",
          "realServices": [
            "Customer Context's own routines (mutate_retail_portal_binding, mutate_retail_portal_permission)",
            "PostgreSQL"
          ],
          "substitutes": [
            "the first profile enablement is the owner's SQL routine, not the Action that also assigns the portal roles: the grant is real, the enablement through #325's Action is not driven (#1932, #2113)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Composed Retail Cart through the real edge, Customer Context and the Cart: empty read, add after the four admissions, read back, same-key retry, conflict, change, remove",
          "observed": "1 passed in composed-world:tests/integration/commerce-storefront-cart-journey.test.ts: adds a line after the four owners admitted the customer | 1 passed in composed-world:tests/integration/commerce-storefront-cart-retail-journey.test.ts: merges two adds of one Variant into one line",
          "realServices": [
            "production Shell gateway and the Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart (Actions and Reads, PostgreSQL with RLS and the runtime role)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
            "the transport of the owner's binding: Customer Context's own bind service runs in the test process over Core's real portal writes, so Core itself assigns the customer's roles (the Cart's, the admitting owners', Pricing's, Privacy's, Order's, the Retail customer's) and the journey reads them back from Core's access tables; the owner's Action is not driven through the Storefront workload and the Shell, and the tenant's access scopes and release are written the way bootstrap writes them (W66, #1932, #2113)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): Retail sign-in, add, change, remove and return through the reference Storefront",
          "observed": "Retail customer add: added; the Cart shows the line and its price (OdhlásitVáš košíkFixture product 1 cs-CZČástka: 100,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní100,00 KčDaň21,00 KčDopravaZatím není známá; není zdarmaCena s DPH (bez dopravy)121,00 KčKoš) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; GET /carts/current -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200]",
          "realServices": [
            "Chromium (Playwright)",
            "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
            "Shell gateway",
            "Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart",
            "Storefront Registry (host, language and address Actions)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
            "the customer's session, which the browser holds as the BFF's cookie after the realm's own sign-in (no sign-in page exists in the reference Storefront)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "DECISIVE"
        },
        {
          "level": "Composed run, browser to owners: the signed-in customer changes the quantity, reloads, removes the last line and returns",
          "observed": "quantity changed to 3 and kept over a reload; a second device with the same session restored the own Cart; removing the last line left the owner’s empty Cart, also on return [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/5561d443-e4b4-4d56-9f26-f05d4622fc76 -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; DELETE /carts/current/lines/4c8eaffd-22f9-4c6b-87ef-498ddd3ee029 -> 204; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]",
          "realServices": [
            "Chromium (Playwright)",
            "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
            "production Shell gateway and the Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart (Actions and Reads, PostgreSQL with RLS and the runtime role)",
            "PostgreSQL",
            "SpiceDB",
            "Storefront Registry (host, language and address Actions)"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
            "the customer's session, which the browser holds as the BFF's cookie after the realm's own sign-in (no sign-in page exists in the reference Storefront)",
            "the customer's Cart portal capabilities (commerce.cart.*, the admit-purchase-candidate Reads, issue-purchase-purpose-context): the browser world still grants them through the test role access; the composed Retail and Buyer journeys no longer do (W66), the browser world is the Guest/browser lane's"
          ],
          "verdict": "SUBSTITUTED",
          "role": "DECISIVE"
        }
      ],
      "realServices": [
        "Chromium (Playwright)",
        "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
        "Shell gateway",
        "Commerce Storefront API edge (D24, a process)",
        "Customer Context",
        "Market Catalog",
        "Catalog",
        "Assortment",
        "Availability",
        "Inventory",
        "Pricing",
        "Payment Term Catalog",
        "TAX",
        "Commerce Cart",
        "Storefront Registry (host, language and address Actions)",
        "PostgreSQL",
        "SpiceDB",
        "production Shell gateway and the Commerce Storefront API edge (D24, a process)",
        "Commerce Cart (Actions and Reads, PostgreSQL with RLS and the runtime role)"
      ],
      "step": "Retail Customer create, read, change, remove, return, expire",
      "substitutes": [
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
        "the customer's session, which the browser holds as the BFF's cookie after the realm's own sign-in (no sign-in page exists in the reference Storefront)",
        "the customer's Cart portal capabilities (commerce.cart.*, the admit-purchase-candidate Reads, issue-purchase-purpose-context): the browser world still grants them through the test role access; the composed Retail and Buyer journeys no longer do (W66), the browser world is the Guest/browser lane's"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I2-RETAIL-COUNTERPARTY",
      "expected": "a Buyer has an own Cart per company; another Buyer of the same company cannot read or change it; it expires at 90 days",
      "observed": "[SUBSTITUTED, supporting] D24 edge: each Buyer of one company holds a Cart apart: 1 passed in edge-unit:tests/unit/carts.test.ts: holds the Cart of each Buyer of one company apart\n[SUBSTITUTED, supporting] Cart owner on PostgreSQL: independent Buyers, and the 90 day Counterparty clock: 1 passed in cart-integration:tests/integration/cart-scope-lifecycle-postgres.test.ts: isolates independent Buyers, Guest sessions, Storefronts and Markets | 1 passed in cart-integration:tests/integration/cart-lifecycle-postgres.test.ts: a Counterparty Cart waits for 90 days\n[SUBSTITUTED, supporting] Composed Counterparty Buyer: both empty reads, the four admissions, add, read back, same-key retry, conflict, change, remove, the second Buyer's separation, Checkout entry while the Cart stays OPEN, NET for a declared VAT payer and GROSS for a NON_PAYER: 1 passed in composed-world:tests/integration/commerce-storefront-cart-buyer-journey.test.ts: adds, reads back, retries, changes and removes a line after the four owners admitted the Buyer\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront B2B product page and BFF, real D24 as Channel B2B): a Buyer adds from /b2b/product/<id>, the Cart shows the NET amount “bez DPH”, change, reload, a second device, remove, add again, Checkout entry: a Buyer of the B2B Storefront added from the B2B product page (the Product's public price with VAT is shown there, the Cart shows the NET amount 80,00 “bez DPH”), changed the quantity to 3, reloaded, saw it on a second device, removed the line, added again and Continue was answered “Košík lze předat k dokončení nákupu.” (D24 entry ALLOWED) while the Cart stays open [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/09e24a2a-3eb7-40e6-89ad-a8edd3cae07d -> 200; GET /carts/current -> 200; GET /carts/current -> 200; GET /carts/current -> 200; DELETE /carts/current/lines/047503ca-a4fd-434b-a16f-1f3b6f83d2f5 -> 204; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; GET /carts/current/checkout-entry -> 200; GET /carts/current -> 200]\n[SUBSTITUTED] Composed run, browser to owners: two Buyers of one company in two browser contexts each hold their own Cart: two Buyers of one company, each in a browser of its own, added the same Product: each Cart is its own (first 1, second 4 after its own change, the first unmoved) [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/badbe27f-ae55-4814-9d6f-f89b5bdb6ece -> 200; GET /carts/current -> 200; GET /carts/current -> 200]\n[SUBSTITUTED] Composed run, browser to owners: a Buyer of another company and the Retail customer on the B2B deployment get no Cart of the Buyers: a Buyer of another firm: add FORBIDDEN (403), Cart FORBIDDEN; the Retail customer on the B2B deployment: add FORBIDDEN (403), Cart FORBIDDEN [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403]",
      "parts": [
        {
          "level": "D24 edge: each Buyer of one company holds a Cart apart",
          "observed": "1 passed in edge-unit:tests/unit/carts.test.ts: holds the Cart of each Buyer of one company apart",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Cart owner on PostgreSQL: independent Buyers, and the 90 day Counterparty clock",
          "observed": "1 passed in cart-integration:tests/integration/cart-scope-lifecycle-postgres.test.ts: isolates independent Buyers, Guest sessions, Storefronts and Markets | 1 passed in cart-integration:tests/integration/cart-lifecycle-postgres.test.ts: a Counterparty Cart waits for 90 days",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Composed Counterparty Buyer: both empty reads, the four admissions, add, read back, same-key retry, conflict, change, remove, the second Buyer's separation, Checkout entry while the Cart stays OPEN, NET for a declared VAT payer and GROSS for a NON_PAYER",
          "observed": "1 passed in composed-world:tests/integration/commerce-storefront-cart-buyer-journey.test.ts: adds, reads back, retries, changes and removes a line after the four owners admitted the Buyer",
          "realServices": [
            "production Shell gateway and the Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart (Actions and Reads, PostgreSQL with RLS and the runtime role)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state, the Assortment rules bound through the owner's persistence service: the world's substitutedSeeds)",
            "the transport of the owner's grants: Customer Context's own grant and revoke services run in the test process over Core's real portal writes for each Buyer's three Counterparty permissions, so Core itself assigns the Buyer's roles (the Counterparty customer role, the Cart's, the admitting owners', Pricing's, Order's) and the journey reads them back from Core's access tables and sees them end with the last revoked grant; the administrator's own portal capabilities stay granted through the test role access, `bootstrap_administrator` is not run, and the owner's Action is not driven through the Shell (W66, #1932, #2113)",
            "the B2B Storefront application and Market rows are written by the world's seeds (no owner routine writes them)",
            "the reviewed Buyer group: Customer Context holds no group, each Buyer is granted counterparty.cart.read, counterparty.purchase.prepare and counterparty.profile.read one by one through grant_access (#1933)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront B2B product page and BFF, real D24 as Channel B2B): a Buyer adds from /b2b/product/<id>, the Cart shows the NET amount “bez DPH”, change, reload, a second device, remove, add again, Checkout entry",
          "observed": "a Buyer of the B2B Storefront added from the B2B product page (the Product's public price with VAT is shown there, the Cart shows the NET amount 80,00 “bez DPH”), changed the quantity to 3, reloaded, saw it on a second device, removed the line, added again and Continue was answered “Košík lze předat k dokončení nákupu.” (D24 entry ALLOWED) while the Cart stays open [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/09e24a2a-3eb7-40e6-89ad-a8edd3cae07d -> 200; GET /carts/current -> 200; GET /carts/current -> 200; GET /carts/current -> 200; DELETE /carts/current/lines/047503ca-a4fd-434b-a16f-1f3b6f83d2f5 -> 204; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; GET /carts/current/checkout-entry -> 200; GET /carts/current -> 200]",
          "realServices": [
            "Chromium (Playwright)",
            "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
            "Shell gateway",
            "Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart",
            "Storefront Registry (host, language and address Actions)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state, the Assortment rules for the B2B application and Market: the world's substitutedSeeds)",
            "the B2B Storefront application, its Market and the Buyers' Counterparty rows are written by the world's seeds (no owner routine writes them); the revision that states Channel B2B public is appended by SQL because the Registry's latest revise routine stores no publicPublicationChannels (owner Storefront Registry, #2244)",
            "the Buyers' grants: Customer Context's own grant and revoke services run in the test process over Core's real portal writes, not the owner's Action through the Shell (#1932, #2113)",
            "the Buyers' sessions, which the browser holds as the BFF's cookie after the realm's own sign-in (the injected-session helper `sessionOf`; lane B3 swaps it for the portal's sign-in page)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "DECISIVE"
        },
        {
          "level": "Composed run, browser to owners: two Buyers of one company in two browser contexts each hold their own Cart",
          "observed": "two Buyers of one company, each in a browser of its own, added the same Product: each Cart is its own (first 1, second 4 after its own change, the first unmoved) [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/badbe27f-ae55-4814-9d6f-f89b5bdb6ece -> 200; GET /carts/current -> 200; GET /carts/current -> 200]",
          "realServices": [
            "Chromium (Playwright)",
            "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
            "Shell gateway",
            "Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart",
            "Storefront Registry (host, language and address Actions)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state, the Assortment rules for the B2B application and Market: the world's substitutedSeeds)",
            "the B2B Storefront application, its Market and the Buyers' Counterparty rows are written by the world's seeds (no owner routine writes them); the revision that states Channel B2B public is appended by SQL because the Registry's latest revise routine stores no publicPublicationChannels (owner Storefront Registry, #2244)",
            "the Buyers' grants: Customer Context's own grant and revoke services run in the test process over Core's real portal writes, not the owner's Action through the Shell (#1932, #2113)",
            "the Buyers' sessions, which the browser holds as the BFF's cookie after the realm's own sign-in (the injected-session helper `sessionOf`; lane B3 swaps it for the portal's sign-in page)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "DECISIVE"
        },
        {
          "level": "Composed run, browser to owners: a Buyer of another company and the Retail customer on the B2B deployment get no Cart of the Buyers",
          "observed": "a Buyer of another firm: add FORBIDDEN (403), Cart FORBIDDEN; the Retail customer on the B2B deployment: add FORBIDDEN (403), Cart FORBIDDEN [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403]",
          "realServices": [
            "Chromium (Playwright)",
            "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
            "Shell gateway",
            "Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart",
            "Storefront Registry (host, language and address Actions)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state, the Assortment rules for the B2B application and Market: the world's substitutedSeeds)",
            "the B2B Storefront application, its Market and the Buyers' Counterparty rows are written by the world's seeds (no owner routine writes them); the revision that states Channel B2B public is appended by SQL because the Registry's latest revise routine stores no publicPublicationChannels (owner Storefront Registry, #2244)",
            "the Buyers' grants: Customer Context's own grant and revoke services run in the test process over Core's real portal writes, not the owner's Action through the Shell (#1932, #2113)",
            "the Buyers' sessions, which the browser holds as the BFF's cookie after the realm's own sign-in (the injected-session helper `sessionOf`; lane B3 swaps it for the portal's sign-in page)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "DECISIVE"
        }
      ],
      "realServices": [
        "Chromium (Playwright)",
        "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
        "Shell gateway",
        "Commerce Storefront API edge (D24, a process)",
        "Customer Context",
        "Market Catalog",
        "Catalog",
        "Assortment",
        "Availability",
        "Inventory",
        "Pricing",
        "Payment Term Catalog",
        "TAX",
        "Commerce Cart",
        "Storefront Registry (host, language and address Actions)",
        "PostgreSQL",
        "SpiceDB"
      ],
      "step": "Counterparty Buyer create, read, change, remove, return, expire, and a Buyer of the same company cannot read another Cart",
      "substitutes": [
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state, the Assortment rules for the B2B application and Market: the world's substitutedSeeds)",
        "the B2B Storefront application, its Market and the Buyers' Counterparty rows are written by the world's seeds (no owner routine writes them); the revision that states Channel B2B public is appended by SQL because the Registry's latest revise routine stores no publicPublicationChannels (owner Storefront Registry, #2244)",
        "the Buyers' grants: Customer Context's own grant and revoke services run in the test process over Core's real portal writes, not the owner's Action through the Shell (#1932, #2113)",
        "the Buyers' sessions, which the browser holds as the BFF's cookie after the realm's own sign-in (the injected-session helper `sessionOf`; lane B3 swaps it for the portal's sign-in page)"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I2-RETAIL-COUNTERPARTY",
      "expected": "after a revoked right the operation is refused, also from an old tab or a replay; the other right and other grants stay valid",
      "observed": "[SUBSTITUTED, supporting] Cart owner on PostgreSQL: authority is verified again before a stored reply and for every change: 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: re-verifies the purchasing context and the original holder before a stored reply is returned | 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: verifies the authority again before a stored reply is returned to a retry | 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: refuses a removal of an occurrence the Cart does not hold, and any change without verified authority\n[SUBSTITUTED, supporting] Cart owner on PostgreSQL: one disclosure rule on the read and on every error path: 1 passed in cart-integration:tests/integration/cart-wave2b-fixes-postgres.test.ts: applies one disclosure rule on the read and on every error path\n[SUBSTITUTED, supporting] Revocation on real operations: the owner's routine revokes counterparty.cart.read of one Buyer (that Buyer's Cart read is refused 403, the other Buyer still reads) and counterparty.purchase.prepare of one Buyer between the owners' admission and the Cart's write (the write is refused 403, no Cart is written): 1 passed in composed-world:tests/integration/commerce-storefront-cart-buyer-journey.test.ts: refuses a revoked read right to that Buyer alone | 1 passed in composed-world:tests/integration/commerce-storefront-cart-fixtures.test.ts: holds the Retail and Counterparty Cart grants through the owners’ routines and loses each on revoke\n[SUBSTITUTED, supporting] Retail revocations on the roles Core assigned: the owner's routine revokes retail.cart.prepare (add, change, removal and price confirmation are refused 403 ACTION_PERMISSION_DENIED and write nothing, the read still answers the Cart) and then retail.cart.read (the read is refused 403); neither takes a role away; the person's revocation of the binding ends every role: 1 passed in composed-world:tests/integration/cart-real-roles-retail.test.ts: refuses add, change, removal and price confirmation without the prepare right and not the read\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): revocation at the owner and a stale browser tab: after the owner revoked retail.cart.read the Cart screen says “Tento košík pro vás není dostupný.” [D24 calls of the backend: GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 403]\n[SUBSTITUTED] Composed run, browser to owners: the rights matrix of a Buyer (only counterparty.cart.read, only counterparty.purchase.prepare, neither) on real operations: the rights matrix on real operations in a browser: only read (add refused, empty Cart readable), only prepare (the write’s reply is refused and shows no content, the Cart is not shown), neither (both refused); both is the journey i2.buyer [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403]\n[SUBSTITUTED] Composed run, browser to owners: counterparty.purchase.prepare revoked between the page and the write and from an old tab, counterparty.cart.read revoked, no Guest fallback: a prepare grant revoked between the page and the write refuses the add (no Cart written, the Cart still readable); revoked from an old tab it refuses the change with 403 and the line stays; a read grant revoked shows the Cart as forbidden and does not turn the Buyer into a Guest [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/6fd53056-659c-41cc-8943-382349ad709a -> 403; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; GET /carts/current -> 403]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: authority is verified again before a stored reply and for every change",
          "observed": "1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: re-verifies the purchasing context and the original holder before a stored reply is returned | 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: verifies the authority again before a stored reply is returned to a retry | 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: refuses a removal of an occurrence the Cart does not hold, and any change without verified authority",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Cart owner on PostgreSQL: one disclosure rule on the read and on every error path",
          "observed": "1 passed in cart-integration:tests/integration/cart-wave2b-fixes-postgres.test.ts: applies one disclosure rule on the read and on every error path",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Revocation on real operations: the owner's routine revokes counterparty.cart.read of one Buyer (that Buyer's Cart read is refused 403, the other Buyer still reads) and counterparty.purchase.prepare of one Buyer between the owners' admission and the Cart's write (the write is refused 403, no Cart is written)",
          "observed": "1 passed in composed-world:tests/integration/commerce-storefront-cart-buyer-journey.test.ts: refuses a revoked read right to that Buyer alone | 1 passed in composed-world:tests/integration/commerce-storefront-cart-fixtures.test.ts: holds the Retail and Counterparty Cart grants through the owners’ routines and loses each on revoke",
          "realServices": [
            "production Shell gateway and the Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart (Actions and Reads, PostgreSQL with RLS and the runtime role)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "the transport of the owner's grants: Customer Context's own grant and revoke services run in the test process over Core's real portal writes for each Buyer's three Counterparty permissions, so Core itself assigns the Buyer's roles (the Counterparty customer role, the Cart's, the admitting owners', Pricing's, Order's) and the journey reads them back from Core's access tables and sees them end with the last revoked grant; the administrator's own portal capabilities stay granted through the test role access, `bootstrap_administrator` is not run, and the owner's Action is not driven through the Shell (W66, #1932, #2113)",
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Retail revocations on the roles Core assigned: the owner's routine revokes retail.cart.prepare (add, change, removal and price confirmation are refused 403 ACTION_PERMISSION_DENIED and write nothing, the read still answers the Cart) and then retail.cart.read (the read is refused 403); neither takes a role away; the person's revocation of the binding ends every role",
          "observed": "1 passed in composed-world:tests/integration/cart-real-roles-retail.test.ts: refuses add, change, removal and price confirmation without the prepare right and not the read",
          "realServices": [
            "production Shell gateway and the Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart (Actions and Reads, PostgreSQL with RLS and the runtime role)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "the transport of the owner's binding: Customer Context's own bind service runs in the test process over Core's real portal writes, so Core itself assigns the customer's roles (the Cart's, the admitting owners', Pricing's, Privacy's, Order's, the Retail customer's) and the journey reads them back from Core's access tables; the owner's Action is not driven through the Storefront workload and the Shell, and the tenant's access scopes and release are written the way bootstrap writes them (W66, #1932, #2113)",
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): revocation at the owner and a stale browser tab",
          "observed": "after the owner revoked retail.cart.read the Cart screen says “Tento košík pro vás není dostupný.” [D24 calls of the backend: GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 403]",
          "realServices": [
            "Chromium (Playwright)",
            "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
            "Shell gateway",
            "Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart",
            "Storefront Registry (host, language and address Actions)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
            "the customer's session, which the browser holds as the BFF's cookie after the realm's own sign-in (no sign-in page exists in the reference Storefront)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "DECISIVE"
        },
        {
          "level": "Composed run, browser to owners: the rights matrix of a Buyer (only counterparty.cart.read, only counterparty.purchase.prepare, neither) on real operations",
          "observed": "the rights matrix on real operations in a browser: only read (add refused, empty Cart readable), only prepare (the write’s reply is refused and shows no content, the Cart is not shown), neither (both refused); both is the journey i2.buyer [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 403]",
          "realServices": [
            "Chromium (Playwright)",
            "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
            "Shell gateway",
            "Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart",
            "Storefront Registry (host, language and address Actions)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state, the Assortment rules for the B2B application and Market: the world's substitutedSeeds)",
            "the B2B Storefront application, its Market and the Buyers' Counterparty rows are written by the world's seeds (no owner routine writes them); the revision that states Channel B2B public is appended by SQL because the Registry's latest revise routine stores no publicPublicationChannels (owner Storefront Registry, #2244)",
            "the Buyers' grants: Customer Context's own grant and revoke services run in the test process over Core's real portal writes, not the owner's Action through the Shell (#1932, #2113)",
            "the Buyers' sessions, which the browser holds as the BFF's cookie after the realm's own sign-in (the injected-session helper `sessionOf`; lane B3 swaps it for the portal's sign-in page)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "DECISIVE"
        },
        {
          "level": "Composed run, browser to owners: counterparty.purchase.prepare revoked between the page and the write and from an old tab, counterparty.cart.read revoked, no Guest fallback",
          "observed": "a prepare grant revoked between the page and the write refuses the add (no Cart written, the Cart still readable); revoked from an old tab it refuses the change with 403 and the line stays; a read grant revoked shows the Cart as forbidden and does not turn the Buyer into a Guest [D24 calls of the backend: GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 403; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/6fd53056-659c-41cc-8943-382349ad709a -> 403; GET /carts/current -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/availability -> 200; GET /b2b-products/f5a82bf2-1605-414d-b67a-6e93ce1d365f/variants/7d62871a-2041-4d95-8014-80a7daa7568c/price -> 200; POST /carts/current/lines -> 200; GET /carts/current -> 200; GET /carts/current -> 403]",
          "realServices": [
            "Chromium (Playwright)",
            "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
            "Shell gateway",
            "Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart",
            "Storefront Registry (host, language and address Actions)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state, the Assortment rules for the B2B application and Market: the world's substitutedSeeds)",
            "the B2B Storefront application, its Market and the Buyers' Counterparty rows are written by the world's seeds (no owner routine writes them); the revision that states Channel B2B public is appended by SQL because the Registry's latest revise routine stores no publicPublicationChannels (owner Storefront Registry, #2244)",
            "the Buyers' grants: Customer Context's own grant and revoke services run in the test process over Core's real portal writes, not the owner's Action through the Shell (#1932, #2113)",
            "the Buyers' sessions, which the browser holds as the BFF's cookie after the realm's own sign-in (the injected-session helper `sessionOf`; lane B3 swaps it for the portal's sign-in page)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "DECISIVE"
        }
      ],
      "realServices": [
        "Chromium (Playwright)",
        "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
        "Shell gateway",
        "Commerce Storefront API edge (D24, a process)",
        "Customer Context",
        "Market Catalog",
        "Catalog",
        "Assortment",
        "Availability",
        "Inventory",
        "Pricing",
        "Payment Term Catalog",
        "TAX",
        "Commerce Cart",
        "Storefront Registry (host, language and address Actions)",
        "PostgreSQL",
        "SpiceDB"
      ],
      "step": "revocation and change of rights stop access at once",
      "substitutes": [
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
        "the customer's session, which the browser holds as the BFF's cookie after the realm's own sign-in (no sign-in page exists in the reference Storefront)",
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state, the Assortment rules for the B2B application and Market: the world's substitutedSeeds)",
        "the B2B Storefront application, its Market and the Buyers' Counterparty rows are written by the world's seeds (no owner routine writes them); the revision that states Channel B2B public is appended by SQL because the Registry's latest revise routine stores no publicPublicationChannels (owner Storefront Registry, #2244)",
        "the Buyers' grants: Customer Context's own grant and revoke services run in the test process over Core's real portal writes, not the owner's Action through the Shell (#1932, #2113)",
        "the Buyers' sessions, which the browser holds as the BFF's cookie after the realm's own sign-in (the injected-session helper `sessionOf`; lane B3 swaps it for the portal's sign-in page)"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I2-RETAIL-COUNTERPARTY",
      "expected": "Guest to Retail moves an empty target, asks for an explicit choice for two non-empty Carts, merges nothing and closes the source only on a transfer",
      "observed": "[SUBSTITUTED, supporting] Cart owner on PostgreSQL: the transfer, the choice, the empty cases and the price baseline: 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: moves a Guest Cart into a missing Retail Cart | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: uses an empty Retail Cart | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: asks for a choice when both Carts hold content | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: transfers nothing for an empty Guest Cart | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: keeps the price the Guest accepted as the baseline\n[SUBSTITUTED, supporting] Cart owner on PostgreSQL: the transfer on the receipt of the real verification: 1 passed in cart-integration:tests/integration/cart-transfer-receipt-postgres.test.ts: moves the Guest Cart on the receipt of the real verification\n[SUBSTITUTED, supporting] Transfer on live owners, both authorities in one request: moves into a missing Retail Cart, asks for a choice when both hold content and merges nothing, KEEP_RETAIL and USE_GUEST: 1 passed in composed-world:tests/integration/commerce-storefront-cart-retail-journey.test.ts: transfers a Guest Cart into the customer’s Cart\n[BLOCKED_UPSTREAM] A changed price after the transfer on live owners: declared by the plan; not probed in this run. the transfer runs on live owners, but no run changes the price (through Pricing's own revise-price Action, helper commerce-storefront-price-revision.ts) between the Guest add and the transfer, so a changed price after the transfer and its confirmation are not driven\n[BLOCKED_UPSTREAM] Composed run, browser to owners: POST /carts/current/transfer with both authorities from a browser: declared by the plan; not probed in this run. no journey of the cart browser suites drives this yet: POST /carts/current/transfer with both authorities from a browser",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: the transfer, the choice, the empty cases and the price baseline",
          "observed": "1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: moves a Guest Cart into a missing Retail Cart | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: uses an empty Retail Cart | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: asks for a choice when both Carts hold content | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: transfers nothing for an empty Guest Cart | 1 passed in cart-integration:tests/integration/cart-transfer-postgres.test.ts: keeps the price the Guest accepted as the baseline",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Cart owner on PostgreSQL: the transfer on the receipt of the real verification",
          "observed": "1 passed in cart-integration:tests/integration/cart-transfer-receipt-postgres.test.ts: moves the Guest Cart on the receipt of the real verification",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Transfer on live owners, both authorities in one request: moves into a missing Retail Cart, asks for a choice when both hold content and merges nothing, KEEP_RETAIL and USE_GUEST",
          "observed": "1 passed in composed-world:tests/integration/commerce-storefront-cart-retail-journey.test.ts: transfers a Guest Cart into the customer’s Cart",
          "realServices": [
            "production Shell gateway and the Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart (Actions and Reads, PostgreSQL with RLS and the runtime role)",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
            "the transport of the owner's binding: Customer Context's own bind service runs in the test process over Core's real portal writes, so Core itself assigns the customer's roles (the Cart's, the admitting owners', Pricing's, Privacy's, Order's, the Retail customer's) and the journey reads them back from Core's access tables; the owner's Action is not driven through the Storefront workload and the Shell, and the tenant's access scopes and release are written the way bootstrap writes them (W66, #1932, #2113)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "blocker": {
            "issues": [1934, 898],
            "owner": "Composed-world acceptance driver (the cart browser suites of apps/shell-super-app/tests/integration)",
            "reason": "the transfer runs on live owners, but no run changes the price (through Pricing's own revise-price Action, helper commerce-storefront-price-revision.ts) between the Guest add and the transfer, so a changed price after the transfer and its confirmation are not driven"
          },
          "level": "A changed price after the transfer on live owners",
          "observed": "declared by the plan; not probed in this run. the transfer runs on live owners, but no run changes the price (through Pricing's own revise-price Action, helper commerce-storefront-price-revision.ts) between the Guest add and the transfer, so a changed price after the transfer and its confirmation are not driven",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM",
          "role": "DECISIVE"
        },
        {
          "blocker": {
            "issues": [1974, 2004],
            "owner": "Composed-world acceptance driver (the cart browser suites of apps/shell-super-app/tests/integration)",
            "reason": "no journey of the cart browser suites drives this yet: POST /carts/current/transfer with both authorities from a browser"
          },
          "level": "Composed run, browser to owners: POST /carts/current/transfer with both authorities from a browser",
          "observed": "declared by the plan; not probed in this run. no journey of the cart browser suites drives this yet: POST /carts/current/transfer with both authorities from a browser",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM",
          "role": "DECISIVE"
        }
      ],
      "realServices": [],
      "step": "Guest to Retail transition asks for a choice and merges nothing (#1934)",
      "substitutes": [],
      "verdict": "BLOCKED_UPSTREAM"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I2-RETAIL-COUNTERPARTY",
      "expected": "the own Cart restores on another device by authority; a CLOSED Cart stays closed and a foreign CartRef is not found",
      "observed": "[SUBSTITUTED, supporting] Cart owner on PostgreSQL: restoration by authority, reads write nothing: 1 passed in cart-integration:tests/integration/cart-lifecycle-postgres.test.ts: restores by authority, keeps a CLOSED Cart closed and a foreign CartRef unfound | 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: reads no Cart, an unavailable owner, and the Cart of one holder only\n[SUBSTITUTED] Composed run, browser to owners: a second device with the same Principal: quantity changed to 3 and kept over a reload; a second device with the same session restored the own Cart; removing the last line left the owner’s empty Cart, also on return [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/5561d443-e4b4-4d56-9f26-f05d4622fc76 -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; DELETE /carts/current/lines/4c8eaffd-22f9-4c6b-87ef-498ddd3ee029 -> 204; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: restoration by authority, reads write nothing",
          "observed": "1 passed in cart-integration:tests/integration/cart-lifecycle-postgres.test.ts: restores by authority, keeps a CLOSED Cart closed and a foreign CartRef unfound | 1 passed in cart-integration:tests/integration/cart-customer-change-postgres.test.ts: reads no Cart, an unavailable owner, and the Cart of one holder only",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "level": "Composed run, browser to owners: a second device with the same Principal",
          "observed": "quantity changed to 3 and kept over a reload; a second device with the same session restored the own Cart; removing the last line left the owner’s empty Cart, also on return [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/5561d443-e4b4-4d56-9f26-f05d4622fc76 -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; DELETE /carts/current/lines/4c8eaffd-22f9-4c6b-87ef-498ddd3ee029 -> 204; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]",
          "realServices": [
            "Chromium (Playwright)",
            "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
            "production Shell gateway and the Commerce Storefront API edge (D24, a process)",
            "Customer Context",
            "Market Catalog",
            "Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart (Actions and Reads, PostgreSQL with RLS and the runtime role)",
            "PostgreSQL",
            "SpiceDB",
            "Storefront Registry (host, language and address Actions)"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
            "the customer's session, which the browser holds as the BFF's cookie after the realm's own sign-in (no sign-in page exists in the reference Storefront)",
            "the customer's Cart portal capabilities (commerce.cart.*, the admit-purchase-candidate Reads, issue-purchase-purpose-context): the browser world still grants them through the test role access; the composed Retail and Buyer journeys no longer do (W66), the browser world is the Guest/browser lane's"
          ],
          "verdict": "SUBSTITUTED",
          "role": "DECISIVE"
        }
      ],
      "realServices": [
        "Chromium (Playwright)",
        "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
        "production Shell gateway and the Commerce Storefront API edge (D24, a process)",
        "Customer Context",
        "Market Catalog",
        "Catalog",
        "Assortment",
        "Availability",
        "Inventory",
        "Pricing",
        "Payment Term Catalog",
        "TAX",
        "Commerce Cart (Actions and Reads, PostgreSQL with RLS and the runtime role)",
        "PostgreSQL",
        "SpiceDB",
        "Storefront Registry (host, language and address Actions)"
      ],
      "step": "the own Cart is restored on another device",
      "substitutes": [
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
        "the customer's session, which the browser holds as the BFF's cookie after the realm's own sign-in (no sign-in page exists in the reference Storefront)",
        "the customer's Cart portal capabilities (commerce.cart.*, the admit-purchase-candidate Reads, issue-purchase-purpose-context): the browser world still grants them through the test role access; the composed Retail and Buyer journeys no longer do (W66), the browser world is the Guest/browser lane's"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I2-RETAIL-COUNTERPARTY",
      "expected": "Repeat Order creates a Cart per source line with both quantities, replaces only a confirmed exact revision, retries to the same result and keeps the Cart on zero or conflict",
      "observed": "[SUBSTITUTED, supporting] Cart owner on PostgreSQL: the repeat intent, its lines, the replacement and the race: 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: creates a Cart best-effort with one result per source line | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: changes a line only through Catalog Quantity Normalization | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: inserts nothing and keeps the original Cart when no line can be repeated | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: replaces an OPEN Cart only on the confirmation of that exact Cart and revision | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: lets exactly one of two racing repeats of one intent create a Cart\n[BLOCKED_UPSTREAM] Repeat Order from a recorded Order through the Cart's own Action: declared by the plan; not probed in this run. no composed Repeat Order run exists: production has no recorded Order history to repeat from (#336), so the line results, the replacement and the lost-reply race of a repeat are proven only by the Cart owner tests\n[BLOCKED_UPSTREAM] Composed run, browser to owners: Repeat Order from the customer history through the Action and the resulting Cart: declared by the plan; not probed in this run. no journey of the cart browser suites drives this yet: Repeat Order from the customer history through the Action and the resulting Cart",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: the repeat intent, its lines, the replacement and the race",
          "observed": "1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: creates a Cart best-effort with one result per source line | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: changes a line only through Catalog Quantity Normalization | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: inserts nothing and keeps the original Cart when no line can be repeated | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: replaces an OPEN Cart only on the confirmation of that exact Cart and revision | 1 passed in cart-integration:tests/integration/cart-repeat-postgres.test.ts: lets exactly one of two racing repeats of one intent create a Cart",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED",
          "role": "SUPPORTING"
        },
        {
          "blocker": {
            "issues": [1976, 336],
            "owner": "Order history (#336): no production source of an Order to repeat; the Customer Context RepeatCartOwner is bound to the Cart's answer of the very repeat",
            "reason": "no composed Repeat Order run exists: production has no recorded Order history to repeat from (#336), so the line results, the replacement and the lost-reply race of a repeat are proven only by the Cart owner tests"
          },
          "level": "Repeat Order from a recorded Order through the Cart's own Action",
          "observed": "declared by the plan; not probed in this run. no composed Repeat Order run exists: production has no recorded Order history to repeat from (#336), so the line results, the replacement and the lost-reply race of a repeat are proven only by the Cart owner tests",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM",
          "role": "DECISIVE"
        },
        {
          "blocker": {
            "issues": [1974, 2004],
            "owner": "Composed-world acceptance driver (the cart browser suites of apps/shell-super-app/tests/integration)",
            "reason": "no journey of the cart browser suites drives this yet: Repeat Order from the customer history through the Action and the resulting Cart"
          },
          "level": "Composed run, browser to owners: Repeat Order from the customer history through the Action and the resulting Cart",
          "observed": "declared by the plan; not probed in this run. no journey of the cart browser suites drives this yet: Repeat Order from the customer history through the Action and the resulting Cart",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM",
          "role": "DECISIVE"
        }
      ],
      "realServices": [],
      "step": "Repeat Order through the Customer Context Action, input and resulting Cart",
      "substitutes": [],
      "verdict": "BLOCKED_UPSTREAM"
    }
  ]
}
```
