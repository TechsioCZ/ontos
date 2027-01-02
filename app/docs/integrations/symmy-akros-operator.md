# Symmy for Akros (OntOS operator)

Symmy's developers read the API at `/api/symmy/v1/docs` (Scalar) and `/api/symmy/v1/openapi.json` on the deployment
they send to. That page is generated from the routes' own schemas; its guide and examples live in
[`apps/shell-super-app/api/symmy/docs.ts`](../../apps/shell-super-app/api/symmy/docs.ts). This page is only for the
OntOS side.

Unless stated otherwise, ABRA via Symmy is the source of truth for AKROS data, including customer VAT status.

## Customer upload readiness

`POST /api/symmy/v1/customers/batch` requires the Symmy integration principal for the AKROS company to hold the
non-internal `privacy.core.source-processing-intake` workload binding registered for that company. The customer
authority bootstrap grants it when the demo fixtures are enabled and retires any bootstrap-owned integration binding to
`privacy.core.source-processing-check`. That check workload belongs to Privacy's platform-internal receiver: an
integration bound to it is classified as an internal workload and its tenant-issued API key is refused with
`workload_key_not_platform_issued`. Deployments that do not run the demo bootstrap register the intake workload through
`core.identity.register-integration-workloads` in the AKROS company context with the integration principal and
`workloadKeys: ["privacy.core.source-processing-intake"]`.

The customers route must also enroll every owner operation the plan of each customer kind needs; a kind the route
cannot plan is refused whole with `403 SymmyRouteDeniedProblem`, `reason: route_operation_not_enrolled`, and the
service log names the missing operations (`missingOperations`). Every customer needs `party.registry.create-party` and
`party.registry.counterparty-customer-onboard`; a person also needs
`commerce.customer-context.ensure-retail-customer-profile`, while an organization (also one sent with only
`businessName`) additionally needs `party.registry.update-party` and
`commerce.customer-context.create-counterparty-purchasing-profile`. A company sent with `priceGroupCode` also needs
`commerce.customer-context.assign-counterparty-price-group` and the read
`pricing.price-group-catalog.api.price-group-source-associations`.
The customer authority bootstrap enrolls them and, on every boot, appends to its own earlier customers route the
operations it lacks (one `replace` enrollment record by `ontos:stage:symmy-demo-customer-authority:v1`). A customers
route an operator enrolled is left alone: enable it again from the company's Integrace card, which enrolls the whole
inventory.

A person, and a contact or saved address of any customer, is personal data: the admission first admits its Privacy
subject (`privacy.core.admit-source-processing-subjects`), which requires an active Privacy source-processing
authorization of the customers route (`symmy-akros` / `akros-erp` / route `5158ef08-…`) granting `integration.symmy`
`CUSTOMER_SOURCE_INTAKE` and listing both identities the intake runs as: the integration principal (`api_key`) and the
native Privacy receiver, the one holder of `privacy.core.source-processing-check` (`system`). Privacy checks every
contact and address as that receiver; an authorization without it answers `AUTHORITY_NOT_CURRENT` for each, which Symmy
reads as `503`, `reason: privacy_authority_not_current`. The owner decided on 2026-12-17 that this processing
is authorized on every environment, so the customer authority bootstrap records it
([`symmy-demo-privacy-authority.mts`](../../scripts/demo/symmy-demo-privacy-authority.mts)): the AKROS company as
controller, the ERP customer synchronisation purpose, legal basis CONTRACT, evidence
`ontos-owner-decision:2026-12-17:symmy-akros-customer-import`. It keeps an ACTIVE authorization that already admits the
intake for both identities, ends (with reason `akros-symmy-privacy-authority:superseded:…`) one that grants the
integration the intake but omits the receiver and records the complete one, and refuses an operator's authorization that
does not grant the intake at all; a boot that cannot record it fails the release (`app-boot-stages.sh verify`).

A customer group's membership batch (`POST /customer-groups/{code}/customers/batch`) reads each member's current
customer profile, person or organization, under the same customers-route authorization: Commerce's
`customer-profile-source.read` (and Party's `EVIDENCE_READ` under it), signed as the native Privacy receiver for the
integration. The bootstrap therefore grants those reads on the customers route and records a second authorization for
the membership source (`erp-membership-v1:akros-erp`: the intake and Commerce's `customer-group-membership.write` and
`.recover`). Both list the integration (`api_key`), the native Privacy receiver and the Commerce source writer
(`system`); an authorization without the receiver refuses every member `403 GatewayForbiddenProblem`.

The same boot stage ends with a self-check through the runtime's own rules: every documented customer kind is enrolled
on the customers route, every owner call of the job worker selects exactly one executor the way the gateway does (a
system principal, or the company's canonical service principal where the receiver enrolls it for admission), and the
authorization admits the subject and grants the use to both identities. It fails the stage with
`customer-import-readiness: …` naming each gate that would refuse a customer. It evaluates at the boot's own time and
also fails naming every dated record the import depends on (the source-sync policy, the authorization's purpose
version, legal basis, controller and applicability policies, the integration's access assignments) that is not in force
or ends within 30 days (`authority_ending_soon: <record> ends at <date>`). The source-sync policy answers only the
per-use checks, and only while it is active and in force; otherwise the route's authorization decides. Under the same
owner decision it has no end: `akros-symmy-source-sync-v3` (`validUntil: null`) replaced v2, which lapsed on
2026-12-23T00:00Z. It answers a price class (`PRICE_GROUP_ASSIGN`, sent as `priceGroupCode`) only for a company's
purchasing profile on the customers route, never for a person; the self-check fails the boot when that permission or
the executor of the assignment is missing. An organization sent without contacts or addresses needs no Privacy subject.

Every boot runs all Symmy bootstraps even when one fails, then fails the stage naming each failed one. Its last step
settles each Symmy job whose execution delivery went dead with steps unfinished
([`symmy-demo-dead-job-settlement.mts`](../../scripts/demo/symmy-demo-dead-job-settlement.mts)): the delivery is
released and the job settled as `settle-released-symmy-job.mts --apply` does, so Symmy reads it `completed_partial` or
`completed_none` (unfinished steps `denied`, those behind them `unsupported`) and sends the customer again. A job whose
owner calls need reconciliation is left and named in the boot log. A running delivery's last attempt settles every
step it could not finish, sent or not, as `unavailable`. A step sent in a call of several is the exception while
its owner may have written it: Core holds the call, cannot be asked, or the stored request could not be repeated
exactly. It stays open, the job reads `indeterminate`, its delivery goes dead, and the settlement above ends it by the
reply the owner's call saved. The settlement takes a reply only from exactly the call the step recorded, also for a
worker that died holding the step once its claim ran out. For Products, readiness and stock sent in a call of several
it reads what the owner says it did (a new Product or an earlier one, `changed` of the readiness step, which stock
parts were established) and settles a step the owner refused as that refusal. An answer that does not say this, such as
an assigned code without `changed` or a creation that does not name its original, is left for a person.

## Product, price and stock readiness

A new ERP item needs no per-item OntOS Action. Products, base prices, price-list prices and stock rows of new items are
accepted under the standing source policies that the stage release bootstrap
[`symmy-demo-source-policies.mts`](../../scripts/demo/symmy-demo-source-policies.mts) installs: it reads the company's
backend, unit, warehouse and commercial dimensions from existing owner records, replaces the product and stock source
enrollment and reactivates the stock route that the legacy-scope migration retired. Symmy sends the product with
`POST /products/batch` and then its stock and list prices; the rules it follows are in the public guide.

The stage stock source is qualified by namespace `akros-erp`, external scope `akros`, customer configuration `akros`
and issuer `{"backendId": "akros-erp", "backendKind": "external_business_system"}`.

## Same item, changed ERP identity

Do not rename the item in ABRA to clear a conflict. An email saying `conflict` alone does not identify the failed
operation. Match the job's effect to `CatalogAssignVariantSku` / `sku_action_conflict` in the OntOS worker log. A
different operation, a stale revision and an idempotency conflict need different investigations.

1. In Catalog, read the current loose holder and revision with `sku-lookup`. Compare the previous and incoming
   **Variant** source records and the two Catalog Variant IDs. Verify the same physical item with independent ERP
   evidence. Equal SKUs or descriptions alone are not evidence. Stop for another item, another source, a package,
   multiple variants or two existing shop rows.
2. With staff permission `commerce.catalog.sku.correct`, submit `correct-sku` in the tenant, not with the connector
   key. Supply the exact `code`, `expectedRevision`, `previousTarget` and `target` (both `VARIANT`), `reason`,
   `evidenceRefs` and `sourceContinuation: { previousRecordId, recordId }` using the exact qualified Variant record
   strings (including the `variant:variantId:` prefix when present). Only if the new Variant already has a verified
   **different** Current code that must stay, include `keepTargetSku: { code, expectedRevision }` inside
   `sourceContinuation`. The earlier code is then retained as Historical, not released. A normal SKU correction
   without `sourceContinuation` never transfers a shop item.
3. After approval, send a new occurrence of the incoming record, not the failed job's idempotency key. Verify the
   qualified source page has one Current item, the original shop ID and slug carry the new Variant's price and stock,
   and a repeat does not change stock. Prior receipts and orders still identify their original records. An incomplete
   price or a missing or stale tracked balance must be resolved at its owner before the shop changes identity.

## Pacing of a bulk customer import

Off by default: without `ONTOS_SYMMY_CUSTOMER_OPEN_EFFECTS_LIMIT`, or with `0`, nothing is counted and nothing is
refused. Do not enable it until Symmy is confirmed to come back to every refused customer for as long as the open work
takes (hours), with current data as below; otherwise customers are lost or get old values.

A positive number on the `app` service, followed by a restart, enables it. A new `POST /customers/batch` with more than
3 customers is then refused with `503`, `retryable: true` and `retry-after: 60` while the tenant has more customer
effects open than that number, until they fall to three quarters of it. Nothing is saved. Smaller batches, repeats of
an admitted batch and every other route pass; the effects of small batches still count. Each process counts for itself
and forgets its decision at a restart, so the limit is a soft one.

Blocked effects count while their job still has a live delivery. Effects of a job whose delivery is `dead` or
`released` do not count, blocked ones included, because no worker runs them; a redrive makes them count again.

Customer data is ordered by when OntOS receives it, so an old batch sent hours later overwrites newer values:

- Within a few minutes, the caller repeats the same body with the same idempotency key; a part may already be saved.
- After a longer interruption, it skips no customer, loads their current data again and sends it as a new batch with a
  new key, not the stored old body.
- A refusal with `retry-after` is made before admission, so the batch can be replaced at once. After a generic `503` or
  an unknown outcome, the caller first checks the job, or repeats with the same key, before it creates a replacement.

The log names `symmy-customer-pacing` with `openEffects` at each count (at most every 30 seconds while bulk batches
arrive) and `bulk_customers_wait` for each refusal. A count that fails or takes over 2 seconds is logged as
`count_unavailable`: the request that counted gets a plain `503`, and bulk batches are admitted for the next 30 seconds.

## Local import benchmarks

Three opt-in integration benchmarks measure the real Shell ingress, governed dispatch, durable admission, worker and
native owner path on an isolated schema-only database clone with its own loopback ports. They never contact DEV or
any other deployment, and ordinary CI rows do not collect them. Run one from `app/` with
`pnpm exec rstest --project benchmarks scripts/integration/<benchmark>.test.mts`:

- `scripts/integration/symmy-price-import-benchmark.test.mts` — one list, one variant, distinct unit quantities.
  Set `ONTOS_PRICE_BENCH_PRICES` (default 1,000) to 5,000 or 23,000 for larger runs. It retries the identical
  request on 503, reports admission and runner peak RSS, waits for all Pricing writes, and times one product
  submitted halfway through the writes. Run each size separately; owner processing can take many minutes.
- `scripts/integration/symmy-customer-import-benchmark.test.mts` — customers through the real
  `bootstrapSymmyDemoCustomerAuthority('apply')`. Knobs: `ONTOS_BENCH_CUSTOMERS`, `ONTOS_BENCH_BATCH_SIZE`,
  `ONTOS_BENCH_CONCURRENCY`.
- `scripts/integration/symmy-product-import-benchmark.test.mts` — products through the managed `productsBatch`
  route and the real Catalog owner. Knobs: `ONTOS_PRODUCT_BENCH_PRODUCTS`, `ONTOS_PRODUCT_BENCH_BATCH_SIZE`,
  `ONTOS_PRODUCT_BENCH_CONCURRENCY`, `ONTOS_PRODUCT_BENCH_VARIANT_SKU` (one `AssignVariantSku` effect and one plan
  item per product; halves the batch size to stay within the 16-item plan limit).

Measured locally on 2026-12-22 (fixture setup excluded from `wallSec`; 0 failed effects and 0 dead deliveries in every
run):

| Run                                                                                | Wall    | Rate             | Admission | Notes                                                                                        |
| ---------------------------------------------------------------------------------- | ------- | ---------------- | --------- | -------------------------------------------------------------------------------------------- |
| 2,048 customers, batch 16, submit concurrency 2                                    | 365.5 s | 5.60 customers/s | 300.1 s   | 6,144 accepted effects; names only, no contacts/addresses. Extrapolated 50,000 ≈ 2 h 29 min. |
| 20,000 products, batch 16, submit concurrency 4                                    | 312.1 s | 64.08 products/s | 48.0 s    | 20,000 accepted effects; identifier, name and one variant identifier, no variant SKU.        |
| 1,024 products with `ONTOS_PRODUCT_BENCH_VARIANT_SKU=true`, batch 8, concurrency 4 | 37.1 s  | 27.63 products/s | 4.9 s     | 2,048 accepted effects; extrapolated 20,000 ≈ 12 min.                                        |

The customer run above was measured when the job worker sent every step of every customer in an owner Action of its own:
three per customer (create the Party, onboard the counterparty, create the retail or purchasing profile). It now sends
the steps of one operation that are ready together in one bulk owner Action, one to 16 in a call
([`symmy-bulk-owner-operations.ts`](../../verticals/symmy-integration/shared/domain/symmy-bulk-owner-operations.ts)). A
request is cut into jobs of 16 plan items first: 16 persons are one job and three owner calls instead of 48, 16
companies are two jobs of eight and six calls instead of 48. A contact point or an address is a plan item and an owner
Action of its own, and so is a changed company name; admission still asks Privacy about every item. The benchmark has
not been repeated since.

Every owner Action runs in a transaction holding Core's tenant-wide write lock (`ModuleStateGate.recheckWrite` locks
`core.tenants FOR NO KEY UPDATE`), so worker concurrency above 4 thrashes the lock queue and slows the import (a local
512-customer run took 95.4 s at concurrency 8 versus 88.8 s at concurrency 4). Fewer owner calls make an import faster;
more worker concurrency does not.

The product worker groups ready creations, SKU assignments, localized facts, readiness steps, stock provisioning and
price definitions by operation, up to 16 per call. Prices also group by currency. Initial prices wait until their effective
time. A lone new Catalog or Inventory command with a single form uses that form. Existing requests keep their original
shape on retry. Install the owners and the worker that can recover pinned calls everywhere before deploying the sender.
The product benchmarks above predate this change and do not measure throughput with four persisted prices.

Every effect of a bulk call holds that call's key and its list of effects in `symmy_integration.job_effects.owner_call`.
Core records the call once, under that key, so look an invocation up by `owner_call->>'idempotencyKey'`; an effect
without a call was sent alone, under its effect id. A lost reply is recovered by sending the same call again, which Core
answers from its saved reply.
