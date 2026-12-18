# D25 e0 evidence: the composed acceptance harness

> Historical evidence superseded for address routing by [#2244](2244.md). Earlier results do not establish Registry acceptance.

D25 / e0 for #1577, 2026-12-11. Branch `t3/fix-d25-acceptance-harness-defects`, cut from `feat/d25-storefront-routing`
(`0613b3cb26`, which holds the C1 fixes and the #1568 host admission). Merged with `feat/d25-storefront-routing` at `fba31a6217` and every check below re-run on the merge (same results). Not pushed. The issue itself closes in plan e1;
this file records the harness, what each result proves and what it cannot. No product code of the storefront, the
foundation, the contracts, the registry or a vertical was touched.

This file restates the first version of the evidence after the independent review of the harness (defects H1 to H5 and
the medium findings). Where the first version over-claimed, it is corrected here and the reason is named.

## What the harness is

| Part                                                | Where (below `apps/shell-super-app/tests/support/storefront-acceptance/`)                                                                                                                                                                                                                          |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scenario registry: 54 rows                          | `scenarios.ts`: E1-01..25 (with splits, now also `E1-06.listing`), QD1-5, DS-1646/1647/1689/1695 and `DS-1647-STATES`, H-01..05 and `H-01.categories`. Every row declares its **evidence**: which side (`DEPLOYMENT` or `EDGE`) must have answered, with which statuses, or a passed browser trace |
| Results that cannot be built without their evidence | `scenario.ts`: `passed` needs artifacts and at least one check, all of which held; `failed` the same with the violations; `notRun` needs a reason; `blockedUpstream` needs operation, owner issues and how the absence was shown                                                                   |
| Report generator and verifier                       | `report.ts`: `writeReport` opens every cited artifact (see "What the verifier refuses"), then writes `report.json` and `report.md`                                                                                                                                                                 |
| Feature detection                                   | `capabilities.ts`: 13 detectors on comment-stripped code (exports, wiring, non-test `Layer`s), see "Detectors"                                                                                                                                                                                     |
| Upstream detection                                  | `upstream.ts`: reads the OpenAPI document **the running Storefront API edge serves** and compares it with the versioned file; an unreadable document fails the run (`UpstreamProbeFailure`), it is never a block. Two blocks are declared by the plan and carry the date they were last confirmed  |
| Composed world                                      | `world.ts` over the existing `makeWorld`: two Tenants, three storefront applications, Products with Variants V1/V2, a DENY policy, Content in four states                                                                                                                                          |
| Deployments                                         | `deployments.ts` and `profiles.ts`: the reference storefront **built once** (`modern build --deploy-target node`) and served by `modern serve`, one process per deployment fixture, each with its own valid deployment profile and its Tenant's client credentials                                 |
| Browser bridge                                      | `playwright.ts`: ingests a Playwright JSON result and its traces into the run directory; the verifier reads that copy                                                                                                                                                                              |
| Helpers                                             | `raw-http.ts`, `redirects.ts`, `faults.ts`, `scanners.ts`, `html.ts`, `concurrency.ts`, `report-directory.ts` (the guard of the report directory), `repository.ts` (checkout, git revision)                                                                                                        |
| Browser project                                     | `playwright-storefront.config.mts`, `tests/storefront-e2e/serve-storefront.mts` and `storefront-first-html.spec.ts`                                                                                                                                                                                |

## What is real and what is substituted

| Boundary                                                                     | In the composed run                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shell, edge, Registry, Market Catalog, Catalog, Assortment, Content, SpiceDB | **Real** production code over one isolated case database                                                                                                                                                                                                                                                                              |
| Storefront deployments                                                       | **Real** reference application as a release build served by `modern serve`, one process per deployment, **with its own deployment profile** (decoded by the foundation's own schema in a unit test). The guard is wired; the application resolves no address yet, so an approved host answers the fail-closed 503, a foreign host 404 |
| Origins of the approved hosts                                                | **Substituted**: `https://<host>` although the local server is plain http, because the profile admits `http` origins only for `localhost` and `127.0.0.1`, never for `*.localhost`. No scenario sends a state-changing request through the browser origin check until this is solved (none exists today)                              |
| Raw HTTP to the deployments                                                  | **Real** loopback port with the deployment's `*.localhost` Host header; no fixture host has a port or is `127.0.0.1`                                                                                                                                                                                                                  |
| Seeding of the Registry and the Market Catalog                               | **Substituted by SQL**, see below                                                                                                                                                                                                                                                                                                     |
| Reads of Variant ids, Categories and the Tenant B company                    | **Substituted by SQL reads**, see below                                                                                                                                                                                                                                                                                               |
| Browser                                                                      | **Real** Chromium in the separate Playwright project. The composed run can ingest its result, but **no registry row cites a browser trace today** because every browser row waits for a rendered page (`c2.rendered-pages`)                                                                                                           |

A mock-only or owner-only result is never reported as a composed PASS: a row whose evidence declares a `DEPLOYMENT`
exchange is refused by the verifier when only `EDGE` exchanges are cited.

### Substituted owner seeds (`fixtures.ts` `substitutedSeeds`)

The report names them in its own section and in every PASS row whose fixtures rest on them.

| Seed                        | Exact tables                                                                                                                                                                                                                     | Why no owner operation is used                                                                                                                                       |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `registry-sql`              | `seedStorefront` inserts into `storefront_registry.storefront_applications`, `storefront_application_revisions`, `storefront_client_bindings`, `storefront_client_binding_revisions`, `storefront_registry_generations`          | The Registry Actions (`register-storefront-application`, `register-storefront-client-binding`) exist but are not driven by the world; the D24 helper writes the rows |
| `market-catalog-sql`        | `seedMarket` inserts into `commerce_market_catalog.markets`, `market_definition_revisions`, `market_lifecycle_periods`, `storefront_associations`, `storefront_association_revisions`, `market_catalog_completeness_generations` | The Market Catalog Actions (`create-market`, `activate-market`, `associate-storefront`) validate evidence between owners and are not driven by the world             |
| `registry-application-read` | read of `storefront_registry.storefront_applications` for the Registry id of Tenant B's application                                                                                                                              | The profile states that id; the world returns it only for Tenant A                                                                                                   |
| `catalog-and-core-reads`    | reads of `catalog.product_variants`, `catalog.product_category_assignments`, `core.legal_entities`                                                                                                                               | The Storefront API lists no Variant ids outside a detail and publishes no Category read (#451, #700, #1422)                                                          |

**Not done:** driving the Registry and Market Catalog Actions instead of the SQL. They are the correct seam, but they need
staff Principals, storefront evidence between owners and several owner round trips the world does not have; doing it
inside this fix would have meant rewriting the world (`commerce-storefront-world.ts`, not owned here). Until then every PASS
row says it rests on substituted seeds, and the verdicts are weaker for it.

## What the run does today

Command (from `app/`, slot 5, `CI=true`, `ULTRAMODERN_SOURCE_REVISION` set to the commit):

```
pnpm exec rstest --project integration tests/integration/storefront-e0-acceptance.test.ts   # in apps/shell-super-app
```

Result of the last runs (three green runs in a row; build + start + 47 rows ≈ 93 s, 82 s when the build is reused with
`ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse`):

**PASS 5 · FAIL 0 · NOT_RUN 34 · BLOCKED_UPSTREAM 8 · total 47**, 20 recorded exchanges, no runner defect, no process left behind.

Before the fix the same test was **red after 293 s** (`DeploymentStartupFailure`, empty message: the second `modern dev`
never served and the child output was discarded); that is the reproduction of H1.

### The five harness rows, stated honestly

| Row             | Result                   | What it proves, and what it does not                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H-01            | **PASS (Products half)** | Tenant A's list is exactly its two allowed Products (status 200 and the ids decoded from the response), without the DENY one and without Tenant B's; the detail shows two Variants. Tenant B's list is **status 200 with exactly its own Product** and none of Tenant A's. The cross-tenant detail reads by id are **404 both ways**. The previous version "proved" Tenant B with a 503 that nobody checked                                                                                                                                                                                                                                                                                             |
| H-01.categories | **BLOCKED_UPSTREAM**     | "Two Categories are shown" came from the seed. No response of the Storefront API carries a Category (no list item or detail has one) and the public Category read is not published (#451, #700, #1422). The row is blocked by a probe of the deployed OpenAPI document. **H-01 as a whole is therefore PARTIAL**: both Tenants are observed, the Category half is not                                                                                                                                                                                                                                                                                                                                   |
| H-02            | **PASS (reachability)**  | Three processes on three ports; each answers **its own approved hosts with the guard's 503** (fail-closed: no address resolution yet) and **404 for a host of another deployment** (profile host admission). It proves the processes are distinct and the guard is wired in the release build. It does **not** prove Registry host routing, and no page is served                                                                                                                                                                                                                                                                                                                                       |
| H-03            | **PASS**                 | A 600 ms Catalog delay is read as a 200 whose recorded elapsed time is in the artifact (3230 ms on this machine, the delay is applied on every relayed owner call of the read); an owner 503 is a **503 with the problem code `PRODUCT_DATA_UNAVAILABLE`** (exact typed outcome, no longer "not 200"); the read recovers to 200 after the fault                                                                                                                                                                                                                                                                                                                                                         |
| H-05            | **PASS, weak**           | Eight first visits released together (spread 1 ms) get the same 200 answer. There is **one eligible Market**, so no race could disagree; this shows the driver releases requests together, not that Market selection is race-free                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| H-04            | **PASS, PARTIAL**        | The scanner finds a planted canary (stated as a **scanner self-test**, which is what it is). A per-run canary is sent to every deployment in the URL, a header and a cookie and must come back in no response body, response header or deployment log. 73 surfaces were scanned (every exchange's request line, bodies, headers, and the three deployment logs) for client secrets and ids, Basic credentials, application and Tenant ids, the staff key and every access token the run obtained. **PARTIAL:** the deployments render no page yet, so the "canary through the real response path" is only the guard's 404/503 answers and the logs; the client bundle and rendered HTML are not scanned |

### The 42 other rows

- **NOT_RUN 34**, each with its reason in `report.md`. Missing features by detector: `c2.rendered-pages` 23, `d1.url-consumer` 4,
  `d2.change-recovery` 4, `b2.address-changes` 3, `b3.http-outcomes` 3, `a1.host-binding-wired` 3, `c5.display-price` 2,
  `d3.search-handoff` 1. Two rows (E1-03, E1-11) have every feature present and **no runner yet**: e1 writes them.
- **BLOCKED_UPSTREAM 8**:

| Operation                                             | Owner issues      | How shown                                         | Rows                            |
| ----------------------------------------------------- | ----------------- | ------------------------------------------------- | ------------------------------- |
| Public Product Category read                          | #451, #700, #1422 | deployed OpenAPI: no such path                    | E1-06.category, H-01.categories |
| Content reads with an explicit scope (`contentScope`) | #2230, #2231      | deployed OpenAPI: no such parameter               | QD4                             |
| Public Media bytes                                    | #1428, #1422      | deployed OpenAPI: no such path                    | E1-07.media, E1-10.media        |
| B2B or signed-in Product browse and price             | #1562 (J3)        | declared by the plan (last confirmed 2026-12-11)  | E1-15.positive                  |
| Guest purchase proof of the Display Price             | #895, #1419       | deployed OpenAPI: no cart, order or checkout path | E1-15.guest-purchase            |
| Controlled Availability evidence                      | #874              | declared by the plan (last confirmed 2026-12-11)  | E1-16.availability              |

`E1-06.content` is no longer blocked (it was wrongly upstream-blocked); it waits only for `c2.rendered-pages`.

## What the verifier refuses (H3)

`verifyReport` is run by `writeReport` and refuses, per row, each of the following; every refusal has a negative unit test in
`storefront-acceptance-report.test.ts`:

- a cited artifact that does not exist, does not match its digest, or is not a recorded exchange;
- an exchange that belongs to another row (`scenario` inside the file, and the `exchanges/<id>-` prefix);
- a PASS whose row declares a `DEPLOYMENT` exchange but cites only `EDGE` exchanges (an owner-only result is never composed);
- a PASS whose exchanges have a status the row does not allow (declarative allow-list per expectation);
- a PASS in which one answer would have to stand for two expectations (each expectation needs its own cited exchange);
- a browser PASS with no trace, with a trace of a failed test, with no ingested Playwright result, with a test the result does not list, or whose
  listed status is not `passed` (Playwright's `expected`; `flaky` and `skipped` do not count);
- a duplicate row id, a report without a commit as revision in CI (`requireRevision`; `unknown` is accepted only outside CI), a secret of the run in the text.

A runner that records exchanges and asserts nothing is NOT_RUN with a defect: a check list is part of every PASS.

## Detectors (H2)

Every detector works on code without comments (a sentence that names the feature cannot satisfy it) and on exports or wiring, not on
file names. Present in this tree: `c1.guard-wired` (the plugin is in the `plugins` of `server/modern.server.ts` **and** the server file pushes
`guardStorefrontRequest` as a pre-middleware), `c1.confidential-path`, `a1.host-admission` (the foundation host module exports
`HostAdmission`, `resolveIngress`, `normalizeHost` **and** the Registry action `claim-storefront-host` exists), `a2.route-targets`,
`b1.address-store`. New: `a1.host-binding-wired` (a non-test `Layer` that provides `HostAdmission`; only the testing double has one today, so it is
absent), required by the rows that need a moving host binding. Unit tests prove a comment never satisfies a detector, an imported but unlisted
plugin is not wired, and the real checkout is read for the three features it has.

The deployments are started with `ONTOS_STOREFRONT_DEPLOYMENT_PROFILE`, `ONTOS_STOREFRONT_CLIENT_ID` and `ONTOS_STOREFRONT_CLIENT_SECRET`; the profile builder
(`profiles.ts`) is decoded with the foundation's own `StorefrontDeploymentProfileSchema` (with `onExcessProperty: 'error'`) for every fixture, and a
profile with an `http` origin of a `*.localhost` host or an unknown property is shown to be refused.

## Deployments (H1)

Build once, serve three: `buildApplication` runs `modern build --deploy-target node` (or reuses it with `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse`),
then one `modern serve` per deployment. No shared dev cache, no fixed sleep: a deployment counts as serving only after (1) the child printed the port it
was given, (2) it is still running (raced against its exit and a 90 s timeout), and (3) **it proved to be our process**: a random unapproved host is
refused 404 with the guard's security headers, and an approved host is answered with the same headers. A foreign process on a port does none of
that. Ports come from `ONTOS_STOREFRONT_ACCEPTANCE_PORT_BASE` (consecutive, each bound-tested; a taken port is a typed failure that says so) or from the
system. The tail of each child's output is part of every startup failure, and each deployment's full log is written to `deployments/<id>.log` of the
report directory (secrets redacted) and scanned by H-04.

## Smaller findings

- The report directory (`ONTOS_STOREFRONT_ACCEPTANCE_DIR`) is emptied only when it is below the OS temporary directory, carries the harness marker file, or
  does not exist yet; the checkout, its parents and the file system root are refused (`report-directory.ts`, tested).
- The report revision is the git commit (`ULTRAMODERN_SOURCE_REVISION` when it is a commit, else `git rev-parse HEAD`); in CI an unknown revision fails the run.
- Registry corrections: `E1-06.content` unblocked, DS-1646/1647 and E1-23 are local D25 scope (owner `c2`, not gated on the Search hand-off), a row for the
  incomplete scan / `PRODUCT_DATA_UNAVAILABLE` case (`E1-06.listing`, E1-F30), ids unique.
- Exchanges carry `caller`, `origin`, `scenario` and a measured duration; the redaction also covers JSON `access_token`-style members and form secrets.

## How a later lane adds a scenario

1. Add a row to `scenarios.ts`: id, route, fixtures from `fixtures.ts`, owner lanes, `requires`, `upstream`, and **`evidence`**: for each thing the PASS
   must show, an `EXCHANGE` of the `DEPLOYMENT` or the `EDGE` with its allowed statuses, or a `TRACE` for a browser row. A browser row without a
   `TRACE` does not decode.
2. If the feature is new, add one rule to its detector in `capabilities.ts` and a unit test in `storefront-acceptance-engine.test.ts`.
3. Add `runners/<id>.ts` returning `{ artifacts, checks }`: record every exchange through `context.recorder` (`recordAnswer` / `recordRaw`, with
   `{ caller, origin, note }`, and `timed` around the call), and state each assertion as `check(name, held, expected, observed)`. A runner never
   decides PASS or FAIL; register it in `runners/index.ts`. A browser row cites `context.browser` (the ingested tests with their trace artifacts).
4. For a deployment use `rawRequest` with `deployment.hostHeader(host)`; for faults `during(world, delayedOwner(...))` and record the `injection`;
   for races `atBarrier`; for leaks add the value with `recorder.addSecret` and let H-04 see it.
5. A browser row is a test in `apps/shell-super-app/tests/storefront-composed/` whose title starts with the row id (`*-js-on.spec.ts` or
   `*-js-off.spec.ts`), and its id is listed in `BROWSER_ROWS` (`withheld.ts`). The harness starts that project itself over the deployments of its
   own run when `ONTOS_STOREFRONT_ACCEPTANCE_BROWSER=on` and Chromium is installed; the default is off, and the browser rows are then NOT_RUN. A
   runner that asks what a deployment asked of the Storefront API reads it from the recording relay between them (`owner-relay.ts`).

## CI and the planner

- `pnpm test:e2e:storefront` is the existing step "Run the storefront browser project without retries" in the browser row; **no workflow change was needed**.
  The browser project now builds the storefront and serves it with the deployment profile (`serve-storefront.mts`), because at the tip the guard needs a
  profile and the old `pnpm dev` web server could not start. It checks readiness by port (the application answers 503/404 by design, which a URL probe
  does not count as ready). The spec asserts the guard's answers for approved and foreign hosts with JavaScript on and off, and writes a JSON result.
- **Shard effect of the composed test:** the file count of the Shell integration family is unchanged by this fix (the new unit test is a unit file), so the
  25-shard split and the hard rule `count >= ceil(files/2)` are unaffected (planner tests below pass). The **time** of the Shell owner-integration row
  that holds the composed test could **not be measured locally**: it needs the hosted runner and its DB/SpiceDB load. Measured here: the composed test takes
  ≈ 93 s alone including the application build (`modern build`), ≈ 82 s when reusing a build. I do **not** propose moving it out of the PR-gating shard: it
  was red for a structural reason that is now removed, and three consecutive runs were green. If the row's hosted time grows by more than the
  build, the first lever is `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse` in a row that already builds the storefront, not a move.
- **A real limit on shared machines:** the world's owners listen on **fixed** ports from 20000 up (`symmy-c14-product-runtime.mts`, not owned here). Two
  composed runs on one machine collide there (`EADDRINUSE 127.0.0.1:20006`); two runs of this fix did, because another lane's suite was running. This is
  independent of the harness's own ports.

## Commands and results

Run from `app/` with mise's pnpm and `caffeinate -i`, slot 5, `CI=true`.

| Command                                                                                                                                                                                            | Result                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| red reproduction: composed test on the branch base                                                                                                                                                 | **FAIL** after 293 s, `DeploymentStartupFailure`                                    |
| `pnpm exec rstest --project unit tests/unit/storefront-acceptance` in `apps/shell-super-app`                                                                                                       | **PASS** 58 of 58 (5 files)                                                         |
| `pnpm exec ultramodern-create ultramodern typecheck --project tests/tsconfig.json` in `apps/shell-super-app`                                                                                       | **PASS** no diagnostic in touched files (codesmith TS7016 on the base is unrelated) |
| `effect-tsgo oxlint`, `semantic-lint`, `scripts/check-effect-diagnostics.mts` over the touched files, `oxfmt`                                                                                      | **PASS** no finding, no suppression                                                 |
| `pnpm exec rstest --project integration tests/integration/storefront-e0-acceptance.test.ts` in `apps/shell-super-app` (three runs)                                                                 | **PASS** 1 of 1 each; PASS 5 · FAIL 0 · NOT_RUN 34 · BLOCKED_UPSTREAM 8; 82-93 s    |
| `STOREFRONT_PORT=43590 CI=true pnpm test:e2e:storefront` in `apps/shell-super-app`                                                                                                                 | **PASS** 8 of 8 (2 approved + 2 foreign hosts, JavaScript on and off)               |
| `GIT_CONFIG_GLOBAL=/dev/null pnpm exec rstest --project scripts scripts/tests/ci-change-plan scripts/tests/ci-workflows scripts/tests/ci-integration-workers scripts/tests/plan-deployment-impact` | **PASS** 228 of 228                                                                 |

## Not done, and things to know

- Owner Actions for seeding (see above): kept as SQL, marked SUBSTITUTED, and every PASS names it.
- A browser trace is never produced by the composed run itself; the bridge exists and is unit-tested end to end with real Playwright result shapes, but no row
  cites a trace until the first page scenario (e1).
- The state-changing browser-origin check cannot be exercised on plain `http` `*.localhost`; see the https-origin substitution.
- The full `pnpm check` and `pnpm test:deployment-impact` as a whole were not run (the orchestrator runs the merge gate); `actionlint` was not run
  because no workflow file changed.
- The Shell build in this checkout stops at its last step, `modern deploy` (`sourceRevision "workspace" cannot produce a promotable envelope`); `dist/`
  with the runtime contract exists and the composed run needs only that. Not investigated; a clean CI build sets the revision itself.
- Chromium was already installed on this machine; CI installs it as for the Shell's own browser tests.

## Correction, 2026-12-12 (E1)

The deployments of the composed run did not serve a release build, as stated above: the build inherited `NODE_ENV=test`
from the test runner and produced a development bundle. Fixed in `3cdb246a76`; see [`1577.md`](1577.md).
