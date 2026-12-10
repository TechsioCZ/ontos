# Lane I — baseline of the Storefront REST audit remediation (plan pack srar, lane 00)

## Pin

| Item | Value |
| --- | --- |
| Base | `a1857c4e0e` (`docs(evidence): re-grade ACT-06 to PASS on tests alone`), the audited HEAD of `feat/storefront-rest-api` |
| Integration branch | `fix/storefront-rest-audit-remediation`, cut from the base, clean tree |
| Date | 2026-12-09 |
| Toolchain reported by the operator's shell | node v24.13.0, pnpm 11.5.2 |
| Toolchain the repository pins (`app/.mise.toml`, `app/package.json`: `engines.node >=26`, `packageManager pnpm@12.21.0`) | node v26.13.1, pnpm 12.21.0 (resolved by `mise exec`) |
| `freeze-check.sh` on the clean tree (run by the operator) | FREEZE OK, including the 3 drift tests green (`storefront-openapi`, `storefront-definition`, `contract-baseline`) |

The rule of the whole remediation: **the Storefront REST interface cannot be changed.** This lane changes no application code.

## 1. Citation re-verification (`srar-reverify-citations`)

Every file:line the plan relies on was re-opened on the pinned tree (`a1857c4e0e`). Verdicts: **confirmed** (the claim holds at the cited place), **changed** (the claim holds but the line or extent differs), **gone** (the claim no longer holds). Paths are relative to `app/` unless they start with `docs/`.

Result: **34 citations: 33 confirmed, 1 changed, 0 gone.** No claim is gone. The one changed item is a wrong line range for a claim that still holds, so no lane is blocked by it.

### Edge: `verticals/commerce-storefront-api`

| # | Claim (audit item) | Cited | Verdict | What was found |
| --- | --- | --- | --- | --- |
| 1 | `successStatusOf` returns 201 for every `customerAction` POST (T3-24) | `api/ingress/channel-gateway.ts:626-635` | confirmed | Function at `:626-634` (`:635` is blank). POST gives 201, DELETE 204, otherwise 200 |
| 2 | A public read ignores a presented session (T2-1) | `api/ingress/channel-gateway.ts:707-718` | confirmed | Comment at `:707` ("a presented session is neither verified nor refused"); `route.form === 'publicRead' ? {}` at `:709-710`; `presented: request.headers['ontos-customer-session']` at `:715` is read only on the customer branch; block ends `:718` |
| 3 | `channelRoutes` is a hand-written table of channels, form and ownerCalls (T2-7) | `api/ingress/channel-routes.ts:124-340` | confirmed | The table `export const channelRoutes = {` is `:124-299`. `:300-340` are the key type, the attempt helper and the limits schema, so the range is wider than the table |
| 4 | A misplaced doc comment in `channel-routes.ts` (T4-12) | `api/ingress/channel-routes.ts:206-207` | confirmed | The comment `:205-208` ("A signed-in Retail customer's display price (ADR-0036) …") sits above `'contents.changes'`, not above a price route |
| 5 | The consent `ETag` revision is `expectedRevision + 1` (T2-2) | `api/ingress/retail-consent-change-ingress.ts:52` | confirmed | `return answerChanged(projectConsentChange(params.consentId, answer), expectedRevision + 1);` |
| 6 | `invitationLocation` names a path without the required `scope` query (T2-10) | `api/ingress/counterparty-invitation-ingress.ts:169-171` | confirmed | `/storefront/v1/counterparties/${counterpartyId}/invitations/${invitationId}`, no query |
| 7 | `api/index.ts` lists each group by hand (T2-7) | `api/index.ts` | confirmed | 19 ingress imports `:37-55` and 19 layers in `Layer.mergeAll` `:127-145` (between the `generated-governed-http-handler-layers` markers) |
| 8 | `shared/api.ts` lists each group by hand (T2-7) | `shared/api.ts` | confirmed | 19 contract imports `:2-20` and 19 `.addHttpApi(...)` `:53-71` in `commerceStorefrontApiApi` |
| 9 | `vertical.manifest.ts` lists each group by hand (T2-7) | `vertical.manifest.ts:14,60` | confirmed | The cited lines are single entries of the lists: `:14` the `RetailAddressBookChannelApi` import (imports `:6-24`), `:60` the `'retail-address-book'` map entry (map `:48-66`) |
| 10 | `vertical.registration.ts` lists each group by hand (T2-7) | `vertical.registration.ts:29` | confirmed | `:29` is the `'retail-address-book'` lazy import; the map is `:17-35` |
| 11 | The edge is the caller of the Shell external-context issuance (T3-3, "No production caller … found") | `api/ingress/channel-gateway.ts:429-441` | confirmed | `issueExternalGatewayContext(...)` called at `:429-437` (extra anchor, not in the plan's list) |

### Contracts: `packages/commerce-storefront-api-contracts`

| # | Claim | Cited | Verdict | What was found |
| --- | --- | --- | --- | --- |
| 12 | Contracts re-export and spread Content owner schemas (T3-11) | `src/product-content.ts:20-80` | confirmed | Re-exports `ContentLanguageSchema`, `UseKeySchema` at `:26-27`; `PublishedContentSchema.fields` spread at `:43`; `PublishedDependenciesSchema` used directly at `:53` and `:77` (the file also uses `ContentLanguageSchema`/`UseKeySchema` at `:55,61,67,69,118,121`) |
| 13 | The group list of `StorefrontApi` is hand-kept (T2-7) | `src/storefront-api.ts:23-46` | confirmed | `HttpApi.make('StorefrontApi')` with 19 `.addHttpApi(...)` at `:27-46`; the comment `:23-26` says the edge composes the same groups and the tests hold them equal |
| 14 | `StorefrontConflictProblemSchema` still lists `ACTION_IDEMPOTENCY_CONFLICT` (T3-22) | `src/problems.ts:106-113` | **changed** | Wrong lines. `StorefrontConflictProblemSchema` is at `:95-105` and lists `ACTION_IDEMPOTENCY_CONFLICT` at `:99` (with `ACTION_REVISION_CONFLICT`, `CONTENT_CHANGES_RESTART_REQUIRED`, `MARKET_SELECTION_REQUIRED`, `PROFILE_RECONCILIATION_REQUIRED`). `:106-113` is `StorefrontActionAlreadyCommittedProblemSchema`. `StorefrontIneligibleProblemSchema` (422) also lists the code at `:144`. This lane did not re-check whether the 409 listing is unreachable |
| 15 | The commit-unconfirmed problem comment says "the edge asks the owner first" for every route (T3-22) | `src/problems.ts:192-195` | confirmed | Comment `:191-195` before `StorefrontActionCommitUnconfirmedProblemSchema` |

### Shell, verifier and shared contracts

| # | Claim | Cited | Verdict | What was found |
| --- | --- | --- | --- | --- |
| 16 | The comment cites "ADR-0035 amendment" for the operation-restricted assertion (T3-8) | `apps/shell-super-app/api/auth/legal-entity-selection.ts:99` | confirmed | `:99`: "(ADR-0035 amendment of 8 December 2026)" |
| 17 | Same wrong citation in the verifier (T3-8) | `packages/gateway-principal-verifier/src/server.ts:86` | confirmed | `:86-87`: "(ADR-0035 amendment of 8 December 2026)" |
| 18 | The `operation` comment says the context is issued "without the company selector" (T3-8) | `packages/shared-contracts/src/external-identity.ts` | confirmed | `:121-125`, the phrase at `:123`; this comment cites the ADR-0034 amendment (correct). The route-side requirement of `legalEntityId` (`external-identity/index.ts:1034-1039`) was not re-opened in this lane |

### Documents

| # | Claim | Cited | Verdict | What was found |
| --- | --- | --- | --- | --- |
| 19 | "as of revision `666edb33f7`" is stale (T3-4) | `docs/architecture/COMMERCE_STOREFRONT_API.md:22-23` | confirmed | `:22-23` "relative to `app/`, as of revision `666edb33f7`" |
| 20 | "imports only packages/*, the gateway verifier, the Core gate and Effect" is imprecise (T3-4) | `COMMERCE_STOREFRONT_API.md:68` | confirmed | `:68` carries the sentence |
| 21 | The doc names the wrong env flag for the OpenAPI regeneration (T3-6) | `COMMERCE_STOREFRONT_API.md:106-110` | confirmed | `:110`: "`UPDATE_STOREFRONT_CONTRACT=true` regenerates them". The OpenAPI test reads `UPDATE_STOREFRONT_OPENAPI` (`tests/unit/storefront-openapi.test.ts:25,35`) |
| 22 | "one configuration entry" and "Shell does not ask Storefront Registry" (T3-3) | `COMMERCE_STOREFRONT_API.md:257-262` | confirmed | `:257` "one configuration entry"; `:261-262` "Shell does not ask Storefront Registry, so a suspended application still obtains tokens" |
| 23 | The exchange description speaks of a "configured client binding" (T3-3) | `COMMERCE_STOREFRONT_API.md:298` | confirmed | `:298` "the configured client binding (Principal, Tenant, `storefrontAppId`, company)" |
| 24 | The admission table omits owner Reads that admit the edge (T3-4) | `COMMERCE_STOREFRONT_API.md:358-368` | confirmed | Rows `:358-368` hold 9 Reads; none of quantity-preparation, current-availability, current-pricing-decision, storefront-purchasing-context, or the Content reads is in the table |
| 25 | "No production caller of the route was found in this repository" (T3-3) | `COMMERCE_STOREFRONT_API.md:403` | confirmed | `:403` carries the sentence |
| 26 | "Owner schemas are never re-exported, spread or passed through" (T3-11) | `COMMERCE_STOREFRONT_API.md:1227` | confirmed | `:1227-1228` |
| 27 | Consumer doc: availability and price are options of Product detail (T3-5) | `COMMERCE_STOREFRONT_API_CONSUMER.md:118` | confirmed | `:118` "On Product detail, on request; production is `INDETERMINATE`" |
| 28 | Consumer doc: rows `products.detail` availability and price (T3-5) | `COMMERCE_STOREFRONT_API_CONSUMER.md:227-228` | confirmed | `:227` availability, optional `variantId`, `quantity`, `unitId`; `:228` price, "the same" |
| 29 | The runbook says "Shell does not ask the Registry" (T3-3) | `docs/runbooks/commerce-storefront-client-credentials.md:539` | confirmed | `:538-540` |
| 30 | `acceptance.md` header and counts (T3-7) | `docs/evidence/1412/acceptance.md:3-8` | confirmed | `:3` "every in-scope row is PASS"; `:4` counts 25 PASS; `:8` "Ten of the 24 PASS rows" |
| 31 | Stale lead-in text on the rows touching ACT-06 (T3-7) | `docs/evidence/1412/acceptance.md:32-39` | confirmed | `:32` "48 published, 47 designed"; `:36` "Create, deliveries and acceptance are not published. ACT-06 stays BLOCKED."; `:38`, `:39` "ACT-06 stays BLOCKED" |
| 32 | ACT-06 graded PASS on tests alone (T2-12) | `docs/evidence/1412/acceptance.md:741` | confirmed | The ACT-06 row says PASS "on tests alone, by the Product Owner's decision of 9 December 2026 (the user, in chat …)" |
| 33 | ID-05 states that public routes ignore a presented session (T2-1) | `docs/evidence/1412/acceptance.md:711` | confirmed | `:711` "a presented customer session changes no answer (the public routes ignore it)" (extra anchor, not in the plan's list) |
| 34 | `UPDATE_STOREFRONT_OPENAPI` drives the OpenAPI test (T3-6) | `verticals/commerce-storefront-api/tests/unit/storefront-openapi.test.ts:25,35` | confirmed | `:25` usage comment, `:35` `Config.Boolean('UPDATE_STOREFRONT_OPENAPI')` (extra anchor) |

Summary: 34 citations (rows 1-34): 33 confirmed, 1 changed (row 14, wrong line range, claim holds), 0 gone. Rows 11, 33 and 34 are extra anchors the audit text relies on that are not on the plan's list.

## 2. Suites at the pinned base (`srar-run-baseline-suites`)

Run on 2026-12-09 at `a1857c4e0e` in a separate detached worktree (`ontos-wt/srar-baseline`, removed afterwards), so the integration worktree holds no build output. Toolchain: node v26.13.1 and pnpm 12.21.0 through `mise exec` (the versions `app/.mise.toml` and `packageManager` pin). Every step ran under `caffeinate -i` with a `timeout`, one at a time, with `APP_ENV_PATH=/dev/null` and `GIT_CONFIG_GLOBAL=/dev/null`. No `.env` file was read or written. No application code was changed, and nothing was pushed.

### 2.1 Unit tests and typecheck

| Package | Command (from `app/`) | Result |
| --- | --- | --- |
| `@app/commerce-storefront-api` | `pnpm --filter @app/commerce-storefront-api run test:unit` | pass: 25 files, 394 tests passed, 0 failed, 0 skipped, 0 todo (3 s) |
| `@app/commerce-storefront-api-contracts` | `pnpm --filter @app/commerce-storefront-api-contracts run test:unit` | pass: 11 files, 206 tests passed, 0 failed, 0 skipped, 0 todo (1 s) |
| both | `pnpm --filter <pkg> run typecheck` on a fresh tree | **exit 1 with `TS6305` ("Output file … has not been built from source file")**: see the note below |
| both | `pnpm exec ultramodern-create ultramodern typecheck --build verticals/commerce-storefront-api/tsconfig.json`, then `pnpm --filter <pkg> run typecheck` | pass: exit 0, 0 `error TS` (the `--build` step printed 7 `suggestion TS` lines, all in `core-runtime` and `content-contracts`) |

The 394 and 206 equal the numbers of `run-output/2026-12-09-final.md`.

**Note, not a code defect:** the package script `typecheck` is `ultramodern-create ultramodern typecheck --project tsconfig.json`. It compares against declarations of the referenced projects (`node_modules/.cache/tsgo/declarations`) and fails with `TS6305`, and with follow-on `TS2769` and `TS377030` errors, until those declarations exist. In a fresh worktree run the root `pnpm typecheck` (`--build tsconfig.json`) or `typecheck --build <package tsconfig>` first, as above. Lanes that run only `--filter … typecheck` in a fresh worktree meet the same errors (the output goes to `node_modules/.cache`, not into the tree).

### 2.2 Composed storefront suites (22 files of `run-output/2026-12-09-final.md`)

Stack (own containers only, removed afterwards):

- `ontos-srar-baseline-db`: `postgres:18.6-alpine@sha256:10a5c69a…adfb5`, `tmpfs` data, `scripts/postgres/docker-init-runtime-role.sh` as init script, database `ontos_ci`, `127.0.0.1:5561`.
- `ontos-srar-baseline-spicedb`: `authzed/spicedb:v1.57.0@sha256:a170d372…c60efd`, memory datastore, `packages/core-runtime/spicedb/bootstrap.yaml`, TLS from `pnpm spicedb:tls:local` (gitignored `.spicedb-tls` of the baseline worktree), gRPC `50561`, HTTP `8561`.
- Environment: the development-only CI values of `.github/workflows/ultramodern-workspace-gates.yml` (`integration-environment`), retargeted to those ports, plus `SPICEDB_CA_CERT`, `ONTOS_CI_WORKER_SLOT=13` and the Commerce portal authentication pair for `db:migrate`/`db:verify`.
- `pnpm db:migrate` exit 0 (33 s) and `pnpm db:verify` exit 0 (17 s; least-privilege roles, 13 typed Commerce portal authentication tables, one journal).
- The SpiceDB container was restarted (and its health probed) before every file. Each file ran as `pnpm exec rstest run tests/integration/<file>.test.ts` from `apps/shell-super-app`. `ontos_postgres_data` and the other sessions' containers (`ontos-d22r-*`, `ontos-d22r2-*`, `ontos-srest14-db`, `ontos-green10-*`, `fhir-*`) were not touched.

| File | Result | Passed / failed / skipped | Seconds | Attempt |
| --- | --- | --- | --- | --- |
| commerce-storefront-actions | pass | 1 / 0 / 0 | 135 | 1 |
| commerce-storefront-api-context | pass | 1 / 0 / 0 | 117 | 1 |
| commerce-storefront-availability | pass | 1 / 0 / 0 | 58 | 1 |
| commerce-storefront-configuration | pass | 3 / 0 / 0 | 115 | 1 |
| commerce-storefront-consent | pass | 1 / 0 / 0 | 57 | 1 |
| commerce-storefront-content | pass | 1 / 0 / 0 | 51 | 1 |
| commerce-storefront-counterparty | pass | 1 / 0 / 0 | 86 | 1 |
| commerce-storefront-detail-components | pass | 1 / 0 / 0 | 73 | 1 |
| commerce-storefront-diagnostics | pass | 1 / 0 / 0 | 82 | 1 |
| commerce-storefront-identity | pass | 1 / 0 / 0 | 97 | 1 |
| commerce-storefront-invitation-acceptance | pass | 1 / 0 / 0 | 66 | 1 |
| **commerce-storefront-invitation-chain** | **FAIL on a clean tree**, pass on a tree with any tracked change | 0 / 1 on the clean tree; 1 / 0 / 0 otherwise | 66 (fail), 123-125 (pass) | see 2.3 |
| **commerce-storefront-invitation-claim-recovery** | **FAIL on a clean tree**, pass on a tree with any tracked change | 0 / 1 on the clean tree; 1 / 0 / 0 otherwise | 55 (fail), 63-67 (pass) | see 2.3 |
| commerce-storefront-invitations | pass | 1 / 0 / 0 | 60 | 1 |
| commerce-storefront-owner-record | pass | 1 / 0 / 0 | 42 | 1 |
| commerce-storefront-owner-refusal | pass | 2 / 0 / 0 | 84 | 1 |
| commerce-storefront-payment-terms | pass | 1 / 0 / 0 | 125 | 1 |
| commerce-storefront-permission-context | pass | 1 / 0 / 0 | 121 | 1 |
| commerce-storefront-price | pass | 7 / 0 / 0 | 418 | 1 |
| commerce-storefront-refusals | pass | 1 / 0 / 0 | 79 | 1 |
| storefront-client-token | pass | 1 / 0 / 0 | 12 | 1 |
| gateway-delegation-exchanges | pass | 3 / 0 / 0 | 2 | 1 |

Result: 20 of 22 files pass on the pristine tree on the first attempt. The two invitation files fail on the pristine tree and pass once any tracked file differs (2.3). With that, all 22 pass: 33 tests passed, 0 skipped, which equals the 22 files and 33 tests of `run-output/2026-12-09-final.md`. No other flake was seen.

### 2.3 Pre-existing finding: invitation-chain and invitation-claim-recovery fail on a clean git tree

- **Symptom.** On a pristine checkout of `a1857c4e0e` (clean `git status`), both files end with `FAILED CASE: the chain` / `FAILED CASE: midway` and `Failed to run Rstest. TypeError: Expected a \`string\`, got \`undefined\`` from the reporter (`MdReporter.onTestRunEnd`, `stripAnsi`), which hides the cause. With `--reporter default` the cause is `Error: {"status":503}` at `InvitationChain.releaseLatest` (`tests/support/commerce-storefront-invitation-chain.ts:603`, called from `tests/integration/commerce-storefront-invitation-chain.test.ts:107`), i.e. the in-process protected release Read of Customer Context answered the double's `{ status: 503 }`. `tests/support/invitation-owner-reads.spec.ts` (Customer Context) maps every failure of the Read to that `503`, so the real cause is not logged.
- **Reproduction matrix** (same database, same containers, SpiceDB restarted before each run):
  - pristine tree: invitation-chain failed 3 of 3 (batch run, default reporter, clean rerun); invitation-claim-recovery failed 3 of 3 (batch run, clean rerun, clean rerun after clearing `apps/shell-super-app/node_modules/.cache/jiti`);
  - the same tree with a log statement added to the `release` error path of `invitation-owner-reads.spec.ts` (no behaviour change): both passed, 5 of 5 runs (invitation-chain 3, claim-recovery 2; no `release` failure was logged);
  - the same tree with one comment line appended to `invitation-owner-reads.spec.ts`: claim-recovery passed;
  - the same tree with one comment line appended to an unrelated tracked file (`app/docs/evidence/1412/handoff.md`): claim-recovery passed;
  - the file restored with `git checkout`: both failed again.
  So the outcome follows whether the git tree is clean, not the content of the changed file. The cause is not found; this lane did not read further into it, and nothing was fixed. The temporary edits were made only in the throwaway baseline worktree and were reverted.
- **What it means for the remediation.** `run-output/2026-12-09-final.md` records both files green on its first attempt, so that run evidently had a tree where something was modified or untracked. Whoever runs these two files on a committed, clean checkout (for example the final gate, lane 07) gets two false failures. Run them from a tree where any tracked file differs from `HEAD` (for example an appended comment in a docs file, reverted after the run) or find the cause first. Do not read the failure as a regression of the code under test.

### 2.4 Cleanup

Both containers and the `srar-baseline` worktree were removed (`git worktree list` has no `srar-baseline`). The integration worktree was not used for any run and stayed clean.
