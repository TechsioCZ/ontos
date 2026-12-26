# D24 deployment and Core evidence

**26 December 2026 · production readiness BLOCKED.** The [CI suite map](run-output/2026-12-26-suite-map.md)
identifies the tested source `99656a3056089eeb4ac2149cd2a8b54662481864`. No target deployment, approval
or load results are attached. The 3 December waiver for RD-10 and SEC-03/04 is
[not confirmed](acceptance.md#release-decisions) for this release. Use the records below with the
[tenant prerequisites](handoff.md#deployment-prerequisites). NOT_RUN identifies a missing target observation.
BLOCKED identifies the owner decision or evidence needed before acceptance.

## Limits and load

**RD-10 · BLOCKED at Operations and PO.** [The route keys and limits](../../../packages/commerce-storefront-api-contracts/src/deployment.ts)
and the [OpenAPI operation IDs](../../../packages/commerce-storefront-api-contracts/openapi/storefront-v1.json)
agree on **59 distinct keys**. Supply an `ONTOS_STOREFRONT_ROUTE_LIMITS` entry for each one. The
[edge decoder](../../../verticals/commerce-storefront-api/api/ingress/channel-routes.ts#L105-L130)
rejects a missing or unusable entry for that route with 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`.
A missing or malformed document, including a non-scalar entry member, affects every route.

For a full request use `x-ontos-owner-attempt-budget` on the operation. Examples at this revision follow.

| Route                                                                        | Owner attempts to cover | Reason                                                                                                                                                         |
| ---------------------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `products.list`                                                              | 50                      | Two initial calls and four pages of up to 50 candidates each, with up to 12 calls per page. The requested page size is 1–50. The scan stops at 200 candidates. |
| `products.detail`, `contents.read`, `contents.product-read`, `contents.list` | 51 each with alternates | Six plus five per language for the requested language and up to eight alternates. Base checks need 12 on detail and 11 on these Content reads.                 |
| `markets.list`                                                               | 12                      | Includes ten display currency decisions.                                                                                                                       |
| `products.price`, `products.b2b-price`, `retail-product-price.read`          | 9, 8, 7 respectively    | Separate owner paths. Count Catalog, Pricing, authority and Tax where declared.                                                                                |
| `contents.variant-read`, `products.availability`                             | 8, 5 respectively       | Count scoped visibility and the declared owner calls.                                                                                                          |
| `search.list`, `search.full`                                                 | 9, 5 respectively       | A minimum of 3 can admit a simple question. Priced or stocked questions check their own larger budgets.                                                        |

These are code bounds. The [CI diagnostics](run-output/2026-12-26-suite-map.md#o09) and
[configuration cases](run-output/2026-12-26-suite-map.md#o10) exercise refusals under fixture settings.
The operator must fill in these target results on one deployed revision.

| Field                        | Reference for the operator                                                                                                                                                                                                   | Target status and evidence required                                                                                                                                                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment and load profile | First deployment, same topology as SEC-03 below                                                                                                                                                                              | NOT_RUN · Operations records region, time, duration, warm-up, sample sizes, client and instance counts, throughput, mix, typical and worst pages, hidden candidates, payload sizes and concurrent changes.                                          |
| Route limits                 | Positive integer `deadlineMillis` and `maxOwnerAttempts`, integer `maxBodyBytes` from 0 to 65,536                                                                                                                            | NOT_RUN · Operations records the chosen values per key, maximum valid body and page, replies at and beyond each boundary, deadlines, retries and observed 413, 429 with `Retry-After`, 503 and 504. Check that a retry creates no duplicate effect. |
| Client rate and concurrency  | `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT` defaults to 300 per 5 seconds and `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT` to 32. `ONTOS_STOREFRONT_CLIENT_LIMITS` can override them per client.                               | NOT_RUN · Operations measures visitors sharing one client, per-instance saturation and fleet totals. Record overrides and verify client isolation.                                                                                                  |
| Ingress and Shell            | Limit unauthenticated traffic at ingress. `ONTOS_STOREFRONT_TOKEN_LIMITS` covers `maxBodyBytes`, `windowSeconds`, `requestsPerSource`, `failedAttemptsPerSource`, `requestsTotal` and `forwardedForHops` (1–8 trusted hops). | NOT_RUN · Platform records proxy chain, actual ingress limit, token rate, failures, burst behaviour and per-instance counters.                                                                                                                      |
| Latency and downstream load  | Per operation and outcome, token endpoint and each called owner                                                                                                                                                              | **p50 and p99 NOT_RUN** · Operations records milliseconds, requests per second, errors, timeouts, attempts versus budget, fan-out into other owners, connection pools, lock waits and saturation. Include failures in the report.                   |
| Acceptance                   | Client, route, token and ingress limits, thresholds and headroom on the selected topology                                                                                                                                    | BLOCKED · Operations proposes values from the results. PO records thresholds, approval, date and release. No target SLA has been supplied.                                                                                                          |

## Deployed Composition

**SEC-03 and SEC-04 H6 · BLOCKED at Platform and the release operator.** Record the following together.
An impact plan is preparatory. The running Composition and matched observations establish what was served.

| Field                           | Known at this revision                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Target status and owner                                                                                                                                                                                                                                                                          |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Release and configuration       | CI ran on the [same Git tree](run-output/2026-12-26-suite-map.md#which-run-tested-the-code) as the queue. No environment ID or rollout time is inferred.                                                                                                                                                                                                                                                                                                                                             | BLOCKED · Operations supplies environment, timestamp, release SHA, topology, deployment impact plan (`pnpm deployment-impact:plan`), publication record (`pnpm active-composition:publish`), active Composition ID and revision.                                                                 |
| Builds and runtime dependencies | Shell, edge, Registry, Market Catalog, Catalog, Assortment, Customer Context, Pricing, Promotion where installed, Tax, Availability, Inventory, Search, Content, Core media, Party Registry, Payment Term Catalog, Privacy and Order. Invitation delivery adds Outbox, Communications, Messaging Adapter and provider.                                                                                                                                                                               | BLOCKED · Platform identifies build, module and configuration revisions for every participating process and worker, migrations, data stores, enabled modules, endpoint compatibility and identity binding revisions. Apply the [service and tenant checks](handoff.md#deployment-prerequisites). |
| Contracts                       | REST v1, OpenAPI 3.1.0, Git blob `ab7cadb655ac11a38adc9e49ded8205234d15eb0`, [error catalogue v1](../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts#L10), gateway v2 access and v3 delegated assertions, [invitation request v1](handoff.md#invitation-delivery).                                                                                                                                                                                                           | NOT_RUN · Platform compares the served document, generated clients, owner contracts and event schemas with their actual producer and consumer revisions. Check mixed-version rollout and rollback.                                                                                               |
| Identities                      | Separate module credentials, storefront client and seller, customer session and binding, named relay grants, per-tenant worker and integration Principals.                                                                                                                                                                                                                                                                                                                                           | BLOCKED · Shell and Security verify allowed and refused scopes, revocation and owner relay review. #2379 must resolve the invitation integration Principal before activation.                                                                                                                    |
| Correlation                     | [CI owner records](run-output/2026-12-26-suite-map.md#o11) and [refusals](run-output/2026-12-26-suite-map.md#o07) check **40 of 59** operations in these two suites. That includes 36 foreign-subject refusals, `me.read`, `context.read`, `products.list` and `products.detail`. The [assertion](../../../apps/shell-super-app/tests/support/commerce-storefront-evidence.ts#L276-L295) matches one edge record and every listed owner by correlation ID. The 34 of 35 count belongs to 2 December. | **0 of 59 target operations recorded here · NOT_RUN.** Operations captures one request per published operation on this release. Core and every called owner must match the edge record as described below.                                                                                       |
| Approval                        | No target handover recorded                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | BLOCKED · Release operator and Platform sign the observed revisions and coverage. PO and original owners must separately accept [H8 and H9](acceptance.md#required-outputs-1427-h1h9) and resolve missing positive and negative cases.                                                           |

For each operation retain the method, route key, time, safe scope, Composition and build reference, response
status, outcome or notice, correlation and trace join, ordered owner calls and each owner's result. Check the
failed owner and capability for refusals and the invocation, audit, governed read and effect count for changes
and recovery. Use the **returned** correlation ID, particularly for Search questions that start a fresh trace.
For a route that deliberately emits no Data Access Event, supply its request and owner diagnostics instead.
Keep raw identifiers and traces in access-controlled storage. Link only sanitised records from #1427.

## Cache and diagnostics

**SEC-02 and SEC-04 H7 · BLOCKED at Platform, Security and Privacy.** RD-09 describes CI only.
Check these boundaries with a warm cache, across tenants and applications, for the selected release.

- **Edge and CDN.** Responses carry `Cache-Control: no-store`. Verify browser, BFF, CDN and proxy behaviour,
  separation of Guest, Retail and B2B data and immediate denial after a permission change. Verification keys
  live per process. A successful Composition snapshot lasts at most 30 seconds within its validity. A Product
  cursor is client-held, sealed to the request context and expires in 30 minutes. Test rotation and expiry.
- **Guest Search exception.** [ADR-0034](../../../../docs/adr/0034-commerce-storefront-api-edge.md#amendment-11-december-2026-the-storefront-search-read)
  and the [edge implementation](../../../verticals/commerce-storefront-api/api/ingress/search-read-shares.ts)
  permit successful admission and read assertion reuse for up to five seconds on `search.list`, `search.full`
  and `search.suggestions` only. The assertion is scoped to tenant, client, seller, storefront and release.
  Allow for credential, binding and origin changes within that window. Search checks application suspension
  on the next request. Its separate Guest admission can last up to 60 seconds within validity while Registry,
  Market and Customer Context generations agree. Test generation changes, failures and isolation from signed-in
  traffic, preview and changes. Target cache tests are NOT_RUN.
- **Redaction and access.** [Fixture scans](run-output/2026-12-26-suite-map.md#o09) and a
  [server span negative control](run-output/2026-12-26-suite-map.md#u08) leave deployed export NOT_RUN.
  Platform must remove identifiers from `url.path` and `url.full` before export. Scan logs, errors, responses,
  spans and metric labels with artificial canaries for credentials, cookies, Guest references, invitation
  proof, search terms and personal fields. Prove permitted lookup and denial with a known correlation ID.
  Count outcomes and limit refusals by route and Composition without customer labels.
- **Retention and approval.** Privacy and Operations must assign purpose, permitted readers, retention,
  legal hold, disposition and deletion evidence per [record class](../../architecture/COMMERCE_STOREFRONT_API_CONSUMER.md#diagnostic-records).
  Include platform and service logs, exported traces and metrics, invocations, audit and data access events,
  Assortment evidence, operator enrollment audit and invitation records. Seven-day reply replay defines no
  retention period. Approval is BLOCKED. [#509](https://github.com/TechsioCZ/ontos/issues/509) is closed.
  Privacy must identify an open decision record and link the authorised approval, date and applicable release.

## Historical measurements and Core work

The 2 December figures, suggestions, route counts and 3 December waiver below apply only to the earlier
revision. No target values or permissions are inherited.

<details>
<summary>Local method, relative cost, plan and earlier Core results</summary>

## RD-10: measured limits and load (owner: the operator of the first deployment)

### Measured on a laptop, 2 December 2026 (relative cost only)

**These are measurements of the relative cost of the routes on one developer laptop (macOS, Docker for
PostgreSQL 18.6 and SpiceDB, other agent sessions running at a load average of 5 to 7). They are not production
capacity, not a load test of a deployment and not an SLA. D24 sets no business limit, TTL or SLA from them.** RD-10
is **PASS, accepted without a deployment** (Product Owner decision of 3 December 2026): no deployment of this branch exists, and these numbers are laptop relative cost, not capacity and not an SLA. What the numbers give
the operator is a method that reruns on their own stack, the shape of the cost per route, and the findings below.

**Method.** Commit `c00876f552` plus the harness. The composed world of the Storefront suites runs the real edge, the
production Shell token endpoint, Storefront Registry, Customer Context, Market Catalog, Catalog and Assortment as
separate processes over one private case database (PostgreSQL 18.6 on `127.0.0.1:5461`, SpiceDB on 50461; neither
touches the shared stacks or `ontos_postgres_data`). Every call the edge makes to an owner is relayed by the Shell,
and the harness times each relayed call there. The harness ([`2026-12-02-limits-measure.harness.ts.txt`](run-output/2026-12-02-limits-measure.harness.ts.txt),
copy it to `apps/shell-super-app/tests/integration/commerce-storefront-limits-measure.test.ts` to run it; it is not
committed as a test because the CI plan covers every integration file exactly once) is a closed loop: `c` workers
send `max(40, 6c)` requests each after the previous answer, at `c` = 1, 2, 4, 8, 16, 32, 64 (fewer for the token and
scan-heavy cells), with a fresh token per cell, and it samples `pg_stat_activity` every 25 ms for lock waiters and
connections. Commands, from `app/apps/shell-super-app`, with the stack environment sourced:

```sh
# raw cost, limits raised so that nothing is refused (in-flight 1000, rate 1000000 per second, deadline 120 s)
LIMITS_OUT=cells.jsonl LIMITS_GROUPS=list,detail,context,address,token,staff,heavy \
  caffeinate -i pnpm exec rstest run tests/integration/commerce-storefront-limits-measure.test.ts -t 'raw owner cost'
# the shipped limits (in-flight 32, 300 requests per 5 s per client, default PostgreSQL max_connections 100)
LIMITS_OUT=shipped.jsonl caffeinate -i pnpm exec rstest run tests/integration/commerce-storefront-limits-measure.test.ts -t 'shipped limits'
```

Raw cells, one JSON line each, are in [`2026-12-02-limits-cells.jsonl`](run-output/2026-12-02-limits-cells.jsonl).
Data: a typical shop (40 Catalog-ready Products, 30 hidden by Assortment DENY rules, 10 visible) and a scan-heavy shop
(120 Products, 110 hidden before the first visible one). Not measured: `retail-product-price.read` (needs the Pricing
relay), the customer routes other than one address add, and a run longer than 100 s per cell.

**Limits of the harness, so the numbers are not over-read.** The Shell that relays every owner call runs inside the
test process, so a ceiling of about 65 relayed calls per second is partly the harness; the laptop was shared with
other sessions; the per-owner latencies below include the queueing in that Shell. Treat each throughput figure as
"this stack saturates here", not as what an owner can do. The first column of every table is the uncontended cost.

**Latency and throughput per route** (p50 / p99 of the client-side latency in ms; requests per second at saturation;
relayed calls per request, of which the Shell's own delegations are about half).

| Route (cell)                       | `c`=1 p50 / p99 | `c`=4 p50 / p99 | `c`=16 p50 / p99 | `c`=64 p50 / p99                | Ceiling req/s | Relayed calls per request |
| ---------------------------------- | --------------- | --------------- | ---------------- | ------------------------------- | ------------- | ------------------------- |
| `products.list`, typical shop      | 840 / 938       | 1384 / 1652     | 4721 / 5349      | 19068 / 22212                   | 3.3           | 20                        |
| `products.list`, scan-heavy shop   | 3337 / 7537     | 6483 / 6749     | 20453 / 23145    | not run (`c`=32: 39002 / 45564) | 0.8           | 70                        |
| `products.detail`                  | 706 / 809       | 1152 / 1339     | 4071 / 4326      | 16136 / 17013                   | 3.9           | 18                        |
| `context.read` (the cheap read)    | 358 / 450       | 577 / 658       | 1958 / 2134      | 8718 / 9766                     | 7.9           | 8                         |
| Address add with `Idempotency-Key` | 294 / 511       | 435 / 611       | 1445 / 2229      | 5817 / 7078                     | 10.5          | 4                         |
| Token endpoint (varied source)     | 39 / 59         | 80 / 100        | 292 / 416        | 1215 / 1752                     | 52            | 1                         |

Every request of these cells answered 200 (PostgreSQL `max_connections` raised to 500 for the list, address and
scan-heavy cells, see below). The throughput reaches its ceiling at `c` = 4 to 8 and stays flat; beyond it only the
latency grows, in proportion to `c`. The uncontended cost times the ceiling is the same for every route (2.8 to 3.1
concurrent requests), so the knee of this stack is about three requests in flight whatever the route.

**Owner latency** (uncontended, `c`=1, p50 / p99 ms per relayed call): Assortment 432 / 471 (typical list), 401 / 502
(detail), 597 / 1691 (scan-heavy list, 4 calls per request); Customer Context 200 / 276 (the context read) and 101 / 227
(the address add); Catalog 44 / 125; Market Catalog 60 / 79; Storefront Registry 41 / 61; the Shell's delegation 39 / 64.
Assortment is the dearest owner call of the anonymous Product routes: about half of a list request's time. At `c`=8 its
p50 is 1174 ms. A scan-heavy list makes 4 Assortment, 14 Catalog, 9 Registry and 8 Market Catalog calls, 35 owner calls
against the declared 49 attempts of `products.list`; a typical list makes 10 owner calls. No request was refused for
its attempt budget.

**Locks, and the effect of the list on a staff-side write.** A transaction that updates one Variant row is the
stand-in for a staff Variant write (Catalog's anonymous reads take shared locks on a Product's Variants with `NOWAIT`,
`catalog-rows.ts`, and give way). It was repeated every 40 ms against the typical list at `c` = 8 and 32, on a Variant
of a visible Product and, as the control, of a hidden Product, holding the row for 0, 150 and 1000 ms:

| `c` | Variant of | Hold    | Lists refused 503 `PRODUCT_DATA_UNAVAILABLE` | Staff write p50 / p99 ms |
| --- | ---------- | ------- | -------------------------------------------- | ------------------------ |
| 8   | visible    | 0 ms    | 14 of 60 (23 %)                              | 21 / 120                 |
| 8   | visible    | 150 ms  | 51 of 60 (85 %)                              | 19 / 102                 |
| 8   | visible    | 1000 ms | 49 of 60 (82 %)                              | 23 / 390                 |
| 8   | hidden     | any     | 0 of 60                                      | 15 to 19 / 49 to 75      |
| 32  | visible    | 0 ms    | 34 of 128 (27 %)                             | 40 / 385                 |
| 32  | visible    | 150 ms  | 63 of 128 (49 %)                             | 43 / 591                 |
| 32  | visible    | 1000 ms | 79 of 128 (62 %)                             | 54 / 1823                |
| 32  | hidden     | any     | 0 of 128                                     | 36 to 49 / 175 to 260    |

The same write alone commits in p50 4.2 ms, p99 9.6 ms. So a staff write on a Variant that a list is reading
(a) refuses the lists that meet its row, with the declared 503 and never an empty page, in proportion to how long the
write holds the row, and (b) waits for the lists' share locks: its p99 grew from 10 ms to 0.1 to 1.8 s at 8 to 32
lists in flight (the part above the hidden-Variant control is the lock wait; the rest is the shared CPU). Lock waiters
seen in `pg_stat_activity`: at most 9 with 32 to 64 lists in flight and 9 to 10 with address adds at `c` ≥ 16. The
PostgreSQL log of the private stack holds no deadlock.

**PostgreSQL connections, the finding that matters most for sizing.** With the default `max_connections` of 100 the
typical list at 32 in flight used 105 connections and failed: at the shipped in-flight limit of 32 and default
PostgreSQL, 14 of 96 lists answered 503 `ASSORTMENT_VERIFICATION_UNAVAILABLE`, others `PRODUCT_DATA_UNAVAILABLE` or
`AUTHORIZATION_UNAVAILABLE`; the owners' connection pools do not shrink afterwards, so the next cell of the same run
(the cheap `context.read`, 8 in flight) then answered 503 `AUTHORIZATION_UNAVAILABLE` for 324 of 800 requests; the
following cell was healthy again. Measured connections: 23 idle at `c`=1, then 29, 43, 60, 82, 105 at `c` = 2, 4, 8, 16, 32 (about 2.6 per
request in flight plus 20). The same load with `max_connections` 500 answered every request 200. A deployment must size
`max_connections` for all owner pools: connections ≈ 20 + 2.6 × (in-flight limit × clients × edge instances).

**The shipped limits (default PostgreSQL).** In-flight 32: at `c`=33 to 64 the extra requests are refused at once
(429 `REQUEST_LIMIT_EXCEEDED`, p50 19 to 31 ms, 67 of 99, 112 of 144 and 160 of 192) and calls no owner, as designed.
The request rate (300 per 5 s per client, 60 per second) never bound: the cheapest route peaked at 10.5 per second
(`context.read` 7.9) and the token endpoint, which has its own limits, at 52. The token source limit works: one
source at 16 workers got 992 answers 200 and 108 answers 429 against the cell's limit of 1000 per 600 s.

**From the measurement to suggested values.** Each value is derived from the table above and labelled with what a
deployment must remeasure. They are starting points for the operator's own run, not accepted thresholds (the product
owner's approval of the thresholds is still the acceptance condition above).

| Setting                                                  | Placeholder shipped                                           | Laptop measurement                                                                                                                  | Derivation                                                                                                       | Suggested starting value (laptop-class stack)                                               |
| -------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| In-flight per client per instance                        | 32 (`channel-concurrency.ts`)                                 | knee at about 3 in flight on every route; list p99 11.2 s and 105 PostgreSQL connections at 32                                      | 2 to 3 times the knee: more only adds latency (latency = in-flight ÷ ceiling) and connections                    | 8 (about 21 connections beyond the idle 20)                                                 |
| Request rate per client per instance                     | 300 per 5 s (60 per second)                                   | highest ceiling of any client route 10.5 per second                                                                                 | 1.5 times that ceiling, so the rate limit refuses sustained abuse the in-flight limit lets through               | 80 per 5 s (16 per second)                                                                  |
| `deadlineMillis` of `products.list`                      | 10 s (local; 60 s in the composed world)                      | typical p99 at 8 in flight 2.8 s; scan-heavy p99 12.8 s, first page alone 3.3 s (p99 7.5 s at `c`=1)                                | at least twice the p99 at the chosen in-flight; the scan stops starting pages at 3/4 of it                       | keep 10 s; a scan-heavy shop returns shorter pages                                          |
| `deadlineMillis` of `products.detail`                    | 10 s                                                          | p99 2.2 s at 8 in flight                                                                                                            | twice the p99                                                                                                    | 6 s                                                                                         |
| `deadlineMillis` of `context.read` and an address change | 10 s                                                          | p99 1.1 s (both) at 8 in flight                                                                                                     | twice the p99                                                                                                    | 3 s                                                                                         |
| `maxOwnerAttempts` of `products.list`                    | at least 49                                                   | 10 owner calls typical, 35 with 110 hidden candidates                                                                               | the declared minimum already covers a scan of 110 hidden candidates                                              | keep the declared minimum                                                                   |
| `maxBodyBytes` of an address change                      | 16 KiB                                                        | worst valid body: six text fields of 300 characters written as `\u0001` escapes, 6 bytes each = about 11 KB; plain ASCII 1.8 KB     | the contract's maximum; the body is not a measured cost (owner time is 300 ms or more)                           | keep 16 KiB (the largest change body of the contracts)                                      |
| `ONTOS_STOREFRONT_TOKEN_LIMITS`                          | `maxBodyBytes` 4096, 120 per source and 600 in total per 60 s | one token request is 39 ms uncontended; ceiling 52 per second (3100 per 60 s); a request body is under 100 bytes; tokens live 300 s | total at most half the ceiling per 60 s; per source 120 is 2 per second against one refresh per 300 s per client | body 512 (the composed world already runs with it); keep 120 and 600                        |
| PostgreSQL `max_connections`                             | not a D24 setting                                             | 20 + 2.6 per request in flight                                                                                                      | in-flight limit × clients × edge instances × 2.6 + 20                                                            | 41 for one client at in-flight 8; the default 100 serves about 30 requests in flight in all |

**The shipped defaults are not changed.** None is unsafe in the sense of corrupting data or hanging: every overload
answered a declared problem (429, 503) and failed closed, and a default PostgreSQL holds about 30 requests in flight
across all clients. The finding for the product owner (AD-13) is that the in-flight placeholder of 32 is far above the
knee and, with a default PostgreSQL, above what the owners' pools can serve; and that a staff Variant write refuses the
anonymous list requests that meet it for as long as it holds the row. Both are consequences of design decisions already
in `handoff.md` (shared locks with `NOWAIT`, per-client limits), not defects found here.

## SEC-03: a deployed Composition (owner: deployment)

### Locally derivable evidence, 2 December 2026 (not a deployment)

What a developer can derive from this branch without any environment. None of it is item 1, 2 or 3 of a
deployment, and the row is accepted without a deployment (Product Owner decision of 3 December 2026).

- `pnpm deployment-impact:plan --base main --head HEAD --outbox-worker-mode host` ran locally (exit 0, plan schema
  version 1, no `GITHUB_OUTPUT`) on `4078c2f5a4`, the first commit of lane d24r-08b on `e89efd688a`, against `main`
  (`e204e62807`). It lists 776 changed paths and the units to deploy: the migrator, SpiceDB and the Shell; 22 Cloudflare
  deployments, among them `commerce-storefront-api` and each owner the storefront calls (`storefront-registry`,
  `commerce-customer-context`, `commerce-market-catalog`, `catalog`, `assortment`, `availability`, `inventory`,
  `pricing`, `payment-term-catalog`); 22 providers including the `outbox-worker-host`; 25 phases in dependency order
  (2 infrastructure, 21 provider, 1 worker, 1 Shell). The `dedicated` mode lists 22 deployments, 26 providers and 29
  phases. The plan depends on the Git history of the checkout and on the mode; it is not a release plan.
- `pnpm active-composition:publish` was read, not run. It needs an environment, a project and service id, a version
  name, the Zerops YAML, the reviewed release intent and selection files, and Cloudflare and stage credentials;
  running it publishes a Composition to a real environment, which is the operator's.
- Route records (item 3), composed on the real edge and owners of this branch: one request of each of 34 of the 35
  published routes carries its own correlation id and resolves from it alone in the edge's one record, which names
  the route, and in the record of every owner that edge record lists as called. 30 routes (every signed route that
  names a subject) are asked by a customer who holds nothing on the subject, so the owner refuses it and records the
  refusal; `me.read` is served, and so are `products.list`, `products.detail` and `context.read` (suites
  `commerce-storefront-refusals` and `commerce-storefront-owner-record`). Not part of it: `retail-product-price.read`,
  whose edge record is proven by the price suite and whose owners' records under the id are not.

## SEC-01: attribute a refused owner authentication (owner: Core)

Delivered 2 December 2026 (lane d24r-08b). Gap that was: an owner that refuses a call at principal authentication
left no owner record, and the edge named one owner capability per route (the last declared), so such a refusal
could not be attributed to its owner. Core provides, without changing any answer to a client:

1. A record, under the caller's correlation and trace ids, of a read or action refused at principal authentication,
   naming the owner module, the entrypoint and the refusal class (never the credential or its reason text).
2. A way for the edge to learn which declared capability a call went to, so a route that calls several owners
   names the one that refused instead of the last declared.
   Accepted when a composed test refuses a call at an owner's principal authentication and finds the record by
   correlation id with the right owner. A deployment's build revision in the record is SEC-03's item 1.

Delivered:

1. Core's governed Read and Action transports (`governed-read.ts`, `http-instrumentation-seam.ts`) write one record
   when the owner's principal authentication refuses the call: `A governed Read was refused at principal
   authentication` or `A governed Action was refused at principal authentication`, under the correlation id and, when
   one was sent, the trace id, with the owning module, the Read or Action key and the refusal class
   (`unauthenticated` for a 401, `unavailable` for a 503, `refused` otherwise, read from the owner's declared public
   problem). It holds no credential, reason, cause or payload. Core unit tests, 27/27 in the two touched files, two of them new (Read and Action, both classes,
   no credential or payload in the record, the declared problem and no runtime call unchanged).
2. Delivered by lane d24r-08: the edge's record names `failedOwner`, `ownersCalled` and `ownerCapability`.
3. Composed (`commerce-storefront-owner-refusal`, 2/2 with the SEC-02 defect case): Catalog and Assortment are started
   trusting another gateway issuer than the Shell's, so the real verifier of each real owner refuses the edge's call. A
   Product list and a Product detail answer the unchanged declared 503; Catalog and Assortment each record the refusal
   under the correlation and trace ids with their own module and Read; the edge's record names the refusing owner and
   its capability (Catalog for the list, Assortment for the detail, not the last declared); no credential is in any log.

Remaining, honestly: an Action refused at principal authentication has no composed test. Its record is written by the
same helper and proven by Core's unit test, but a customer route cannot be refused that way here, because the Shell
resolves the customer's identity through Customer Context first, and a Customer Context that does not trust the Shell
refuses the Shell's own call before the edge reaches any Action. No Core design decision was needed (no new table; a
structured log record like the existing Read and Action records). The record carries no operational view and no
metric (AD-13, platform owner).

</details>
