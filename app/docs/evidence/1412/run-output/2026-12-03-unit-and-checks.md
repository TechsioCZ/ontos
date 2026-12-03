# D24 PR #1826 final verification, lane A: unit tests and CI-equivalent checks (2026-12-03)

- Head tested: `fa2a5ffcd6` (`feat/d24-commerce-storefront-api`, detached). It includes every lane except L14.
- Product code was not changed. All commands ran from `app/` under `caffeinate -i` with `GIT_CONFIG_GLOBAL=/dev/null`.
- Dependencies were installed with `pnpm install --offline --ignore-scripts`. `node_modules` was not committed.
- The database commands ran against a private, tmpfs-backed `postgres:18.6-alpine` container (`ontos-d24r18a-db`, 127.0.0.1:5618) with the CI roles and URLs. It was freshly migrated with `pnpm db:migrate`. No shared `ontos-d24-*` container, `ontos_postgres_data` volume or default port was touched.

## Per-command results

| Command                                                                                                                 | Result                               | Time | Counts / note                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`                                                                                                        | PASS                                 | 47s  |                                                                                                                                                                     |
| `pnpm format:check`                                                                                                     | **FAIL**                             | 3s   | 1 file: `packages/commerce-storefront-api-contracts/tests/unit/provenance.test.ts` (F1)                                                                             |
| `pnpm lint` (oxlint, effect diagnostics, semantic lint)                                                                 | PASS                                 | 499s | 0 errors, 0 warnings; semantic lint: 10340 files, 0 findings                                                                                                        |
| `pnpm lint:suppressions`                                                                                                | PASS                                 | 3s   |                                                                                                                                                                     |
| `pnpm db:migrate` (setup for `db:verify`)                                                                               | PASS                                 | 37s  |                                                                                                                                                                     |
| `pnpm db:check`                                                                                                         | PASS                                 | 15s  | Needs the DB environment. The first run without it failed with `Error Expected string` from a missing env var. That was an invocation error, not a product failure. |
| `pnpm db:verify`                                                                                                        | PASS                                 | 20s  | 13 portal-auth tables verified                                                                                                                                      |
| `pnpm contract:check`                                                                                                   | PASS                                 | 28s  |                                                                                                                                                                     |
| `pnpm lean-core:check`                                                                                                  | PASS                                 | 13s  |                                                                                                                                                                     |
| `pnpm check:module-contracts`                                                                                           | PASS                                 | 13s  |                                                                                                                                                                     |
| `pnpm module-entrypoints:check`                                                                                         | PASS                                 | 125s |                                                                                                                                                                     |
| authorization catalog report (`authorization-catalog-report.mts --quiet`)                                               | PASS                                 | 11s  |                                                                                                                                                                     |
| authorization catalog artifact (`authorization-catalog-artifact.mts --check`)                                           | PASS                                 | 11s  |                                                                                                                                                                     |
| `pnpm api:check`                                                                                                        | PASS                                 | 143s |                                                                                                                                                                     |
| `pnpm api:check:ontos`                                                                                                  | PASS                                 | 55s  |                                                                                                                                                                     |
| `pnpm i18n:boundaries`                                                                                                  | PASS                                 | 4s   |                                                                                                                                                                     |
| `pnpm database-access:check`                                                                                            | PASS                                 | 192s |                                                                                                                                                                     |
| `pnpm lint:repository-policy`                                                                                           | PASS                                 | 6s   |                                                                                                                                                                     |
| outbox worker deployment generation (`node scripts/generate-outbox-worker-deployment.mjs`, then `git diff --exit-code`) | PASS                                 | 1s   | Generator output is unchanged against the tree.                                                                                                                     |
| `node scripts/plan-deployment-impact.mts --outbox-worker-mode host`                                                     | PASS                                 | 1s   |                                                                                                                                                                     |
| `pnpm test:generation`                                                                                                  | PASS                                 | 32s  | 237 passed, 0 failed, 0 skipped. The log also contains `error build failed in 0.39s (generation-environment-1)`. The exit code is 0 and every test passed.          |
| `pnpm test:lint-rules`                                                                                                  | PASS                                 | 21s  | 5309 passed, 0 failed, 0 skipped                                                                                                                                    |
| `pnpm test:scripts`                                                                                                     | PASS                                 | 317s | 3361 passed, 0 failed, 0 skipped                                                                                                                                    |
| `pnpm test:unit` (root)                                                                                                 | FAIL                                 | 66s  | Stops at the first failing package (`pnpm -r` bail-out, core-runtime). Rerun per package, below.                                                                    |
| `pnpm -r --no-sort --no-bail --if-present run test:unit`                                                                | FAIL (13 failed tests in 3 packages) | 195s | See the unit breakdown and F2-F4.                                                                                                                                   |
| `pnpm -r --no-sort --no-bail --if-present run test:component`                                                           | PASS                                 | 2s   |                                                                                                                                                                     |
| `pnpm --filter @app/shared-contracts test:types`                                                                        | PASS                                 | 3s   |                                                                                                                                                                     |
| `rstest tests/unit/core-media-s3-object-storage.test.ts` (core-runtime, isolated rerun)                                 | PASS                                 |      | 27 passed, 0 failed                                                                                                                                                 |

## Unit test counts

I read the counts from each package's test report in the no-bail run. All 40 packages ran, with 0 skipped everywhere.

| Package                                                                                                                                                               | Tests | Failed  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------- |
| `packages/core-runtime`                                                                                                                                               | 2249  | 1 (F2)  |
| `verticals/commerce-customer-context`                                                                                                                                 | 1614  | 11 (F3) |
| `verticals/tax`                                                                                                                                                       | 512   | 1 (F4)  |
| every other package, including `commerce-storefront-api` (338), `commerce-storefront-api-contracts` (75), `shell-super-app` (1407), `catalog` (1845), `pricing` (986) | 0     | 0       |

Total failed: 13 tests.

## Failures and classification

### F1 `format:check`: D24-caused (trivial)

`packages/commerce-storefront-api-contracts/tests/unit/provenance.test.ts` line 44 is `const {visibility} = STOREFRONT_OWNER_CAPABILITIES;`. oxfmt wants `const { visibility } = ...`. The file was added by D24 commit `0e0bc011e6` and does not exist at `origin/main` (`27332435f0`), so this is not a baseline failure. The fix is `oxfmt` on that one file. I did not fix it, per the lane rules.

### F2 `core-runtime` S3 adapter timeout: flake under load, not D24

`tests/unit/core-media-s3-object-storage.test.ts` > "stops a put that would need more parts than the provider allows and aborts the upload" failed with `test timed out in 20000ms (no expect assertions completed)`. This happened in the root run and again in the no-bail run, both with many packages running in parallel. Run alone, the whole file passes (27 of 27). No D24 commit touches this test or the core-media code it covers. It is load-induced.

### F3 `commerce-customer-context`, 11 tests: baseline

These are the known baseline failures that need a built `.output`:

- `enrollment-continuation-release-admission.test.ts` (7 tests)
- `native-crypto-http-composition.test.ts` (1 test)
- `price-group-temporal-transport.test.ts` (3 tests)

The error is `ActiveApplicationCompositionUnavailableError` / compiled Shell metadata unavailable. The count (11) matches the known baseline exactly.

### F4 `tax`, 1 test: baseline

`tax-governance-action-production-runtime.test.ts` > "runs a TAX Action through the production runtime composition only with a seller-bound permission". This is the known baseline Tax failure that needs a built `.output`.

## Not run

- The catalog/privacy/inventory `[lang]/page.tsx` build error (TS2353/TS2820) belongs to `pnpm build`. No command in this lane builds, so it was neither exercised nor hit.
- I did not create a clean `origin/main` worktree. Every non-D24 failure matched the known baseline list or reproduced as a load flake, so no comparison was needed.

## Summary

- No D24-caused product failure was found.
- D24-caused: `format:check` (1 file, formatting only).
- Baseline: 11 Customer Context tests and 1 Tax test.
- Flake under load: 1 core-runtime S3 test.
- All other commands passed.
