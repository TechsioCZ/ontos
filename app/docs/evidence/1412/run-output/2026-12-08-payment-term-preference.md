# Payment term preference set, 8 December 2026

Run for lane srest-07 of the REST rework ([ADR-0037](../../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md))
on branch `srest/07-payment-term-preference`, code head `bab8b48857` (base `dbdedc4093`). These are local laptop
runs, not a deployment, and they change no status in the [acceptance evidence](../acceptance.md).

What it covers: `PUT /storefront/v1/retail-profiles/{profileId}/payment-term-preference` (`retail-payment-term-preference.set`),
and the Shell customer-delegation pair Customer Context to Payment Term Catalog, restored by the
[ADR-0035 amendment of 8 December 2026](../../../../../docs/adr/0035-delegation-for-signed-in-shop-customers.md#amendment-8-december-2026-the-payment-term-preference-pair).

## Setup

- Private PostgreSQL 18.6 on `localhost:5538` (tmpfs) and SpiceDB v1.57.0 (gRPC 50538, HTTP 8538, memory datastore),
  in containers `ontos-srest07-db` and `ontos-srest07-spicedb`. They were migrated with the tree's own migrations and
  removed afterwards. Neither `ontos_postgres_data` nor any other session's container was touched.
- Non-secret CI development values were re-pointed at those ports. Every run used `caffeinate -i` and
  `timeout 1800`, with one composed file at a time from `apps/shell-super-app`. The private SpiceDB was restarted
  before each file.

## (a) Composed suites

| File                              | Result | Passed / failed | Seconds | Covers                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------- | ------ | --------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| commerce-storefront-payment-terms | pass   | 1 / 0           | 64      | Covers payment term reads and the earlier clear refusals. New in this run: Retail Permission granted; one term held; set `200` `SET` with `ETag` `"3"`; `428` without `If-Match`; `422` `ACTION_INVALID_INPUT` for an unheld term; `412` for a stale revision; repeat with `Idempotent-Replayed: true`; read back; `403` for another profile; **clear `204`** |
| commerce-storefront-refusals      | pass   | 1 / 0           | 106     | Every published route, the set included, is refused for a foreign subject, without `If-Match` and without an idempotency key                                                                                                                                                                                                                                  |

The payment terms row is the final run at `bab8b48857`, 10:48 to 10:49 CET. The refusals run was at 10:30 CET, on
the same tree before two unit and composed test files were changed for lint. The refusals file was not one of them.

How the scenario gets its held term: no owner operation grants a Retail profile a payment term. The suite therefore
seeds one ACTIVE entitlement for the bound profile through Customer Context's own persistence routine
(`persist_customer_payment_terms`), at revision 2. That seed is test setup, not an owner path. Everything after it
runs through the published route and the owner Actions.

This is the first composed run that clears a preference that actually exists. The 7 December run output records why
that case was not composed then.

## (b) Unit, boundary and contract checks

| Command                                                                                                                     | Result | Passed / failed |
| --------------------------------------------------------------------------------------------------------------------------- | ------ | --------------- |
| `pnpm exec rstest run` in `packages/commerce-storefront-api-contracts`                                                      | pass   | 181 / 0         |
| `pnpm exec rstest run --project unit` in `verticals/commerce-storefront-api`                                                | pass   | 349 / 0         |
| `gateway-delegation-customer-session.test.ts` (Shell unit)                                                                  | pass   | 12 / 0          |
| `pnpm exec rstest run --project unit` in `verticals/payment-term-catalog`                                                   | pass   | 57 / 0          |
| `storefront-change-consumer.test.ts` (Customer Context unit)                                                                | pass   | 3 / 0           |
| `node scripts/channel-ingress-boundary.mts`                                                                                 | pass   |                 |
| `node scripts/check-module-entrypoint-boundaries.mts`                                                                       | pass   |                 |
| `node scripts/check-ontos-api-boundaries.mts`                                                                               | pass   |                 |
| `node ./scripts/quality-audit.mts --tool knip`                                                                              | pass   |                 |
| `pnpm lint`                                                                                                                 | pass   |                 |
| `pnpm api:check`                                                                                                            | pass   |                 |
| `ultramodern typecheck --build` for the edge, the Shell, Payment Term Catalog, Customer Context and both contracts packages | pass   | 0 errors        |

`pnpm check` was not run (see the 7 December run output for its Catalog build failure).

## Not composed

These cases are covered by edge unit tests only:

- A set that answers `UNCHANGED`.
- A reused key with another body (`422` `ACTION_IDEMPOTENCY_CONFLICT`).
- A repeat sent while the first send is still running, or after a refused send. It states a new `effectiveFrom`, so
  the owner may refuse it, just as a repeated clear may be refused.
