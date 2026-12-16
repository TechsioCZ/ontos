# D25 final verification: the database, browser and topology checks of CI (#1577)

> Historical evidence superseded for address routing by [#2244](2244.md). Earlier results do not establish Registry acceptance.

2026-12-12. Branch `t3/d25-final-db-gates`, not pushed, started from `b1c37256a9` (`feat/d25-storefront-routing`, which
contains `origin/main` `53af74368d`). D25's merge base is `0ede9b674c`. This lane ran the CI jobs that need a database, a
browser or a topology, on a local machine. It is not a GitHub Actions run, and nothing here was independently reviewed.

**Verdict: every CI job that was run passes, after two fixes.** Each section names the commit it ran on.

## Fixed in this lane

| Commit       | What was wrong (introduced by D25)                                                                                                                                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `33a675f301` | No CI row ran two D25 suites: the `storefront-foundation` database tests (the script was named only `test:db`) and the reference storefront's browser checks.                                                                                 |
| `7fc411fb60` | Shell integration shard 23/26 failed twice: the composed refusals suite expected 37 routes with a customer subject and got 36, because D25 added `GET /storefront/v1/host-bindings` without updating the count of routes without one (#1568). |

CI rows added by `33a675f301`, following the existing pattern:

- `./packages/storefront-foundation` in Owner Integration 7/10 of `scripts/ci-matrices.json`. The package now has
  `test:integration`, and `test:db` calls it. The job already provides `DATABASE_ADMIN_URL`.
- A browser-row step running `pnpm --filter @app/storefront-reference test:browser`.
- The coverage test in `scripts/tests/ci-workflows.test.mts` now also counts packages that have
  `tests/integration/*.test.ts` files, so a renamed script cannot hide a suite again. It failed first, naming
  `./packages/storefront-foundation`. A second test pins the new browser step.

The planner selects both storefront suites and the browser row for the whole D25 diff (`mode=full`, 199 owner tasks), and
selects `./packages/storefront-foundation` for a source change in that package alone.

## Environment

- Own containers: PostgreSQL (database `ontos_ci`, user `ontos_ci_admin`, port 5433, `CI=true`), SpiceDB with the local
  TLS certificate, and the Core Media object store. Integration tasks each got a database reset from a migrated baseline
  and a restarted SpiceDB.
- Builds and composed suites ran in a separate clean checkout, because release markers include `HEAD`.
- The machine was heavily loaded (load above 20). Commands ran under `caffeinate`.
- Commits `33a675f301` and `7fc411fb60` differ in one test file only, the one that shard 23/26 runs.

## Results

### Database, migrations, authorization (on `33a675f301`)

| Command                                                                                    | Result                                   |
| ------------------------------------------------------------------------------------------ | ---------------------------------------- |
| `pnpm db:migrate` on an empty database, then `db:verify`                                   | exit 0, exit 0                           |
| `pnpm database-trust:audit`                                                                | exit 0, 0 unaccepted findings            |
| `pnpm db:check`; `db:check` of storefront-registry, storefront-foundation and availability | exit 0                                   |
| `pnpm db:generate` and foundation `db:generate`                                            | exit 0, no schema changes, tree clean    |
| Foundation address store on its own empty database: `db:migrate` twice, `db:verify`        | exit 0, second migration changes nothing |
| `db:verify` of storefront-registry, commerce-search (10 tables) and content (11 tables)    | exit 0                                   |
| `pnpm authorization:catalog:artifact:check`                                                | current                                  |

No CI job runs `db:check` or `db:generate`. The root `db:check` omits storefront-registry and storefront-foundation, and
the root `db:migrate` omits storefront-foundation, whose store belongs to the application that uses it. These scripts
were therefore run one by one.

### Builds

The six CI build shards: every build and every browser-CSS check exit 0, on `33a675f301` and again on `7fc411fb60`. The
storefront reference's `test:served`, run by its build, passed 4/4, and its client bundle scan ran in the build.

### Owner integration (all 199 tasks of the 10 CI rows; 198 on `33a675f301`, Shell 23/26 on `7fc411fb60`)

Each task ran through `scripts/ci/run-integration-suites.sh --execute <task>`.

| CI row | Tasks passed | Test files | Tests passed | Skipped |
| ------ | -----------: | ---------: | -----------: | ------: |
| 1/10   |        19/19 |         56 |          288 |       0 |
| 2/10   |        18/18 |         83 |          546 |       0 |
| 3/10   |        21/21 |        130 |          987 |       0 |
| 4/10   |        19/19 |         32 |          146 |       0 |
| 5/10   |        17/17 |         69 |          313 |       1 |
| 6/10   |        24/24 |         82 |          388 |      17 |
| 7/10   |        17/17 |         53 |          273 |      18 |
| 8/10   |        25/25 |         43 |          175 |       1 |
| 9/10   |        20/20 |         53 |          258 |       0 |
| 10/10  |        19/19 |         36 |          127 |       0 |
| Total  |      199/199 |        637 |         3501 |      37 |

- Includes all 26 Shell shards (185 tests), `storefront-foundation` (140), `storefront-registry` (34), `commerce-search`
  (24) and `content` (193). `commerce-storefront-api` has no integration tests.
- Core Media proof: 184 passed, none skipped. Content acceptance composed suite: 15/15. Its own evidence record still
  says `NOT_RUN` for C4-08(c) with a real provider, C4-08(d) and C4-12, and `BLOCKED_UPSTREAM` for C4-11.
- Skips: the `privacy` and `privacy-recovery` tasks run complementary `-t` filters over one file (15 and 18 skipped), the
  two `preproposal` tasks do the same (1 each), and `preproposal-basis-postgres.test.ts` holds 2 `test.skip` cases.

Re-runs:

| Task        | First attempts                                                               | Final               | Attribution                                                                                                 |
| ----------- | ---------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------- |
| Shell 5/26  | failed once: `commerce-storefront-price` got `INDETERMINATE`, not `NO_PRICE` | 8/8 on the second   | Intermittent, probably load. D25 does not change that file; not run on the merge base, so not attributed.   |
| Shell 6/26  | failed: `PriceGroupCatalogNativeUnavailable`                                 | 13/13               | Fault of this lane's stack: the database was named `ontos`, and with `CI=true` only `ontos_ci` is accepted. |
| Shell 23/26 | failed twice on `33a675f301`                                                 | 2/2 on `7fc411fb60` | D25. Fixed, see above.                                                                                      |

### Deployment bootstrap and node topology row (on `7fc411fb60`)

A fresh database without a pre-seeded `ontos_runtime` role. All exit 0: the assembled stage migrator artifact (served
`/ready`), `database-trust:audit`, the Outbox Worker host artifact (5 hosted loops, `/ready`, clean stop), the shared
contracts type build, `pnpm mf:types`, `pnpm performance:readiness`, `pnpm node:proof` and
`pnpm active-composition:publish prove-build`.

One difference from CI: the built outputs already existed, while CI runs its source-only proofs before it unpacks them.

### Browser row (on `7fc411fb60`, first attempt, freshly migrated database)

| Command                                                              | Result               |
| -------------------------------------------------------------------- | -------------------- |
| Shell `test:e2e`, 3 workers as on a 4-core runner                    | 40 passed, 1 skipped |
| Retained Contacts R2 recovery (the one case skipped above), 1 worker | 1 passed             |
| Shell `test:e2e:storefront`                                          | 8 passed             |
| `@app/storefront-reference test:browser`                             | 11 passed, 5 skipped |

The reference storefront has 8 browser cases, each run once with JavaScript and once without; the 5 skips are cases
written for the other project. They render the page components in a harness: no browser drives its served build.

### Source-only checks

| Command                                                                         | Commit       | Result                                                |
| ------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------- |
| `pnpm install --frozen-lockfile`                                                | `b1c37256a9` | exit 0                                                |
| `pnpm lint:suppressions`                                                        | `33a675f301` | exit 0, matches the committed baseline                |
| `pnpm quality:audit`, `pnpm quality:audit:gate` (after the `origin/main` merge) | `33a675f301` | exit 0, exit 0                                        |
| `lefthook run pre-commit`, by hand, with the files staged                       | each commit  | passed                                                |
| `pnpm test:scripts`                                                             | `7fc411fb60` | exit 0, 3670/3670 in 150 files                        |
| `pnpm --filter @app/storefront-foundation test:unit`                            | `7fc411fb60` | exit 0, 730/730 in 65 files                           |
| `actionlint` 1.7.12                                                             | `33a675f301` | exit 1, findings identical on `0ede9b674c`, see below |

The advisory counts of the quality gate were jscpd 1603, fallow clones 885, fallow similarity 5382 and control flow 2683.

The other unit rows, static contracts and lint were not repeated here. An earlier lane ran them on `c5a82a8c0d`, before
the `origin/main` merge, and reported exit 0.

## Failures that are not D25's

- `actionlint` reports unknown `parallel`, `background` and `wait` keys and `shellcheck` notes. The findings are the same
  on the merge base, on the branch and on the edited workflow.
- A planner test that builds a temporary repository fails on this machine because global Git hooks fire in it. It passes
  with a `GIT_CONFIG_GLOBAL` that holds only a user name and email.
- `pnpm quality:audit` fails in a checkout under `/private/tmp`, where a stray `/private/tmp/tsconfig.json` is picked up.
  It passes in a checkout elsewhere.

## Not run

- GitHub Actions itself: nothing was pushed.
- `test:db:scale`: optional by design, no CI job.
- `search-capacity.yml`: manual, against a deployment. OntOS is not deployed.
- `pnpm quality:audit:test`: CI runs it where the blocking gate does not run; it needs no database or browser.

## Head check on `7a2cc59f01` (2026-12-12)

The run above was made before the commits in `git diff 33a675f301 7a2cc59f01 -- . ':!app/docs'` (consumer admission, the
absent resolution target, publication diagnostics, the acceptance report verifier, purchase facts, the page call budget
and others). Those commits change only `apps/storefront-reference`, `packages/storefront-foundation` and tests of
`apps/shell-super-app`. What they can affect was run again on `7a2cc59f01736cd09758a4a37b07ebacc86a68ec`, branch
`t3/d25-final-head-check`, not pushed.

**Verdict: everything listed here passed on its first attempt. No code was changed.** This is not a GitHub Actions run,
and nothing here was independently reviewed.

Environment: a clean, separate checkout of the commit; commands one at a time under `caffeinate`; a load average of about
8 on 10 cores. Database suites used their own PostgreSQL (database `ontos_ci`, user `ontos_ci_admin`, port 5433,
`CI=true`) and SpiceDB containers. Each suite got a database copied from a freshly migrated baseline and a restarted
SpiceDB.

### Gates without a database

| Command                                                                                        | Result                                |
| ---------------------------------------------------------------------------------------------- | ------------------------------------- |
| `pnpm install --frozen-lockfile`                                                               | exit 0                                |
| `pnpm format:check`, `pnpm lint` (with the Effect diagnostics and semantic lint)               | exit 0; 0 semantic findings           |
| `pnpm lint:suppressions`, `pnpm lint:repository-policy`, `lefthook validate`                   | exit 0                                |
| `pnpm typecheck`, `pnpm typecheck:lint-rules`, shared contracts `test:types`                   | exit 0                                |
| `pnpm contract:check`, `pnpm check:module-contracts`, `pnpm api:check`, `pnpm api:check:ontos` | exit 0                                |
| `pnpm i18n:boundaries`, `pnpm skills:check`                                                    | exit 0                                |
| `pnpm module-entrypoints:check`                                                                | 868 declarations, 0 missing; current  |
| Outbox Worker deployment generator, deployment impact plan                                     | exit 0, tree clean                    |
| `pnpm database-access:check` (16 GB heap)                                                      | exit 0                                |
| `pnpm lean-core:check --base 0ede9b674c`                                                       | exit 0                                |
| `pnpm quality:audit`, `pnpm quality:audit:gate`                                                | exit 0, gate passed (advisories only) |
| `pnpm test:scripts` (a `GIT_CONFIG_GLOBAL` with a user only, see above)                        | 3670/3670 in 150 files                |
| `pnpm test:generation`, `pnpm test:lint-rules`, `pnpm action:test:unit`                        | 274/274, 5309/5309, 250/250           |
| Unit: `storefront-foundation`, `storefront-reference`, `shell-super-app`                       | 731/731, 156/156, 1563/1563           |

The quality advisories were jscpd 1603, fallow clones 885, fallow similarity 5381 and control flow 2684. None of the
three touched packages has a component test script.

### Builds and browsers

| Command                                                | Result                                                              |
| ------------------------------------------------------ | ------------------------------------------------------------------- |
| `pnpm build` (whole workspace)                         | exit 0, tree clean; `mf:types` and `performance:readiness` included |
| `check-module-browser-css.mts`                         | 23 module browser bundles ship no CSS                               |
| Reference storefront build: bundle scan, `test:served` | 56 client files clean; 4/4                                          |
| `@app/storefront-reference test:browser`               | 11 passed, 5 skipped (cases written for the other browser project)  |
| Shell `test:e2e:storefront`                            | 8 passed                                                            |

### Database suites

| Suite                                                                             | Files | Tests passed |
| --------------------------------------------------------------------------------- | ----: | -----------: |
| `pnpm db:migrate` on an empty database, `pnpm db:verify`                          |     - |       exit 0 |
| `storefront-foundation` integration                                               |    19 |      140/140 |
| Shell `commerce-storefront-*` and `storefront-*`, one process per file            |    25 |        35/35 |
| Shell `external-identity-http`, `server-owner-relay-native` (mention storefronts) |     2 |        23/23 |

The 25 Shell files include `storefront-e0-acceptance`. Its composed run reports 15 `PASS`, 0 `FAIL`, 31 `NOT_RUN` and 7
`BLOCKED_UPSTREAM` of 53 rows, the same row by row as at `682adb8178`. Its archive, `runs/e1-7a2cc59f01.tar.gz`, is in
the history of `19f90f287e`; a later run replaces it, see [`1577.md`](1577.md). **E1 is still not accepted.**

### Not run again

The results of the sections above stand for these; no source that they test changed after `33a675f301`.

- The other owner integration tasks, the other Shell integration files, Core Media and Content acceptance.
- `database-trust:audit`, `db:check`, `db:generate` and the `db:verify` of single owners.
- The deployment bootstrap and node topology row (migrator and Outbox Worker artifacts, `node:proof`, the Composition
  publisher).
- Shell `test:e2e` and the retained Contacts recovery case.
- `actionlint` (no workflow changed), `quality:audit:test`, `test:db:scale`, `search-capacity.yml`, GitHub Actions.

## Source gates on `5710f0afc4` (2026-12-13)

Run on `5710f0afc43ccf00b982e369cc8886c856ac1233`, branch `t3/d25-pr-ready`, not pushed, with `origin/main` at
`53af74368d`. **Every command below exited 0 on its first attempt. No code was changed.** This is not a GitHub Actions run.

Environment: a clean, separate checkout of the commit after `pnpm install --frozen-lockfile`; commands one at a time
under `caffeinate`; a load average between 5 and 50 on 10 cores. The tree stayed clean after every command. Since
`7a2cc59f01` the changed packages are `storefront-foundation`, `storefront-reference`, `shell-super-app` and `catalog`
(one test fixture).

| Command                                                                             | Result                                 |
| ----------------------------------------------------------------------------------- | -------------------------------------- |
| `pnpm format:check`, `pnpm lint` (with the Effect diagnostics and semantic lint)    | exit 0; 0 semantic findings            |
| `pnpm lint:suppressions`, `pnpm lint:repository-policy`                             | exit 0                                 |
| `pnpm typecheck`, `pnpm contract:check`, `pnpm check:module-contracts`              | exit 0                                 |
| `pnpm api:check` (6 GB heap), `pnpm i18n:boundaries`                                | exit 0                                 |
| `pnpm module-entrypoints:check`                                                     | 868 declarations, 0 missing; current   |
| `pnpm database-access:check` (16 GB heap)                                           | exit 0                                 |
| `pnpm lean-core:check --base origin/main`                                           | exit 0                                 |
| `pnpm quality:audit`, `pnpm quality:audit:gate`                                     | exit 0, gate passed (advisories only)  |
| `pnpm test:scripts` (`GIT_CONFIG_GLOBAL=/dev/null`)                                 | 3670/3670                              |
| Unit: `storefront-foundation`, `storefront-reference`, `shell-super-app`, `catalog` | 733/733, 156/156, 1564/1564, 2152/2152 |

The quality advisories were jscpd 1603, fallow clones 884, fallow similarity 5381 and control flow 2691.

Not run on this commit: every database suite (the composed acceptance run is the one recorded in [`1577.md`](1577.md)),
the builds and browser suites, `pnpm api:check:ontos`, `pnpm test:generation`, `pnpm typecheck:lint-rules`,
`pnpm test:lint-rules`, `pnpm action:test:unit`, the shared contracts `test:types`, `pnpm skills:check`,
`lefthook validate`, the Outbox Worker deployment generator, the deployment impact plan, `database-trust:audit`,
`pnpm quality:audit:test`, `actionlint` and GitHub Actions.
