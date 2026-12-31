// The bulk sender and the recovery-only release use separate processes, the real gateway and one isolated database.
import { fileURLToPath } from 'node:url';

import { CreateProductsBulkResultSchema } from '@app/catalog/actions/create-products-bulk';
import { withFixtureStaffWriters } from '@app/core-runtime/testing/staff-writers';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { ConfigProvider, Effect, Layer, Redacted, Schedule, Schema, Struct } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';

import { symmyJobRetryPolicy } from '../../verticals/symmy-integration/src/services/symmy-worker-identity.service.ts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from '../application-composition-authority-publication.mts';
import { settleDeadSymmyJobs } from '../demo/symmy-demo-dead-job-settlement.mts';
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
  const recovery = yield* buildProductWorker(
    fixture.symmyContract,
    fileURLToPath(new URL('support/symmy-c14-price-recovery-worker-host.mts', import.meta.url)),
  );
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

  const gate = (jobId: string) => admin`
    select g.active, f.gate_epoch=g.epoch as enrolled, f.state
    from symmy_integration.import_jobs j join core.source_execution_fences f
      on f.tenant_id=j.tenant_id and f.admission_invocation_id=j.admission_invocation_id and f.gate_id=j.route_id
    join core.source_execution_gates g on g.tenant_id=f.tenant_id and g.gate_id=f.gate_id
    where j.tenant_id=${tenantId} and j.job_id=${jobId}`;
  const current = [{ active: true, enrolled: true, state: 'open' }];
  const retired = [{ active: false, enrolled: false, state: 'open' }];

  const lose = Effect.fn('SymmyCatalogMix.lose')(function* lose(name: string, at: 'REQUEST' | 'REPLY') {
    const products = [1, 2].map((n) => ({
      identifier: { type: 'erpId', value: `${name}-${n}` },
      name: `Catalog mix ${name} ${n}`,
      variants: [{ identifier: { type: 'variantId', value: `${name}-${n}-V` } }],
    }));
    const response = yield* client.post(`${base}/products/batch`, {
      body: yield* HttpBody.json({ products }),
      headers: { ...headers, 'idempotency-key': `CATALOG_MIX_${name}` },
    });
    expect(response.status).toBe(202);
    const { jobId } = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(AdmittedSchema)));
    expect(yield* gate(jobId)).toEqual(current);
    // Neither product needs a follow-on write. Recovering these two creates must finish the whole job.
    expect(
      yield* admin`select effect_key from symmy_integration.job_effects where tenant_id=${tenantId} and job_id=${jobId}`,
    ).toEqual([{ effect_key: 'product-create' }, { effect_key: 'product-create' }]);
    const worker = yield* startProductWorker(
      sender,
      {
        ...fixture.environment,
        ONTOS_C14_CATALOG_LOSE_REPLY: String(at === 'REPLY'),
        ONTOS_C14_WORKER_CLAIM_OWNER: `CATALOG_SEND_${name}`,
      },
      fixture.moduleKey.secret,
    );
    yield* worker.diagnostic.pipe(
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: (text) => text.includes('CATALOG_CREATE_LOST') }),
      Effect.timeoutOrElse({
        duration: '60 seconds',
        orElse: () => worker.diagnostic.pipe(Effect.flatMap((text) => failed(`Catalog ${name} never pinned: ${text}`))),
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
  const siblingLease = Effect.fn('SymmyCatalogMix.siblingLease')(function* siblingLease(
    { jobId, second }: Call,
    interval: '5 minutes' | '-1 second',
  ) {
    expect(
      yield* admin`update symmy_integration.job_effects set lease_until=clock_timestamp()+${interval}::interval
        where tenant_id=${tenantId} and job_id=${jobId} and effect_id=${second.effectId} and state='attempting'
        returning effect_id`,
    ).toHaveLength(1);
  });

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
    const answers = yield* Effect.forEach(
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
    return { answers, call };
  });

  const completed = Effect.fn('SymmyCatalogMix.completed')(function* completed(jobId: string) {
    const response = yield* client.get(`${base}/jobs/${jobId}`, { headers });
    expect(response.status).toBe(200);
    expect(yield* response.json).toMatchObject({ jobId, status: 'completed_all' });
  });
  const deliveryOf = (deliveryId: string) => admin<{
    readonly attempts: number;
    readonly status: string;
  }>`select status,attempts_count as attempts
    from core.outbox_deliveries where outbox_delivery_id=${deliveryId}`;
  // A prior pending delivery is not proof of another refusal. Observe the new claim and its end before stopping.
  const recover = Effect.fn('SymmyCatalogMix.recover')(function* recover(
    { deliveryId, jobId }: Call,
    name: string,
    end: 'pending' | 'done' | 'dead',
  ) {
    const delivery = deliveryOf(deliveryId);
    const [before] = yield* delivery;
    assert.isDefined(before);
    const worker = yield* startProductWorker(
      recovery,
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
      yield* completed(jobId);
    }
    return yield* effects(jobId);
  });

  // With the original enrollment, the worker can replay the call but settle only the effects it holds.
  const reply = yield* lose('REPLY', 'REPLY');
  yield* written(2);
  const original = yield* committed(reply);
  const { answers } = original;
  yield* siblingLease(reply, '5 minutes');
  const partial = yield* recover(reply, 'PARTIAL', 'pending');
  expect(partial.map(withoutVersion)).toEqual([
    { ...withoutVersion(reply.first), ...answers[0] },
    withoutVersion(reply.second),
  ]);
  expect(partial[1]).toEqual(reply.second);
  yield* written(2);
  yield* wake(reply.jobId);
  const finished = yield* recover(reply, 'SIBLING', 'done');
  expect(finished[0]).toEqual(partial[0]);
  expect(finished.map(withoutVersion)).toEqual(
    [reply.first, reply.second].map((row, index) => ({ ...withoutVersion(row), ...answers[index] })),
  );
  expect(yield* gate(reply.jobId)).toEqual(current);
  expect(yield* committed(reply)).toEqual(original);
  yield* written(2);

  const expectUnsent = Effect.fn('SymmyCatalogMix.unsent')(function* expectUnsent(
    call: Call,
    name: string,
    count: number,
  ) {
    const refused = yield* recover(call, name, 'pending');
    expect(refused.map(withoutVersion)).toEqual(
      [call.first, call.second].map((row) => ({ ...withoutVersion(row), state: 'indeterminate' })),
    );
    yield* written(count);
  });

  // A temporarily ineligible original can resume an unsent request under the same enrollment.
  const request = yield* lose('REQUEST', 'REQUEST');
  yield* written(2);
  const bindings = yield* admin<{
    readonly id: string;
  }>`update core.access_workload_bindings set status='revoked',revoked_at=clock_timestamp()
    where tenant_id=${tenantId} and principal_id=${integration.principalId} and workload_key='integration.symmy-admit' and status='active' returning binding_id as id`;
  expect(bindings).toHaveLength(1);
  const [binding] = bindings;
  assert.isDefined(binding);
  yield* expectUnsent(request, 'ORIGINAL', 2);
  expect(
    yield* admin`update core.access_workload_bindings set status='active',revoked_at=null where tenant_id=${tenantId} and binding_id=${binding.id} and status='revoked' returning binding_id`,
  ).toHaveLength(1);
  expect(yield* gate(request.jobId)).toEqual(current);
  yield* wake(request.jobId);
  const resumed = yield* recover(request, 'RESTORED', 'done');
  const { answers: created } = yield* committed(request);
  expect(resumed.map(withoutVersion)).toEqual(
    [request.first, request.second].map((row, index) => ({ ...withoutVersion(row), ...created[index] })),
  );
  yield* written(4);

  // A retired enrollment cannot replay even a committed Action. The last worker leaves both pins for boot.
  const closed = yield* lose('CLOSED_REPLY', 'REPLY');
  const saved = yield* committed(closed);
  yield* written(6);
  yield* siblingLease(closed, '5 minutes');
  yield* route(false);
  expect(yield* gate(closed.jobId)).toEqual(retired);
  const lastAttempt = symmyJobRetryPolicy.maxAttempts;
  expect(
    yield* admin`update core.outbox_deliveries set attempts_count=${lastAttempt}
      where outbox_delivery_id=${closed.deliveryId} and status='processing' and claim_expires_at<=clock_timestamp()
      returning outbox_delivery_id`,
  ).toHaveLength(1);
  const dead = yield* recover(closed, 'CLOSED_REPLY', 'dead');
  expect(dead.map(withoutVersion)).toEqual([
    { ...withoutVersion(closed.first), state: 'indeterminate' },
    withoutVersion(closed.second),
  ]);
  expect(dead[1]).toEqual(closed.second);
  yield* written(6);

  const settleDead = Effect.gen(function* settleAsAdmin() {
    const adminDatabase = yield* Layer.build(ApplicationCompositionAuthorityAdminDatabaseLive);
    return yield* settleDeadSymmyJobs().pipe(Effect.provideContext(adminDatabase));
  }).pipe(
    Effect.scoped,
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        DATABASE_ADMIN_URL: fixture.isolated.connections.admin.connectionString,
        DATABASE_URL: fixture.isolated.connections.runtime.connectionString,
      }),
    ),
  );
  const audits = admin`select evidence_json->'reconciledInvocationIds' as calls,
      jsonb_array_length(evidence_json->'reconciledEffectIds') as count,
      evidence_json->'reconciledEffectIds' @> jsonb_build_array(${closed.first.effectId}::text,${closed.second.effectId}::text) as matched,
      evidence_json->'deniedEffectIds' as denied, evidence_json->'unsupportedEffectIds' as unsupported
    from core.audit_events where tenant_id=${tenantId} and target_resource_id=${closed.jobId}
      and event_type='integration.symmy.job.operator-settled' and outcome='succeeded'`;
  // Boot must roll back the release while even one claim is live.
  expect(yield* settleDead).toEqual({ refused: [closed.jobId], settled: [] });
  expect(yield* effects(closed.jobId)).toEqual(dead);
  expect(yield* deliveryOf(closed.deliveryId)).toEqual([{ attempts: lastAttempt, status: 'dead' }]);
  expect(yield* gate(closed.jobId)).toEqual(retired);
  expect(yield* audits).toEqual([]);
  yield* siblingLease(closed, '-1 second');
  expect(yield* settleDead).toEqual({
    refused: [],
    settled: [`${closed.jobId} (2 reconciled, 0 denied, 0 unsupported)`],
  });
  // Boot records the outcome and shared invocation, never a worker receipt it did not receive.
  expect((yield* effects(closed.jobId)).map(withoutVersion)).toEqual(
    [closed.first, closed.second].map((row, index) => ({
      ...withoutVersion(row),
      ...saved.answers[index],
      receipt: null,
    })),
  );
  expect(yield* deliveryOf(closed.deliveryId)).toEqual([{ attempts: lastAttempt, status: 'released' }]);
  expect(yield* audits).toEqual([{ calls: [saved.call.id], count: 2, denied: [], matched: true, unsupported: [] }]);
  expect(yield* gate(closed.jobId)).toEqual([{ active: false, enrolled: false, state: 'cancelled' }]);
  expect(yield* committed(closed)).toEqual(saved);
  yield* completed(closed.jobId);
  yield* written(6);
  yield* route(true);

  // Leave the pending delivery last: no subsequent crash host can claim it instead of its own job.
  const unsent = yield* lose('CLOSED_REQUEST', 'REQUEST');
  yield* written(6);
  yield* route(false);
  expect(yield* gate(unsent.jobId)).toEqual(retired);
  yield* expectUnsent(unsent, 'CLOSED', 6);
  yield* route(true);
  expect(yield* gate(unsent.jobId)).toEqual([{ active: true, enrolled: false, state: 'open' }]);
  yield* wake(unsent.jobId);
  yield* expectUnsent(unsent, 'REOPENED', 6);
});

it.layer(nativeHttpScenario, { excludeTestServices: true })((suite) => {
  suite.effect(
    'recovers Catalog calls across releases without new authority or duplicate writes',
    () => withFixtureStaffWriters(Effect.scoped(catalogMix)),
    600_000,
  );
});
