# Contracts for the rows that need a deployment or a Core change (RD-10, SEC-03, SEC-01)

Two of these rows cannot be proven by D24 code: a measured number needs a deployed Composition, and a deployed
Composition needs a deployment. Attributing a refused owner authentication needed Core, and Core has delivered it
(SEC-01 below). D24 states what the owner of each remaining row must deliver and how it is judged; those rows are
accepted on these contracts, not as passes. Related: [acceptance](acceptance.md),
[acceptance package](acceptance-package.md), [handoff](handoff.md).

## RD-10: measured limits and load (owner: the operator of the first deployment)

D24 delivers the mechanisms (per-route body, deadline and attempt budgets; per-client request rate and in-flight
limits; 413, 429 with `Retry-After`, 504) with local placeholders. The deployment owner delivers numbers.

| Setting                                                                                                                              | Where              | Measured from                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ONTOS_STOREFRONT_ROUTE_LIMITS` (`deadlineMillis`, `maxBodyBytes`, `maxOwnerAttempts` per route key, all 37 declared at this commit) | edge               | p99 owner latency per route at the target request rate; `products.list` ≥ 49 attempts and `retail-product-price.read` ≥ 7 with a relay deadline (runbook values: 30 s locally) |
| `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT`, `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT`                                              | edge, per instance | expected client count and instance count; the limits are not fleet-wide                                                                                                        |
| `ONTOS_STOREFRONT_TOKEN_LIMITS`                                                                                                      | Shell              | token endpoint request profile                                                                                                                                                 |
| Ingress limit of requests without a valid token; trusted proxy hop count                                                             | ingress            | deployment topology                                                                                                                                                            |

Accepted when the owner records, for the first deployment: the load profile used, the p50/p99 per route, the
fan-out per route against its attempt budget, and the chosen values with the product owner's approval of the
thresholds (D24 sets none). The edge's served refusals (413, 429, 504) are already proven composed.

## SEC-03: a deployed Composition (owner: deployment)

D24 delivers the release contracts (build and module revision recorded per module, Composition snapshot) and a
composed proof that edge and owners built from this branch agree. The deployment owner delivers:

1. `pnpm deployment-impact:plan` for the release, then `pnpm active-composition:publish`, with the recorded build
   and configuration revisions of `commerce-storefront-api`, Shell and every owner it calls.
2. The deployment prerequisites of the [handoff](handoff.md#deployment-prerequisites), including the new secrets
   `ONTOS_STOREFRONT_CURSOR_KEY` and `ONTOS_PURCHASING_CONTEXT_KEY` and the Pricing relay opt-in per Tenant.
3. One recorded request per published route against that deployment whose correlation id resolves in the edge and
   owner records (SEC-01's attribution). Composed on this branch's own processes since 2 December 2026 for 34 of the
   35 published routes (below); the deployment repeats it on its own logs.
   Accepted when items 1 to 3 are recorded for a deployment of a commit that contains this branch.

### Locally derivable evidence, 2 December 2026 (not a deployment)

What a developer can derive from this branch without any environment. None of it is item 1, 2 or 3 of a
deployment, and the row stays BLOCKED on the operator.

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
