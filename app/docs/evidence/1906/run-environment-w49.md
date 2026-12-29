# Run environment and result of the receipt-seam lane (w49)

Code commits (in order): `83515c0979` (Core hashes the request identity an Action declares, not the payload its handler
receives; the Cart schemas declare their proofs out of it), `14ff36808d` (the composed Cart world installs the Tenant's Cart
population authority through the Cart's own `initialize` routine), `93724d3d0b` (a Guest's per-send evidence reference is no part
of the identity), the journey commit and the seam test commit. `commerce-cart` was rebuilt at the clean committed HEAD (`pnpm
build` with `ULTRAMODERN_SOURCE_REVISION` = that HEAD; the packaged output of the other verticals was built at `14ff36808d`, whose
later commits touch only the Cart, its contract and tests).

Throwaway native services (Docker did not answer): PostgreSQL 17.11 (Homebrew), private data directory, port 5977, database
`ontos_ci`, migrated with `pnpm db:migrate`; SpiceDB v1.57.0 memory datastore, ports 50977/8977, restarted before every
composed run; `docker exec ... pg_dump|pg_restore` served by a shim onto that port; `CI=true`, `nice -n 19`, one worker.

## What was wrong

`add-cart-item` answered 503 `cart_authority_unavailable` for every journey: Core's Action HTTP seam encodes the payload
through the Action's own schema and the runtime decodes that for the handler, and `retryIdentityOf` (#1973) encoded the
purchase-purpose context, the base revision and the candidate receipt as constants, so the handler (and the Action's
policies and access facts) received a 71-character placeholder instead of the receipt. Core now reads an optional
`ontos/action-request-identity` annotation of the payload schema (constants put at named payload paths) only where it builds
the request hash (`actions/runtime.ts`, `actions/commit-lookup.ts`); the Cart schemas are the wire schemas again. Unit doubles
skipped the encode/decode round trip, so only the composed journey found it. A second defect surfaced behind it: the Guest
scope carries `guestEvidenceRef`, issued anew with every send, so a Guest's same-key retry hashed differently (409).

## Journeys (`commerce-storefront-cart-journey.test.ts`, one per run, `-t Guest` and `-t Retail`)

| Journey | Ran for real                                                                                                                                                                                                                                                                                            | Stops at                                                                                                                                                                                                                                                                                            |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Guest   | empty read, Guest session, Quantity, Assortment, Availability, Catalog, Pricing, TAX, Cart verify, **add (CREATED, revision 1)**, read back, same-key retry (stored reply, no second revision), another intent under the key (422 `ACTION_IDEMPOTENCY_CONFLICT`), change Quantity (rev 2), remove (204) | passes end to end                                                                                                                                                                                                                                                                                   |
| Retail  | sign-in, current-cart read, purchase-purpose context, Quantity, Assortment `issue-purchase-eligibility`                                                                                                                                                                                                 | Assortment answers `REJECTED / CONTEXT_MISMATCH`: a signed-in customer's candidate is decided only after that customer's own fresh session admitted it at Assortment (Q2), and the edge does not make that admit call yet; the edge answers 422. Owner: the edge's Q2 admit calls (lane w48, #1906) |
| Buyer   | not run                                                                                                                                                                                                                                                                                                 | no B2B Storefront, Market association or Buyer in the world; it is a signed-in customer and meets the same Q2 stop                                                                                                                                                                                  |

Both journeys in one invocation: the second owner start can answer `EADDRINUSE` (a fixed port of the previous test's owner;
not investigated); each passes alone.

Not run: a Guest retry that presents the Guest session the first reply issued. The edge then asks Customer Context
`issue-guest-session` again under the same derived key with another payload, which answers 409 `action_request_hash_conflict`
(edge and Customer Context, not the Cart).

No step of the acceptance plan is PASS by these journeys: every step still holds a "Composed run, browser to owners" part that
needs a browser and the reference Storefront's BFF, which the world does not host.
