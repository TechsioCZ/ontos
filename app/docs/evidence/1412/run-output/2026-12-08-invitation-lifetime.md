# Invitation lifetime of 7 days, 8 December 2026

Run for lane srest-11 of the REST rework ([ADR-0037](../../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md))
on branch `srest/11-invitation-lifetime`, based on `5cf861ce11`. Local laptop runs; nothing here is a deployment, and no
status of the [acceptance evidence](../acceptance.md) changes by it.

## What changed

- **Product Owner decision of 8 December 2026: a Counterparty access invitation lives at most 7 days.** Customer
  Context's `validateInvitationIntent` refuses an `expiresAt` later than 7 days from now as `invitation_invalid`, as it
  already refused one that is not in the future, before anything is asked or written. The edge answers it `422`
  `ACTION_INVALID_INPUT`. `expiresAt` stays required; nothing fills a default.
- **The database routine refuses the same.** `create_access_invitation` already refused an expiry that is not in the
  future; migration `20261208125031_counterparty-invitation-lifetime` replaces it with the same body plus
  `p_expires_at > statement_timestamp() + interval '7 days'`. The signature and its privileges are unchanged.
  Existing invitations keep their expiry; no table constraint is added.
- **A resend keeps the expiry.** `resend-counterparty-access-invitation` takes no expiry, and no routine changes a
  stored `expires_at`; the new proof lapses with the invitation. No bound applies to it.
- **The payment term preference clear declares no `Idempotent-Replayed`.** The edge marks a replay only from the
  owner's answer to a set. A repeat of a committed clear finds no preference in the edge's read and answers `204`
  without asking the owner; any other repeat is forwarded and nothing marks it. The clear's `204` now uses the
  owner-idempotent removal schema, as the invitation revoke does.

## Setup

- Private PostgreSQL 18.6 (`127.0.0.1:5547`, tmpfs) and SpiceDB v1.57.0 (gRPC `127.0.0.1:50547`, HTTP `8547`, memory
  datastore, local TLS), containers `ontos-srest11-db` and `ontos-srest11-spicedb`, migrated with `pnpm db:migrate`
  and removed afterwards; `ONTOS_TEST_DB_CONTAINER` named the private PostgreSQL. `ontos_postgres_data` and other
  sessions' containers were not touched.
- Non-secret CI development values (the auth and gateway values of `ultramodern-workspace-gates.yml`),
  `APP_ENV_PATH=/dev/null`, every run under `caffeinate -i` and `timeout 1800`, one composed file at a time from
  `apps/shell-super-app`. The private SpiceDB was restarted before each file.

## (a) Composed suites

Two runs, every file passing on its first attempt. The first, 13:56 to 14:00 CET, ran all three files below on the
lane's code before lint asked for two test changes: the composed suites stated their expiry from the test's clock,
and now take it from the database's (`instantAhead` in the storefront world). The invitations and refusals files ran
again on that final code at `f09c6c1ed3`, 14:11 to 14:14 CET, on a freshly created and migrated private stack. The
payment terms file did not change and was not run again.

| File                                | Result | Passed / failed | Seconds (first, final) | Covers                                                                                                      |
| ----------------------------------- | ------ | --------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------- |
| `commerce-storefront-invitations`   | pass   | 1 / 0           | 67, 90                 | Create with an expiry 3 days ahead; an expiry 7 days and 1 hour ahead is `422` `ACTION_INVALID_INPUT`       |
| `commerce-storefront-refusals`      | pass   | 1 / 0           | 88, 106                | Every route's refusals; the invitation create body now lapses 3 days ahead, so the owner's `403` is reached |
| `commerce-storefront-payment-terms` | pass   | 1 / 0           | 64                     | The clear answers `204` with no `Idempotent-Replayed`; the set's replay keeps it                            |

The routine was also called directly on the migrated private database, inside a rolled-back transaction with the
tenant and Legal Entity set: an expiry 8 days or 7 days and 1 second ahead raised `invalid scoped invitation request`
(`23514`); 6 days ahead passed that check and stopped at the missing Counterparty profile (`P0002`).

## (b) Unit, boundary and contract checks

| Command                                                                                             | Result | Passed / failed |
| --------------------------------------------------------------------------------------------------- | ------ | --------------- |
| `rstest run --project unit` in `verticals/commerce-customer-context`                                | fail   | 1754 / 11       |
| `rstest run` in `verticals/commerce-storefront-api`                                                 | pass   | 367 / 0         |
| `rstest run` in `packages/commerce-storefront-api-contracts`                                        | pass   | 193 / 0         |
| `node scripts/channel-ingress-boundary.mts`                                                         | pass   |                 |
| `pnpm module-entrypoints:check`, `pnpm api:check:ontos`, `pnpm database-access:check`               | pass   |                 |
| `pnpm api:check`                                                                                    | pass   |                 |
| `pnpm lint`                                                                                         | pass   |                 |
| `node ./scripts/quality-audit.mts --tool knip`                                                      | pass   |                 |
| `ultramodern typecheck --build` for Customer Context, the edge, the contracts package and the Shell | pass   | 0 errors        |
| `drizzle-kit check` for Customer Context                                                            | pass   |                 |

The 11 Customer Context unit failures are the known ones that need build output (`enrollment-continuation-release-admission`
7, `price-group-temporal-transport` 3, `native-crypto-http-composition` 1); none touches invitations. Three
`access-outbox` tests first failed on this lane: they ran at the test clock's epoch, so their fixed expiry was decades
ahead. They now set the clock to one day before it.

`pnpm check` was not run (see the 7 December run output for its Catalog build failure).
