# Contracts for the rows that need a deployment or a Core change (RD-10, SEC-03, SEC-01)

These three rows cannot be proven by D24 code: a measured number needs a deployed Composition, and attributing a
refused owner authentication needs Core. D24 states what the owner of each must deliver and how it is judged;
the rows are accepted on these contracts, not as passes. Related: [acceptance](acceptance.md),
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
   owner records (SEC-01's attribution).
   Accepted when items 1 to 3 are recorded for a deployment of a commit that contains this branch.

## SEC-01: attribute a refused owner authentication (owner: Core)

Gap: an owner that refuses a call at principal authentication leaves no owner record, and the edge names one owner
capability per route (the last declared), so such a refusal cannot be attributed to its owner.
Core must provide, without changing any answer to a client:

1. A record, under the caller's correlation and trace ids, of a read or action refused at principal authentication,
   naming the owner module, the entrypoint and the refusal class (never the credential or its reason text).
2. A way for the edge to learn which declared capability a call went to, so a route that calls several owners
   names the one that refused instead of the last declared.
   Accepted when a composed test refuses a call at an owner's principal authentication and finds the record by
   correlation id with the right owner. A deployment's build revision in the record is SEC-03's item 1.
