import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { Clock, Duration, Effect, Option, Redacted, Schedule, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import { assert, expect } from 'effect-rstest';

import { SymmyC14ProductFixtureUnavailable } from './symmy-c14-product-runtime.mts';
import type { prepareInternalSyncAuthority } from './symmy-c14-sync-authority.mts';
import { internalSyncSource } from './symmy-c14-sync-plans.mts';
import type { makeInternalSyncListBody } from './symmy-c14-sync-pricing-facts.mts';

type Authority = Effect.Success<ReturnType<typeof prepareInternalSyncAuthority>>;
interface Run {
  readonly authority: Authority;
  readonly batches: number;
  readonly listRouteId: string;
  readonly priceEffectiveFrom: string;
  readonly sourceRouteId: string;
}
const groups = ['BENCH_A', 'BENCH_B', 'BENCH_C'];
const batchSize = 150;
export const pricedListBody = (body: ReturnType<typeof makeInternalSyncListBody>) => ({
  priceLists: body.priceLists.flatMap((list) =>
    groups.map((code) => ({ ...list, businessCode: code, code, name: code })),
  ),
});
const receipt = Schema.Struct({
  jobId: SymmyJobStatusResponseSchema.members[0].fields.jobId,
  status: Schema.Literal('queued'),
});
// One 150-row admission. Poll only the delivery, never the large plan or all the job's effects in a loop.
const awaitDelivery = Effect.fn('PricedProducts.delivery')(function* delivery(
  { admin, tenantId }: Authority,
  jobId: string,
) {
  const [result] = yield* admin`select d.status, d.attempts_count as attempts, coalesce(j.request_parts, 1) as parts
    from symmy_integration.import_jobs j
    join core.outbox_messages m on m.tenant_id=j.tenant_id and m.payload_json->>'jobId'=j.job_id::text
      and m.topic='integration.symmy.job-admitted.v1'
    join core.outbox_deliveries d on d.outbox_message_id=m.outbox_message_id
      and d.worker_key='integration.symmy.execute-symmy-job'
    where j.tenant_id=${tenantId} and j.job_id=${jobId} and j.route_key='productsBatch'`.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ attempts: Schema.Int, parts: Schema.Int, status: Schema.String })),
      ),
    ),
    Effect.repeat({
      schedule: Schedule.spaced(Duration.millis(100)),
      times: 12_000,
      until: (rows) => rows.some(({ parts, status }) => parts !== 1 || status === 'done' || status === 'dead'),
    }),
  );
  assert.isDefined(result);
  expect(result.parts).toBe(1);
  return result;
});

/** A successful delivery is insufficient: every planned effect of the source row must have an accepted answer,
 * and the Catalog product and variant must own all four source-asserted CZK prices with the requested amounts. */
const evidence = Effect.fn('PricedProducts.evidence')(function* evidence(input: Run, jobId: string) {
  const { admin, legalEntityId, systemPrincipalId, tenantId } = input.authority;
  return yield* admin`with products as (
    select split_part(item->>'itemKey','-',2) as position,
      max(e.effect#>>'{ref,occurrence,record,sourceRecordId}') filter (where e.effect_key='product-create') as source,
      bool_and(coalesce(e.state='settled' and e.outcome->>'status' in ('accepted_change','accepted_no_change','duplicate'),false)
        and not jsonb_path_exists(item, '$.unsupportedBranches[*]')) and count(*) filter (where e.effect_key='price-define')=4 as accepted,
      bool_or(e.outcome->>'status'='accepted_change') is true as changed,
      bool_or(e.state='indeterminate' or (e.state='attempting' and e.lease_until<=clock_timestamp())) is true as indeterminate
    from symmy_integration.import_jobs j
    cross join lateral jsonb_array_elements(j.execution_plan->'items') item
    cross join lateral jsonb_array_elements(item->'effects') pin
    left join symmy_integration.job_effects e on e.tenant_id=j.tenant_id and e.job_id=j.job_id
      and e.item_id=(item->>'itemId')::uuid and e.effect_id=(pin#>>'{ref,effectId}')::uuid
    where j.tenant_id=${tenantId} and j.job_id=${jobId}
    group by 1
  ), persisted as (
    select c.record_id, c.product_id
    from catalog.catalog_source_correlations c
    join pricing.prices p on p.tenant_id=c.tenant_id and p.catalog_selection#>>'{productRef,resourceId}'=c.product_id::text
      and p.catalog_selection#>>'{variantRef,resourceId}'=c.variant_id::text
    join pricing.price_revisions r on r.tenant_id=p.tenant_id and r.price_id=p.price_id
    join pricing.price_source_assertions s on s.tenant_id=r.tenant_id and s.price_revision_id=r.price_revision_id
    left join price_group_catalog.price_group_source_correlations g on g.tenant_id=p.tenant_id
      and g.price_group_id=(p.price_group_selector#>>'{priceGroupRef,resourceId}')::uuid and g.route_id=${input.listRouteId}
      and g.issuer=${internalSyncSource.issuerId} and g.namespace=${internalSyncSource.namespace}
    where c.tenant_id=${tenantId} and c.entity_kind='PRODUCT' and c.issuer_id=${internalSyncSource.issuerId}
      and c.record_namespace=${internalSyncSource.namespace} and c.route_scope=${input.sourceRouteId}
      and c.record_id in (select source from products) and p.legal_entity_id=${legalEntityId}
      and p.created_by_principal_id=${systemPrincipalId} and p.currency_code='CZK' and r.currency_code='CZK'
    group by c.record_id,c.product_id
    having count(*)=4 and count(distinct p.price_id)=4
      and bool_or(p.price_group_selector->>'kind'='NO_GROUP' and r.amount=25)
      and bool_or(g.record_key='BENCH_A' and r.amount=20)
      and bool_or(g.record_key='BENCH_B' and r.amount=19)
      and bool_or(g.record_key='BENCH_C' and r.amount=18)
  ) select products.*, persisted.product_id from products left join persisted on products.source=persisted.record_id`.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            accepted: Schema.Boolean,
            changed: Schema.Boolean,
            indeterminate: Schema.Boolean,
            product_id: Schema.OptionFromNullOr(Schema.String),
            source: Schema.OptionFromNullOr(Schema.String),
          }),
        ),
      ),
    ),
  );
});

// Same worker throughout. A second pass uses fresh request keys but exactly the same sources and prices.
// This world's SKU is an identifier, not an additional AssignSku command. It has no storefront consumer.
export const runPricedProducts = Effect.fn('PricedProducts.run')(function* run(input: Run) {
  const client = yield* HttpClient.HttpClient;
  const { ingressKey, shell } = input.authority;
  const effectiveFrom = input.priceEffectiveFrom;
  const created = new Map<string, string>();
  for (const pass of ['initial', 'repeat']) {
    const completed = new Set<string>();
    const start = yield* Clock.currentTimeMillis;
    for (let batch = 0; batch < input.batches; batch += 1) {
      const products = Array.from({ length: batchSize }, (_, i) => {
        const identifier = { type: 'sku', value: `BENCH_${batch}_${i}` };
        const prices = [
          { amount: '25', currencyCode: 'CZK', effectiveFrom },
          ...groups.map((priceGroupCode, index) => ({
            amount: String(20 - index),
            currencyCode: 'CZK',
            effectiveFrom,
            priceGroupCode,
          })),
        ];
        return { identifier, lifecycle: 'ACTIVE', name: identifier.value, variants: [{ identifier, prices }] };
      });
      const expected = new Set(products.map(({ identifier }) => `product:sku:${identifier.value}`));
      const started = yield* Clock.currentTimeMillis;
      const statuses: number[] = [];
      const response = yield* client
        .post(`${shell.baseUrl}/api/symmy/v1/products/batch`, {
          body: yield* HttpBody.json({ products }),
          headers: { 'idempotency-key': `BENCH_${pass}_${batch}`, 'x-api-key': Redacted.value(ingressKey.secret) },
        })
        .pipe(
          Effect.tap(({ status }) =>
            Effect.sync(() => {
              statuses.push(status);
            }),
          ),
          Effect.repeat({
            schedule: Schedule.spaced(Duration.millis(250)),
            times: 2,
            while: ({ status }) => status === 503,
          }),
        );
      const admissionMs = (yield* Clock.currentTimeMillis) - started;
      yield* Effect.logInfo('native-priced-products', {
        admissionMs,
        admissionRetries: statuses.length - 1,
        batch,
        pass,
        statuses,
      });
      if (response.status !== 202) {
        return yield* new SymmyC14ProductFixtureUnavailable({
          message: `Priced batch ${batch} returned ${response.status}`,
        });
      }
      const { jobId } = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receipt)));
      const delivery = yield* awaitDelivery(input.authority, jobId);
      const observed = yield* Clock.currentTimeMillis;
      const rows = yield* evidence(input, jobId);
      let changed = 0;
      let accepted = 0;
      for (const row of rows) {
        const source = Option.getOrUndefined(row.source);
        const id = Option.getOrUndefined(row.product_id);
        if (
          !row.accepted ||
          source === undefined ||
          id === undefined ||
          (pass === 'repeat' && created.get(source) !== id) ||
          !expected.delete(source) ||
          completed.has(id)
        ) {
          continue;
        }
        if (pass === 'initial') {
          created.set(source, id);
        }
        completed.add(id);
        accepted += 1;
        if (row.changed) {
          changed += 1;
        }
      }
      const elapsedMs = observed - start;
      yield* Effect.logInfo('native-priced-products', {
        accepted,
        assignSku: false,
        batch,
        batchWallMs: observed - started,
        changed,
        completedDistinct: completed.size,
        completedPerMinute: (completed.size * 60_000) / elapsedMs,
        delivery: delivery.status,
        deliveryRetries: Math.max(0, delivery.attempts - 1),
        elapsedMs,
        indeterminate: rows.filter((row) => row.indeterminate).length,
        notCompleted: batchSize - accepted,
        pass,
        storefront: 'not_observed',
        unchanged: accepted - changed,
      });
      expect(delivery.status).toBe('done');
      expect(rows).toHaveLength(batchSize);
      expect(accepted).toBe(batchSize);
      if (pass === 'initial') {
        expect(changed).toBe(batchSize);
      }
    }
  }
  return yield* Effect.void;
});
