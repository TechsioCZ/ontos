# Final verification — Storefront REST audit remediation

- **Branch:** `fix/storefront-rest-audit-remediation` (local, not pushed), cut from `feat/storefront-rest-api` at `a1857c4e0e`.
- **Verified tree:** `5bd6cb45d8` by the lane-07a runner, plus the fix commit that follows it (see "After the run").
- **Date:** 2026-12-09. Toolchain pinned by mise: node v26.13.1, pnpm 12.21.0.

## REST freeze

`freeze-check.sh` (outside the repository, in the plan pack) ends `FREEZE OK` at the head:

- `examples/storefront-v1.json` byte-identical to `a1857c4e0e`.
- `baseline/storefront-v1.json` differs only by 222 request `header.*` fields (`baseline-delta-check.py`).
- `openapi/storefront-v1.json` differs only by 222 header parameters and Bearer security on every operation (`openapi-delta-check.py`); runtime answers unchanged (`storefront-header-characterization.test.ts`, lane 08 tried and refused endpoint-level `headers:` because it changed runtime).
- The three drift tests pass without any `UPDATE_STOREFRONT_*` flag.

## Unit tests (head `5bd6cb45d8`)

| Package | Tests | Failed |
| --- | --- | --- |
| commerce-storefront-api | 517 (base 394) | 0 |
| commerce-storefront-api-contracts | 206 | 0 |
| shell-super-app | 1413 | 0 |
| gateway-principal-verifier | 34 | 0 |
| shared-contracts | 167 | 0 |
| commerce-customer-context | 1799 | 11, pre-existing (missing `.output/ultramodern-build.json` in a fresh worktree; identical at base) |

## Composed suites (22 files, 33 tests, own containers)

20 pass on a clean tree. `commerce-storefront-invitation-chain` and `commerce-storefront-invitation-claim-recovery` fail on a clean git tree (bare `503` from `releaseLatest`, `tests/support/commerce-storefront-invitation-chain.ts:603`) and pass when any tracked file differs from `HEAD`. The same happens at the base `a1857c4e0e`; the cause is not found and is outside this remediation. They are **not** counted as clean-tree passes.

## `pnpm check` (16 passed, 4 failed at `5bd6cb45d8`)

| Step | Class |
| --- | --- |
| `check:module-contracts` (`commerce-storefront-invitation-acceptance.test.ts` imports production vertical private source) | pre-existing |
| `lint:repository-policy` (`invitation-delivery-persistence.test.ts:113`) | pre-existing |
| `lint:suppressions`, `no-nullable-schema-field` 62 -> 64 | pre-existing |
| `lint:suppressions`, `no-unsafe-type-assertion` 25 -> 26 | new (lane 03) — fixed after the run |
| `format:check`, `channel-gateway.ts:105` | new (lane 03) — fixed after the run |

## After the run

- `438114c44e` formats `channel-gateway.ts`, so `format:check` passes.
- The type assertion of lane 03's route table (`Object.fromEntries(...) as ChannelRouteTable` with an `oxlint-disable`) could not be replaced by a type predicate or `Schema.declare` (`effect-native/no-refinement-outside-schema`, `anti-slop/no-unknown-parameters`), because the route keys exist only at type level. The final form lists the 48 route names in a typed object whose values all come from the definition's annotations (`declared('<key>')`): the compiler holds the key list to exactly the routes of the definition, and there is no assertion and no suppression. The facts (Channels, owner operations, form) are still stated once, in the definition.
- At the head: vertical typecheck 0 errors, vertical unit tests pass, `format:check` passes, the suppression ratchet fails only on the pre-existing `no-nullable-schema-field` 62 -> 64 (same at the base), `freeze-check.sh` ends `FREEZE OK`. The result of the full `pnpm check` at the head is in the last section.

## Full `pnpm check` at the head `204b0ca82a`

535.5 s under `caffeinate`, 17 of 20 steps pass (including `format:check`, `lint`, `typecheck`, `module-entrypoints:check`). The three failing steps are the pre-existing ones, identical at the base `a1857c4e0e` (classified by lane 07a): `check:module-contracts` (`commerce-storefront-invitation-acceptance.test.ts` imports production vertical private source), `lint:repository-policy` (`commerce-customer-context/tests/unit/invitation-delivery-persistence.test.ts:113`) and `lint:suppressions` (`no-nullable-schema-field` 62 -> 64). The `no-unsafe-type-assertion` increase of lane 03 is gone. Nothing in the remediation adds a failure.

## Final head `803638d819` (lane 09, T3-16, merged)

- `freeze-check.sh`: FREEZE OK.
- Full `pnpm check` (560 s): the same three failing steps as at the base `a1857c4e0e` (`check:module-contracts`, `lint:repository-policy`, `lint:suppressions` nullable-schema 62 -> 64); nothing new.
- 22 composed storefront suites on own containers: 20 pass on a clean tree; with the two below modified-tree passes, 33 tests, 0 skipped. `commerce-storefront-invitation-chain` and `commerce-storefront-invitation-claim-recovery` fail on a clean tree and pass on a tree with a tracked change, exactly as at the base. The invitation acceptance path (`-invitation-acceptance`, `-invitations`, `-refusals`) passes clean.
- Unit tests: commerce-storefront-api 517 pass; commerce-customer-context 1791 pass, 11 fail (pre-existing, the same three files as at the base); typecheck of the storefront and customer-context verticals clean.

## Findings

Fixed or documented without a wire change, frozen, and verified-open items are listed in `docs/storefront-rest-api-audit-frozen-findings.md`. T3-16 (acceptance route redeemed the secret before the module-state gate) was fixed afterwards by lane 09 in `811b7c074a`, without a wire change (the gate runs before the redemption but after the replay read, so a repeat of an accepted invitation answers as before; same forbidden/unavailable answers). The enrollment journey has the same shape (audit L2-06) and is still open.

## Final head after lane 10 (review fixes B1, B2, N1)

- Lane 10 (`srar/10-review-fixes`, merged): B1 the module-state gate moved from before the replay read to after it, inside the redeem transaction, so a repeat of an accepted invitation answers `ALREADY_ACCEPTED`/`REPLAYED` (200) as before in non-active module states and the gate is not asked; a first acceptance is still refused before anything is redeemed. B2 a unit test fails if Customer Context's claim Action ever declares intrinsic dependencies (core-runtime exports no helper to derive them; the pre-gate passes none). N1 comments and a test title no longer call the 409 dead (it is reachable for a repeat of a refused versioned change and for `saved_address_conflict` without `If-Match`; `ACTION_IDEMPOTENCY_CONFLICT` is always 422).
- `freeze-check.sh`: FREEZE OK (twice, including the 3 drift tests).
- Full `pnpm check` (522 s): the same three failing steps as at the base (`check:module-contracts`, `lint:repository-policy`, `lint:suppressions` nullable-schema 62 -> 64); nothing new.
- Unit tests: commerce-storefront-api 517, contracts 206 pass; commerce-customer-context 1793 pass, 11 fail (pre-existing, same three files). Typecheck of both verticals clean; `format:check` passes.
- Composed on own containers: `-invitation-acceptance`, `-invitations`, `-refusals` pass clean; `-invitation-chain` and `-invitation-claim-recovery` pass on a tree with a tracked change (same pre-existing clean-tree quirk).
