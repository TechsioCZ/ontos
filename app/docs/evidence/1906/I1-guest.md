# I1-GUEST — evidence for #1997 (E29 Cart, #1915)

- SHA: `ea52f9db3927f050a2a795df4c1769b1f6222ca5` (`git rev-parse HEAD` of the clean tree the run was made on)
- Command: `cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I1-GUEST`
- Scope: local run on the developer machine; no cloud, no deployment; the PostgreSQL and SpiceDB it was given are named in the run-environment file of this folder
- Steps: 0 FAIL, 2 BLOCKED_UPSTREAM, 0 NOT_RUN, 6 SUBSTITUTED, 0 PASS
- Parts: 0 FAIL, 3 BLOCKED_UPSTREAM, 0 NOT_RUN, 25 SUBSTITUTED, 1 PASS

PASS needs real services only. A SUBSTITUTED step ran, but a scripted owner or transport stood in, and never
counts as a PASS. A BLOCKED_UPSTREAM part names the owner and issues that owe the missing piece.
The rules and Gherkin are those of #1997; its comments are binding.

### SUBSTITUTED — public detail and empty read create no Cart

- Expected: no Cart exists after browsing or an empty read; the empty read asks no owner
- Real services: Shell gateway; Commerce Storefront API edge; Customer Context; Catalog; Market Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; PostgreSQL; SpiceDB; D24 Storefront API edge code (in process); commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Commerce Storefront API edge (D24, a process); Storefront Registry (host, language and address Actions)
- Substitutes: no browser and no reference Storefront BFF; public product detail is not part of this run; every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run; Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost)
- Observed:
  - **SUBSTITUTED** Composed world (E29 world lane w38, journey w49), edge to the real Cart without a browser: a visitor's empty read answers NO_OPEN_CART from the real Cart; the first add, read back, retry, conflict, change and removal then run through the real owners: 1 passed in tests/integration/commerce-storefront-cart-journey.test.ts: reads an empty Cart, adds a line
  - **SUBSTITUTED** D24 edge: an empty read answers no Cart and creates nothing: 1 passed in tests/unit/carts.test.ts: answers no Cart to a visitor with no Guest session
  - **SUBSTITUTED** Cart owner on PostgreSQL: browsing and a rejected add create no Cart: 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: creates no Cart for a rejected first addition and none for browsing
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): public product detail and empty Cart read by a visitor in a browser: the Product page shows “Fixture product 1 cs-CZ”; the Cart screen says “Košík je prázdný. Přidejte produkt.”; D24 answered 200 NO_OPEN_CART [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; GET /contents -> 200; GET /carts/current -> 200]

### SUBSTITUTED — first add in one request issues Guest continuity and creates one OPEN Cart

- Expected: one request issues the Guest continuity and opens exactly one OPEN Cart with the requested quantity
- Real services: D24 Storefront API edge code (in process); commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run; Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost)
- Observed:
  - **SUBSTITUTED** D24 edge: Guest continuity is issued inside the first add: 1 passed in tests/unit/carts.test.ts: issues the Guest continuity inside the first add
  - **SUBSTITUTED** Cart owner on PostgreSQL: the first admitted addition opens one Cart: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: opens the Cart on the first admitted addition
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): first add from the reference Storefront through its BFF: Guest first add: added; the Cart shows the line and its price (Váš košíkFixture product 1 cs-CZČástka: 100,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní100,00 KčDaň21,00 KčDopravaZatím není známá; není zdarmaCena s DPH (bez dopravy)121,00 KčKošík je př) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200]

### SUBSTITUTED — Guest Cart cycle to READY: change, remove, add again, readiness and Checkout entry while the Cart stays OPEN

- Expected: the Cart shows the line, its price, the merchandise Tax and its readiness; change, remove the last line, add again; READY; Continue answers ENTER and the Cart stays OPEN
- Real services: Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost)
- Observed:
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): add, quantity 3, remove the last line, add again, READY, Continue (Checkout entry): Guest: add (CREATED), the Cart shows the line, 100,00 Kč and “Košík je připraven k pokračování.”; quantity 3 saved; the last line removed (empty OPEN Cart); the same product added again; READY; Continue → D24 200 entry ALLOWED, the Cart owner answered ENTER, the Cart stays OPEN at revision 4 (unchanged by the entry) [D24 calls of the backend: none]
  - **SUBSTITUTED** Composed run, browser to owners: the Cart screen states the merchandise Tax D24 states (Cart Readiness READY): the page shows the line, its price, the Tax 21.00 CZK D24 stated, shipping not free and READY [D24 calls of the backend: none]

### BLOCKED_UPSTREAM — rejected first add without price, Assortment PURCHASE or Availability creates no Cart, also directly through the API

- Expected: an add without price, Assortment PURCHASE or Availability is refused, creates no Cart, also called directly
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; D24 Storefront API edge code (in process); Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run; owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost)
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: a refused or unverifiable first add creates no Cart: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: creates no Cart when the first addition is refused or cannot be verified
  - **SUBSTITUTED** D24 edge: an add stops at the owner that refuses and writes nothing: 6 passed in tests/unit/carts.test.ts: stops the add at
  - **BLOCKED_UPSTREAM** Live Availability CART_PREPARATION: declared by the plan; not probed in this run. Availability never answers AVAILABLE for a Cart preparation, so no summed-demand stock proof exists live
    - Blocked by: Availability (#1954: CART_PREPARATION live; contract marked OWNER SIGN-OFF REQUIRED) (issues #1954)
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a direct request to D24 and the UI message of the refusal: Assortment refused the PURCHASE (INELIGIBLE); the page said “Produkt nelze ve vašem nákupním kontextu koupit, proto nebyl přidán.”; the same request sent straight to D24 answered 422 ACTION_INVALID_INPUT; the Cart screen still says “Košík je prázdný. Přidejte produkt.” [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 422; GET /contents -> 200; GET /carts/current -> 200]

### SUBSTITUTED — change, reload, remove last line and return to the same OPEN Cart

- Expected: the same OPEN Cart after change, reload, removal of the last line and return
- Real services: D24 Storefront API edge code (in process); commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run; Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost)
- Observed:
  - **SUBSTITUTED** D24 edge: a change and a removal as one request each: 1 passed in tests/unit/carts.test.ts: changes one line at the revision read now | 1 passed in tests/unit/carts.test.ts: removes one line with 204
  - **SUBSTITUTED** Cart owner on PostgreSQL: the last removal leaves the same empty OPEN Cart: 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: keeps the same OPEN Cart after the last removal and closes finally
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): change, reload and removal in a browser session: quantity changed to 3 and kept over a reload; removing the last line left the owner’s empty Cart, also on return [D24 calls of the backend: none]

### SUBSTITUTED — a second session with the Cart reference reads and changes nothing

- Expected: a second Guest session with the CartRef reads and changes nothing and the first Cart keeps its revision
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; D24 Storefront API edge code (in process); Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run; owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost)
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: Guest sessions and CartRefs isolate: 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: isolates independent Buyers, Guest sessions, Storefronts and Markets
  - **SUBSTITUTED** Cart owner on PostgreSQL: one session never replays the effect of another: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: never replays the effect of one Guest session to another Guest session
  - **SUBSTITUTED** D24 edge: another holder gets the answer of no Cart: 1 passed in tests/unit/carts.test.ts: answers the same for a Cart of another holder as for no Cart
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): two real browser sessions against one CartRef: a second browser without the Guest cookie sees no Cart [D24 calls of the backend: none]

### SUBSTITUTED — lost, revoked and expired session, and the 30 day boundary of #1978

- Expected: a lost, revoked or expired session restores nothing; exactly 30 days closes the Guest Cart for good
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; D24 Storefront API edge code (in process); Customer Context Guest session service and issue-guest-session Action; Core Action runtime with a redeemed signed Gateway assertion; PostgreSQL 18; Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run; owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost); the Guest session ended by Customer Context's own `revoke_guest_session` routine called by SQL under the owner's scope (the staff Action's admission is not used); the stored clock of the Cart's inactivity aged by exact seconds with SQL (the only way to move a real clock; the Cart's own aging helper does the same)
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: the 30 day boundary and the clock of intent: 1 passed in tests/integration/cart-lifecycle-postgres.test.ts: closes a Guest Cart exactly at 30 days | 1 passed in tests/integration/cart-lifecycle-postgres.test.ts: moves the clock only on a successful change of intent
  - **SUBSTITUTED** D24 edge: a session that is no longer Current is no Cart, never an error: 1 passed in tests/unit/carts.test.ts: refuses the Cart of a Guest session that is no longer Current
  - **PASS** Guest session service through the real Action runtime: issue, verify, replace, replay, expire, revoke (#1931): 1 passed in tests/integration/guest-session-action-postgres.test.ts: every test | 1 passed in tests/integration/guest-session-postgres.test.ts: every test
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): session cookie lost and revoked in a browser: with the Guest cookie gone the Cart screen says the Cart is empty, never an error [D24 calls of the backend: none]
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): the Guest session ended by Customer Context's own routine; the Cart is not shown, an earlier stored reply is not replayed, a new visitor gets nothing: after Customer Context's own routine ended the Guest session the page showed no Cart (0 lines) and a new visitor saw none; a replay of the first add presenting the ended session was answered 409 ({"_tag":"StorefrontConflictProblem","detail":"Tento požadavek už byl použit pro ), the same key with no session 403, and reading with the ended session 200 ({"state":"NO_OPEN_CART"}) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a Guest Cart one second short of 30 days is still shown; past 30 days it is no open Cart: a Guest Cart aged to 30 days minus 5 seconds was still shown with its line; aged past 30 days the owner read no open Cart (D24 200 NO_OPEN_CART) and the page said “Váš košíkKošík je prázdný. Přidejte produkt.Opakovat objednávkuObjednávku, kterou chcete opakovat, otevřete z historie s”; the owner's row stays OPEN until the next write or the sweep settles it, which a read never does (the page has no “expired” wording: the owner answers “no open Cart”, not CART_EXPIRED) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]

### BLOCKED_UPSTREAM — ambiguous Market Resolution asks for a choice (SELECTION_REQUIRED)

- Expected: an ambiguous Market Resolution asks for a choice (SELECTION_REQUIRED) and writes nothing
- Real services: D24 Storefront API edge code (in process)
- Substitutes: every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run
- Observed:
  - **SUBSTITUTED** D24 edge: SELECTION_REQUIRED, never a guess: 1 passed in tests/unit/carts.test.ts: refuses with SELECTION_REQUIRED, never a guess
  - **BLOCKED_UPSTREAM** Market selection (SELECTION_REQUIRED) through the real edge and Market Catalog in the composed world: declared by the plan; not probed in this run. the world seeds one Market for the Storefront; the ambiguity (two eligible Markets) and the choice were not driven in this lane
    - Blocked by: Composed-world driver (the production purchase-purpose Market eligibility is wired: the Guest asks Market Catalog, a signed-in customer opens the sealed Market reference); no composed run seeds an ambiguous Market (issues #346, #1930)
  - **BLOCKED_UPSTREAM** Composed run, browser to owners: the Market choice in the reference Storefront: declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step
    - Blocked by: Composed-world acceptance driver (reference Storefront BFF and a browser against the world of apps/shell-super-app/tests/support/commerce-storefront-world.ts) (issues #1974, #2004)

```json acceptance-evidence
{
  "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I1-GUEST",
  "scenario": "I1-GUEST",
  "sha": "ea52f9db3927f050a2a795df4c1769b1f6222ca5",
  "steps": [
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I1-GUEST",
      "expected": "no Cart exists after browsing or an empty read; the empty read asks no owner",
      "observed": "[SUBSTITUTED] Composed world (E29 world lane w38, journey w49), edge to the real Cart without a browser: a visitor's empty read answers NO_OPEN_CART from the real Cart; the first add, read back, retry, conflict, change and removal then run through the real owners: 1 passed in tests/integration/commerce-storefront-cart-journey.test.ts: reads an empty Cart, adds a line\n[SUBSTITUTED] D24 edge: an empty read answers no Cart and creates nothing: 1 passed in tests/unit/carts.test.ts: answers no Cart to a visitor with no Guest session\n[SUBSTITUTED] Cart owner on PostgreSQL: browsing and a rejected add create no Cart: 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: creates no Cart for a rejected first addition and none for browsing\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): public product detail and empty Cart read by a visitor in a browser: the Product page shows “Fixture product 1 cs-CZ”; the Cart screen says “Košík je prázdný. Přidejte produkt.”; D24 answered 200 NO_OPEN_CART [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; GET /contents -> 200; GET /carts/current -> 200]",
      "parts": [
        {
          "level": "Composed world (E29 world lane w38, journey w49), edge to the real Cart without a browser: a visitor's empty read answers NO_OPEN_CART from the real Cart; the first add, read back, retry, conflict, change and removal then run through the real owners",
          "observed": "1 passed in tests/integration/commerce-storefront-cart-journey.test.ts: reads an empty Cart, adds a line",
          "realServices": [
            "Shell gateway",
            "Commerce Storefront API edge",
            "Customer Context",
            "Catalog",
            "Market Catalog",
            "Assortment",
            "Availability",
            "Inventory",
            "Pricing",
            "Payment Term Catalog",
            "TAX",
            "Commerce Cart",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "no browser and no reference Storefront BFF",
            "public product detail is not part of this run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: an empty read answers no Cart and creates nothing",
          "observed": "1 passed in tests/unit/carts.test.ts: answers no Cart to a visitor with no Guest session",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Cart owner on PostgreSQL: browsing and a rejected add create no Cart",
          "observed": "1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: creates no Cart for a rejected first addition and none for browsing",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): public product detail and empty Cart read by a visitor in a browser",
          "observed": "the Product page shows “Fixture product 1 cs-CZ”; the Cart screen says “Košík je prázdný. Přidejte produkt.”; D24 answered 200 NO_OPEN_CART [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; GET /contents -> 200; GET /carts/current -> 200]",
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
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
          ],
          "verdict": "SUBSTITUTED"
        }
      ],
      "realServices": [
        "Shell gateway",
        "Commerce Storefront API edge",
        "Customer Context",
        "Catalog",
        "Market Catalog",
        "Assortment",
        "Availability",
        "Inventory",
        "Pricing",
        "Payment Term Catalog",
        "TAX",
        "Commerce Cart",
        "PostgreSQL",
        "SpiceDB",
        "D24 Storefront API edge code (in process)",
        "commerce.cart services and Actions",
        "PostgreSQL 18 with RLS and the runtime role",
        "Chromium (Playwright)",
        "reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials",
        "Commerce Storefront API edge (D24, a process)",
        "Storefront Registry (host, language and address Actions)"
      ],
      "step": "public detail and empty read create no Cart",
      "substitutes": [
        "no browser and no reference Storefront BFF",
        "public product detail is not part of this run",
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run",
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I1-GUEST",
      "expected": "one request issues the Guest continuity and opens exactly one OPEN Cart with the requested quantity",
      "observed": "[SUBSTITUTED] D24 edge: Guest continuity is issued inside the first add: 1 passed in tests/unit/carts.test.ts: issues the Guest continuity inside the first add\n[SUBSTITUTED] Cart owner on PostgreSQL: the first admitted addition opens one Cart: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: opens the Cart on the first admitted addition\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): first add from the reference Storefront through its BFF: Guest first add: added; the Cart shows the line and its price (Váš košíkFixture product 1 cs-CZČástka: 100,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní100,00 KčDaň21,00 KčDopravaZatím není známá; není zdarmaCena s DPH (bez dopravy)121,00 KčKošík je př) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200]",
      "parts": [
        {
          "level": "D24 edge: Guest continuity is issued inside the first add",
          "observed": "1 passed in tests/unit/carts.test.ts: issues the Guest continuity inside the first add",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Cart owner on PostgreSQL: the first admitted addition opens one Cart",
          "observed": "1 passed in tests/integration/cart-customer-change-postgres.test.ts: opens the Cart on the first admitted addition",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): first add from the reference Storefront through its BFF",
          "observed": "Guest first add: added; the Cart shows the line and its price (Váš košíkFixture product 1 cs-CZČástka: 100,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní100,00 KčDaň21,00 KčDopravaZatím není známá; není zdarmaCena s DPH (bez dopravy)121,00 KčKošík je př) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200]",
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
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
          ],
          "verdict": "SUBSTITUTED"
        }
      ],
      "realServices": [
        "D24 Storefront API edge code (in process)",
        "commerce.cart services and Actions",
        "PostgreSQL 18 with RLS and the runtime role",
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
      "step": "first add in one request issues Guest continuity and creates one OPEN Cart",
      "substitutes": [
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run",
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I1-GUEST",
      "expected": "the Cart shows the line, its price, the merchandise Tax and its readiness; change, remove the last line, add again; READY; Continue answers ENTER and the Cart stays OPEN",
      "observed": "[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): add, quantity 3, remove the last line, add again, READY, Continue (Checkout entry): Guest: add (CREATED), the Cart shows the line, 100,00 Kč and “Košík je připraven k pokračování.”; quantity 3 saved; the last line removed (empty OPEN Cart); the same product added again; READY; Continue → D24 200 entry ALLOWED, the Cart owner answered ENTER, the Cart stays OPEN at revision 4 (unchanged by the entry) [D24 calls of the backend: none]\n[SUBSTITUTED] Composed run, browser to owners: the Cart screen states the merchandise Tax D24 states (Cart Readiness READY): the page shows the line, its price, the Tax 21.00 CZK D24 stated, shipping not free and READY [D24 calls of the backend: none]",
      "parts": [
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): add, quantity 3, remove the last line, add again, READY, Continue (Checkout entry)",
          "observed": "Guest: add (CREATED), the Cart shows the line, 100,00 Kč and “Košík je připraven k pokračování.”; quantity 3 saved; the last line removed (empty OPEN Cart); the same product added again; READY; Continue → D24 200 entry ALLOWED, the Cart owner answered ENTER, the Cart stays OPEN at revision 4 (unchanged by the entry) [D24 calls of the backend: none]",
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
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, browser to owners: the Cart screen states the merchandise Tax D24 states (Cart Readiness READY)",
          "observed": "the page shows the line, its price, the Tax 21.00 CZK D24 stated, shipping not free and READY [D24 calls of the backend: none]",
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
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
          ],
          "verdict": "SUBSTITUTED"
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
      "step": "Guest Cart cycle to READY: change, remove, add again, readiness and Checkout entry while the Cart stays OPEN",
      "substitutes": [
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I1-GUEST",
      "expected": "an add without price, Assortment PURCHASE or Availability is refused, creates no Cart, also called directly",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: a refused or unverifiable first add creates no Cart: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: creates no Cart when the first addition is refused or cannot be verified\n[SUBSTITUTED] D24 edge: an add stops at the owner that refuses and writes nothing: 6 passed in tests/unit/carts.test.ts: stops the add at\n[BLOCKED_UPSTREAM] Live Availability CART_PREPARATION: declared by the plan; not probed in this run. Availability never answers AVAILABLE for a Cart preparation, so no summed-demand stock proof exists live\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a direct request to D24 and the UI message of the refusal: Assortment refused the PURCHASE (INELIGIBLE); the page said “Produkt nelze ve vašem nákupním kontextu koupit, proto nebyl přidán.”; the same request sent straight to D24 answered 422 ACTION_INVALID_INPUT; the Cart screen still says “Košík je prázdný. Přidejte produkt.” [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 422; GET /contents -> 200; GET /carts/current -> 200]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: a refused or unverifiable first add creates no Cart",
          "observed": "1 passed in tests/integration/cart-customer-change-postgres.test.ts: creates no Cart when the first addition is refused or cannot be verified",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: an add stops at the owner that refuses and writes nothing",
          "observed": "6 passed in tests/unit/carts.test.ts: stops the add at",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "blocker": {
            "issues": [1954],
            "owner": "Availability (#1954: CART_PREPARATION live; contract marked OWNER SIGN-OFF REQUIRED)",
            "reason": "Availability never answers AVAILABLE for a Cart preparation, so no summed-demand stock proof exists live"
          },
          "level": "Live Availability CART_PREPARATION",
          "observed": "declared by the plan; not probed in this run. Availability never answers AVAILABLE for a Cart preparation, so no summed-demand stock proof exists live",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a direct request to D24 and the UI message of the refusal",
          "observed": "Assortment refused the PURCHASE (INELIGIBLE); the page said “Produkt nelze ve vašem nákupním kontextu koupit, proto nebyl přidán.”; the same request sent straight to D24 answered 422 ACTION_INVALID_INPUT; the Cart screen still says “Košík je prázdný. Přidejte produkt.” [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 422; GET /contents -> 200; GET /carts/current -> 200]",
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
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
          ],
          "verdict": "SUBSTITUTED"
        }
      ],
      "realServices": [
        "commerce.cart services and Actions",
        "PostgreSQL 18 with RLS and the runtime role",
        "D24 Storefront API edge code (in process)",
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
      "step": "rejected first add without price, Assortment PURCHASE or Availability creates no Cart, also directly through the API",
      "substitutes": [
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run",
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
      ],
      "verdict": "BLOCKED_UPSTREAM"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I1-GUEST",
      "expected": "the same OPEN Cart after change, reload, removal of the last line and return",
      "observed": "[SUBSTITUTED] D24 edge: a change and a removal as one request each: 1 passed in tests/unit/carts.test.ts: changes one line at the revision read now | 1 passed in tests/unit/carts.test.ts: removes one line with 204\n[SUBSTITUTED] Cart owner on PostgreSQL: the last removal leaves the same empty OPEN Cart: 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: keeps the same OPEN Cart after the last removal and closes finally\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): change, reload and removal in a browser session: quantity changed to 3 and kept over a reload; removing the last line left the owner’s empty Cart, also on return [D24 calls of the backend: none]",
      "parts": [
        {
          "level": "D24 edge: a change and a removal as one request each",
          "observed": "1 passed in tests/unit/carts.test.ts: changes one line at the revision read now | 1 passed in tests/unit/carts.test.ts: removes one line with 204",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Cart owner on PostgreSQL: the last removal leaves the same empty OPEN Cart",
          "observed": "1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: keeps the same OPEN Cart after the last removal and closes finally",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): change, reload and removal in a browser session",
          "observed": "quantity changed to 3 and kept over a reload; removing the last line left the owner’s empty Cart, also on return [D24 calls of the backend: none]",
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
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
          ],
          "verdict": "SUBSTITUTED"
        }
      ],
      "realServices": [
        "D24 Storefront API edge code (in process)",
        "commerce.cart services and Actions",
        "PostgreSQL 18 with RLS and the runtime role",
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
      "step": "change, reload, remove last line and return to the same OPEN Cart",
      "substitutes": [
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run",
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I1-GUEST",
      "expected": "a second Guest session with the CartRef reads and changes nothing and the first Cart keeps its revision",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: Guest sessions and CartRefs isolate: 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: isolates independent Buyers, Guest sessions, Storefronts and Markets\n[SUBSTITUTED] Cart owner on PostgreSQL: one session never replays the effect of another: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: never replays the effect of one Guest session to another Guest session\n[SUBSTITUTED] D24 edge: another holder gets the answer of no Cart: 1 passed in tests/unit/carts.test.ts: answers the same for a Cart of another holder as for no Cart\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): two real browser sessions against one CartRef: a second browser without the Guest cookie sees no Cart [D24 calls of the backend: none]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: Guest sessions and CartRefs isolate",
          "observed": "1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: isolates independent Buyers, Guest sessions, Storefronts and Markets",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Cart owner on PostgreSQL: one session never replays the effect of another",
          "observed": "1 passed in tests/integration/cart-customer-change-postgres.test.ts: never replays the effect of one Guest session to another Guest session",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: another holder gets the answer of no Cart",
          "observed": "1 passed in tests/unit/carts.test.ts: answers the same for a Cart of another holder as for no Cart",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): two real browser sessions against one CartRef",
          "observed": "a second browser without the Guest cookie sees no Cart [D24 calls of the backend: none]",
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
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
          ],
          "verdict": "SUBSTITUTED"
        }
      ],
      "realServices": [
        "commerce.cart services and Actions",
        "PostgreSQL 18 with RLS and the runtime role",
        "D24 Storefront API edge code (in process)",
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
      "step": "a second session with the Cart reference reads and changes nothing",
      "substitutes": [
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run",
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I1-GUEST",
      "expected": "a lost, revoked or expired session restores nothing; exactly 30 days closes the Guest Cart for good",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: the 30 day boundary and the clock of intent: 1 passed in tests/integration/cart-lifecycle-postgres.test.ts: closes a Guest Cart exactly at 30 days | 1 passed in tests/integration/cart-lifecycle-postgres.test.ts: moves the clock only on a successful change of intent\n[SUBSTITUTED] D24 edge: a session that is no longer Current is no Cart, never an error: 1 passed in tests/unit/carts.test.ts: refuses the Cart of a Guest session that is no longer Current\n[PASS] Guest session service through the real Action runtime: issue, verify, replace, replay, expire, revoke (#1931): 1 passed in tests/integration/guest-session-action-postgres.test.ts: every test | 1 passed in tests/integration/guest-session-postgres.test.ts: every test\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): session cookie lost and revoked in a browser: with the Guest cookie gone the Cart screen says the Cart is empty, never an error [D24 calls of the backend: none]\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): the Guest session ended by Customer Context's own routine; the Cart is not shown, an earlier stored reply is not replayed, a new visitor gets nothing: after Customer Context's own routine ended the Guest session the page showed no Cart (0 lines) and a new visitor saw none; a replay of the first add presenting the ended session was answered 409 ({\"_tag\":\"StorefrontConflictProblem\",\"detail\":\"Tento požadavek už byl použit pro ), the same key with no session 403, and reading with the ended session 200 ({\"state\":\"NO_OPEN_CART\"}) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a Guest Cart one second short of 30 days is still shown; past 30 days it is no open Cart: a Guest Cart aged to 30 days minus 5 seconds was still shown with its line; aged past 30 days the owner read no open Cart (D24 200 NO_OPEN_CART) and the page said “Váš košíkKošík je prázdný. Přidejte produkt.Opakovat objednávkuObjednávku, kterou chcete opakovat, otevřete z historie s”; the owner's row stays OPEN until the next write or the sweep settles it, which a read never does (the page has no “expired” wording: the owner answers “no open Cart”, not CART_EXPIRED) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: the 30 day boundary and the clock of intent",
          "observed": "1 passed in tests/integration/cart-lifecycle-postgres.test.ts: closes a Guest Cart exactly at 30 days | 1 passed in tests/integration/cart-lifecycle-postgres.test.ts: moves the clock only on a successful change of intent",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: a session that is no longer Current is no Cart, never an error",
          "observed": "1 passed in tests/unit/carts.test.ts: refuses the Cart of a Guest session that is no longer Current",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Guest session service through the real Action runtime: issue, verify, replace, replay, expire, revoke (#1931)",
          "observed": "1 passed in tests/integration/guest-session-action-postgres.test.ts: every test | 1 passed in tests/integration/guest-session-postgres.test.ts: every test",
          "realServices": [
            "Customer Context Guest session service and issue-guest-session Action",
            "Core Action runtime with a redeemed signed Gateway assertion",
            "PostgreSQL 18"
          ],
          "substitutes": [],
          "verdict": "PASS"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): session cookie lost and revoked in a browser",
          "observed": "with the Guest cookie gone the Cart screen says the Cart is empty, never an error [D24 calls of the backend: none]",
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
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): the Guest session ended by Customer Context's own routine; the Cart is not shown, an earlier stored reply is not replayed, a new visitor gets nothing",
          "observed": "after Customer Context's own routine ended the Guest session the page showed no Cart (0 lines) and a new visitor saw none; a replay of the first add presenting the ended session was answered 409 ({\"_tag\":\"StorefrontConflictProblem\",\"detail\":\"Tento požadavek už byl použit pro ), the same key with no session 403, and reading with the ended session 200 ({\"state\":\"NO_OPEN_CART\"}) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]",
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
            "the Guest session ended by Customer Context's own `revoke_guest_session` routine called by SQL under the owner's scope (the staff Action's admission is not used)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a Guest Cart one second short of 30 days is still shown; past 30 days it is no open Cart",
          "observed": "a Guest Cart aged to 30 days minus 5 seconds was still shown with its line; aged past 30 days the owner read no open Cart (D24 200 NO_OPEN_CART) and the page said “Váš košíkKošík je prázdný. Přidejte produkt.Opakovat objednávkuObjednávku, kterou chcete opakovat, otevřete z historie s”; the owner's row stays OPEN until the next write or the sweep settles it, which a read never does (the page has no “expired” wording: the owner answers “no open Cart”, not CART_EXPIRED) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]",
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
            "the stored clock of the Cart's inactivity aged by exact seconds with SQL (the only way to move a real clock; the Cart's own aging helper does the same)"
          ],
          "verdict": "SUBSTITUTED"
        }
      ],
      "realServices": [
        "commerce.cart services and Actions",
        "PostgreSQL 18 with RLS and the runtime role",
        "D24 Storefront API edge code (in process)",
        "Customer Context Guest session service and issue-guest-session Action",
        "Core Action runtime with a redeemed signed Gateway assertion",
        "PostgreSQL 18",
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
      "step": "lost, revoked and expired session, and the 30 day boundary of #1978",
      "substitutes": [
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run",
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
        "the Guest session ended by Customer Context's own `revoke_guest_session` routine called by SQL under the owner's scope (the staff Action's admission is not used)",
        "the stored clock of the Cart's inactivity aged by exact seconds with SQL (the only way to move a real clock; the Cart's own aging helper does the same)"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I1-GUEST",
      "expected": "an ambiguous Market Resolution asks for a choice (SELECTION_REQUIRED) and writes nothing",
      "observed": "[SUBSTITUTED] D24 edge: SELECTION_REQUIRED, never a guess: 1 passed in tests/unit/carts.test.ts: refuses with SELECTION_REQUIRED, never a guess\n[BLOCKED_UPSTREAM] Market selection (SELECTION_REQUIRED) through the real edge and Market Catalog in the composed world: declared by the plan; not probed in this run. the world seeds one Market for the Storefront; the ambiguity (two eligible Markets) and the choice were not driven in this lane\n[BLOCKED_UPSTREAM] Composed run, browser to owners: the Market choice in the reference Storefront: declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step",
      "parts": [
        {
          "level": "D24 edge: SELECTION_REQUIRED, never a guess",
          "observed": "1 passed in tests/unit/carts.test.ts: refuses with SELECTION_REQUIRED, never a guess",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "blocker": {
            "issues": [346, 1930],
            "owner": "Composed-world driver (the production purchase-purpose Market eligibility is wired: the Guest asks Market Catalog, a signed-in customer opens the sealed Market reference); no composed run seeds an ambiguous Market",
            "reason": "the world seeds one Market for the Storefront; the ambiguity (two eligible Markets) and the choice were not driven in this lane"
          },
          "level": "Market selection (SELECTION_REQUIRED) through the real edge and Market Catalog in the composed world",
          "observed": "declared by the plan; not probed in this run. the world seeds one Market for the Storefront; the ambiguity (two eligible Markets) and the choice were not driven in this lane",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM"
        },
        {
          "blocker": {
            "issues": [1974, 2004],
            "owner": "Composed-world acceptance driver (reference Storefront BFF and a browser against the world of apps/shell-super-app/tests/support/commerce-storefront-world.ts)",
            "reason": "The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step"
          },
          "level": "Composed run, browser to owners: the Market choice in the reference Storefront",
          "observed": "declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM"
        }
      ],
      "realServices": ["D24 Storefront API edge code (in process)"],
      "step": "ambiguous Market Resolution asks for a choice (SELECTION_REQUIRED)",
      "substitutes": [
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run"
      ],
      "verdict": "BLOCKED_UPSTREAM"
    }
  ]
}
```
