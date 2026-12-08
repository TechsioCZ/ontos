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

## Review fixes, 8 December 2026 (branch `srest/09-fixes`)

The review findings and two product-owner decisions were fixed on `srest/09-fixes`, which branches from `e33291e66f`. The
runs used a fresh private PostgreSQL 18.6 (`localhost:5545`) and SpiceDB v1.57.0 (gRPC 50545, HTTP 8545, memory
datastore) in containers `ontos-srest09f-db` and `ontos-srest09f-spicedb`. They were migrated with the tree's own
migrations (`pnpm db:migrate`) and removed afterwards. `ontos_postgres_data` and other sessions' containers were not
touched. The settings were the same as above, and SpiceDB was restarted before each file.

### Composed suites

| File                                      | Result | Passed / failed | Seconds | Adds                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------- | ------ | --------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| commerce-storefront-invitation-acceptance | pass   | 1 / 0           | 110     | a signed-in person with no portal role gets `403` `PROFILE_ACCESS_DENIED` on `/me`, accepts (`200`), then `/me` shows the Counterparty; the customer, already a member of one Counterparty, accepts a second company's invitation and the first company's grants are unchanged; an account whose verification was withdrawn is refused at the session (`401` `CUSTOMER_SESSION_EXPIRED`) |
| commerce-storefront-refusals              | pass   | 1 / 0           | 96      | unchanged                                                                                                                                                                                                                                                                                                                                                                                |
| commerce-storefront-counterparty          | pass   | 1 / 0           | 120     | unchanged: every other Counterparty route still needs a portal role                                                                                                                                                                                                                                                                                                                      |

The acceptance file failed once, on its first run of this branch. The new case expected `403`
`INVITATION_EMAIL_UNVERIFIED` from an account whose `email_verified` was set to false after sign-in. The Commerce portal
keeps no session for an unverified account (`provider/verification.ts`, `session/lifecycle.ts`), so the edge answers
`401` `CUSTOMER_SESSION_EXPIRED` before Customer Context is asked. The case now asserts that `401`. Customer Context's
`invitation_email_unverified` and the edge's mapping to `403` `INVITATION_EMAIL_UNVERIFIED` are proven by unit tests,
and the document states the order.

### Unit, boundary and contract checks

| Check                                                                                          | Result                                                                     |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Customer Context unit                                                                          | 1764 passed, 11 failed: the known failures that need compiled build output |
| Storefront API edge unit                                                                       | 342 passed                                                                 |
| Storefront API contracts unit                                                                  | 180 passed                                                                 |
| Gateway principal verifier unit                                                                | 34 passed                                                                  |
| Shared contracts unit                                                                          | 167 passed                                                                 |
| Core runtime unit                                                                              | 2259 passed                                                                |
| Shell gateway, external identity and Legal Entity selection unit                               | 216 passed                                                                 |
| Typecheck of every touched project and its tests (`ultramodern typecheck --build`)             | clean                                                                      |
| `channel-ingress-boundary`, `check-module-entrypoint-boundaries`, `check-ontos-api-boundaries` | passed                                                                     |
| OpenAPI document, contract baseline, examples and consumer route table                         | regenerated, then compared equal                                           |
| `pnpm lint` (oxlint, Effect diagnostics, semantic lint)                                        | 0 findings                                                                 |
| knip (`quality-audit.mts --tool knip`)                                                         | 0 remaining records                                                        |
| `pnpm api:check`                                                                               | passed                                                                     |

### Integration suites that need build output

Only the verticals these suites compose were built, each on its own (`pnpm run build`; a filtered build of several
is refused for a workspace dependency cycle). Customer Context, Communications and Party Registry wrote their
`dist` module contracts. Their final `modern deploy` step refused, as did Shell's: Ultramodern treats a tree as
`workspace` while `git status --untracked-files=all` lists anything. This worktree holds a separate repository,
`app/ontos-analysis`, untracked, which was left alone. Privacy failed on the known `src/routes/[lang]/page.tsx`
TS2353/TS2820 error, the same one that stops Catalog.

| Suite                                                                                                | Result  | Passed / failed    | Reason                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------- | ------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/integration/communications-owner-admission.test.mts`                                        | pass    | 3 / 0              | It first failed: the claim-link template of the suite had only `{proof}`, while this lane made `{invitationId}` and `{proofReference}` required too, so the release answered `MISSING`. The template was fixed, and the suite now also proves that the release records exactly the recipient digest the acceptance compares with. |
| `scripts/integration/invitation-communications-transport.test.mts`                                   | not run | 0 / 0 (22 skipped) | It needs `dist/bundles/mf-manifest.json` of Customer Context, which only the deploy step writes                                                                                                                                                                                                                                   |
| `verticals/commerce-customer-context/tests/integration/communications-owner-reads-admission.test.ts` | not run | 0 / 5              | the same missing bundle manifest (`ActiveApplicationCompositionUnavailableError` before any assertion)                                                                                                                                                                                                                            |

With that build output present, 7 of the 11 known Customer Context unit failures passed. The other 4 need
`.output/ultramodern-build.json`, which also only the deploy step writes. The containers and every build output made
for these runs were removed afterwards.
