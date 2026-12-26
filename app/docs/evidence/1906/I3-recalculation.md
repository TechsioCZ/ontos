# I3-RECALCULATION — evidence for #2000 (E29 Cart, #1915)

- SHA: `c906d9843cda97bbe5752065c260bcaa8b575702` (`git rev-parse HEAD` of the clean tree the run was made on)
- Command: `cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I3-RECALCULATION`
- Scope: local run on the developer machine; no cloud, no deployment; the PostgreSQL and SpiceDB it was given are named in the run-environment file of this folder
- Steps: 0 FAIL, 4 BLOCKED_UPSTREAM, 0 NOT_RUN, 1 SUBSTITUTED, 0 PASS
- Parts: 0 FAIL, 7 BLOCKED_UPSTREAM, 0 NOT_RUN, 12 SUBSTITUTED, 0 PASS

PASS needs real services only. A SUBSTITUTED step ran, but a scripted owner or transport stood in, and never
counts as a PASS. A BLOCKED_UPSTREAM part names the owner and issues that owe the missing piece.
The rules and Gherkin are those of #2000; its comments are binding.

### SUBSTITUTED — displayed and owner results agree, including the total of the whole purchase

- Expected: displayed amounts, owner results and the total of the whole purchase are the same numbers
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; D24 Storefront API edge code (in process); Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run; owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost)
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: verified amounts are held and shown: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: shows verified amounts and needs the customer to confirm a price change in either direction
  - **SUBSTITUTED** D24 edge: Tax, display mode and choices are stated only when held: 1 passed in tests/unit/carts.test.ts: states the Tax, the display mode and the held choices the Cart holds | 1 passed in tests/unit/carts.test.ts: states no Tax, display mode or choices the Cart does not hold
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): the Cart screen states the merchandise Tax, the display mode and the total D24 states: the page shows the line, its price, the Tax 21.00 CZK D24 stated, shipping not free and READY [D24 calls of the backend: none]

### BLOCKED_UPSTREAM — Quantity Normalization shown and enforced on the server

- Expected: the Catalog normalization shows both quantities and the server enforces it; the exact decimal request is held
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; D24 Storefront API edge code (in process)
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: requested and resulting quantity, normalization and the held decimal: 1 passed in tests/integration/cart-repeat-postgres.test.ts: changes a line only through Catalog Quantity Normalization and shows both quantities | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: opens the Cart on the first admitted addition and holds requested and resulting quantity | 1 passed in tests/integration/cart-preapproval-observation-postgres.test.ts: observes the exact held decimal request
  - **SUBSTITUTED** D24 edge: Availability is asked for the resulting quantity: 1 passed in tests/unit/carts.test.ts: asks Availability for the quantity Catalog resulted in, never the one that was asked
  - **BLOCKED_UPSTREAM** Live Commerce Quantity Resolution: declared by the plan; not probed in this run. no production candidate binding exists, so the minimum, maximum and multiples are scripted
    - Blocked by: Customer Context (#1950 C5, WP C3: Quantity Resolution bound to the purchase candidate and Catalog policy in production) (issues #1950)
  - **BLOCKED_UPSTREAM** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a requested 1,3 of a Unit sold in steps of 0,5 is shown with both quantities, the owner holds the decimal and a returning Guest sees 1,5: first failing step: a Guest typed 1,3 in the quantity field of a Unit whose Catalog rule is a step of 0,5 (HALF_UP, divisible; the owners read revision 2 of both rules) and the change was refused 422 ({"_tag":"StorefrontIneligibleProblem","detail":"Některé zadané údaje nejsou platné. Zkontrolujte je prosím.","status":42); the page said “Změnu se nepodařilo provést, protože ji vlastník nákupu nepřijal”. the reference field now sends the comma-decimal quantity as 1.3 (it answered “enter a quantity greater than zero” before); D24 refused the change 422 with no owner asked to prepare it; owners asked: commerce-market-catalog/pricing-current-market-evidence:200 commerce-market-catalog/resolve-commerce-market:200 commerce-customer-context/verify-purchase-purpose-context:200 catalog/quantity-basis-compatibility:200 catalog/pricing-purpose-equivalence:200 commerce-market-catalog/pricing-current-market-evidence:200 commerce-market-catalog/resolve-commerce-market:200 commerce-customer-context/verify-purchase-purpose-context:200 catalog/quantity-basis-compatibility:200 catalog/pricing-purpose-equivalence:200 pricing/purchase-purpose-pricing-verification:200 tax/purchase-purpose-tax-verification:200 commerce-cart/verify-purchase-candidate:200 commerce-cart/current-cart:200; change 422 [422 {"_tag":"StorefrontIneligibleProblem","detail":"Některé zadané údaje nejsou platné. Zkontrolujte je prosím.","status":422,"title":"action invalid input","type":]; the page said “Váš košíkFixture product 1 cs-CZČástka: 90,00 KčMnožstvíSample pieceZměnu se nepodařilo provést, protože ji vlastník nákupu nepřijal. Košík zůstal, jak byl.Odebrat z košíkuZboží před daní90,00 KčDaň18,90 KčDopravaZatím není známá; není zdarmaCena s DPH (bez dopravy)108,90 KčKošík je připraven k pokr”; D24's last read {"amounts":{"currencyCode":"CZK","displayMode":"GROSS","lines":[{"amount":"90","lineId":"0b06056d-64ad-446d-bebe-7d700a7c26e7"}],"tax":{"amount":"18.90","currencyCode":"CZK","kind":"TAX_AMOUNT"},"termsRef":"pricing:terms:4cd893352794c220afb75dffad24751e70e708696e308be5363bc2829e2a57b6","total":"90"},"cartId":"52990e8a-7c95-4411-8298-28db071bb568","lines":[{"lineId":"0b06056d-64ad-446d-bebe-7d700a7c26e7","preparation":{"changed":false,"notice":null,"requestedAmount":"1","resultingAmount":"1"},"pr [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/0b06056d-64ad-446d-bebe-7d700a7c26e7 -> 422; GET /contents -> 200; GET /carts/current -> 200]
    - Blocked by: Commerce Storefront API edge and the Cart (#1949 Catalog preparation, #1950 Commerce Quantity Resolution): a fractional quantity of a Unit whose Catalog rule is a step of 0,5 is refused 422 action invalid input before any owner is asked to prepare it; the reason is not stated (issues #1949, #1950, #2000)

### BLOCKED_UPSTREAM — Voucher change, tax and shipping that is not shown as free

- Expected: a Voucher choice is held by owner identity, re-judged on the whole candidate, never inherited by a new occurrence; Tax is never shown as zero
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: Voucher and Payment Term choices: 1 passed in tests/integration/cart-choices-postgres.test.ts: stores a Voucher choice in the revision | 1 passed in tests/integration/cart-choices-postgres.test.ts: never carries a Product Voucher choice to another occurrence | 1 passed in tests/integration/cart-choices-postgres.test.ts: holds an explicit Payment Term choice | 1 passed in tests/integration/cart-choices-postgres.test.ts: refuses a choice an owner refuses
  - **BLOCKED_UPSTREAM** A real Voucher for a signed-in customer and for a Guest through Promotion and Pricing: declared by the plan; not probed in this run. Pricing refuses a candidate with a choice and Promotion has no customer path, so a Voucher is judged by a scripted owner only
    - Blocked by: Pricing and Promotion (#1957 E2, WP P2: customer path from a code to a Voucher identity; #1808 relayed customer refused) (issues #1957, #894, #1808)
  - **BLOCKED_UPSTREAM** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a Guest types a Voucher Code; the page states what the owners answered: first failing step: the typed Voucher Code JARO-2027 was not applied: D24 answered 403 STOREFRONT_NOT_PERMITTED; the page said “Váš košíkKošík teď nelze načíst ani změnit. Nic se nezměnilo.Tyto částky nemusí být aktuální. Před pokračováním košík znovu ověřte.Ověřit znovuFixture product 1 cs-CZČástka: 90,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní90,00 KčDaň18,90 KčDopravaZatím není známá; není zdarmaCena s DPH (”. a Guest typed JARO-2027; the browser's request got 503; D24 answered 403 STOREFRONT_NOT_PERMITTED; the page said “Váš košíkKošík teď nelze načíst ani změnit. Nic se nezměnilo.Tyto částky nemusí být aktuální. Před pokračováním košík znovu ověřte.Ověřit znovuFixture product 1 cs-CZČástka: 90,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní90,00 KčDaň18,90 KčDopravaZatím není známá; není zdarmaCena s DPH (” [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; GET /carts/current -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; POST /carts/current/choices -> 403]
    - Blocked by: Promotion and Pricing (#1957 E2: customer path from a code to a Voucher identity; production has no GROSS basis publisher, so a held Voucher answers “basis missing”) and the Cart’s choice check (issues #1957, #894, #1808)

### BLOCKED_UPSTREAM — price change in both directions needs a conscious confirmation; confirming does not cure a shortage

- Expected: a price change up or down needs a conscious confirmation of the exact terms; confirming does not cure a shortage; a stale or unverified confirmation changes nothing
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; D24 Storefront API edge code (in process)
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: the reconfirmation in both directions, stale, unverified and quotation cases: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: shows verified amounts and needs the customer to confirm a price change in either direction | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: confirms nothing it cannot verify, nothing for a stale revision, and a retried confirmation only once | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: does not let an accepted Quotation that is no longer valid suppress the reconfirmation | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: never takes another line
  - **SUBSTITUTED** Cart owner on PostgreSQL: a repeat Cart stays unready until confirmed, an expired Cart confirms nothing: 1 passed in tests/integration/cart-wave2b-fixes-postgres.test.ts: keeps a Cart created by a repeat unready until the customer confirms the price shown | 1 passed in tests/integration/cart-wave2b-fixes-postgres.test.ts: does not confirm a price on an expired Cart
  - **SUBSTITUTED** D24 edge: the confirmation names the terms and the revision the caller saw: 1 passed in tests/unit/carts.test.ts: confirms the price terms the caller saw
  - **BLOCKED_UPSTREAM** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): the Current price of the held Variant changes at its owner up and then down; the Cart names the new price, holds Continue back and offers the confirmation: first failing step: the customer pressed “Přijmout cenu” for the 120 and the 90 price and the Cart owner answered 409 cart_price_terms_changed both times; the page then said “Váš košíkKošík se mezitím změnil jinde. Zkontrolujte aktuální stav a rozhodněte se znovu.Načíst košík znovuTyto částky nemusí být aktuální. Před pokračováním ko”. Pricing issued terms at 100, 100, 120, 120, 90, 90, 90; the held Cart (100,00 Kč, READY) was changed at its owner up and then down; the page named the new price (up: Cena se změnila na 120,00 Kč (no earlier price named); down: Cena se změnila na 90,00 Kč (no earlier price named)), held Continue back and offered “Přijmout cenu” in each direction; the confirmation itself was refused by the Cart owner both times (409 cart_price_terms_changed; D24 412); the page said the Cart changed elsewhere. The page keeps no earlier price of a Cart it is shown again, so it names the new price only (“Cena se změnila na …”) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; POST /carts/current/price-confirmation -> 412; GET /contents -> 200; GET /carts/current -> 200; GET /carts/current -> 200; POST /carts/current/price-confirmation -> 412]
    - Blocked by: Commerce Cart and Pricing (a confirmation re-evaluates the terms for its own candidate, whose digest holds the change CONFIRM_PRICE and the operation PREPARE; Pricing binds a terms reference to the candidate digest, so the reference the Cart read issued for the READ candidate never equals the one the confirmation computes) (issues #898, #1972, #2000)

### BLOCKED_UPSTREAM — a change of purchase intent or commercial context revalidates the whole affected purchase

- Expected: a changed intent or commercial context revalidates the whole affected purchase, and an out-of-stock held line does not block an unrelated add
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; D24 Storefront API edge code (in process)
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: a new add is judged with the held lines: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: adds an eligible product while a held one is out of stock, and leaves the held one unchanged
  - **SUBSTITUTED** Cart owner on PostgreSQL: an add is admitted only on the receipt of the real verification from CURRENT owners: 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: admits an add on the receipt the real verification sealed from CURRENT owners
  - **SUBSTITUTED** D24 edge: a repeat goes through the whole composition again: 1 passed in tests/unit/carts.test.ts: goes through the whole composition again on a repeat of the same key
  - **BLOCKED_UPSTREAM** Live owners for the changed context: declared by the plan; not probed in this run. the Cart verifies a scripted Pricing answer; no live Pricing result stands behind a Cart candidate
    - Blocked by: Pricing (#898: purchase-purpose whole-candidate Read with termsRef and verification for the Cart) (issues #898)
  - **BLOCKED_UPSTREAM** Composed run, browser to owners: a changed Market or Price Group on a held Cart: declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step
    - Blocked by: Composed-world acceptance driver (reference Storefront BFF and a browser against the world of apps/shell-super-app/tests/support/commerce-storefront-world.ts) (issues #1974, #2004)

```json acceptance-evidence
{
  "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I3-RECALCULATION",
  "scenario": "I3-RECALCULATION",
  "sha": "c906d9843cda97bbe5752065c260bcaa8b575702",
  "steps": [
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I3-RECALCULATION",
      "expected": "displayed amounts, owner results and the total of the whole purchase are the same numbers",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: verified amounts are held and shown: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: shows verified amounts and needs the customer to confirm a price change in either direction\n[SUBSTITUTED] D24 edge: Tax, display mode and choices are stated only when held: 1 passed in tests/unit/carts.test.ts: states the Tax, the display mode and the held choices the Cart holds | 1 passed in tests/unit/carts.test.ts: states no Tax, display mode or choices the Cart does not hold\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): the Cart screen states the merchandise Tax, the display mode and the total D24 states: the page shows the line, its price, the Tax 21.00 CZK D24 stated, shipping not free and READY [D24 calls of the backend: none]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: verified amounts are held and shown",
          "observed": "1 passed in tests/integration/cart-customer-change-postgres.test.ts: shows verified amounts and needs the customer to confirm a price change in either direction",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: Tax, display mode and choices are stated only when held",
          "observed": "1 passed in tests/unit/carts.test.ts: states the Tax, the display mode and the held choices the Cart holds | 1 passed in tests/unit/carts.test.ts: states no Tax, display mode or choices the Cart does not hold",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): the Cart screen states the merchandise Tax, the display mode and the total D24 states",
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
      "step": "displayed and owner results agree, including the total of the whole purchase",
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
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I3-RECALCULATION",
      "expected": "the Catalog normalization shows both quantities and the server enforces it; the exact decimal request is held",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: requested and resulting quantity, normalization and the held decimal: 1 passed in tests/integration/cart-repeat-postgres.test.ts: changes a line only through Catalog Quantity Normalization and shows both quantities | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: opens the Cart on the first admitted addition and holds requested and resulting quantity | 1 passed in tests/integration/cart-preapproval-observation-postgres.test.ts: observes the exact held decimal request\n[SUBSTITUTED] D24 edge: Availability is asked for the resulting quantity: 1 passed in tests/unit/carts.test.ts: asks Availability for the quantity Catalog resulted in, never the one that was asked\n[BLOCKED_UPSTREAM] Live Commerce Quantity Resolution: declared by the plan; not probed in this run. no production candidate binding exists, so the minimum, maximum and multiples are scripted\n[BLOCKED_UPSTREAM] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a requested 1,3 of a Unit sold in steps of 0,5 is shown with both quantities, the owner holds the decimal and a returning Guest sees 1,5: first failing step: a Guest typed 1,3 in the quantity field of a Unit whose Catalog rule is a step of 0,5 (HALF_UP, divisible; the owners read revision 2 of both rules) and the change was refused 422 ({\"_tag\":\"StorefrontIneligibleProblem\",\"detail\":\"Některé zadané údaje nejsou platné. Zkontrolujte je prosím.\",\"status\":42); the page said “Změnu se nepodařilo provést, protože ji vlastník nákupu nepřijal”. the reference field now sends the comma-decimal quantity as 1.3 (it answered “enter a quantity greater than zero” before); D24 refused the change 422 with no owner asked to prepare it; owners asked: commerce-market-catalog/pricing-current-market-evidence:200 commerce-market-catalog/resolve-commerce-market:200 commerce-customer-context/verify-purchase-purpose-context:200 catalog/quantity-basis-compatibility:200 catalog/pricing-purpose-equivalence:200 commerce-market-catalog/pricing-current-market-evidence:200 commerce-market-catalog/resolve-commerce-market:200 commerce-customer-context/verify-purchase-purpose-context:200 catalog/quantity-basis-compatibility:200 catalog/pricing-purpose-equivalence:200 pricing/purchase-purpose-pricing-verification:200 tax/purchase-purpose-tax-verification:200 commerce-cart/verify-purchase-candidate:200 commerce-cart/current-cart:200; change 422 [422 {\"_tag\":\"StorefrontIneligibleProblem\",\"detail\":\"Některé zadané údaje nejsou platné. Zkontrolujte je prosím.\",\"status\":422,\"title\":\"action invalid input\",\"type\":]; the page said “Váš košíkFixture product 1 cs-CZČástka: 90,00 KčMnožstvíSample pieceZměnu se nepodařilo provést, protože ji vlastník nákupu nepřijal. Košík zůstal, jak byl.Odebrat z košíkuZboží před daní90,00 KčDaň18,90 KčDopravaZatím není známá; není zdarmaCena s DPH (bez dopravy)108,90 KčKošík je připraven k pokr”; D24's last read {\"amounts\":{\"currencyCode\":\"CZK\",\"displayMode\":\"GROSS\",\"lines\":[{\"amount\":\"90\",\"lineId\":\"0b06056d-64ad-446d-bebe-7d700a7c26e7\"}],\"tax\":{\"amount\":\"18.90\",\"currencyCode\":\"CZK\",\"kind\":\"TAX_AMOUNT\"},\"termsRef\":\"pricing:terms:4cd893352794c220afb75dffad24751e70e708696e308be5363bc2829e2a57b6\",\"total\":\"90\"},\"cartId\":\"52990e8a-7c95-4411-8298-28db071bb568\",\"lines\":[{\"lineId\":\"0b06056d-64ad-446d-bebe-7d700a7c26e7\",\"preparation\":{\"changed\":false,\"notice\":null,\"requestedAmount\":\"1\",\"resultingAmount\":\"1\"},\"pr [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/0b06056d-64ad-446d-bebe-7d700a7c26e7 -> 422; GET /contents -> 200; GET /carts/current -> 200]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: requested and resulting quantity, normalization and the held decimal",
          "observed": "1 passed in tests/integration/cart-repeat-postgres.test.ts: changes a line only through Catalog Quantity Normalization and shows both quantities | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: opens the Cart on the first admitted addition and holds requested and resulting quantity | 1 passed in tests/integration/cart-preapproval-observation-postgres.test.ts: observes the exact held decimal request",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: Availability is asked for the resulting quantity",
          "observed": "1 passed in tests/unit/carts.test.ts: asks Availability for the quantity Catalog resulted in, never the one that was asked",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "blocker": {
            "issues": [1950],
            "owner": "Customer Context (#1950 C5, WP C3: Quantity Resolution bound to the purchase candidate and Catalog policy in production)",
            "reason": "no production candidate binding exists, so the minimum, maximum and multiples are scripted"
          },
          "level": "Live Commerce Quantity Resolution",
          "observed": "declared by the plan; not probed in this run. no production candidate binding exists, so the minimum, maximum and multiples are scripted",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM"
        },
        {
          "blocker": {
            "issues": [1949, 1950, 2000],
            "owner": "Commerce Storefront API edge and the Cart (#1949 Catalog preparation, #1950 Commerce Quantity Resolution): a fractional quantity of a Unit whose Catalog rule is a step of 0,5 is refused 422 action invalid input before any owner is asked to prepare it; the reason is not stated",
            "reason": "no owner chain answers a normalization of a requested 1,3 to 1,5, so the Gherkin “Anonymní návrat” (1,5 restored exactly) cannot be driven from the page"
          },
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a requested 1,3 of a Unit sold in steps of 0,5 is shown with both quantities, the owner holds the decimal and a returning Guest sees 1,5",
          "observed": "first failing step: a Guest typed 1,3 in the quantity field of a Unit whose Catalog rule is a step of 0,5 (HALF_UP, divisible; the owners read revision 2 of both rules) and the change was refused 422 ({\"_tag\":\"StorefrontIneligibleProblem\",\"detail\":\"Některé zadané údaje nejsou platné. Zkontrolujte je prosím.\",\"status\":42); the page said “Změnu se nepodařilo provést, protože ji vlastník nákupu nepřijal”. the reference field now sends the comma-decimal quantity as 1.3 (it answered “enter a quantity greater than zero” before); D24 refused the change 422 with no owner asked to prepare it; owners asked: commerce-market-catalog/pricing-current-market-evidence:200 commerce-market-catalog/resolve-commerce-market:200 commerce-customer-context/verify-purchase-purpose-context:200 catalog/quantity-basis-compatibility:200 catalog/pricing-purpose-equivalence:200 commerce-market-catalog/pricing-current-market-evidence:200 commerce-market-catalog/resolve-commerce-market:200 commerce-customer-context/verify-purchase-purpose-context:200 catalog/quantity-basis-compatibility:200 catalog/pricing-purpose-equivalence:200 pricing/purchase-purpose-pricing-verification:200 tax/purchase-purpose-tax-verification:200 commerce-cart/verify-purchase-candidate:200 commerce-cart/current-cart:200; change 422 [422 {\"_tag\":\"StorefrontIneligibleProblem\",\"detail\":\"Některé zadané údaje nejsou platné. Zkontrolujte je prosím.\",\"status\":422,\"title\":\"action invalid input\",\"type\":]; the page said “Váš košíkFixture product 1 cs-CZČástka: 90,00 KčMnožstvíSample pieceZměnu se nepodařilo provést, protože ji vlastník nákupu nepřijal. Košík zůstal, jak byl.Odebrat z košíkuZboží před daní90,00 KčDaň18,90 KčDopravaZatím není známá; není zdarmaCena s DPH (bez dopravy)108,90 KčKošík je připraven k pokr”; D24's last read {\"amounts\":{\"currencyCode\":\"CZK\",\"displayMode\":\"GROSS\",\"lines\":[{\"amount\":\"90\",\"lineId\":\"0b06056d-64ad-446d-bebe-7d700a7c26e7\"}],\"tax\":{\"amount\":\"18.90\",\"currencyCode\":\"CZK\",\"kind\":\"TAX_AMOUNT\"},\"termsRef\":\"pricing:terms:4cd893352794c220afb75dffad24751e70e708696e308be5363bc2829e2a57b6\",\"total\":\"90\"},\"cartId\":\"52990e8a-7c95-4411-8298-28db071bb568\",\"lines\":[{\"lineId\":\"0b06056d-64ad-446d-bebe-7d700a7c26e7\",\"preparation\":{\"changed\":false,\"notice\":null,\"requestedAmount\":\"1\",\"resultingAmount\":\"1\"},\"pr [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/0b06056d-64ad-446d-bebe-7d700a7c26e7 -> 422; GET /contents -> 200; GET /carts/current -> 200]",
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
            "the Unit's Catalog rule (step 0,5, HALF_UP) and the Variant's divisibility written to Catalog's rule revisions by SQL (no Catalog routine revises a Unit's step)"
          ],
          "verdict": "BLOCKED_UPSTREAM"
        }
      ],
      "realServices": [
        "commerce.cart services and Actions",
        "PostgreSQL 18 with RLS and the runtime role",
        "D24 Storefront API edge code (in process)"
      ],
      "step": "Quantity Normalization shown and enforced on the server",
      "substitutes": [
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run"
      ],
      "verdict": "BLOCKED_UPSTREAM"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I3-RECALCULATION",
      "expected": "a Voucher choice is held by owner identity, re-judged on the whole candidate, never inherited by a new occurrence; Tax is never shown as zero",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: Voucher and Payment Term choices: 1 passed in tests/integration/cart-choices-postgres.test.ts: stores a Voucher choice in the revision | 1 passed in tests/integration/cart-choices-postgres.test.ts: never carries a Product Voucher choice to another occurrence | 1 passed in tests/integration/cart-choices-postgres.test.ts: holds an explicit Payment Term choice | 1 passed in tests/integration/cart-choices-postgres.test.ts: refuses a choice an owner refuses\n[BLOCKED_UPSTREAM] A real Voucher for a signed-in customer and for a Guest through Promotion and Pricing: declared by the plan; not probed in this run. Pricing refuses a candidate with a choice and Promotion has no customer path, so a Voucher is judged by a scripted owner only\n[BLOCKED_UPSTREAM] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a Guest types a Voucher Code; the page states what the owners answered: first failing step: the typed Voucher Code JARO-2027 was not applied: D24 answered 403 STOREFRONT_NOT_PERMITTED; the page said “Váš košíkKošík teď nelze načíst ani změnit. Nic se nezměnilo.Tyto částky nemusí být aktuální. Před pokračováním košík znovu ověřte.Ověřit znovuFixture product 1 cs-CZČástka: 90,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní90,00 KčDaň18,90 KčDopravaZatím není známá; není zdarmaCena s DPH (”. a Guest typed JARO-2027; the browser's request got 503; D24 answered 403 STOREFRONT_NOT_PERMITTED; the page said “Váš košíkKošík teď nelze načíst ani změnit. Nic se nezměnilo.Tyto částky nemusí být aktuální. Před pokračováním košík znovu ověřte.Ověřit znovuFixture product 1 cs-CZČástka: 90,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní90,00 KčDaň18,90 KčDopravaZatím není známá; není zdarmaCena s DPH (” [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; GET /carts/current -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; POST /carts/current/choices -> 403]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: Voucher and Payment Term choices",
          "observed": "1 passed in tests/integration/cart-choices-postgres.test.ts: stores a Voucher choice in the revision | 1 passed in tests/integration/cart-choices-postgres.test.ts: never carries a Product Voucher choice to another occurrence | 1 passed in tests/integration/cart-choices-postgres.test.ts: holds an explicit Payment Term choice | 1 passed in tests/integration/cart-choices-postgres.test.ts: refuses a choice an owner refuses",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "blocker": {
            "issues": [1957, 894, 1808],
            "owner": "Pricing and Promotion (#1957 E2, WP P2: customer path from a code to a Voucher identity; #1808 relayed customer refused)",
            "reason": "Pricing refuses a candidate with a choice and Promotion has no customer path, so a Voucher is judged by a scripted owner only"
          },
          "level": "A real Voucher for a signed-in customer and for a Guest through Promotion and Pricing",
          "observed": "declared by the plan; not probed in this run. Pricing refuses a candidate with a choice and Promotion has no customer path, so a Voucher is judged by a scripted owner only",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM"
        },
        {
          "blocker": {
            "issues": [1957, 894, 1808],
            "owner": "Promotion and Pricing (#1957 E2: customer path from a code to a Voucher identity; production has no GROSS basis publisher, so a held Voucher answers “basis missing”) and the Cart’s choice check",
            "reason": "the code is not turned into an applied Voucher by the owners"
          },
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a Guest types a Voucher Code; the page states what the owners answered",
          "observed": "first failing step: the typed Voucher Code JARO-2027 was not applied: D24 answered 403 STOREFRONT_NOT_PERMITTED; the page said “Váš košíkKošík teď nelze načíst ani změnit. Nic se nezměnilo.Tyto částky nemusí být aktuální. Před pokračováním košík znovu ověřte.Ověřit znovuFixture product 1 cs-CZČástka: 90,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní90,00 KčDaň18,90 KčDopravaZatím není známá; není zdarmaCena s DPH (”. a Guest typed JARO-2027; the browser's request got 503; D24 answered 403 STOREFRONT_NOT_PERMITTED; the page said “Váš košíkKošík teď nelze načíst ani změnit. Nic se nezměnilo.Tyto částky nemusí být aktuální. Před pokračováním košík znovu ověřte.Ověřit znovuFixture product 1 cs-CZČástka: 90,00 KčMnožstvíSample pieceOdebrat z košíkuZboží před daní90,00 KčDaň18,90 KčDopravaZatím není známá; není zdarmaCena s DPH (” [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; GET /carts/current -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; POST /carts/current/choices -> 403]",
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
          "verdict": "BLOCKED_UPSTREAM"
        }
      ],
      "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
      "step": "Voucher change, tax and shipping that is not shown as free",
      "substitutes": [
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
      ],
      "verdict": "BLOCKED_UPSTREAM"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I3-RECALCULATION",
      "expected": "a price change up or down needs a conscious confirmation of the exact terms; confirming does not cure a shortage; a stale or unverified confirmation changes nothing",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: the reconfirmation in both directions, stale, unverified and quotation cases: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: shows verified amounts and needs the customer to confirm a price change in either direction | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: confirms nothing it cannot verify, nothing for a stale revision, and a retried confirmation only once | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: does not let an accepted Quotation that is no longer valid suppress the reconfirmation | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: never takes another line\n[SUBSTITUTED] Cart owner on PostgreSQL: a repeat Cart stays unready until confirmed, an expired Cart confirms nothing: 1 passed in tests/integration/cart-wave2b-fixes-postgres.test.ts: keeps a Cart created by a repeat unready until the customer confirms the price shown | 1 passed in tests/integration/cart-wave2b-fixes-postgres.test.ts: does not confirm a price on an expired Cart\n[SUBSTITUTED] D24 edge: the confirmation names the terms and the revision the caller saw: 1 passed in tests/unit/carts.test.ts: confirms the price terms the caller saw\n[BLOCKED_UPSTREAM] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): the Current price of the held Variant changes at its owner up and then down; the Cart names the new price, holds Continue back and offers the confirmation: first failing step: the customer pressed “Přijmout cenu” for the 120 and the 90 price and the Cart owner answered 409 cart_price_terms_changed both times; the page then said “Váš košíkKošík se mezitím změnil jinde. Zkontrolujte aktuální stav a rozhodněte se znovu.Načíst košík znovuTyto částky nemusí být aktuální. Před pokračováním ko”. Pricing issued terms at 100, 100, 120, 120, 90, 90, 90; the held Cart (100,00 Kč, READY) was changed at its owner up and then down; the page named the new price (up: Cena se změnila na 120,00 Kč (no earlier price named); down: Cena se změnila na 90,00 Kč (no earlier price named)), held Continue back and offered “Přijmout cenu” in each direction; the confirmation itself was refused by the Cart owner both times (409 cart_price_terms_changed; D24 412); the page said the Cart changed elsewhere. The page keeps no earlier price of a Cart it is shown again, so it names the new price only (“Cena se změnila na …”) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; POST /carts/current/price-confirmation -> 412; GET /contents -> 200; GET /carts/current -> 200; GET /carts/current -> 200; POST /carts/current/price-confirmation -> 412]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: the reconfirmation in both directions, stale, unverified and quotation cases",
          "observed": "1 passed in tests/integration/cart-customer-change-postgres.test.ts: shows verified amounts and needs the customer to confirm a price change in either direction | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: confirms nothing it cannot verify, nothing for a stale revision, and a retried confirmation only once | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: does not let an accepted Quotation that is no longer valid suppress the reconfirmation | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: never takes another line",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Cart owner on PostgreSQL: a repeat Cart stays unready until confirmed, an expired Cart confirms nothing",
          "observed": "1 passed in tests/integration/cart-wave2b-fixes-postgres.test.ts: keeps a Cart created by a repeat unready until the customer confirms the price shown | 1 passed in tests/integration/cart-wave2b-fixes-postgres.test.ts: does not confirm a price on an expired Cart",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: the confirmation names the terms and the revision the caller saw",
          "observed": "1 passed in tests/unit/carts.test.ts: confirms the price terms the caller saw",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "blocker": {
            "issues": [898, 1972, 2000],
            "owner": "Commerce Cart and Pricing (a confirmation re-evaluates the terms for its own candidate, whose digest holds the change CONFIRM_PRICE and the operation PREPARE; Pricing binds a terms reference to the candidate digest, so the reference the Cart read issued for the READ candidate never equals the one the confirmation computes)",
            "reason": "a price change shown to the customer cannot be confirmed: the Cart owner answers 409 cart_price_terms_changed to every confirmation, up or down"
          },
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): the Current price of the held Variant changes at its owner up and then down; the Cart names the new price, holds Continue back and offers the confirmation",
          "observed": "first failing step: the customer pressed “Přijmout cenu” for the 120 and the 90 price and the Cart owner answered 409 cart_price_terms_changed both times; the page then said “Váš košíkKošík se mezitím změnil jinde. Zkontrolujte aktuální stav a rozhodněte se znovu.Načíst košík znovuTyto částky nemusí být aktuální. Před pokračováním ko”. Pricing issued terms at 100, 100, 120, 120, 90, 90, 90; the held Cart (100,00 Kč, READY) was changed at its owner up and then down; the page named the new price (up: Cena se změnila na 120,00 Kč (no earlier price named); down: Cena se změnila na 90,00 Kč (no earlier price named)), held Continue back and offered “Přijmout cenu” in each direction; the confirmation itself was refused by the Cart owner both times (409 cart_price_terms_changed; D24 412); the page said the Cart changed elsewhere. The page keeps no earlier price of a Cart it is shown again, so it names the new price only (“Cena se změnila na …”) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; POST /carts/current/price-confirmation -> 412; GET /contents -> 200; GET /carts/current -> 200; GET /carts/current -> 200; POST /carts/current/price-confirmation -> 412]",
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
            "the new Current price written through Pricing's own persistence (`revise`, VALUE_ONLY_CURRENT, effective at once) under a job scope, as the staff `revise-price` Action's admission is not part of the journey"
          ],
          "verdict": "BLOCKED_UPSTREAM"
        }
      ],
      "realServices": [
        "commerce.cart services and Actions",
        "PostgreSQL 18 with RLS and the runtime role",
        "D24 Storefront API edge code (in process)"
      ],
      "step": "price change in both directions needs a conscious confirmation; confirming does not cure a shortage",
      "substitutes": [
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run"
      ],
      "verdict": "BLOCKED_UPSTREAM"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I3-RECALCULATION",
      "expected": "a changed intent or commercial context revalidates the whole affected purchase, and an out-of-stock held line does not block an unrelated add",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: a new add is judged with the held lines: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: adds an eligible product while a held one is out of stock, and leaves the held one unchanged\n[SUBSTITUTED] Cart owner on PostgreSQL: an add is admitted only on the receipt of the real verification from CURRENT owners: 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: admits an add on the receipt the real verification sealed from CURRENT owners\n[SUBSTITUTED] D24 edge: a repeat goes through the whole composition again: 1 passed in tests/unit/carts.test.ts: goes through the whole composition again on a repeat of the same key\n[BLOCKED_UPSTREAM] Live owners for the changed context: declared by the plan; not probed in this run. the Cart verifies a scripted Pricing answer; no live Pricing result stands behind a Cart candidate\n[BLOCKED_UPSTREAM] Composed run, browser to owners: a changed Market or Price Group on a held Cart: declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: a new add is judged with the held lines",
          "observed": "1 passed in tests/integration/cart-customer-change-postgres.test.ts: adds an eligible product while a held one is out of stock, and leaves the held one unchanged",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Cart owner on PostgreSQL: an add is admitted only on the receipt of the real verification from CURRENT owners",
          "observed": "1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: admits an add on the receipt the real verification sealed from CURRENT owners",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: a repeat goes through the whole composition again",
          "observed": "1 passed in tests/unit/carts.test.ts: goes through the whole composition again on a repeat of the same key",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "blocker": {
            "issues": [898],
            "owner": "Pricing (#898: purchase-purpose whole-candidate Read with termsRef and verification for the Cart)",
            "reason": "the Cart verifies a scripted Pricing answer; no live Pricing result stands behind a Cart candidate"
          },
          "level": "Live owners for the changed context",
          "observed": "declared by the plan; not probed in this run. the Cart verifies a scripted Pricing answer; no live Pricing result stands behind a Cart candidate",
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
          "level": "Composed run, browser to owners: a changed Market or Price Group on a held Cart",
          "observed": "declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM"
        }
      ],
      "realServices": [
        "commerce.cart services and Actions",
        "PostgreSQL 18 with RLS and the runtime role",
        "D24 Storefront API edge code (in process)"
      ],
      "step": "a change of purchase intent or commercial context revalidates the whole affected purchase",
      "substitutes": [
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run"
      ],
      "verdict": "BLOCKED_UPSTREAM"
    }
  ]
}
```
