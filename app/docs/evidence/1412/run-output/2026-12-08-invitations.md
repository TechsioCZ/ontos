# Invitation create and new delivery, 8 December 2026

Run for lane srest-08 of the REST rework ([ADR-0037](../../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md))
on branch `srest/08-invitation-create-deliveries`, and again after the review fixes on `srest/08-fixes`. Local laptop runs; nothing here is a deployment. ACT-06 of the
[acceptance evidence](../acceptance.md) stays BLOCKED: acceptance is not published and no owner read confirms a delivery.

## Setup

- Private PostgreSQL 18.6 (`127.0.0.1:5544`, tmpfs) and SpiceDB v1.57.0 (gRPC `127.0.0.1:50544`, HTTP `8544`, memory
  datastore, local TLS), containers `ontos-srest08f-db` and `ontos-srest08f-spicedb`, migrated with `pnpm db:migrate`
  and removed afterwards; `ONTOS_TEST_DB_CONTAINER` named the private PostgreSQL. The first run, before the review
  fixes, used `5539`, `50539` and `8539` and containers `ontos-srest08-*`, also removed. `ontos_postgres_data` and other
  sessions' containers were not touched.
- Non-secret CI development values (the auth and gateway values of `ultramodern-workspace-gates.yml`),
  `APP_ENV_PATH=/dev/null`, every run under `caffeinate -i` and `timeout 1800`, one composed file at a time from
  `apps/shell-super-app`. The private SpiceDB was restarted before each file.
- The invitations suite installs Party Registry as its own database identity (`party_registry_runtime`, its explicit
  grants, its trust routines and its gateway audiences), registers the Shell's gateway scope grants for real, gives
  Customer Context a test seal key and opts the operator into the Customer Context to Party Registry delegation with a
  `delegation-revalidate` grant that names its source (`sourceAudience: commerce-customer-context`). A grant that names
  no source no longer opts any pair in.

## (a) Composed suites

Final run after the review fixes on code head `29923583ab` (the composed already-pending step; the code under test is
`0ade900434`), 12:53 to 12:58 CET, every file passing on its first attempt: 4 files, 6 tests. The invitations file ran
first at `0ade900434` (1 / 0, 52 seconds) and again with the already-pending step.

| File                             | Result | Passed / failed | Seconds | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------- | ------ | --------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| commerce-storefront-invitations  | pass   | 1 / 0           | 50      | a Counterparty only bought for (`403`); a contact not of the company (`422`); create (`201`, `Location`, `ETag`, `INVITATION_DELIVERY_UNCONFIRMED`); the same repeat (same answer); another body under the key (`422`); another key for the same contact (`200` `ALREADY_PENDING`, the pending invitation as it is, its `Location` and `ETag`); new delivery without (`428`), with (`201`) and with a stale (`412`) `If-Match`; revoke (`204`); no address, proof, delivery reference or inviter in any answer or log |
| commerce-storefront-counterparty | pass   | 1 / 0           | 75      | Counterparty profile, address book, access grant and revoke; revoking an unknown invitation (`422`) and one of another Counterparty (`403`)                                                                                                                                                                                                                                                                                                                                                                           |
| commerce-storefront-refusals     | pass   | 1 / 0           | 69      | every published route, the two new ones included, refused for a foreign subject, without `If-Match` and without an idempotency key                                                                                                                                                                                                                                                                                                                                                                                    |
| gateway-delegation-exchanges     | pass   | 3 / 0           | 2       | the Shell's delegation exchanges                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

The first run, on `97cc8ebff6` before the review fixes, passed the same four files (6 / 0) without the already-pending
step.

## (b) Unit, boundary and contract checks

After the review fixes, at `0ade900434`:

| Command                                                                                                                | Result   | Passed / failed |
| ---------------------------------------------------------------------------------------------------------------------- | -------- | --------------- |
| `rstest run --project unit` in `verticals/commerce-storefront-api`                                                     | pass     | 349 / 0         |
| `rstest run --project unit` in `packages/commerce-storefront-api-contracts`                                            | pass     | 188 / 0         |
| `rstest run --project unit` in `packages/commerce-customer-context-contracts`                                          | pass     | 2 / 0           |
| `rstest run --project unit` in `verticals/commerce-customer-context`                                                   | **fail** | 1749 / 11       |
| `rstest run` in `verticals/party-registry`                                                                             | pass     | 627 / 0         |
| `gateway-delegation-*.test.ts` in `apps/shell-super-app`                                                               | pass     | 122 / 0         |
| `node scripts/channel-ingress-boundary.mts`                                                                            | pass     |                 |
| `node scripts/check-module-entrypoint-boundaries.mts`                                                                  | pass     |                 |
| `node scripts/check-ontos-api-boundaries.mts`                                                                          | pass     |                 |
| `node ./scripts/quality-audit.mts --tool knip`                                                                         | pass     | 0 records       |
| `pnpm api:check`                                                                                                       | pass     |                 |
| `pnpm lint`                                                                                                            | pass     |                 |
| Typecheck (`ultramodern typecheck --build`) of the edge, its contracts, Customer Context, Party Registry and the Shell | pass     |                 |

The 11 Customer Context failures need build output this worktree does not have and fail identically without the
fixes: `enrollment-continuation-release-admission` (7), `native-crypto-http-composition` (1) and
`price-group-temporal-transport` (3). The first run's counts were 349, 184, 2, Customer Context's
`storefront-change-consumer.test.ts` 4 / 0, 122 and Party Registry's `customer-context-delegation-surface.test.ts` 1 / 0.

`pnpm check` was not run: `pnpm build` fails on Catalog's `src/routes/[lang]/page.tsx` (TS2353, TS2820) at the lane
base already, as the [run output of 7 December 2026](2026-12-07.md) records.

## Findings while composing (first run)

- Customer Context answers a contact that does not belong to the Counterparty's company, and an invitation it does not
  know on a Counterparty the customer administers, with `422` (its Ineligible problem), not `400`. The edge maps both
  to `ACTION_INVALID_INPUT` `422`; the example and the documents state `422`.
- The composed customer's portal role lacked the invitation capabilities the real Counterparty Customer Portal role
  holds. With them, revoking an unknown invitation reaches the owner and answers `422`; the earlier `403` was an
  artefact of the fixture.
- The composed world registered no gateway scope grants, so Party Registry refused the delegated read as
  `operation_context_unavailable`. It now registers them as the Shell's issuer does.

## Review fixes, what the composed run does not show

- An opt-in for Party Registry must now name Customer Context as its source; a grant naming no source or another
  source admits no relay. Shown by the Shell's `gateway-delegation-customer-session` unit cases, not composed.
- Party Registry refuses a Commerce portal customer session in `party-match`, `create-party` and `counterparty-read`,
  so the relayed customer reaches only `contact-point-counterparty-link`. Shown by Party Registry's unit tests
  (`commerce-portal-customer-refusal`, `customer-context-delegation-surface`), not composed.
- Customer Context refuses an invitation whose `expiresAt` is not in the future as `invitation_invalid`, which the
  edge answers `422` `ACTION_INVALID_INPUT`. Shown by unit tests of the owner and the edge, not composed.
- **Owner gap at this run, since closed:** no maximum invitation lifetime; an expiry years ahead was accepted. The
  Product Owner set 7 days the same day, enforced by [lane srest-11](2026-12-08-invitation-lifetime.md).

## Not composed

- An operator without the `delegation-revalidate` grant for Party Registry, or with one naming no source: Customer
  Context cannot ask Party Registry, and create and new delivery answer `503`. Expected from the Shell's refusal of an
  unopted pair; not run.
- Sending the invitation: the Communications worker does not run in these suites, so no delivery is attempted or
  confirmed, and every answer carries `INVITATION_DELIVERY_UNCONFIRMED`.
