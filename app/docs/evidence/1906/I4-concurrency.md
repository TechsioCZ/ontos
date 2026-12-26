# I4-CONCURRENCY — evidence for #2002 (E29 Cart, #1915)

- SHA: `ea52f9db3927f050a2a795df4c1769b1f6222ca5` (`git rev-parse HEAD` of the clean tree the run was made on)
- Command: `cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I4-CONCURRENCY`
- Scope: local run on the developer machine; no cloud, no deployment; the PostgreSQL and SpiceDB it was given are named in the run-environment file of this folder
- Steps: 0 FAIL, 1 BLOCKED_UPSTREAM, 0 NOT_RUN, 4 SUBSTITUTED, 0 PASS
- Parts: 0 FAIL, 1 BLOCKED_UPSTREAM, 0 NOT_RUN, 16 SUBSTITUTED, 0 PASS

PASS needs real services only. A SUBSTITUTED step ran, but a scripted owner or transport stood in, and never
counts as a PASS. A BLOCKED_UPSTREAM part names the owner and issues that owe the missing piece.
The rules and Gherkin are those of #2002; its comments are binding.

### SUBSTITUTED — parallel changes: at most one effect each, foreign and newer data kept

- Expected: two changes on one revision: exactly one winner, the other a conflict, nothing overwritten; at most one OPEN Cart per scope
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost); no browser for this part: the two requests are sent straight to D24 with the storefront credential (a page serialises its writes); the first adds are sent straight to D24 with the storefront's own token (no browser: the page serialises its own requests)
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: racing first additions, stale proposals, a second CREATE, transfers, repeats and evaluations: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: conflicts a stale change and lets exactly one racing first addition open the Cart | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: lets exactly one racing first addition open the Cart | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: never lands a stale "no Cart" proposal on an existing Cart | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: refuses a second scoped CREATE with a conflict | 1 passed in tests/integration/cart-transfer-postgres.test.ts: lets exactly one of two racing transfers win | 1 passed in tests/integration/cart-repeat-postgres.test.ts: lets exactly one of two racing repeats of one intent create a Cart | 1 passed in tests/integration/cart-lifecycle-postgres.test.ts: closes a Cart once when two evaluations race
  - **SUBSTITUTED** Composed run, D24 to owners: two real HTTP changes of one revision overlapping on one stored Guest Cart, the same add delivered twice at once, then an independent read: two overlapping changes of revision 1 answered 200 and 412 (revision 2, winner 3); the same add delivered twice at once answered 200 and 200 and the Cart then holds revision 3 with amounts 400, 4 [D24 calls of the backend: none]
  - **SUBSTITUTED** Composed run, D24 to owners: two overlapping first adds of one key and two Guests adding at once: two overlapping first adds of the same key and request (answers 200 and 200) left exactly one new OPEN Guest Cart; two Guests adding at the same moment each got their own session and Cart (2 new Carts). A Guest session without a Cart cannot be held by a visitor (the first add issues both), so a first insert on one existing Guest scope is raced by the same-key case [D24 calls of the backend: none]

### SUBSTITUTED — lost response and retry with the same Idempotency-Key apply once

- Expected: a lost response then a retry with the same Idempotency-Key applies once and returns the original result
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; D24 Storefront API edge code (in process); Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run; owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost); the stored completion time of the Action invocation aged by SQL (Core's saved-reply window is measured from it); the repeat is sent straight to D24 with the storefront's own token
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: a retried invocation applies once, effects bind two revisions atomically: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: answers a retried invocation from what it committed, without judging again or a second effect | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: applies a retried invocation once and rejects a stale revision without a new revision | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: binds one effect to two Cart revisions atomically and recovers both after a lost response | 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: answers a retried invocation only with a valid receipt again
  - **SUBSTITUTED** D24 edge: an honest retry is the very same request: 1 passed in tests/unit/carts.test.ts: repeats an honest retry as the very same request
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a reply lost on the real transport and a retry from the browser: the lost reply was repeated with the same key and the Cart holds exactly one line [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200]
  - **SUBSTITUTED** Composed run, D24 to owners: a same-key repeat just inside and just past the 7 day recovery window of a saved reply: a same-key repeat 60 seconds inside 7 days was answered with the very same stored reply (200); 5 seconds past 7 days it was answered 409 ({"_tag":"StorefrontActionAlreadyCommittedProblem","detail":"Změna již byla provedena. Obnovte si akt) and opened no Cart [D24 calls of the backend: none]

### SUBSTITUTED — one owner out: an unrelated operation still works and the outage is not an empty Cart

- Expected: one owner out: an unrelated operation still works, a removal succeeds, a read is a refusal and never an empty Cart, nothing is written without the required admission
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; D24 Storefront API edge code (in process); Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run; owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost)
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: a removal during an outage, and an add stopped by the owner that is not current: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: removes an occurrence during a Pricing and Availability outage and leaves the same empty OPEN Cart | 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: removes an occurrence on a context-only receipt while every other owner is unavailable | 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: stops the add with the typed refusal of the owner that is not current
  - **SUBSTITUTED** D24 edge: an unverifiable owner is a refusal, a read is unverified, Customer Context out is a refusal: 1 passed in tests/unit/carts.test.ts: maps a Cart that cannot verify an owner to the fail-closed refusal | 1 passed in tests/unit/carts.test.ts: reads the Cart unverified when its owners cannot be verified | 1 passed in tests/unit/carts.test.ts: is a refusal, not an empty Cart, when Customer Context cannot answer
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): fault injection per owner boundary: adding with each owner out in turn (assortment (503), availability (503), pricing (503), tax (200), catalog (503), commerce-customer-context (503), commerce-cart (503)) said “Košík teď nelze změnit. Nic se nepřidalo.” (TAX: the add is accepted and its Tax verified again later) and left no half-written Cart; returning to a READY Cart with each owner out (assortment: LINES; availability: LINES; pricing: LINES; tax: LINES; catalog: LINES; commerce-customer-context: LINES; commerce-cart: LINES) kept the lines, never an empty Cart, and blocked Continue; after recovery the same Cart is READY and Continue is enabled [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 503; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 503; GET /contents -> 200; GET /carts/current -> 503; GET /contents -> 200; GET /carts/current -> 200]

### SUBSTITUTED — a stale revision answers a conflict with no new revision

- Expected: a stale revision answers 412 or a conflict with no new revision; a write without a revision is 428
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; D24 Storefront API edge code (in process); Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run; owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost)
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: a retried invocation and a stale revision write no new revision: 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: applies a retried invocation once and rejects a stale revision without a new revision
  - **SUBSTITUTED** D24 edge: 428 without a revision, 412 on a stale one: 1 passed in tests/unit/carts.test.ts: needs the revision the caller saw before any owner is asked (428) | 1 passed in tests/unit/carts.test.ts: states a change on the revision the caller named, and the Cart owner refuses a stale one with 412
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): 412, 428, 422 and 409 over HTTP with real owners: a change at a revision that was no longer current answered 412 and the page said the Cart changed elsewhere; the older tab's first change was answered by the owner at once, not refused for its anti-forgery token (newest PATCH 200 {"cartId":"0d6c820a-76e2-4b56-9b00-fbdfc1691139","guest":{"continuity":"VERIFIED"},"outcome":"UPDATED","revision":2} | stale PATCH 412 {"_tag":"StorefrontPreconditionFailedProblem","detail":"Údaje se mezitím změnily. Načtěte aktuální verzi a zkuste to zno): every tab of one visitor holds the same token (#2002) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/cda19d6d-1bab-4c08-b9ba-d5a8ae39024f -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/cda19d6d-1bab-4c08-b9ba-d5a8ae39024f -> 412]

### BLOCKED_UPSTREAM — no leak of another visit in any of the above

- Expected: no content, token, session, key or voucher of another visit appears in any answer, log or diagnostic, and one effect behind two correlation ids is one purchase
- Real services: commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role; D24 Storefront API edge code (in process); Chromium (Playwright); reference Storefront Application served by its own modern serve, with its real BFF and its real storefront credentials; Shell gateway; Commerce Storefront API edge (D24, a process); Customer Context; Market Catalog; Catalog; Assortment; Availability; Inventory; Pricing; Payment Term Catalog; TAX; Commerce Cart; Storefront Registry (host, language and address Actions); PostgreSQL; SpiceDB
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts); every owner on the wire (scripted by cart-owner-script.ts); no Shell, PostgreSQL, browser or BFF in the run; owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds); the plain-http localhost origin of the deployment (a profile admits http only for localhost); the Guest session ended by Customer Context's own `revoke_guest_session` routine called by SQL under the owner's scope
- Observed:
  - **SUBSTITUTED** Cart owner on PostgreSQL: one disclosure rule on every error path, and diagnostics that leak no content: 1 passed in tests/integration/cart-wave2b-fixes-postgres.test.ts: applies one disclosure rule on the read and on every error path | 1 passed in tests/integration/cart-disclosure-diagnostics-postgres.test.ts: records one diagnostic per operation that tells the outcomes apart and leaks no content | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: gives the content of the Cart only against an owner disclosure of content
  - **SUBSTITUTED** D24 edge: one correlation behind every owner call, no secret in a place owners log: 1 passed in tests/unit/carts.test.ts: keeps one correlation behind every owner call of one request, and a new one for its repeat | 1 passed in tests/unit/carts.test.ts: sends the owners no token, session, key or voucher in a place they would log it
  - **BLOCKED_UPSTREAM** Composed run, browser to owners: redaction in the real logs, errors and traces of every process: declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step
    - Blocked by: Composed-world acceptance driver (reference Storefront BFF and a browser against the world of apps/shell-super-app/tests/support/commerce-storefront-world.ts) (issues #1974, #2004)
  - **SUBSTITUTED** Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): after a Guest session ended nothing of that Guest is shown to it, a replay or a new visitor: after Customer Context's own routine ended the Guest session the page showed no Cart (0 lines) and a new visitor saw none; a replay of the first add presenting the ended session was answered 409 ({"_tag":"StorefrontConflictProblem","detail":"Tento požadavek už byl použit pro ), the same key with no session 403, and reading with the ended session 200 ({"state":"NO_OPEN_CART"}) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]

```json acceptance-evidence
{
  "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I4-CONCURRENCY",
  "scenario": "I4-CONCURRENCY",
  "sha": "ea52f9db3927f050a2a795df4c1769b1f6222ca5",
  "steps": [
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I4-CONCURRENCY",
      "expected": "two changes on one revision: exactly one winner, the other a conflict, nothing overwritten; at most one OPEN Cart per scope",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: racing first additions, stale proposals, a second CREATE, transfers, repeats and evaluations: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: conflicts a stale change and lets exactly one racing first addition open the Cart | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: lets exactly one racing first addition open the Cart | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: never lands a stale \"no Cart\" proposal on an existing Cart | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: refuses a second scoped CREATE with a conflict | 1 passed in tests/integration/cart-transfer-postgres.test.ts: lets exactly one of two racing transfers win | 1 passed in tests/integration/cart-repeat-postgres.test.ts: lets exactly one of two racing repeats of one intent create a Cart | 1 passed in tests/integration/cart-lifecycle-postgres.test.ts: closes a Cart once when two evaluations race\n[SUBSTITUTED] Composed run, D24 to owners: two real HTTP changes of one revision overlapping on one stored Guest Cart, the same add delivered twice at once, then an independent read: two overlapping changes of revision 1 answered 200 and 412 (revision 2, winner 3); the same add delivered twice at once answered 200 and 200 and the Cart then holds revision 3 with amounts 400, 4 [D24 calls of the backend: none]\n[SUBSTITUTED] Composed run, D24 to owners: two overlapping first adds of one key and two Guests adding at once: two overlapping first adds of the same key and request (answers 200 and 200) left exactly one new OPEN Guest Cart; two Guests adding at the same moment each got their own session and Cart (2 new Carts). A Guest session without a Cart cannot be held by a visitor (the first add issues both), so a first insert on one existing Guest scope is raced by the same-key case [D24 calls of the backend: none]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: racing first additions, stale proposals, a second CREATE, transfers, repeats and evaluations",
          "observed": "1 passed in tests/integration/cart-customer-change-postgres.test.ts: conflicts a stale change and lets exactly one racing first addition open the Cart | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: lets exactly one racing first addition open the Cart | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: never lands a stale \"no Cart\" proposal on an existing Cart | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: refuses a second scoped CREATE with a conflict | 1 passed in tests/integration/cart-transfer-postgres.test.ts: lets exactly one of two racing transfers win | 1 passed in tests/integration/cart-repeat-postgres.test.ts: lets exactly one of two racing repeats of one intent create a Cart | 1 passed in tests/integration/cart-lifecycle-postgres.test.ts: closes a Cart once when two evaluations race",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, D24 to owners: two real HTTP changes of one revision overlapping on one stored Guest Cart, the same add delivered twice at once, then an independent read",
          "observed": "two overlapping changes of revision 1 answered 200 and 412 (revision 2, winner 3); the same add delivered twice at once answered 200 and 200 and the Cart then holds revision 3 with amounts 400, 4 [D24 calls of the backend: none]",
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
            "no browser for this part: the two requests are sent straight to D24 with the storefront credential (a page serialises its writes)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, D24 to owners: two overlapping first adds of one key and two Guests adding at once",
          "observed": "two overlapping first adds of the same key and request (answers 200 and 200) left exactly one new OPEN Guest Cart; two Guests adding at the same moment each got their own session and Cart (2 new Carts). A Guest session without a Cart cannot be held by a visitor (the first add issues both), so a first insert on one existing Guest scope is raced by the same-key case [D24 calls of the backend: none]",
          "realServices": [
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
            "Shell gateway",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
            "the first adds are sent straight to D24 with the storefront's own token (no browser: the page serialises its own requests)"
          ],
          "verdict": "SUBSTITUTED"
        }
      ],
      "realServices": [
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
      "step": "parallel changes: at most one effect each, foreign and newer data kept",
      "substitutes": [
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
        "no browser for this part: the two requests are sent straight to D24 with the storefront credential (a page serialises its writes)",
        "the first adds are sent straight to D24 with the storefront's own token (no browser: the page serialises its own requests)"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I4-CONCURRENCY",
      "expected": "a lost response then a retry with the same Idempotency-Key applies once and returns the original result",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: a retried invocation applies once, effects bind two revisions atomically: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: answers a retried invocation from what it committed, without judging again or a second effect | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: applies a retried invocation once and rejects a stale revision without a new revision | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: binds one effect to two Cart revisions atomically and recovers both after a lost response | 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: answers a retried invocation only with a valid receipt again\n[SUBSTITUTED] D24 edge: an honest retry is the very same request: 1 passed in tests/unit/carts.test.ts: repeats an honest retry as the very same request\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a reply lost on the real transport and a retry from the browser: the lost reply was repeated with the same key and the Cart holds exactly one line [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200]\n[SUBSTITUTED] Composed run, D24 to owners: a same-key repeat just inside and just past the 7 day recovery window of a saved reply: a same-key repeat 60 seconds inside 7 days was answered with the very same stored reply (200); 5 seconds past 7 days it was answered 409 ({\"_tag\":\"StorefrontActionAlreadyCommittedProblem\",\"detail\":\"Změna již byla provedena. Obnovte si akt) and opened no Cart [D24 calls of the backend: none]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: a retried invocation applies once, effects bind two revisions atomically",
          "observed": "1 passed in tests/integration/cart-customer-change-postgres.test.ts: answers a retried invocation from what it committed, without judging again or a second effect | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: applies a retried invocation once and rejects a stale revision without a new revision | 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: binds one effect to two Cart revisions atomically and recovers both after a lost response | 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: answers a retried invocation only with a valid receipt again",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: an honest retry is the very same request",
          "observed": "1 passed in tests/unit/carts.test.ts: repeats an honest retry as the very same request",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): a reply lost on the real transport and a retry from the browser",
          "observed": "the lost reply was repeated with the same key and the Cart holds exactly one line [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200]",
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
          "level": "Composed run, D24 to owners: a same-key repeat just inside and just past the 7 day recovery window of a saved reply",
          "observed": "a same-key repeat 60 seconds inside 7 days was answered with the very same stored reply (200); 5 seconds past 7 days it was answered 409 ({\"_tag\":\"StorefrontActionAlreadyCommittedProblem\",\"detail\":\"Změna již byla provedena. Obnovte si akt) and opened no Cart [D24 calls of the backend: none]",
          "realServices": [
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
            "Shell gateway",
            "PostgreSQL",
            "SpiceDB"
          ],
          "substitutes": [
            "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
            "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
            "the stored completion time of the Action invocation aged by SQL (Core's saved-reply window is measured from it)",
            "the repeat is sent straight to D24 with the storefront's own token"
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
      "step": "lost response and retry with the same Idempotency-Key apply once",
      "substitutes": [
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run",
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
        "the stored completion time of the Action invocation aged by SQL (Core's saved-reply window is measured from it)",
        "the repeat is sent straight to D24 with the storefront's own token"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I4-CONCURRENCY",
      "expected": "one owner out: an unrelated operation still works, a removal succeeds, a read is a refusal and never an empty Cart, nothing is written without the required admission",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: a removal during an outage, and an add stopped by the owner that is not current: 1 passed in tests/integration/cart-customer-change-postgres.test.ts: removes an occurrence during a Pricing and Availability outage and leaves the same empty OPEN Cart | 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: removes an occurrence on a context-only receipt while every other owner is unavailable | 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: stops the add with the typed refusal of the owner that is not current\n[SUBSTITUTED] D24 edge: an unverifiable owner is a refusal, a read is unverified, Customer Context out is a refusal: 1 passed in tests/unit/carts.test.ts: maps a Cart that cannot verify an owner to the fail-closed refusal | 1 passed in tests/unit/carts.test.ts: reads the Cart unverified when its owners cannot be verified | 1 passed in tests/unit/carts.test.ts: is a refusal, not an empty Cart, when Customer Context cannot answer\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): fault injection per owner boundary: adding with each owner out in turn (assortment (503), availability (503), pricing (503), tax (200), catalog (503), commerce-customer-context (503), commerce-cart (503)) said “Košík teď nelze změnit. Nic se nepřidalo.” (TAX: the add is accepted and its Tax verified again later) and left no half-written Cart; returning to a READY Cart with each owner out (assortment: LINES; availability: LINES; pricing: LINES; tax: LINES; catalog: LINES; commerce-customer-context: LINES; commerce-cart: LINES) kept the lines, never an empty Cart, and blocked Continue; after recovery the same Cart is READY and Continue is enabled [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 503; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 503; GET /contents -> 200; GET /carts/current -> 503; GET /contents -> 200; GET /carts/current -> 200]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: a removal during an outage, and an add stopped by the owner that is not current",
          "observed": "1 passed in tests/integration/cart-customer-change-postgres.test.ts: removes an occurrence during a Pricing and Availability outage and leaves the same empty OPEN Cart | 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: removes an occurrence on a context-only receipt while every other owner is unavailable | 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: stops the add with the typed refusal of the owner that is not current",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: an unverifiable owner is a refusal, a read is unverified, Customer Context out is a refusal",
          "observed": "1 passed in tests/unit/carts.test.ts: maps a Cart that cannot verify an owner to the fail-closed refusal | 1 passed in tests/unit/carts.test.ts: reads the Cart unverified when its owners cannot be verified | 1 passed in tests/unit/carts.test.ts: is a refusal, not an empty Cart, when Customer Context cannot answer",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): fault injection per owner boundary",
          "observed": "adding with each owner out in turn (assortment (503), availability (503), pricing (503), tax (200), catalog (503), commerce-customer-context (503), commerce-cart (503)) said “Košík teď nelze změnit. Nic se nepřidalo.” (TAX: the add is accepted and its Tax verified again later) and left no half-written Cart; returning to a READY Cart with each owner out (assortment: LINES; availability: LINES; pricing: LINES; tax: LINES; catalog: LINES; commerce-customer-context: LINES; commerce-cart: LINES) kept the lines, never an empty Cart, and blocked Continue; after recovery the same Cart is READY and Continue is enabled [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 503; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 503; GET /contents -> 200; GET /carts/current -> 200; GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 503; GET /contents -> 200; GET /carts/current -> 503; GET /contents -> 200; GET /carts/current -> 200]",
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
      "step": "one owner out: an unrelated operation still works and the outage is not an empty Cart",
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
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I4-CONCURRENCY",
      "expected": "a stale revision answers 412 or a conflict with no new revision; a write without a revision is 428",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: a retried invocation and a stale revision write no new revision: 1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: applies a retried invocation once and rejects a stale revision without a new revision\n[SUBSTITUTED] D24 edge: 428 without a revision, 412 on a stale one: 1 passed in tests/unit/carts.test.ts: needs the revision the caller saw before any owner is asked (428) | 1 passed in tests/unit/carts.test.ts: states a change on the revision the caller named, and the Cart owner refuses a stale one with 412\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): 412, 428, 422 and 409 over HTTP with real owners: a change at a revision that was no longer current answered 412 and the page said the Cart changed elsewhere; the older tab's first change was answered by the owner at once, not refused for its anti-forgery token (newest PATCH 200 {\"cartId\":\"0d6c820a-76e2-4b56-9b00-fbdfc1691139\",\"guest\":{\"continuity\":\"VERIFIED\"},\"outcome\":\"UPDATED\",\"revision\":2} | stale PATCH 412 {\"_tag\":\"StorefrontPreconditionFailedProblem\",\"detail\":\"Údaje se mezitím změnily. Načtěte aktuální verzi a zkuste to zno): every tab of one visitor holds the same token (#2002) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/cda19d6d-1bab-4c08-b9ba-d5a8ae39024f -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/cda19d6d-1bab-4c08-b9ba-d5a8ae39024f -> 412]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: a retried invocation and a stale revision write no new revision",
          "observed": "1 passed in tests/integration/cart-scope-lifecycle-postgres.test.ts: applies a retried invocation once and rejects a stale revision without a new revision",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: 428 without a revision, 412 on a stale one",
          "observed": "1 passed in tests/unit/carts.test.ts: needs the revision the caller saw before any owner is asked (428) | 1 passed in tests/unit/carts.test.ts: states a change on the revision the caller named, and the Cart owner refuses a stale one with 412",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): 412, 428, 422 and 409 over HTTP with real owners",
          "observed": "a change at a revision that was no longer current answered 412 and the page said the Cart changed elsewhere; the older tab's first change was answered by the owner at once, not refused for its anti-forgery token (newest PATCH 200 {\"cartId\":\"0d6c820a-76e2-4b56-9b00-fbdfc1691139\",\"guest\":{\"continuity\":\"VERIFIED\"},\"outcome\":\"UPDATED\",\"revision\":2} | stale PATCH 412 {\"_tag\":\"StorefrontPreconditionFailedProblem\",\"detail\":\"Údaje se mezitím změnily. Načtěte aktuální verzi a zkuste to zno): every tab of one visitor holds the same token (#2002) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/cda19d6d-1bab-4c08-b9ba-d5a8ae39024f -> 200; GET /carts/current -> 200; PATCH /carts/current/lines/cda19d6d-1bab-4c08-b9ba-d5a8ae39024f -> 412]",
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
      "step": "a stale revision answers a conflict with no new revision",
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
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I4-CONCURRENCY",
      "expected": "no content, token, session, key or voucher of another visit appears in any answer, log or diagnostic, and one effect behind two correlation ids is one purchase",
      "observed": "[SUBSTITUTED] Cart owner on PostgreSQL: one disclosure rule on every error path, and diagnostics that leak no content: 1 passed in tests/integration/cart-wave2b-fixes-postgres.test.ts: applies one disclosure rule on the read and on every error path | 1 passed in tests/integration/cart-disclosure-diagnostics-postgres.test.ts: records one diagnostic per operation that tells the outcomes apart and leaks no content | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: gives the content of the Cart only against an owner disclosure of content\n[SUBSTITUTED] D24 edge: one correlation behind every owner call, no secret in a place owners log: 1 passed in tests/unit/carts.test.ts: keeps one correlation behind every owner call of one request, and a new one for its repeat | 1 passed in tests/unit/carts.test.ts: sends the owners no token, session, key or voucher in a place they would log it\n[BLOCKED_UPSTREAM] Composed run, browser to owners: redaction in the real logs, errors and traces of every process: declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step\n[SUBSTITUTED] Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): after a Guest session ended nothing of that Guest is shown to it, a replay or a new visitor: after Customer Context's own routine ended the Guest session the page showed no Cart (0 lines) and a new visitor saw none; a replay of the first add presenting the ended session was answered 409 ({\"_tag\":\"StorefrontConflictProblem\",\"detail\":\"Tento požadavek už byl použit pro ), the same key with no session 403, and reading with the ended session 200 ({\"state\":\"NO_OPEN_CART\"}) [D24 calls of the backend: GET /products/%2Fcs%2Fcs-product%2Fkoupitelny-produkt -> 200; POST /carts/current/lines -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200; GET /contents -> 200; GET /carts/current -> 200]",
      "parts": [
        {
          "level": "Cart owner on PostgreSQL: one disclosure rule on every error path, and diagnostics that leak no content",
          "observed": "1 passed in tests/integration/cart-wave2b-fixes-postgres.test.ts: applies one disclosure rule on the read and on every error path | 1 passed in tests/integration/cart-disclosure-diagnostics-postgres.test.ts: records one diagnostic per operation that tells the outcomes apart and leaks no content | 1 passed in tests/integration/cart-customer-change-postgres.test.ts: gives the content of the Cart only against an owner disclosure of content",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "level": "D24 edge: one correlation behind every owner call, no secret in a place owners log",
          "observed": "1 passed in tests/unit/carts.test.ts: keeps one correlation behind every owner call of one request, and a new one for its repeat | 1 passed in tests/unit/carts.test.ts: sends the owners no token, session, key or voucher in a place they would log it",
          "realServices": ["D24 Storefront API edge code (in process)"],
          "substitutes": [
            "every owner on the wire (scripted by cart-owner-script.ts)",
            "no Shell, PostgreSQL, browser or BFF in the run"
          ],
          "verdict": "SUBSTITUTED"
        },
        {
          "blocker": {
            "issues": [1974, 2004],
            "owner": "Composed-world acceptance driver (reference Storefront BFF and a browser against the world of apps/shell-super-app/tests/support/commerce-storefront-world.ts)",
            "reason": "The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step"
          },
          "level": "Composed run, browser to owners: redaction in the real logs, errors and traces of every process",
          "observed": "declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM"
        },
        {
          "level": "Composed run, browser to owners (Chromium, reference Storefront BFF, real D24): after a Guest session ended nothing of that Guest is shown to it, a replay or a new visitor",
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
            "the Guest session ended by Customer Context's own `revoke_guest_session` routine called by SQL under the owner's scope"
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
      "step": "no leak of another visit in any of the above",
      "substitutes": [
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)",
        "every owner on the wire (scripted by cart-owner-script.ts)",
        "no Shell, PostgreSQL, browser or BFF in the run",
        "owner seeds written by SQL (display price, stock, Commerce Quantity rule, TAX state: the world's substitutedSeeds)",
        "the plain-http localhost origin of the deployment (a profile admits http only for localhost)",
        "the Guest session ended by Customer Context's own `revoke_guest_session` routine called by SQL under the owner's scope"
      ],
      "verdict": "BLOCKED_UPSTREAM"
    }
  ]
}
```
