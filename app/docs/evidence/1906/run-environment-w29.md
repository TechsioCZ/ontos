# Run environment of the evidence files in this folder (world lane w29)

The evidence files `I1`–`I5` were regenerated on code commit `45292f55b0173590f5fce6853d45a60a8ccd8cad` (clean tree; the
evidence commit that follows touches only this folder). Their header says "PostgreSQL 18 in a private container": that
line is the harness's fixed text and is **not true for this run**. Docker Desktop did not answer (`docker ps` hung for
90 s), so the run used throwaway native services on the same machine:

- PostgreSQL 17.11 (Homebrew) on port 5759, database `ontos_ci`, recreated and migrated with `pnpm db:migrate` before the run.
- SpiceDB v1.57.0 (the pinned version of `docker-compose.yml`), built from source with Go, memory datastore, the same
  bootstrap file and the local TLS pair `.spicedb-tls`.
- The fixtures that `docker exec` a `pg_dump`/`pg_restore` into the database container ran through a `docker` shim that
  executes the Homebrew `pg_dump`/`pg_restore` 17 against that database (the shim lived outside the repository).
- `CI=true`, `ONTOS_TEST_DB_CONTAINER=e29w29-db`, one test file at a time, `nice -n 19`.

Command (from `app/`, after one `pnpm build` at that commit, which ended at its `performance-readiness` step with the
message "UltraModern performance configuration validation reported", as the previous worker's build did):

    mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts

Result: 5 steps FAIL, 21 BLOCKED_UPSTREAM, 1 SUBSTITUTED + 1 PASS in I5, no step PASS elsewhere. The 5 FAIL steps stand on
two failing Cart owner suites at the base `feat/e29-cart` (not changed by this lane):

1. `cart-transfer-receipt-postgres.test.ts` (3 tests) and `cart-candidate-receipt-postgres.test.ts` (3 of 13 tests) fail
   with `Missing key at ["evidenceOrigins"]["sellerPlace"]`: the TAX evidence the Cart suites build lacks the key TAX
   now requires. Owner: the Cart and TAX lanes (#1958, #892).
2. `cart-lifecycle-postgres.test.ts` (1 of 8): the stored-clock sweep reports `closed: 2, examined: 3`, the test expects
   `closed: 1, examined: 2`, also on a freshly migrated database. Owner: the Cart lane (#1978).

Other suites run alone in the same environment at that same commit and build: `commerce-storefront-cart-world.test.ts`
2 passed; `commerce-storefront-cart-fixtures.test.ts` 3 passed; `cart-scope-lifecycle-postgres.test.ts` 16 passed (at
the commit before); `guest-session-action-postgres.test.ts` 1 passed (and PASS inside the harness).

Environment lesson: the memory-datastore SpiceDB degrades after several composed suites (every later
`withAccessAdminCase` ends in an empty `AccessBootstrapError`); restart it and recreate the database before a harness
run. A harness run that started after earlier composed suites showed the smoke part as FAIL for that reason only.
