# D25 Registry verification for #2244

## First acceptance pass for #2377, 26 December 2026

**Acceptance is open. No full PASS.** [The #1577 matrix](1577.md#first-acceptance-pass-for-2377-26-december-2026)
defines the shared commits, service composition, real inputs, substitutions and exact evidence files for every row
below. The [machine-readable status](runs/2377-first-pass.json) records the same boundaries. It contains no new
E1 run data. The previous grades under the 16 December record are historical.

- **All 14 criteria** assess product `99656a3056089eeb4ac2149cd2a8b54662481864` and harness
  `09e5464ba58ce2407375e0b65b4ac6429bd17d61`. Current E1 with Chromium is `NOT_RUN` at the integrator's request
  after machine memory pressure. No new build, deployment, HTTP or browser evidence is attributed to that run.
  No shared build and complete report with real D24, D25, D26 and D27 together was identified. The Shell
  [acceptance suite](../../../apps/shell-super-app/tests/integration/storefront-e0-acceptance.test.ts) checks a required
  subset and expects an upstream Category block. A green job alone cannot supply its row results.
- **PARTIAL** means a limited observation exists. **BLOCKED** identifies a missing prerequisite for the required
  combined proof. The evidence column refers to rows in the local 16 December archive at `e0a42e1b3c`.
  That run used three real reference processes, Shell, D24, Registry and local owners with fixture SQL,
  authentication double and loopback transport. Search and Publication were absent. Where there is no evidence,
  no service composition, inputs or output were observed for that scenario.
- **Focused evidence for point 3**. The unchanged [localized resources suite](../../../apps/shell-super-app/tests/integration/commerce-storefront-localized-resources.test.ts#L214-L232)
  passed one test on `99656a3056`. It checks allowed and denied address, language and reader changes in Core
  audit and exercises replay and key conflict. An isolated diagnostic invoked the new [QD1 host check](../../../apps/shell-super-app/tests/support/storefront-acceptance/runners/qd1.ts)
  at `042e7d13fc` for `dep-paths`. It passed one test. The publication reader received `403` with one
  `action.rejected denied` event. The manager then changed the same host with `200` and one `action.executed succeeded`
  event. Correlation used Tenant, Principal, Action and invocation via a fresh idempotency key. A race loser's
  `409` is a separate outcome. Both checks exercised actual Shell and Registry calls, Core audit, PostgreSQL and
  SpiceDB with fixture identities, SQL preparation, a fixture composition and the Shell authentication double.
  The diagnostic used a temporary test entry point, removed after the check. Neither ran the served Storefront,
  Search, Publication or Chromium. No raw diagnostic logs are retained as E1 evidence.

### Section 6 results

| §6  | Credit  | Archive rows                    | Observation or limit                                                                                            | Owner                                | Conditions for a rerun                                                                                                                                                                                                      |
| --- | ------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | PARTIAL | E1-01                           | Only dep-paths restarted with its address and aliases. No fresh deployment observed.                            | D25, Operations                      | #2371 and #2376 restart and redeploy each app without local data, migrations or recovery files. Compare served addresses and history.                                                                                       |
| 2   | PARTIAL | E1-01 E1-12 QD3                 | Registry writes reached running processes. Deployment profiles still supplied routing facts.                    | Registry, D25                        | #2371 add an alternative and enable a language via authorized Actions without changing the app or configuration. Check both in first HTML.                                                                                  |
| 3   | PARTIAL | QD1                             | Two focused checks cover granted and denied changes. No full post-refusal traversal.                            | Registry, Security, D25              | #2371 repeat per caller with replay, verify unchanged state after denial, audit correlation and unaffected host and page responses.                                                                                         |
| 4   | PARTIAL | E1-01 E1-04 E1-10               | Translation absent and alternates checked locally. No issued sitemap.                                           | D25, Content, D27                    | #2371 and #2374 enable a language without text. Check no public URL, redirect, hreflang, fallback or sitemap entry.                                                                                                         |
| 5   | PARTIAL | E1-12 E1-12.alias E1-22 QD3     | One-hop aliases, collisions and concurrent moves observed. Same-target return undecided.                        | Registry, PO, D25                    | #2370 record alias policy. #2371 repeat A to B to C and alternative after restart, with no cycle or reassignment.                                                                                                           |
| 6   | PARTIAL | E1-12 E1-13 E1-13.guest E1-14   | 307, 308, masked 404, explicit 410 and injected 503. No approved customer 403.                                  | PO, Identity, D25                    | Decide E1-13 within scope. #2371 and #2372 recheck first HTML, Location, hidden targets, invalid selection and unavailable owners.                                                                                          |
| 7   | BLOCKED | E1-11 DS-1695                   | A Registry read cannot establish agreement with a deployed hit and sitemap.                                     | Search, D25, D27                     | #2367, #2371, #2372 and #2374 compare the same target, language and scope before and after a move in Search, served canonical and issued sitemap.                                                                           |
| 8   | BLOCKED | E1-25 E1-21                     | Only the Registry inventory and a lost Content signal on D25 were exercised. No D27 publication proof.          | D27, Registry                        | #2374 reconcile unknown ids after lost signals, restart on conflicting pages, invalidate immediately and repair all issued parts. Verify eligibility and completeness separately.                                           |
| 9   | PARTIAL | QD1 QD2 QD3 E1-03 E1-03.revoked | Two apps in A and one in B, races and separate clients. No restart of all three after refusal.                  | Registry, D25                        | #2371 repeat concurrent claims with one winner, no holder disclosure, then recheck hosts, aliases and masked targets for both tenants after refusal and restart.                                                            |
| 10  | NOT_RUN | all                             | Current E1 held for memory pressure. Previous setup used substitutes for all 47 successful rows.                | D25, Integrator                      | Run Chromium on a quiet worker, inspect every row and retain sanitized evidence. Resolve #2371, #2372, #2373 and the other gaps in the row matrix before acceptance.                                                        |
| 11  | PARTIAL | E1-01 E1-04.paths E1-10         | One language cycle with unchanged original URL. No active versus withdrawn feed comparison.                     | Registry, D25, D27                   | #2371, #2374 and #2375 add a second language without moving the default. Require 404 for disabled pages and aliases, remove their alternates and sitemap entries, reject stale cache hits and check both feed states below. |
| 12  | BLOCKED | QD5 DS-1646                     | No issued XML or evidence of offer agreement. A selected Variant alone omits Market, packaging and terms.       | D27, D25, Pricing, Tax, Availability | #2374 and #2375 issue, change and withdraw on HTTP. Follow exact links directly and through redirects without a session. Suppress every unconfirmed offer.                                                                  |
| 13  | BLOCKED | none                            | Neither restore was attempted. No independent publication block or later intent replay observed.                | D27, Operations, Controller          | #2376 restore each older backup separately, verify the external block, late completion and URL reservations, then a fresh authorized revision.                                                                              |
| 14  | BLOCKED | QD1 E1-01                       | One restart and scope refusal only. No clean installation without anchorstorage or local recovery dependencies. | Operations, Registry, D25, D27       | #2371 and #2376 install clean and restart with existing permissions, no local URL DB, D25 recovery files, storefront consumer registration or anchorstorage. Deny foreign scope.                                            |

### Joint proofs still missing

The [D27 integration record](../1710/d25-integration.md) on base `3501eef8d2` describes the Registry adapter and
its limits. Its proofs remain separate. For #1718 the following checks have no joint run on this revision.
All require identified builds, scoped owner evidence, actual HTTP, sanitized bytes or verifiable digests and
revision and time ordering. No partner import or production rollout is inferred.

| #1718                 | Result  | Owner and condition to resume                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [H1](../1710/1745.md) | BLOCKED | D27 and D25, #2375. Open links from issued Google Merchant Center, Heureka and Zboží.cz XML, directly and through redirects with no saved Market or session. Compare initial HTML and final page for one unit, five units and a pack of five, including exact Variant, language, seller, Market, price, currency, Tax and availability. Separate B2C and supported public B2B. Await owner agreement on offer identity.    |
| [H2](../1710/1746.md) | BLOCKED | D27, Registry and Content, #2374 and #2375. Change one host, language or permission across two apps and tenants. Check direct parts, old cursors, expiry, caches and conditional GET. No stale 304 or Content scope fallback. Disabling a language stops the feed. On re-enable only a still-active target may publish a fresh valid revision automatically. Manual withdrawal survives until a new authorized activation. |
| [H3](../1710/1747.md) | BLOCKED | D27, #2374 and #2375. Verify the four outputs, schemas and limits. Compare eligible languages, host and path boundary, index and parts at one revision. Recover cold and after lost changes. Separate complete reservations, eligible URLs, confirmed zero, hidden targets and interrupted traversal. Verify immediate withdrawal and repair.                                                                              |
| [H4](../1710/1748.md) | BLOCKED | Operations, D27 and Controller, #2376. Record scope, interface versions, permissions, concurrent activation, new and existing Tenant adoption and revocation, worker access and the H1–H3 gaps. Attach both restore records and the release decision.                                                                                                                                                                      |

For **#2374** move between prepared hosts and path prefixes without redeploying or changing configuration.
Check old, new and unaffected sites on GET and HEAD for `robots.txt`, the key fingerprint in
`.well-known/ontos-sitemap-relay.json`, the index and every part. Never expose the key. After eligibility loss,
a stale validator cannot restore bytes or a 304. Confirmed zero issues no empty XML. Failure cannot certify zero.
Changing languages inside a scope changes the revision without creating another target.

For **#2376** keep the source facts unchanged. Restore once from before manual withdrawal and separately from
before item exclusion. Before each restore block serving and publication work outside the restored database across
all processes. Require 503 on otherwise available documents and continued refusal elsewhere, including after a late
old attempt. Replay withdrawals and exclusions from trusted external evidence first. Check configuration, grants,
completeness, Registry reservations and aliases. Keep the block if intent is uncertain. Record who authorized
release, then verify only a fresh authorized revision after restart. Privacy and the data owner must identify the
Controller and approved rule versions. Operations must identify the external record and release approver.

### Decisions and rollout

- PO and Identity own the admissible customer 403 or an explicit scope decision for E1-13. Keep hidden pages
  masked. No new sign-in flow or #869 expansion.
- PO and Registry own #2370. Returning a target to its own reserved alias in the same store and language remains
  refused pending a recorded decision. An alias cannot be assigned to a different target.
- Content and Security own #2365 and #2357. Current registration UUID and v1 compatibility approval is pending.
  Verify the #2292 upgrade, exact item, list and changes after re-registration without stale grants or Tenant fallback.
- Technical evidence grants no deployment approval. #1578 stays parked. D45–47, partner adoption, Cart and
  Checkout remain separate. No decision to combine separate service proofs into a full end-to-end result is assumed.

## Reproduction

From a clean checkout in `app/` use the pinned toolchain and a disposable integration environment configured as
in the workspace gates, with `psql`, migrated PostgreSQL and SpiceDB available. Install Chromium and its system
dependencies on the worker before E1. Run the integration commands individually on an idle worker. The second
integration command below is the held run. It builds and serves the reference application itself.

```sh
mise exec -- pnpm install --frozen-lockfile
mise exec -- pnpm --filter @app/shell-super-app exec playwright install chromium
mise exec -- pnpm --filter @app/shell-super-app test:unit storefront-acceptance --pool.maxWorkers 1
mise exec -- pnpm --filter @app/shell-super-app test:integration commerce-storefront-localized-resources --pool.maxWorkers 1
CI=true ULTRAMODERN_SOURCE_REVISION="$(git rev-parse HEAD)" \
  ONTOS_STOREFRONT_ACCEPTANCE_DIR=.cache/storefront-acceptance \
  ONTOS_STOREFRONT_ACCEPTANCE_BROWSER=on \
  mise exec -- pnpm --filter @app/shell-super-app test:integration storefront-e0-acceptance --pool.maxWorkers 1
```

The harness empties its own output directory on each run. Inspect `report.json`, `report.md`, `exchanges/`,
`deployments/` and the Playwright results and nested traces there. Verify the recorded revision, composition,
substitutions, row outcomes and artifact digests. Scan the entire candidate archive for secrets and personal data
before retaining it, then record its SHA-256. A failure before report creation carries no row verdict.

The separate Registry and served-server checks from the earlier verification can also be repeated. Use an
isolated test database for Registry and a separate clean checkout for the build, which emits temporary
contract modules. The current reference build already runs `test:served`.

```sh
mise exec -- pnpm --filter @app/storefront-registry db:migrate
mise exec -- pnpm --filter @app/storefront-registry db:verify
mise exec -- pnpm --filter @app/storefront-registry test:integration
ULTRAMODERN_SOURCE_REVISION="$(git rev-parse HEAD)" mise exec -- pnpm --filter @app/storefront-reference build
```

## Historical verification of 16 December 2026

The code under test is `e0a42e1b3c505abfc15ea98bcc09d899917f1eef`. The comparison point for the remediation is PR #2264 at
`6407d558dd`. This record supersedes the [earlier uncommitted run](2244.md) for the items below.
It does not approve production rollout.

## Evidence and limits

On 16 December 2026 the harness recorded **47 PASS, 0 FAIL, 3 NOT_RUN and 7 BLOCKED_UPSTREAM**
in a single run. All eight Chromium tests passed without retries or skips. All 47 passing rows
used substituted owner SQL for setup. The exercised HTTP paths and browser traces are real.
The [run archive](runs/e1-e0a42e1b3c.tar.gz) contains 532 exchanges, eight traces, the browser
results, three deployment logs and the Markdown and JSON reports. The reports identify each
substitution and the build and composition digests. The SHA-256 of the archive is
`b6ed7a82dbe96acad517cc4fdef6271cffc0de5d366bcebf5c441d03391d0db2`.

```sh
cd docs/evidence/1562/runs
shasum -a 256 e1-e0a42e1b3c.tar.gz
tar -xOf e1-e0a42e1b3c.tar.gz e1-e0a42e1b3c/report.md
```

The blocked rows cover Category listing and fixtures, Media, positive B2B browsing, Guest
purchase proof and Availability. The three unrun rows require a listing page, signed-in
customer refusal and deployed Search. No pass is inferred for any of these.

Earlier complete runs on the same revision had 45, 44 and 46 passes respectively.
DS-1647 and H-02 missed page deadlines in the first. In the second, E1-15 received
an indeterminate price and E1-18 and E1-19 returned 503. E1-09 returned 503 in the third.
Several incomplete runs also encountered machine sleep or service deadlines during setup.
The final run started with an empty in-memory SpiceDB and unchanged timeouts. Its outcome
does not establish latency under concurrent workspace load.

The Shell harness started three reference deployments against local Shell, D24 and the owner
services. It used a disposable PostgreSQL instance, a local TLS SpiceDB instance, generated
gateway credentials and the harness authentication double. Test data and injected faults are
identified in the report. Raw HTTP and Chromium use the public authority with separate
loopback transport ports. This setup does not exercise production DNS, TLS termination or a
production identity provider.

The page budget fixture counts 27 D24 calls for the fullest reference Product, 28 with a Market
choice and a budget of 32 including four retries. The request's host binding is separate. With 200
enabled languages and one address, the fixture made three address requests including one
alternate lookup. A separate D24 test counted 47 owner attempts at the limit. With 46 available
it retained the primary and returned `LIMIT_REACHED` without suggesting complete coverage.
These are different counters. The two-second missing-page floor remains configurable. No local
timing sample establishes a safe lower limit for production.

The transfer Action applies only to a released host and an active destination in the same Tenant.
Any past address, language preference or site scope prevents transfer. Returning to a reserved
alias is refused pending a product decision on #1571. The #2230 registration UUID amendment
still needs Content and security owner review before rollout. The D27 relay wire contract is
preserved pending a coordinated handoff.

## Acceptance matrix

| #2244 §6 | Verdict          | What was tested and what remains                                                                                                                                  |
| -------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1        | PASS             | E1-01 restarts a process and rechecks the published address and reserved aliases without reseeding. The reference app has no local address database or migration. |
| 2        | PASS             | E1-01 exercises language changes on the serving deployment. E1-12 and QD3 exercise address changes through Registry.                                              |
| 3        | PASS             | The Shell host integration suite checks authorized and refused operations, audit evidence, replay and unchanged state.                                            |
| 4        | BLOCKED_UPSTREAM | E1-01 and the sparse language fixture cover missing translations and alternate links. A published D27 sitemap is unavailable.                                     |
| 5        | PASS             | E1-12, E1-12.alias and Registry PostgreSQL cover chains, collision prevention and reserved paths. The refusal policy above is provisional.                        |
| 6        | BLOCKED_UPSTREAM | Served tests cover 307, 308, masked 404, explicit 410 and outage 503. The signed-in customer path needed for a disclosable 403 depends on #869.                   |
| 7        | BLOCKED_UPSTREAM | Registry link reads are exercised with Search credentials. DS-1695 needs a deployed Search hit and a D27 sitemap for the same target and language.                |
| 8        | BLOCKED_UPSTREAM | The inventory runner checks a revision change, restart and reconciliation. The D27 publisher must demonstrate actual output invalidation and recovery.            |
| 9        | PASS             | QD1 races same-Tenant and cross-Tenant claims. Registry PostgreSQL checks the winning reservation.                                                                |
| 10       | BLOCKED_UPSTREAM | See the row report and the unresolved cases above.                                                                                                                |
| 11       | BLOCKED_UPSTREAM | E1-01 checks the original address and language disablement and re-enablement. Active and manually withdrawn feeds require D27.                                    |
| 12       | BLOCKED_UPSTREAM | #1710 must issue, change and withdraw real feeds and sitemaps and prove sessionless exact-offer redirects and exclusions.                                         |
| 13       | BLOCKED_UPSTREAM | No D27 restore was performed. Both pre-withdrawal and pre-exclusion backups require the external publication block and authorization procedure.                   |
| 14       | BLOCKED_UPSTREAM | Fresh Registry schema and scope tests cover the D25 changes. Anchor removal requires row 13.                                                                      |

## Workspace checks

The pinned Node 26.13.1 and pnpm 12.21.0 toolchain passed `pnpm check --concurrency 2`,
including both API checks, the quality gate, typechecking, formatting and semantic lint.
A separate clean checkout passed the frozen offline install, `pnpm build`,
`pnpm active-composition:publish prove-build` with snapshot output, and verification of
the emitted module contracts. With that snapshot and one workspace package at a time,
`pnpm test:unit` passed 20,536 tests across 2,029 files. The integration environment's
localhost issuer must be unset during UI unit tests so their fixture origins apply.
The initial concurrent runs hit a timeout and temporary build products interfered with
the source checks. The final checks used separate directories and the same revision.

Registry schema verification covered ten tables. All 27 Registry integration tests,
the Shell host-binding integration test and all six served-server tests passed. The
Registry tests ran after the final Registry migration commit `8a799ac98a`. The later
D24 and rendering changes were covered by the combined build, suites and E1 run.
