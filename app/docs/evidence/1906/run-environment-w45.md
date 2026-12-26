# Run environment and result of the Pricing-stop lane (w45)

Code commits: `609f8ec3f3` (edge hands Pricing PRICING-purpose Catalog handoffs), `fb1a06d1d0` (Price Group resolution admits the
storefront client Pricing relays), then the journey test commit. Packaged `.output` of every vertical built at the clean
HEAD `4e1e816f86` + `609f8ec3f3` (one `pnpm build`), then `commerce-cart`, `commerce-storefront-api` and
`commerce-customer-context` rebuilt at the clean committed HEAD before the final composed run.

Throwaway native services (Docker did not answer): PostgreSQL 17.11 (Homebrew), private data directory, port 5845, database
`ontos_ci`, migrated with `pnpm db:migrate`; SpiceDB v1.57.0 memory datastore, ports 50145/8545, restarted before every
composed run; `docker exec ... pg_dump|pg_restore` served by a shim onto that port; `CI=true`, `nice -n 19`, one worker.
The `pnpm build` itself stops at `apps/storefront-reference/src/cart/cart-bff-paths.ts(17,3) TS1117` (a duplicate object key),
which is not part of this lane; every vertical and the Shell built before it.

Command (from `apps/shell-super-app`): `pnpm exec rstest --project integration tests/integration/commerce-storefront-cart-journey.test.ts --pool.maxWorkers 1` — 2 passed.

First failing step of each journey now (owner and typed refusal):

| Journey | Ran for real                                                                                                                                                        | Stops at                                                                                                              |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Guest   | empty read, Guest session, Quantity, Assortment ELIGIBLE, Availability, Catalog equivalence, **Pricing PRICED**, **TAX verified**, Cart `verify-purchase-candidate` | Cart Action `add-cart-item`: 503 `cart_authority_unavailable` (edge 503 `ACTION_SERVICE_UNAVAILABLE`); no Cart exists |
| Retail  | sign-in, the same owners, **Customer Context `customer-price-group-resolution` 200 (was 403)**, Pricing PRICED, TAX, Cart verify                                    | the same Cart Action step (needs the Retail `commerce.cart.cart-item.*` capabilities, granted in the journey)         |
| Buyer   | not run                                                                                                                                                             | no B2B Storefront, Market association or Buyer in the world; it would meet the same Cart step                         |

Why the Cart Action stops (proven with throwaway debug output, then removed): the receipt the edge sends is valid
(`openCartCandidateReceipt` opens it in the read path), but the Action handler receives the **fingerprint placeholder**
`cart:candidate-receipt:AAAA.AAAA…` (71 characters, not the 4 107-character receipt). Core's Action HTTP seam
(`packages/core-runtime/src/http/http-instrumentation-seam.ts`, `Schema.encodeEffect(payloadSchema)(invocation.payload)` →
`runAction`) encodes the payload through the Action's own schema and decodes it again, and `retryIdentityOf`
(`packages/commerce-cart-contracts/src/domain/cart-retry-identity.ts`, #1973) encodes `contextRef`, `base` and
`candidateReceipt` as constants, so the proofs never reach the handler. With the placeholder encoding switched off (experiment,
not committed) the receipt opens, and the next stop is `The Cart population authority has not been initialized`: the world
holds no `commerce_cart.population_roots` row (the Cart's `initialize-population-authority` Action was never run for the Tenant).

No step of the acceptance plan is PASS by these journeys; the "Composed run, browser to owners" part of every step still
needs a browser and the reference Storefront's BFF, which the world does not host.
