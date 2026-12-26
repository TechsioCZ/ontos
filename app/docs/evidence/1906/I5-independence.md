# I5-INDEPENDENCE — evidence for #2004 (E29 Cart, #1915)

- SHA: `bf47cd50c2afad071f48ccd2058bcff9d8c07d1b` (`git rev-parse HEAD` of the clean tree the run was made on)
- Command: `cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I5-INDEPENDENCE`
- Scope: local run on the developer machine; no cloud, no deployment; the PostgreSQL and SpiceDB it was given are named in the run-environment file of this folder
- Steps: 0 FAIL, 1 BLOCKED_UPSTREAM, 0 NOT_RUN, 1 SUBSTITUTED, 1 PASS
- Parts: 0 FAIL, 1 BLOCKED_UPSTREAM, 0 NOT_RUN, 1 SUBSTITUTED, 4 PASS

PASS needs real services only. A SUBSTITUTED step ran, but a scripted owner or transport stood in, and never
counts as a PASS. A BLOCKED_UPSTREAM part names the owner and issues that owe the missing piece.
The rules and Gherkin are those of #2004; its comments are binding.

### BLOCKED_UPSTREAM — reference UI uses @techsio/ui-kit and its tokens

- Expected: the reference Cart UI is built on @techsio/ui-kit and its tokens, and runs in a browser against the real BFF
- Real services: source files of apps/storefront-reference/src/cart
- Substitutes: none
- Observed:
  - **PASS** Source of the reference Cart UI: 3 of 4 Cart screen files import @techsio/ui-kit; raw form controls in: none
  - **BLOCKED_UPSTREAM** Composed run, browser to owners: the Cart UI rendered in a browser against the real BFF with notifications, confirmation and blockers: declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step
    - Blocked by: Composed-world acceptance driver (reference Storefront BFF and a browser against the world of apps/shell-super-app/tests/support/commerce-storefront-world.ts) (issues #1974, #2004)

### SUBSTITUTED — dependencies stay selective: no module imports another deployment private source

- Expected: no Cart or edge source imports another deployment’s private source; an unavailable owner without a role in an operation does not block it
- Real services: source files of commerce-cart and commerce-storefront-api; commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role
- Substitutes: Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)
- Observed:
  - **PASS** Imports of the Cart owner and the edge: 249 source files scanned; relative imports into another vertical: none
  - **SUBSTITUTED** Cart owner on PostgreSQL: a removal needs no other owner, an Approval-free Cart stays OPEN: 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: removes an occurrence on a context-only receipt while every other owner is unavailable

### PASS — published contracts stay compatible with the baseline

- Expected: the published contracts keep the baseline: the route table and the OpenAPI document are pinned, and the approved v1 Final Cart Candidate and Preapproval observation keep their meaning and the exact decimal quantity
- Real services: OpenAPI document generated from the contract definitions; commerce.cart services and Actions; PostgreSQL 18 with RLS and the runtime role
- Substitutes: none
- Observed:
  - **PASS** Published Storefront API contract (no service): 78 passed in tests/unit/channel-route-table.test.ts: every test | 8 passed in tests/unit/storefront-openapi.test.ts: every test
  - **PASS** Cart owner v1 regression on PostgreSQL (#1929, #1993, K6): 1 passed in tests/integration/cart-final-candidate-recovery-postgres.test.ts: every test | 1 passed in tests/integration/cart-preapproval-observation-postgres.test.ts: every test

```json acceptance-evidence
{
  "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I5-INDEPENDENCE",
  "scenario": "I5-INDEPENDENCE",
  "sha": "bf47cd50c2afad071f48ccd2058bcff9d8c07d1b",
  "steps": [
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I5-INDEPENDENCE",
      "expected": "the reference Cart UI is built on @techsio/ui-kit and its tokens, and runs in a browser against the real BFF",
      "observed": "[PASS] Source of the reference Cart UI: 3 of 4 Cart screen files import @techsio/ui-kit; raw form controls in: none\n[BLOCKED_UPSTREAM] Composed run, browser to owners: the Cart UI rendered in a browser against the real BFF with notifications, confirmation and blockers: declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step",
      "parts": [
        {
          "level": "Source of the reference Cart UI",
          "observed": "3 of 4 Cart screen files import @techsio/ui-kit; raw form controls in: none",
          "realServices": ["source files of apps/storefront-reference/src/cart"],
          "substitutes": [],
          "verdict": "PASS"
        },
        {
          "blocker": {
            "issues": [1974, 2004],
            "owner": "Composed-world acceptance driver (reference Storefront BFF and a browser against the world of apps/shell-super-app/tests/support/commerce-storefront-world.ts)",
            "reason": "The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step"
          },
          "level": "Composed run, browser to owners: the Cart UI rendered in a browser against the real BFF with notifications, confirmation and blockers",
          "observed": "declared by the plan; not probed in this run. The world hosts commerce.cart and TAX as real processes (commerce-storefront-cart-world.test.ts), but no run of this step drives them from a browser through the reference Storefront's BFF, and the Cart's verification of a candidate with its owners is blocked by the owners named in the other parts of the step",
          "realServices": [],
          "substitutes": [],
          "verdict": "BLOCKED_UPSTREAM"
        }
      ],
      "realServices": ["source files of apps/storefront-reference/src/cart"],
      "step": "reference UI uses @techsio/ui-kit and its tokens",
      "substitutes": [],
      "verdict": "BLOCKED_UPSTREAM"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I5-INDEPENDENCE",
      "expected": "no Cart or edge source imports another deployment’s private source; an unavailable owner without a role in an operation does not block it",
      "observed": "[PASS] Imports of the Cart owner and the edge: 249 source files scanned; relative imports into another vertical: none\n[SUBSTITUTED] Cart owner on PostgreSQL: a removal needs no other owner, an Approval-free Cart stays OPEN: 1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: removes an occurrence on a context-only receipt while every other owner is unavailable",
      "parts": [
        {
          "level": "Imports of the Cart owner and the edge",
          "observed": "249 source files scanned; relative imports into another vertical: none",
          "realServices": ["source files of commerce-cart and commerce-storefront-api"],
          "substitutes": [],
          "verdict": "PASS"
        },
        {
          "level": "Cart owner on PostgreSQL: a removal needs no other owner, an Approval-free Cart stays OPEN",
          "observed": "1 passed in tests/integration/cart-candidate-receipt-postgres.test.ts: removes an occurrence on a context-only receipt while every other owner is unavailable",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [
            "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
          ],
          "verdict": "SUBSTITUTED"
        }
      ],
      "realServices": [
        "source files of commerce-cart and commerce-storefront-api",
        "commerce.cart services and Actions",
        "PostgreSQL 18 with RLS and the runtime role"
      ],
      "step": "dependencies stay selective: no module imports another deployment private source",
      "substitutes": [
        "Catalog, Assortment, Availability, Pricing, TAX, Customer Context and Privacy answers (scripted ports of cart-owner-fixtures.ts)"
      ],
      "verdict": "SUBSTITUTED"
    },
    {
      "command": "cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario I5-INDEPENDENCE",
      "expected": "the published contracts keep the baseline: the route table and the OpenAPI document are pinned, and the approved v1 Final Cart Candidate and Preapproval observation keep their meaning and the exact decimal quantity",
      "observed": "[PASS] Published Storefront API contract (no service): 78 passed in tests/unit/channel-route-table.test.ts: every test | 8 passed in tests/unit/storefront-openapi.test.ts: every test\n[PASS] Cart owner v1 regression on PostgreSQL (#1929, #1993, K6): 1 passed in tests/integration/cart-final-candidate-recovery-postgres.test.ts: every test | 1 passed in tests/integration/cart-preapproval-observation-postgres.test.ts: every test",
      "parts": [
        {
          "level": "Published Storefront API contract (no service)",
          "observed": "78 passed in tests/unit/channel-route-table.test.ts: every test | 8 passed in tests/unit/storefront-openapi.test.ts: every test",
          "realServices": ["OpenAPI document generated from the contract definitions"],
          "substitutes": [],
          "verdict": "PASS"
        },
        {
          "level": "Cart owner v1 regression on PostgreSQL (#1929, #1993, K6)",
          "observed": "1 passed in tests/integration/cart-final-candidate-recovery-postgres.test.ts: every test | 1 passed in tests/integration/cart-preapproval-observation-postgres.test.ts: every test",
          "realServices": ["commerce.cart services and Actions", "PostgreSQL 18 with RLS and the runtime role"],
          "substitutes": [],
          "verdict": "PASS"
        }
      ],
      "realServices": [
        "OpenAPI document generated from the contract definitions",
        "commerce.cart services and Actions",
        "PostgreSQL 18 with RLS and the runtime role"
      ],
      "step": "published contracts stay compatible with the baseline",
      "substitutes": [],
      "verdict": "PASS"
    }
  ]
}
```
