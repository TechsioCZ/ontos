// A future sender and the recovery-only release use separate processes, the real gateway and one isolated database.
import { fileURLToPath } from 'node:url';

import { CreateProductsBulkResultSchema } from '@app/catalog/actions/create-products-bulk';
import { withFixtureStaffWriters } from '@app/core-runtime/testing/staff-writers';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { Effect, Redacted, Schedule, Schema, Struct } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';

import { nativeHttpScenario } from './support/native-http-platform.mts';
import { makeInternalC14PricingRouteFixture } from './support/symmy-c14-pricing-routes-runtime.mts';
import {
  buildProductWorker,
  expireCrashedWorkerLeases,
  startProductWorker,
  SymmyC14ProductFixtureUnavailable,
} from './support/symmy-c14-product-runtime.mts';

const senderHost = fileURLToPath(new URL('support/symmy-c14-bulk-catalog-worker-host.mts', import.meta.url));
const create = 'commerce.catalog.create-product';
const createBulk = 'commerce.catalog.create-products-bulk';
const { jobId: JobIdSchema } = SymmyJobStatusResponseSchema.members[0].fields;
const AdmittedSchema = Schema.Struct({ jobId: JobIdSchema, status: Schema.Literal('queued') });
const lost = { invocationId: null, outcome: null, receipt: null, state: 'attempting' };
const failed = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });

interface PinnedCreation {
  readonly auth: string;
  readonly effectId: string;
  readonly executor: string;
  readonly hash: string;
  readonly ids: readonly string[];
  readonly invocationId: string | null;
  readonly key: string;
  readonly outcome: Schema.Json;
  readonly receipt: Schema.Json;
  readonly record: string;
  readonly state: string;
  readonly variantId: string;
  readonly version: number;
}

const withoutVersion = (row: PinnedCreation) => Struct.omit(row, ['version']);

const catalogMix = Effect.gen(function* catalogMix() {
  const fixture = yield* makeInternalC14PricingRouteFixture({ includeProducts: true });
  const { admin, integration, systemId, tenantId } = fixture;
  type Worker = typeof fixture.worker;
  const stop = ({ child }: Worker) => child.kill().pipe(Effect.andThen(Effect.result(child.exitCode)));
  yield* stop(fixture.worker);
  const sender = yield* buildProductWorker(fixture.symmyContract, senderHost);
  const client = yield* HttpClient.HttpClient;
  const headers = { 'x-api-key': Redacted.value(fixture.key.secret) };
  const base = `${fixture.shell.baseUrl}/api/symmy/v1`;
  const effects = (jobId: string) => admin<PinnedCreation>`
    select effect_id::text as "effectId",effect#>>'{intent,payload,sourceCorrelation,recordId}' as record,
      effect#>>'{intent,payload,variantId}' as "variantId",owner_call->>'idempotencyKey' as key,
      owner_call->'effectIds' as ids,owner_auth_context_ref as auth,owner_executor_principal_id as executor,
      owner_request_hash as hash,owner_invocation_id as "invocationId",owner_receipt as receipt,outcome,state,version
    from symmy_integration.job_effects where tenant_id=${tenantId} and job_id=${jobId} and effect_key='product-create'
    order by record`;
  const wake = Effect.fn('SymmyCatalogMix.wake')(function* wake(jobId: string) {
    const expired = yield* expireCrashedWorkerLeases(admin, { jobId, tenantId });
    expect(expired.deliveries).toHaveLength(1);
    const [delivery] = expired.deliveries;
    assert.isDefined(delivery);
    return delivery.outbox_delivery_id;
  });
  const route = Effect.fn('SymmyCatalogMix.route')(function* route(active: boolean) {
    expect(
      yield* admin`update symmy_integration.job_routes set active=${active}
      where tenant_id=${tenantId} and principal_id=${integration.principalId} and route_key='productsBatch'
      and active<>${active} returning route_id`,
    ).toHaveLength(1);
  });
  const written = Effect.fn('SymmyCatalogMix.written')(function* written(count: number) {
    expect(
      yield* admin`select
      (select count(*)::integer from core.action_invocations where tenant_id=${tenantId}
        and action_key in (${create},${createBulk})) as calls,
      (select count(*)::integer from catalog.products where tenant_id=${tenantId}) as products,
      (select count(*)::integer from catalog.product_variants where tenant_id=${tenantId}) as variants,
      (select count(*)::integer from catalog.catalog_result_snapshots where tenant_id=${tenantId}
        and action_key=${create}) as snapshots,
      (select count(*)::integer from catalog.catalog_source_correlations where tenant_id=${tenantId}) as correlations`,
    ).toEqual([{ calls: count / 2, correlations: count * 2, products: count, snapshots: count, variants: count }]);
  });

  const lose = Effect.fn('SymmyCatalogMix.lose')(function* lose(at: 'REQUEST' | 'REPLY') {
    const products = [1, 2].map((n) => ({
      identifier: { type: 'erpId', value: `${at}-${n}` },
      name: `Catalog mix ${at} ${n}`,
      variants: [{ identifier: { type: 'variantId', value: `${at}-${n}-V` } }],
    }));
    const response = yield* client.post(`${base}/products/batch`, {
      body: yield* HttpBody.json({ products }),
      headers: { ...headers, 'idempotency-key': `CATALOG_MIX_${at}` },
    });
    expect(response.status).toBe(202);
    const { jobId } = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(AdmittedSchema)));
    const worker = yield* startProductWorker(
      sender,
      {
        ...fixture.environment,
        ONTOS_C14_CATALOG_LOSE_REPLY: String(at === 'REPLY'),
        ONTOS_C14_WORKER_CLAIM_OWNER: `CATALOG_SEND_${at}`,
      },
      fixture.moduleKey.secret,
    );
    yield* worker.diagnostic.pipe(
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: (text) => text.includes('CATALOG_CREATE_LOST') }),
      Effect.timeoutOrElse({
        duration: '60 seconds',
        orElse: () => worker.diagnostic.pipe(Effect.flatMap((text) => failed(`Catalog ${at} never pinned: ${text}`))),
      }),
    );
    yield* worker.child.kill({ killSignal: 'SIGKILL' });
    yield* Effect.result(worker.child.exitCode);
    const deliveryId = yield* wake(jobId);
    const left = yield* effects(jobId);
    const [first, second] = left;
    assert.isDefined(first);
    assert.isDefined(second);
    expect(left.map(({ record }) => record)).toEqual(
      products.map(({ identifier }) => `product:erpId:${identifier.value}`),
    );
    expect(first.ids.toSorted()).toEqual([first.effectId, second.effectId].toSorted());
    expect(first.hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.key).not.toBeNull();
    for (const row of left) {
      expect(row).toMatchObject({
        ...lost,
        auth: `job:integration.symmy.execute-symmy-job:run:${deliveryId}`,
        executor: systemId,
        hash: first.hash,
        ids: first.ids,
        key: first.key,
      });
    }
    return { deliveryId, first, jobId, second };
  });
  type Call = Effect.Success<ReturnType<typeof lose>>;

  // Compare the entire saved reply with Catalog's snapshot, both source records and the exact receipt Symmy must store.
  const committed = Effect.fn('SymmyCatalogMix.committed')(function* committed({ first, second }: Call) {
    const calls = yield* admin<{ readonly id: string; readonly result: Schema.Json }>`
      select action_invocation_id as id,committed_reply_json->'encoded' as result from core.action_invocations
      where tenant_id=${tenantId} and principal_id=${systemId} and action_key=${createBulk} and status='succeeded'
        and idempotency_key=${first.key} and request_hash=${first.hash} and auth_context_ref=${first.auth}`;
    expect(calls).toHaveLength(1);
    const [call] = calls;
    assert.isDefined(call);
    const { items } = yield* Schema.decodeUnknownEffect(CreateProductsBulkResultSchema)(call.result);
    expect(items.map(({ itemKey }) => itemKey)).toEqual(first.ids);
    return yield* Effect.forEach(
      [first, second],
      Effect.fnUntraced(function* answer(row) {
        const item = items.find(({ itemKey }) => itemKey === row.effectId);
        if (item?.outcome !== 'COMPLETED') {
          return yield* failed('Catalog did not create both products');
        }
        const actionInvocationId = bulkOwnerActionItemInvocationId(call.id, row.effectId);
        const { businessOriginalCreateInvocationId, product, variantId } = item.result;
        expect(businessOriginalCreateInvocationId).toBe(actionInvocationId);
        expect(variantId).toBe(row.variantId);
        expect(product.variants).toHaveLength(1);
        const [variant] = product.variants;
        assert.isDefined(variant);
        expect(variant.variantRef.resourceId).toBe(variantId);
        const { productRef } = product;
        expect(
          yield* admin`select s.encoded_result as result,c.entity_kind as kind,c.record_id as record
        from catalog.catalog_result_snapshots s join catalog.catalog_source_correlations c
          on c.tenant_id=s.tenant_id and c.action_invocation_id=s.action_invocation_id and c.acting_principal_id=s.acting_principal_id
        join catalog.products p on p.tenant_id=c.tenant_id and p.product_id=c.product_id
        join catalog.product_variants v on v.tenant_id=c.tenant_id and v.product_id=p.product_id and v.variant_id=c.variant_id
        where s.tenant_id=${tenantId} and s.acting_principal_id=${systemId} and s.action_invocation_id=${actionInvocationId}
          and s.action_key=${create} and s.schema_version=2 and c.product_id=${productRef.resourceId} and c.variant_id=${variantId}
          and p.current_revision=1 and v.current_revision=1 order by c.entity_kind`,
        ).toEqual([
          { kind: 'PRODUCT', record: row.record, result: item.result },
          {
            kind: 'VARIANT',
            record: `${row.record.replace('product:erpId:', 'variant:variantId:')}-V`,
            result: item.result,
          },
        ]);
        return {
          invocationId: call.id,
          outcome: { effectId: row.effectId, owner: 'commerce.catalog', status: 'accepted_change' },
          receipt: { _tag: 'ProductCreated', actionInvocationId, initialVariantRef: variant.variantRef, productRef },
          state: 'settled',
        };
      }),
    );
  });

  // A prior pending delivery is not proof of another refusal. Observe the new claim and its end before stopping.
  const recover = Effect.fn('SymmyCatalogMix.recover')(function* recover(
    { deliveryId, jobId }: Call,
    name: string,
    end: 'pending' | 'done',
  ) {
    const delivery = admin<{
      readonly attempts: number;
      readonly status: string;
    }>`select status,attempts_count as attempts
      from core.outbox_deliveries where outbox_delivery_id=${deliveryId}`;
    const [before] = yield* delivery;
    assert.isDefined(before);
    const worker = yield* startProductWorker(
      fixture.workerArtifact,
      {
        ...fixture.environment,
        ONTOS_C14_WORKER_CLAIM_OWNER: `CATALOG_RECOVER_${name}`,
      },
      fixture.moduleKey.secret,
    );
    yield* delivery.pipe(
      Effect.repeat({
        schedule: Schedule.spaced('50 millis'),
        until: ([row]) => row?.status === end && (before.status !== 'pending' || row.attempts > before.attempts),
      }),
      Effect.timeoutOrElse({
        duration: '60 seconds',
        orElse: () =>
          worker.diagnostic.pipe(Effect.flatMap((text) => failed(`Catalog ${name} did not reach ${end}: ${text}`))),
      }),
    );
    yield* stop(worker);
    if (end === 'done') {
      const response = yield* client.get(`${base}/jobs/${jobId}`, { headers });
      expect(response.status).toBe(200);
      expect(yield* response.json).toMatchObject({ jobId, status: 'completed_all' });
    }
    return yield* effects(jobId);
  });

  // Catalog committed. A closed route must not hide that fact. One live lease leaves only its sibling to settle.
  const reply = yield* lose('REPLY');
  yield* written(2);
  const answers = yield* committed(reply);
  expect(
    yield* admin`update symmy_integration.job_effects set lease_until=clock_timestamp()+interval '5 minutes'
    where tenant_id=${tenantId} and job_id=${reply.jobId} and effect_id=${reply.second.effectId} and state='attempting'
    returning effect_id`,
  ).toHaveLength(1);
  yield* route(false);
  const partial = yield* recover(reply, 'PARTIAL', 'pending');
  expect(partial.map(withoutVersion)).toEqual([
    { ...withoutVersion(reply.first), ...answers[0] },
    withoutVersion(reply.second),
  ]);
  expect(partial[1]).toEqual(reply.second);
  yield* written(2);
  yield* route(true);
  yield* wake(reply.jobId);
  const finished = yield* recover(reply, 'SIBLING', 'done');
  expect(finished[0]).toEqual(partial[0]);
  expect(finished.map(withoutVersion)).toEqual(
    [reply.first, reply.second].map((row, index) => ({ ...withoutVersion(row), ...answers[index] })),
  );
  expect(yield* committed(reply)).toEqual(answers);
  yield* written(2);

  // Catalog never saw this request. Neither a closed route nor an ineligible original may start new work.
  const request = yield* lose('REQUEST');
  yield* written(2);
  const expectUnsent = Effect.fn('SymmyCatalogMix.unsent')(function* expectUnsent(name: string) {
    const refused = yield* recover(request, name, 'pending');
    expect(refused.map(withoutVersion)).toEqual(
      [request.first, request.second].map((row) => ({ ...withoutVersion(row), state: 'indeterminate' })),
    );
    yield* written(2);
  });
  yield* route(false);
  yield* expectUnsent('ROUTE');
  yield* route(true);
  const bindings = yield* admin<{
    readonly id: string;
  }>`update core.access_workload_bindings set status='revoked',revoked_at=clock_timestamp()
    where tenant_id=${tenantId} and principal_id=${integration.principalId} and workload_key='integration.symmy-admit' and status='active' returning binding_id as id`;
  expect(bindings).toHaveLength(1);
  const [binding] = bindings;
  assert.isDefined(binding);
  yield* wake(request.jobId);
  yield* expectUnsent('ORIGINAL');
  expect(
    yield* admin`update core.access_workload_bindings set status='active',revoked_at=null where tenant_id=${tenantId} and binding_id=${binding.id} and status='revoked' returning binding_id`,
  ).toHaveLength(1);
  yield* wake(request.jobId);
  const resumed = yield* recover(request, 'RESTORED', 'done');
  const created = yield* committed(request);
  expect(resumed.map(withoutVersion)).toEqual(
    [request.first, request.second].map((row, index) => ({ ...withoutVersion(row), ...created[index] })),
  );
  yield* written(4);
});

it.layer(nativeHttpScenario, { excludeTestServices: true })((suite) => {
  suite.effect(
    'recovers Catalog calls across releases without new authority or duplicate writes',
    () => withFixtureStaffWriters(Effect.scoped(catalogMix)),
    600_000,
  );
});
