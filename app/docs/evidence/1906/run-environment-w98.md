# Run environment of the owner-suite failures (w98: Quantity Profile admission, Voucher choice confirmation)

Base `2f391053a9` (feat/e29-int3). Proof run 2 failed two suites reproducibly. Run again here on throwaway native services
(Docker did not answer): PostgreSQL 17.11 (Homebrew, own cluster, port 5961, `pnpm db:migrate`), SpiceDB v1.57.0 memory datastore
with TLS (restarted before each suite), the `docker exec ... pg_*` / `docker restart` shim, `CI=true`,
`ONTOS_TEST_DB_CONTAINER=none`, `caffeinate`, `nice -n 10`, `rstest --pool.maxWorkers 1`.

| Suite                                                                             | Failure of proof run 2                                                  | Cause                              | Result at the fix |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------- | ----------------- |
| `commerce-customer-context/tests/integration/quantity-profile-admission-postgres` | 2 of 7: `SchemaError: Expected a valid JSON string` at `publicReceiver` | ENVIRONMENTAL (see 1)              | 7 passed          |
| `promotion/tests/integration/voucher-choice-confirmation`                         | 2 of 6: `expected false to be true`                                     | STALE TEST (fixed in `67eb623e4e`) | 6 passed          |

## 1. Quantity Profile admission: the environment exported a partial portal realm

The test starts the real receiver as a child process and reads its first stdout line as the JSON `ready` marker. With only
`COMMERCE_PORTAL_AUTH_DATABASE_URL` in the environment (and not `COMMERCE_PORTAL_AUTH_URL` / `_SECRET`), the portal realm
read is a partial configuration, and the receiver first writes
`WARN Commerce portal realm configuration is unreadable; enrollment owner evidence fails closed` to stdout. That line is not
JSON, so the decode fails. The two Quantity log lines of the proof run (`ccc_quantity_assignment_profile_not_found`,
`PERSISTENCE_UNAVAILABLE`) are the expected refusals of other cases, not the cause.

CI never exports it for this suite (only for the portal-auth migrate step). Exact fix of the harness:

- `unset COMMERCE_PORTAL_AUTH_DATABASE_URL` before the suite (keep it for `pnpm db:portal-auth:migrate`). `COMMERCE_PORTAL_AUTH_DATABASE_ADMIN_URL`
  is not read by the realm and may stay.
- The suite needs compiled output of three apps first, one build per package (a single `--filter` of the three is a task cycle):
  `pnpm --filter @app/party-registry run build`, `pnpm --filter @app/commerce-customer-context run build`,
  `pnpm --filter @app/shell-super-app run build`. Without them the first test fails with `ActiveApplicationCompositionUnavailableError`.
- The bundled receiver is written under `verticals/commerce-customer-context/node_modules/.cache/ontos-1266/` and removed by the test.

Command: `cd app/verticals/commerce-customer-context && pnpm exec rstest --project integration --pool.maxWorkers 1 tests/integration/quantity-profile-admission-postgres.test.ts`

## 2. Voucher choice confirmation: the test drove a Read that no longer has a handler

`92822f2d03` (Promotion GROSS basis, #1957/#894/#1808) defined `verify-promotion-proof` with `{ run }` (TAX is asked before the
transaction). The helper `refusedBeforeEvaluation` of `voucher-choice-confirmation.test.ts` still used `getReadHandler`, which
dies for a `{ run }` Read; a die is not `INVALID_CONTEXT`, so every "must be refused" expectation read `false`. The production
refusals are unchanged and proven by the repaired test. The helper now calls the registered `run` with a context whose
`transaction` hands over the real services and whose `call` dies (no request of these cases carries a GROSS basis).

Command: `cd app/verticals/promotion && pnpm exec rstest --project integration --pool.maxWorkers 1 tests/integration/voucher-choice-confirmation.test.ts`

Both suites need `DATABASE_URL`, `DATABASE_ADMIN_URL`, the SpiceDB variables and a valid TLS certificate. The self-signed
certificate of the earlier harness directory expired on 2026-12-25 16:40 UTC; a new one needs `subjectAltName=DNS:localhost,IP:127.0.0.1`.
