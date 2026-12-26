# Run environment and result of the resilience lane (w90, #2002 and #2004)

Code commit `1c34e77ebf` (clean tree; the evidence commit that follows touches only this folder). Throwaway native services (Docker
did not answer): PostgreSQL 17.11 (Homebrew, port 5990, `pnpm db:migrate`), SpiceDB v1.57.0 memory datastore restarted before every
invocation (ports 50990/8990), the `docker exec ... pg_dump|pg_restore` shim, `CI=true`, `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse`
with the reference Storefront built alone (`modern build --deploy-target node`, type check separate), `nice -n 10`, one worker, one
invocation at a time. No `pnpm build` of the whole tree was made: the composed tests of this lane compile their own owners.

| Test                                                                                         | Result at `1c34e77ebf`                             |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `tests/integration/cart-resilience-owner-faults.test.ts` Guest                               | PASS                                               |
| same, another Tenant storefront presenting the Guest session                                 | PASS (see the 500 below)                           |
| same, Retail Customer                                                                        | PASS                                               |
| same, Retail Customer: the last line is removed while Pricing is gone                        | FAIL (owed by Customer Context and Pricing, below) |
| `tests/integration/cart-operator-diagnostics.test.ts`                                        | PASS (the refusal without the right only)          |
| `tests/integration/commerce-storefront-cart-a11y-browser.test.ts` (journey `i5.a11y-states`) | PASSED                                             |
| `verticals/commerce-storefront-api/tests/unit/cart-operation-matrix.test.ts`                 | 9 passed                                           |
| `verticals/commerce-storefront-api/tests/unit/carts.test.ts` (after the fix)                 | 131 passed                                         |
| `apps/storefront-reference` unit: cart-page, cart-screen, sign-in-page                       | 68 passed                                          |

## What the resilience proofs do on the real path

- The Cart owner's process is killed (SIGKILL) after it committed a write and before its reply reached the Shell (the Shell discards
  the answer of the first Cart Action it relays, once the Cart has committed). The visitor is answered 503
  `ACTION_COMMIT_UNCONFIRMED`; Core holds the invocation as `succeeded`; while the process is gone a read is 503, never
  `NO_OPEN_CART`; after the process is started again the rival change of the old revision is 412, the repeat of the first (same key,
  body, line and If-Match) is 200 with `Idempotent-Replayed: true` and writes no revision, and four overlapping repeats are four
  200s with no revision written. Guest and Retail.
- A Pricing answer held back after Pricing gave it, while a newer change moves the Cart on: the older request is answered 412
  `ACTION_REVISION_CONFLICT`, exactly the newer change is written.
- The same key presented for another Market (403 / 422), another Channel (403) and another Tenant's storefront (500, see below)
  after a write gets no stored reply and nothing of the first visit, and writes nothing.
- The last line removed with the process of Pricing, Availability, TAX, Assortment or Catalog killed (and started again) in turn:
  204 each for the Guest. For the Retail Customer 204 except with Pricing gone.
- The log of every process of the world (each owner, the edge, the Shell's own) holds none of: the portal password, the module and
  client keys, the access token and its signature, the customer's session cookie, the Guest session, the customer's e-mail,
  the Cart's receipt key, the Idempotency-Key of the write, every secret setting each process was started with.

## Defects found

- Fixed, `9bd48be017` (owner: Commerce Storefront API edge, #2002/#1974): a Guest's removal asked Customer Context for the display
  context of the holder, which a removal does not use and which Customer Context states with the help of Pricing: with Pricing out
  the last line could not be removed (503 `CUSTOMER_DATA_UNAVAILABLE`). The removal route no longer asks.
- Fixed, `1c34e77ebf` (owner: reference Storefront, #2004/#1975): the Cart and sign-in pages had no document language and no title,
  and the Cart no main landmark and no h1 (found by the accessibility journey, red on `c6fe978a7d`).
- NOT fixed, owed by Customer Context and Pricing (#2002, #1931): the signed-in Retail Customer's removal with Pricing gone is 503
  `AUTHORIZATION_UNAVAILABLE`. The edge's own holder resolution reads Customer Context's `storefront-purchasing-context`, which asks
  Pricing for the supported currencies and answers 503. The test (`Retail Customer: the last line is removed while Pricing is
  gone`) stays red until Customer Context states the holder without Pricing for a removal.
- Observed, not proven a defect: a Guest session presented with another Tenant's storefront credential is answered 500
  `INTERNAL_ERROR` (outcome class `defect`) after Customer Context issued a replacement Guest session in that Tenant. Nothing leaks and
  nothing is written. In this world the second Tenant holds no delegation to the Cart owner, which is the likely reason; a Tenant with
  the Cart installed was not run.

## Not proven

- The positive operator read of the diagnostics (records of accepted, conflict, replay, with their redaction): the world's staff
  credential is an API key whose capabilities are fixed when the world is made, so a role assigned afterwards does not reach it; the
  world is not this lane's. Only the refusal without the right is proven composed. The Cart outputs of #1992, #1993, #1995 and #1996
  answer a schema refusal (400) before authorization to a staff call with no valid payload, so no composed refusal of a wrong context
  is shown for them; their owner tests are those named in the registry.
- A transfer, a replacement and a race with expiry (#2002 B1) composed; a profile change after a write (another Retail Profile of one
  sign-in); a partial result; a recorded invocation without a reply told apart from a success (Core records the lost reply's
  invocation as `succeeded`); the seven day window with the Cart process (needs a shifted clock: SUBSTITUTED, needs H10).
- Colour contrast: the accessibility journey uses Playwright's accessibility snapshot and DOM rules because the repository has no
  axe-core; it does not judge contrast.
- Process clocks were not shifted.
