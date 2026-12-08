# Own marketing Consent verification, 8 December 2026

Run for lane srest-10 of the REST rework ([ADR-0037](../../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md))
on branch `srest/10-own-consents`, local and unpushed. Local laptop runs; nothing here is a deployment, and no status of
the [acceptance evidence](../acceptance.md) changes by it: ACT-02 awaits a re-grade.

## Setup

- Private PostgreSQL 18.6 (`localhost:5542`, tmpfs) and SpiceDB v1.57.0 (gRPC 50542, HTTP 8542, memory datastore),
  containers `ontos-srest10-*`, migrated with the tree's own migrations (`pnpm db:migrate`, `pnpm db:verify`) and
  removed afterwards. `ontos_postgres_data` and other sessions' containers were not touched.
- Non-secret CI development values, `APP_ENV_PATH=/dev/null`, `GIT_CONFIG_GLOBAL=/dev/null`,
  `ONTOS_CI_WORKER_SLOT=9`, every run under `caffeinate -i` and `timeout`, one composed file at a time from
  `apps/shell-super-app`, the private SpiceDB restarted before each file.

## (a) Composed suites

Final run on code head `f9cc087a98`, 12:00 to 12:03 CET, each file passing on its first attempt.

| File                         | Result | Passed / failed | Seconds | Covers                                                                                                                                                                                                                             |
| ---------------------------- | ------ | --------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| commerce-storefront-consent  | pass   | 1 / 0           | 71      | list (`NOT_GIVEN`, revision `0`, Notice); give with the shown Notice (one `PROVEN` notice provision); withdraw; `428` without `If-Match`; `412` stale; `403` foreign and unknown profile; no Subject, Party or evidence in answers |
| commerce-storefront-refusals | pass   | 1 / 0           | 101     | every published route, the two Consent routes included, refused for a foreign subject, without `If-Match` and without an idempotency key                                                                                           |

The suite grants the customer the capabilities that Customer Context's binding activation assigns through the Privacy
portal role `privacy.core.consent-subject`; the assignment itself is proven by Customer Context's unit tests. The
marketing Purpose and Notice are created through Privacy's own Actions; the Privacy Subject is inserted directly,
because its Action needs Party Registry, which the composed world does not start.

## (b) Unit, boundary and contract checks

| Command                                                                                                        | Result   | Passed / failed |
| -------------------------------------------------------------------------------------------------------------- | -------- | --------------- |
| `rstest run --project unit` in `verticals/privacy`                                                             | pass     | 620 / 0         |
| `rstest run --project unit` in `verticals/commerce-customer-context`                                           | **FAIL** | 1749 / 11       |
| `rstest run` in `packages/commerce-storefront-api-contracts`                                                   | pass     | 183 / 0         |
| `rstest run --project unit` in `verticals/commerce-storefront-api`                                             | pass     | 346 / 0         |
| `storefront-definition`, `storefront-openapi`, `contract-baseline`, no update flag                             | pass     | 97 / 0          |
| `rstest run --project unit` in `apps/shell-super-app`                                                          | pass     | 1410 / 0        |
| `node scripts/channel-ingress-boundary.mts`                                                                    | pass     |                 |
| `node scripts/check-module-entrypoint-boundaries.mts`                                                          | pass     |                 |
| `node scripts/check-ontos-api-boundaries.mts`                                                                  | pass     |                 |
| `pnpm authorization:inventory:check`                                                                           | pass     |                 |
| `node ./scripts/quality-audit.mts --tool knip`                                                                 | pass     |                 |
| `pnpm lint`                                                                                                    | pass     |                 |
| `pnpm api:check`                                                                                               | pass     |                 |
| `ultramodern typecheck --build` of Privacy, its contracts, Customer Context, the edge, its contracts and Shell | pass     |                 |

## Failures and classification

- **Customer Context unit, 11 failures, environment.** `enrollment-continuation-release-admission` (7),
  `native-crypto-http-composition` (1) and `price-group-temporal-transport` (3) need build output this worktree does not
  have; none touches the binding or the portal role.
- **Shell tests typecheck, environment.** Two `TS7016` errors, both inside `node_modules` (`@modern-js/codesmith`); no
  source file of the tree.
- **Privacy integration, partly not runnable here.** Of the four Consent-related integration files, three tests pass;
  two files stop on the laptop's `pg_dump` 17.11 against the PostgreSQL 18.6 server ("Schema-only dump failed") and on
  composition metadata that needs build output.
- **Defects found and fixed before the final run.** The Privacy Read was refused until the authorization catalog was
  regenerated with `privacy.core.own-consent.read`. Customer Context refused the binding Read relayed by Privacy until
  it admitted that relay (`accessActor`, `rights`). The refusals suite needed a body and `:consentId` for the change
  route and a world with Privacy.
