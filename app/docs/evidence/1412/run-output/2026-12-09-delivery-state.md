# Invitation delivery state, 9 December 2026

Run for lane srest-12 of the REST rework ([ADR-0037](../../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md))
on branch `srest/12-delivery-state`, started from `7d6ea0267f` (product owner, 9 December 2026: "do whatever you need to
unblock it"). Local laptop runs; nothing here is a deployment. ACT-06 of the [acceptance evidence](../acceptance.md)
stays **BLOCKED**: this lane makes the owner's recorded delivery result readable and shows it through the storefront, but
no real message left and no provider reported anything.

## What this lane adds

- Customer Context's invitation Read answers `delivery` (`state`, `observedAt`) from the outcome the observer recorded for
  the invitation's newest proof, through the new routine `read_invitation_delivery_state`
  (migration `20261209084334_counterparty-invitation-delivery-state`). The stored `SENT` (every message at least
  provider-accepted) is stated as `PROVIDER_ACCEPTED`; no state is a delivery. The recipient, the claim proof, the
  delivery reference and the codes never leave the owner.
- The Storefront API states it: create, new delivery and the new `GET .../invitations/{invitationId}?scope=` (group
  `counterparty-invitation-detail`, route key `counterparty-invitation-detail.read`) answer `delivery`. The notice
  `INVITATION_DELIVERY_UNCONFIRMED` stays on every answer. A record that cannot be read just after a committed change is
  `UNKNOWN`, not a failure of the change.
- `ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES` is wired into `zerops.yaml` for `privacy`, `privacy-worker` and
  `outbox-worker-host` and documented; no policy value is invented, so the default is still no policy.

## Setup

- Private PostgreSQL 18.6 (`postgres:18.6-alpine@sha256:10a5c69a…`, tmpfs, `docker-init-runtime-role.sh`, database
  `ontos_ci`, `127.0.0.1:5550`) and SpiceDB v1.57.0 (`authzed/spicedb:v1.57.0@sha256:a170d372…`, memory datastore,
  bootstrap file, TLS with a throwaway self-signed certificate kept outside the worktree; gRPC `127.0.0.1:50550`, HTTP
  `8550`), containers `ontos-srest12-db` and `ontos-srest12-spicedb`, migrated with `pnpm db:migrate`, `pnpm db:verify`
  passing, and removed afterwards. `ontos_postgres_data` and other sessions' containers were not touched.
- Non-secret CI development values, `APP_ENV_PATH=/dev/null`, `GIT_CONFIG_GLOBAL=/dev/null`, `ONTOS_CI_WORKER_SLOT=3`,
  every run under `caffeinate -i` and `timeout`, one composed file at a time from `apps/shell-super-app`, the private
  SpiceDB restarted before each file.
- The owner's PostgreSQL fixtures read the Shell's compiled metadata, so `apps/shell-super-app` was built once
  (`ULTRAMODERN_SOURCE_REVISION`, ignored output, moved away before lint).

## (a) Composed suites

All six files passed on their final attempt (10 tests in 6 files). The invitations suite is the one that observes the
delivery state; the others prove nothing else of this lane broke.

| File                                      | Result | Passed / failed | Seconds | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------- | ------ | --------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| commerce-storefront-invitations           | pass   | 1 / 0           | 84      | create, already pending, resend and revoke as before, each answer with `delivery` `NOT_OBSERVED`; `GET` of the invitation (`ETag` = revision, notice kept); owner outcome recorded `SENT` then `FAILED`, read as `PROVIDER_ACCEPTED` then `FAILED` with an observation instant and no code; a new delivery starts `NOT_OBSERVED` again; another scope and an absent invitation `404`, an unadministered Counterparty `403`, none carrying a delivery |
| commerce-storefront-refusals              | pass   | 1 / 0           | 112     | every published route, the new `GET` included, refused for a foreign subject, without `If-Match` and without an idempotency key                                                                                                                                                                                                                                                                                                                      |
| commerce-storefront-invitation-acceptance | pass   | 1 / 0           | 77      | acceptance of an invitation, unchanged                                                                                                                                                                                                                                                                                                                                                                                                               |
| commerce-storefront-counterparty          | pass   | 1 / 0           | 92      | Counterparty profile, address book, access grant and revoke, invitation revoke refusals                                                                                                                                                                                                                                                                                                                                                              |
| commerce-storefront-configuration         | pass   | 3 / 0           | 131     | route limits and their refusals, with the new key `counterparty-invitation-detail.read` and the raised attempt budgets                                                                                                                                                                                                                                                                                                                               |
| gateway-delegation-exchanges              | pass   | 3 / 0           | 4       | the Shell's delegation exchanges                                                                                                                                                                                                                                                                                                                                                                                                                     |

**What the composed run found.** The first run answered `UNKNOWN` instead of `NOT_OBSERVED`: the owner Read refused the
customer (`read_permission_denied`). Production's portal role (`portal-roles.ts`) already grants
`counterparty-access-invitation.read`; the test fixture's own copy of the Counterparty capabilities did not, so the
fixture was fixed. The edge answered the committed change and `UNKNOWN`, as designed.

**How the outcomes were seeded.** No Communications worker and no provider ran. The test records each outcome through
the owner's own SQL routine `record_invitation_communication_outcome` (the routine the outcome observer worker calls),
in the invitation's Tenant and company, on the invitation's newest proof. The test is the writer, not the worker. A
state so seeded proves what the storefront shows of the owner's record; it is not delivery evidence.

## (b) Owner database

`counterparty-invitation-delivery-state-postgres.test.ts` (new) and the existing
`counterparty-invitation-communication-outcome-postgres.test.ts`, over the real routines: 5 / 0.

- nothing observed, then each of the six recorded outcomes read as its state (`SENT` as `PROVIDER_ACCEPTED`), keys exactly
  `observedAt` and `state`, no code, address, reference or proof in the answer;
- a resend rotates the proof: the new message is `NOT_OBSERVED`, and a late outcome of the earlier proof changes nothing;
- another Counterparty, an absent invitation, another company and another Tenant are answered exactly as a record
  nothing was written for.

`pnpm db:migrate` and `pnpm db:verify` pass (the verifier's expected routine list gained `read_invitation_delivery_state`;
the first verify failed `unexpectedRoutines=[read_invitation_delivery_state]` until it did). `drizzle-kit check`:
"Everything's fine".

## (c) Unit, boundary and contract checks

| Check                                                                                                     | Result                                                                                      |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Customer Context unit                                                                                     | 1795 passed, 4 failed: the missing `.output/ultramodern-build.json` of other verticals only |
| Privacy unit                                                                                              | 629 passed                                                                                  |
| Storefront API edge unit                                                                                  | 391 passed                                                                                  |
| Storefront API contracts unit                                                                             | 206 passed                                                                                  |
| Customer Context contracts unit                                                                           | 2 passed                                                                                    |
| scripts: zerops deployment contract, channel ingress boundary, owner runtime configuration, authorization | 125 passed                                                                                  |
| `channel-ingress-boundary`, `check-module-entrypoint-boundaries`, `check-ontos-api-boundaries`            | pass                                                                                        |
| `pnpm authorization:inventory:check`                                                                      | pass (823 declarations, catalog artifact current)                                           |
| `pnpm api:check`                                                                                          | pass                                                                                        |
| typecheck of the five touched projects                                                                    | no errors                                                                                   |
| `pnpm lint` (oxlint, Effect diagnostics, semantic lint)                                                   | pass, 0 findings after fixing the 20 it first reported in this lane's new code              |
| knip (`quality-audit.mts --tool knip`)                                                                    | pass                                                                                        |
| `pnpm db:migrate`, `pnpm db:verify`, `drizzle-kit check` (Customer Context)                               | pass                                                                                        |
| `lefthook run pre-commit` by hand before each of the four commits                                         | pass (format, lint, semantic lint)                                                          |

The four Customer Context unit failures are the known ones that read `.output/ultramodern-build.json` of other
verticals (Customer Context, Party Registry, Price Group Catalog); they need those verticals built and were not caused by
this lane. Building the Shell, which the owner PostgreSQL fixtures need, removed the other seven of the eleven.

## Not run

The Communications worker, a provider, any message leaving, the relay hop and a deployed Privacy binding policy: none
exists in these suites. No state this lane shows is a delivery.
