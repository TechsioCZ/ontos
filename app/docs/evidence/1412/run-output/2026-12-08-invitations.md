# Invitation create and new delivery, 8 December 2026

Run for lane srest-08 of the REST rework ([ADR-0037](../../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md))
on branch `srest/08-invitation-create-deliveries`. Local laptop runs; nothing here is a deployment. ACT-06 of the
[acceptance evidence](../acceptance.md) stays BLOCKED: acceptance is not published and no owner read confirms a delivery.

## Setup

- Private PostgreSQL 18.6 (`127.0.0.1:5539`, tmpfs) and SpiceDB v1.57.0 (gRPC `127.0.0.1:50539`, HTTP `8539`, memory
  datastore, local TLS), containers `ontos-srest08-db` and `ontos-srest08-spicedb`, migrated with `pnpm db:migrate`
  and removed afterwards. `ontos_postgres_data` and other sessions' containers were not touched.
- Non-secret CI development values (the auth and gateway values of `ultramodern-workspace-gates.yml`), every run under
  `caffeinate -i` and `timeout 1800`, one composed file at a time from `apps/shell-super-app`. The private SpiceDB was
  restarted before each file.
- The invitations suite installs Party Registry as its own database identity (`party_registry_runtime`, its explicit
  grants, its trust routines and its gateway audiences), registers the Shell's gateway scope grants for real, gives
  Customer Context a test seal key and opts the operator into the Customer Context to Party Registry delegation
  (a `delegation-revalidate` grant without a source).

## (a) Composed suites

Final run on code head `97cc8ebff6`, 11:31 to 11:36 CET, every file passing on its first attempt: 4 files, 6 tests.

| File                             | Result | Passed / failed | Seconds | Covers                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------- | ------ | --------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| commerce-storefront-invitations  | pass   | 1 / 0           | 63      | a Counterparty only bought for (`403`); a contact not of the company (`422`); create (`201`, `Location`, `ETag`, `INVITATION_DELIVERY_UNCONFIRMED`); the same repeat (same answer); another body under the key (`422`); new delivery without (`428`), with (`201`) and with a stale (`412`) `If-Match`; revoke (`204`); no address, proof, delivery reference or inviter in any answer or log |
| commerce-storefront-counterparty | pass   | 1 / 0           | 93      | Counterparty profile, address book, access grant and revoke; revoking an unknown invitation (`422`) and one of another Counterparty (`403`)                                                                                                                                                                                                                                                   |
| commerce-storefront-refusals     | pass   | 1 / 0           | 84      | every published route, the two new ones included, refused for a foreign subject, without `If-Match` and without an idempotency key                                                                                                                                                                                                                                                            |
| gateway-delegation-exchanges     | pass   | 3 / 0           | 3       | the Shell's delegation exchanges                                                                                                                                                                                                                                                                                                                                                              |

## (b) Unit, boundary and contract checks

| Command                                                                            | Result | Passed / failed |
| ---------------------------------------------------------------------------------- | ------ | --------------- |
| `rstest run --project unit` in `verticals/commerce-storefront-api`                 | pass   | 349 / 0         |
| `rstest run --project unit` in `packages/commerce-storefront-api-contracts`        | pass   | 184 / 0         |
| `rstest run --project unit` in `packages/commerce-customer-context-contracts`      | pass   | 2 / 0           |
| `storefront-change-consumer.test.ts` in `verticals/commerce-customer-context`      | pass   | 4 / 0           |
| `gateway-delegation-*.test.ts` in `apps/shell-super-app`                           | pass   | 122 / 0         |
| `customer-context-delegation-surface.test.ts` in `verticals/party-registry`        | pass   | 1 / 0           |
| `node scripts/channel-ingress-boundary.mts`                                        | pass   |                 |
| `node scripts/check-module-entrypoint-boundaries.mts`                              | pass   |                 |
| `node scripts/check-ontos-api-boundaries.mts`                                      | pass   |                 |
| `node ./scripts/quality-audit.mts --tool knip`                                     | pass   | 0 records       |
| `pnpm api:check`                                                                   | pass   |                 |
| `pnpm lint`                                                                        | pass   |                 |
| Edge typecheck (`ultramodern typecheck --build verticals/commerce-storefront-api`) | pass   |                 |
| Shell typecheck (`ultramodern typecheck --build apps/shell-super-app`)             | pass   |                 |

`pnpm check` was not run: `pnpm build` fails on Catalog's `src/routes/[lang]/page.tsx` (TS2353, TS2820) at the lane
base already, as the [run output of 7 December 2026](2026-12-07.md) records.

## Findings while composing

- Customer Context answers a contact that does not belong to the Counterparty's company, and an invitation it does not
  know on a Counterparty the customer administers, with `422` (its Ineligible problem), not `400`. The edge maps both
  to `ACTION_INVALID_INPUT` `422`; the example and the documents state `422`.
- The composed customer's portal role lacked the invitation capabilities the real Counterparty Customer Portal role
  holds. With them, revoking an unknown invitation reaches the owner and answers `422`; the earlier `403` was an
  artefact of the fixture.
- The composed world registered no gateway scope grants, so Party Registry refused the delegated read as
  `operation_context_unavailable`. It now registers them as the Shell's issuer does.

## Not composed

- An operator without the `delegation-revalidate` grant for Party Registry: Customer Context cannot ask Party Registry,
  and create and new delivery answer `503`. Expected from the Shell's refusal of an unopted pair; not run.
- Sending the invitation: the Communications worker does not run in these suites, so no delivery is attempted or
  confirmed, and every answer carries `INVITATION_DELIVERY_UNCONFIRMED`.
