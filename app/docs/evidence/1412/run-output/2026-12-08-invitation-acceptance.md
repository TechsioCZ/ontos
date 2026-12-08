# Invitation acceptance verification, 8 December 2026

Run for lane srest-09 of the REST rework ([ADR-0037](../../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md))
on branch `srest/09-invitation-acceptance`, which adds `PUT /storefront/v1/invitations/{invitationId}/acceptance`.
These are local laptop runs, not a deployment. They change no status in the [acceptance evidence](../acceptance.md).

## Setup

- A private PostgreSQL 18.6 (`localhost:5541`) and SpiceDB v1.57.0 (gRPC 50541, HTTP 8541, memory datastore) in containers
  `ontos-srest09-db` and `ontos-srest09-spicedb`. They were migrated with the tree's own migrations and removed
  afterwards. `ontos_postgres_data` and other sessions' containers were not touched.
- Non-secret CI development values were used, with `ONTOS_CI_WORKER_SLOT=3`. Every run went under `caffeinate -i` and
  `timeout 1800`, one composed file at a time from `apps/shell-super-app`, and the private SpiceDB was restarted before
  each file.

## (a) Composed suites

The final run was on the working tree of the branch, 11:50 to 12:04 CET. Every file passed on its first attempt.

| File                                      | Result | Passed / failed | Seconds | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------- | ------ | --------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| commerce-storefront-invitation-acceptance | pass   | 1 / 0           | 61      | another signed-in person gets `403` `INVITATION_RECIPIENT_MISMATCH`; a wrong secret gets `404`; acceptance gets `200`; a repeat with the same key is replayed, and one with a new key answers the same; `/me` shows the Counterparty with exactly the invited permissions; the profile read works; the used invitation answers another person `404`; the Retail profile is unchanged; a Storefront-scoped invitation answers `404` on another storefront and is accepted on its own; no secret appears in the logs |
| commerce-storefront-refusals              | pass   | 1 / 0           | 72      | every published route, the acceptance included, is refused for a foreign subject, without `If-Match` and without an idempotency key, and each owner refusal is recorded under the correlation id                                                                                                                                                                                                                                                                                                                   |
| commerce-storefront-counterparty          | pass   | 1 / 0           | 104     | Counterparty profile, address book, access grant and revoke, and invitation revoke refusals: unchanged by this lane                                                                                                                                                                                                                                                                                                                                                                                                |

The invitation is seeded through Customer Context's own owner routines: create, register the claim proof, stage its
delivery, record the recipient. Creating one through the published Action needs Party Registry's contact reads, and
delivering it stays BLOCKED on #1405 and #326.

## (b) Unit, boundary and contract checks

| Check                                                                                          | Result                                                                       |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Customer Context unit (`rstest --project unit`)                                                | 1761 passed, 11 failed: the known failures that need compiled build output   |
| Storefront API edge unit                                                                       | 342 passed                                                                   |
| Storefront API contracts unit                                                                  | 180 passed                                                                   |
| Typecheck: Customer Context, its tests, edge, both contracts packages, Shell tests             | clean (only the known `@modern-js/codesmith` TS7016 noise in `node_modules`) |
| `pnpm lint` (oxlint, formatting, semantic lint)                                                | 0 findings                                                                   |
| knip (`quality-audit.mts --tool knip`)                                                         | 0 remaining records                                                          |
| `pnpm api:check`                                                                               | passed                                                                       |
| `channel-ingress-boundary`, `check-module-entrypoint-boundaries`, `check-ontos-api-boundaries` | passed                                                                       |
| OpenAPI document and contract baseline                                                         | regenerated from the mounted API, then compared equal                        |

These were not run: `scripts/integration/invitation-communications-transport.test.mts` and
`communications-owner-admission.test.mts`. They need the compiled Shell and Party Registry contracts, and this worktree
has no build output for them. Their typings were updated for the recipient record that the release now writes.

## Failures found and fixed during the lane

1. **A refused acceptance stayed redeemed.** The preflight database commits whatever its body ends in, a failure
   included. So a secret verified for a customer the invitation then refused (a mismatched recipient) stayed redeemed,
   and the real recipient got `404`. The owner transaction now takes a savepoint before the body and rolls back to it on
   failure. The composed test proves the order: mismatch first, then the real acceptance.
2. **An account with no portal role.** The Shell answers `403` from the gateway context to an account with no portal
   role in the Legal Entity, so that account is refused before Customer Context is asked. The composed test uses a Retail
   customer as the invited person. This is recorded as an open point in `COMMERCE_STOREFRONT_API.md`.
3. **A hand-written API in the generated seam.** The hand-written owner API first sat in `shared/apis/`, where the
   generated seam checker expects only generated groups. It moved to `shared/invitation-acceptance/`.
4. **No owner record for a refusal.** The refusals suite found that the owner did not record a refused acceptance under
   the correlation id (SEC-03). The acceptance now records it at its own request-identity seam, with the failure's tag
   and code only.
