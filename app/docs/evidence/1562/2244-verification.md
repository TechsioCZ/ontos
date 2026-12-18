# D25 Registry verification for #2244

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

## Reproduction

From `app/`, use the pinned toolchain and a disposable integration environment configured as
in the workspace gates. Keep source clean and set `ULTRAMODERN_SOURCE_e0a42e1b3c505abfc15ea98bcc09d899917f1eef` to the checked
out commit. Use separate clean directories for the build and source checks because builds emit
temporary contract modules.

```sh
pnpm install --frozen-lockfile
pnpm --filter @app/storefront-registry db:migrate
pnpm --filter @app/storefront-registry db:verify
pnpm --filter @app/storefront-registry test:integration
pnpm --filter @app/shell-super-app test:integration commerce-storefront-host-bindings
CI=true ONTOS_STOREFRONT_ACCEPTANCE_BROWSER=on pnpm --filter @app/shell-super-app test:integration storefront-e0-acceptance
pnpm --filter @app/storefront-reference build
pnpm --filter @app/storefront-reference test:served
```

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
