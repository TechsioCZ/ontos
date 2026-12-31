// Exercise the migrated routines directly as the scoped runtime. In particular, the SQL controls must hold
// even for a request or reply the TypeScript decoder would have refused before it reached PostgreSQL.
import { findPostgresFailure, loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { symmyImportJobs, symmyIntegrationRelations, symmyJobEffects, symmyJobRoutes } from '../../src/db/schema.ts';

const catalog = 'commerce.catalog';
const actionKey = 'commerce.catalog.complete-source-products-bulk';
const reason = 'Symmy product import';
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const enrollment = defineDatabaseIdentityEnrollment([]);
const database = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );
const refused = <A, E>(attempt: Effect.Effect<A, E>, code = '22023') =>
  Effect.gen(function* expectRefusal() {
    const failure = yield* Effect.flip(attempt);
    expect(Option.getOrThrow(findPostgresFailure(failure))).toMatchObject({ code });
  });

const product = (tenantId: string, routeId: string, index: number, draft: 'new' | 'resumed' | 'active') => {
  const itemKey = `product-${index}`;
  const itemId = crypto.randomUUID();
  const effectId = crypto.randomUUID();
  const createId = crypto.randomUUID();
  const invocationId = crypto.randomUUID();
  const resource = (kind: string) => ({
    moduleId: catalog,
    resourceId: crypto.randomUUID(),
    resourceType: `${catalog}.${kind}`,
    tenantId,
  });
  const productRef = resource('product');
  const variantRef = resource('variant');
  const occurrenceId = crypto.randomUUID();
  const record = {
    entityKind: 'PRODUCT',
    issuerId: 'ledger',
    route: { integrationRouteId: routeId, tenantId },
    sourceNamespace: 'fixture',
    sourceRecordId: itemKey,
  };
  const ref = {
    effectId,
    mappingVersion: 'v1',
    occurrence: { occurrenceId, record },
    operation: { entrypointKey: actionKey, moduleId: catalog, schemaVersion: '1' },
    routeRevision: 'r1',
  };
  const sourceProduct = {
    classification: { kind: 'INDEPENDENT_PRODUCT' },
    description: 'Latest description',
    name: 'Latest name',
    reason,
    sourceCorrelation: {
      initialVariantRecordId: `${itemKey}-variant`,
      issuerId: record.issuerId,
      mappingRevision: ref.mappingVersion,
      recordId: itemKey,
      recordNamespace: record.sourceNamespace,
      routeScope: routeId,
      sourceOccurrenceId: occurrenceId,
    },
    variantId: variantRef.resourceId,
  };
  const parent = { effectKey: 'product-create', itemKey };
  const create = {
    effectKey: parent.effectKey,
    intent: { _tag: 'CatalogCreateProduct', payload: sourceProduct },
    itemId,
    ref: {
      ...ref,
      effectId: createId,
      operation: { entrypointKey: 'commerce.catalog.create-product', moduleId: catalog, schemaVersion: '2' },
    },
  };
  const creation = { name: 'Original name' };
  const draftReceipt = {
    _tag: 'ProductCreated',
    actionInvocationId: draft === 'new' ? invocationId : crypto.randomUUID(),
    initialVariantRef: variantRef,
    productRef,
    ...(draft === 'active' ? { lifecycle: 'ACTIVE' } : { productRevision: 1, variantRevision: 1 }),
  };
  const parentReceipt = draft === 'resumed' ? { ...draftReceipt, creation } : draftReceipt;
  const facts = {
    divisible: false,
    evidenceRefs: ['source'],
    locale: 'cs',
    name: sourceProduct.name,
    unitRef: resource('product-unit'),
  };
  const request = { ...facts, _tag: 'CatalogReadiness', kind: 'AXIS_FREE_UNTYPED', step: 'COMPLETE' };
  const complete = {
    dependsOn: [parent],
    effectKey: 'readiness-complete',
    intent: { _tag: 'CatalogProductDependentEffect', parent, request },
    itemId,
    ref,
  };
  const { description: _latest, ...withoutDescription } = sourceProduct;
  const payload = {
    ...facts,
    expectedProductRevision: 1,
    expectedVariantRevision: 1,
    productRef,
    reason,
    sourceProduct: draft === 'resumed' ? { ...withoutDescription, ...creation } : sourceProduct,
    variantRef,
  };
  const resolved = {
    ...complete,
    intent: { _tag: 'CatalogReadinessComplete', payload },
    ref: { ...ref, originalTarget: productRef },
  };
  const receipt = { _tag: 'ReadinessCompleted', changed: true, lifecycle: 'ACTIVE', productRef, productRevision: 2 };
  const outcome = { effectId, owner: catalog, status: 'accepted_change' };
  return {
    answer: { effectId, outcome, receipt, release: false, version: 1 },
    createId,
    draftReceipt,
    effectId,
    invocationId,
    item: { effects: [create, complete], itemId, itemKey },
    parentReceipt,
    parentStatus: draft === 'new' ? 'accepted_change' : 'duplicate',
    pin: { effectId, resolved, version: 1 },
    sourceProduct,
  };
};

const fixture = Effect.gen(function* ledgerFixture() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* database(connections.admin.connectionString);
  const runtime = yield* database(connections.runtime.connectionString);
  const tenantId = crypto.randomUUID();
  const principalId = crypto.randomUUID();
  const routeId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const scope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: crypto.randomUUID(),
      authContextRef: 'better-auth-api-key:complete-fixture',
      authMethod: 'api_key',
      principalId,
      tenantId,
    })),
    audience: 'symmy-integration',
    correlationId: 'complete-fixture',
  };
  const run = (statement: SQL) =>
    runtime.transaction((tx) =>
      installOperationalScope(tx, scope, enrollment).pipe(Effect.andThen(tx.execute(statement, 'objects'))),
    );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanup() {
      yield* admin.delete(symmyJobEffects).where(eq(symmyJobEffects.tenantId, tenantId));
      yield* admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId));
      yield* admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId));
    }).pipe(Effect.orDie),
  );
  const route = {
    mappingVersion: 'v1',
    principalId,
    routeId,
    routeKey: 'productsBatch' as const,
    routeRevision: 'r1',
    tenantId,
  };
  yield* admin.insert(symmyJobRoutes).values({ ...route, active: true, fixtureIds: ['complete-fixture'] });
  const fresh = product(tenantId, routeId, 0, 'new');
  const resumed = product(tenantId, routeId, 1, 'resumed');
  const active = product(tenantId, routeId, 2, 'active');
  const products = [fresh, resumed, active];
  const plan = encode({ items: products.map(({ item }) => item) });
  yield* admin.execute(sql`insert into symmy_integration.import_jobs
    (tenant_id,job_id,route_id,route_key,route_revision,mapping_version,principal_id,fixture_id,phase,
      idempotency_digest,intent_digest,execution_plan)
    values (${tenantId}::uuid,${jobId}::uuid,${routeId}::uuid,'productsBatch','r1','v1',${principalId}::uuid,
      'complete-fixture','admitted',${'a'.repeat(64)},${'b'.repeat(64)},${plan}::jsonb)`);
  yield* admin.execute(sql`insert into symmy_integration.job_effects
    (tenant_id,job_id,item_id,effect_id,effect_key,effect,state)
    select ${tenantId}::uuid,${jobId}::uuid,(item->>'itemId')::uuid,(pin#>>'{ref,effectId}')::uuid,pin->>'effectKey',pin,'planned'
    from jsonb_array_elements(${plan}::jsonb->'items') item, jsonb_array_elements(item->'effects') pin`);
  const setParent = ({ createId, invocationId, parentStatus }: typeof fresh, receipt: Schema.Json) =>
    admin.execute(sql`update symmy_integration.job_effects set state='settled',owner_invocation_id=${invocationId}::uuid,
        owner_receipt=${encode(receipt)}::jsonb,outcome=jsonb_build_object('status',${parentStatus}::text,'owner','commerce.catalog','effectId',effect_id)
      where tenant_id=${tenantId}::uuid and job_id=${jobId}::uuid and effect_id=${createId}::uuid`);
  for (const entry of products) {
    yield* setParent(entry, entry.parentReceipt);
  }
  const claim = (ids: readonly string[], claimToken: string) => {
    const members = `{${ids.join(',')}}`;
    return run(sql`select mode from symmy_integration.claim_symmy_owner_call(
    ${tenantId}::uuid,${jobId}::uuid,${members}::uuid[],${claimToken}::uuid,2)`);
  };
  expect(
    yield* claim(
      products.map(({ effectId }) => effectId),
      token,
    ),
  ).toEqual(products.map(() => ({ mode: 'execute' })));
  const identity = {
    authContextRef: 'job:integration.symmy.execute-symmy-job:run:complete',
    executorPrincipalId: crypto.randomUUID(),
    ownerCall: { effectIds: [fresh.effectId, resumed.effectId], idempotencyKey: crypto.randomUUID() },
    requestHash: 'c'.repeat(64),
  };
  const proof = {
    actionKey,
    authContextRef: identity.authContextRef,
    idempotencyKey: identity.ownerCall.idempotencyKey,
    originalPrincipalId: identity.executorPrincipalId,
    requestHash: identity.requestHash,
  };
  const pin = (pins: Schema.Json, request: Schema.Json = identity, caller: string = tenantId, key: string = token) =>
    run(
      sql`select * from symmy_integration.pin_symmy_owner_call(${caller}::uuid,${jobId}::uuid,${key}::uuid,${encode(request)}::jsonb,${encode(pins)}::jsonb)`,
    );
  const answer = (answers: Schema.Json, original: Schema.Json = proof, key: string = token) =>
    run(
      sql`select * from symmy_integration.answer_symmy_owner_call(${tenantId}::uuid,${jobId}::uuid,${key}::uuid,${encode(original)}::jsonb,${encode(answers)}::jsonb)`,
    );
  const settle = (effectId: string) =>
    run(sql`select * from symmy_integration.settle_symmy_job_effect(
    ${tenantId}::uuid,${jobId}::uuid,${effectId}::uuid,${token}::uuid,1,
    ${encode({ effectId, owner: catalog, status: 'accepted_no_change' })}::jsonb)`);
  const read = (effectId: string) =>
    admin.execute(
      sql`select state,owner_receipt as receipt,owner_call as call,resolved_effect as command
    from symmy_integration.job_effects where tenant_id=${tenantId}::uuid and effect_id=${effectId}::uuid`,
      'objects',
    );
  const expire = (effectId: string) =>
    admin
      .update(symmyJobEffects)
      .set({ leaseUntil: new Date(0) })
      .where(eq(symmyJobEffects.effectId, effectId));
  return {
    active,
    answer,
    claim,
    expire,
    fresh,
    identity,
    jobId,
    pin,
    proof,
    read,
    resumed,
    run,
    setParent,
    settle,
    tenantId,
    token,
  };
});

const provided = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Effect.scoped(test).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));
const applied = [{ applied: true }];
it.layer(NodeServices.layer)((suite) => {
  suite.effect('pins only the declared original draft and its exact admitted facts, atomically', () =>
    provided(
      Effect.gen(function* validatesResolution() {
        const { active, fresh, identity, pin, read, resumed, setParent, settle } = yield* fixture;
        const { resolved } = resumed.pin;
        const { payload } = resolved.intent;
        const pins = [fresh.pin, resumed.pin];
        yield* refused(pin(pins, identity, crypto.randomUUID()), '42501');
        yield* refused(pin([fresh.pin, { ...resumed.pin, resolved: null }]));
        yield* refused(pin([fresh.pin, { ...resumed.pin, version: 0 }]));
        yield* refused(pin([fresh.pin, { ...resumed.pin, resolved: { ...resolved, ref: fresh.pin.resolved.ref } }]));
        for (const changed of [
          { productRef: fresh.answer.receipt.productRef },
          { variantRef: fresh.pin.resolved.intent.payload.variantRef },
          { unitRef: { ...payload.unitRef, tenantId: crypto.randomUUID() } },
          { expectedVariantRevision: 2 },
          { expectedProductRevision: 2 },
          { name: 'Different' },
          { divisible: true },
          { locale: 'en' },
          { evidenceRefs: [] },
          { reason: 'Unrelated' },
          { sourceProduct: resumed.sourceProduct },
          { sourceProduct: fresh.sourceProduct },
        ]) {
          const intent = { ...resolved.intent, payload: { ...payload, ...changed } };
          yield* refused(pin([fresh.pin, { ...resumed.pin, resolved: { ...resolved, intent } }]));
        }
        yield* setParent(resumed, resumed.draftReceipt);
        yield* refused(pin(pins));
        yield* setParent(resumed, resumed.parentReceipt);
        expect(yield* read(fresh.effectId)).toEqual([
          { call: null, command: null, receipt: null, state: 'attempting' },
        ]);
        yield* refused(settle(fresh.effectId));
        expect(yield* settle(active.effectId)).toEqual(applied);
        expect(yield* pin(pins)).toEqual(applied);
        expect(yield* pin(pins)).toEqual(applied);
        yield* refused(pin(pins, { ...identity, requestHash: 'e'.repeat(64) }));
        expect(yield* read(resumed.effectId)).toEqual([
          { call: identity.ownerCall, command: resolved, receipt: null, state: 'attempting' },
        ]);
      }),
    ),
  );
  suite.effect(
    'keeps lost COMPLETE replies pinned across a partial reclaim and checks each receipt before any settlement',
    () =>
      provided(
        Effect.gen(function* validatesAnswer() {
          const {
            answer,
            claim,
            expire,
            fresh,
            identity,
            jobId,
            pin,
            proof,
            read,
            resumed,
            run,
            settle,
            tenantId,
            token,
          } = yield* fixture;
          const invocationId = crypto.randomUUID();
          const first = { ...fresh.answer, invocationId };
          const second = { ...resumed.answer, invocationId };
          const { receipt } = second;
          expect(yield* pin([fresh.pin, resumed.pin])).toEqual(applied);
          yield* refused(settle(fresh.effectId));
          expect(
            yield* run(sql`select * from symmy_integration.release_symmy_owner_call(
      ${tenantId}::uuid,${jobId}::uuid,${fresh.effectId}::uuid,${token}::uuid,1)`),
          ).toEqual([{ applied: false }]);
          for (const changed of [
            null,
            first.receipt,
            { ...receipt, _tag: 'ReadinessProduct' },
            { ...receipt, changed: false },
            { ...receipt, lifecycle: 'DRAFT' },
            { ...receipt, productRevision: 0 },
            { ...receipt, productRevision: '2' },
            { ...receipt, productRef: { ...receipt.productRef, tenantId: crypto.randomUUID() } },
            { ...receipt, extra: true },
          ]) {
            yield* refused(answer([first, { ...second, receipt: changed }]));
          }
          yield* refused(answer([first], { ...proof, actionKey: 'commerce.catalog.prepare-source-products-bulk' }));
          yield* refused(answer([first], { ...proof, authContextRef: 'other' }));
          yield* refused(answer([first], { ...proof, originalPrincipalId: crypto.randomUUID() }));
          yield* refused(answer([first], { ...proof, requestHash: 'f'.repeat(64) }));
          yield* refused(answer([first], { ...proof, idempotencyKey: crypto.randomUUID() }));
          expect(yield* read(fresh.effectId)).toEqual([
            { call: identity.ownerCall, command: fresh.pin.resolved, receipt: null, state: 'attempting' },
          ]);
          yield* expire(resumed.effectId);
          yield* refused(answer([first, second]));
          const next = crypto.randomUUID();
          expect(yield* claim([resumed.effectId], next)).toEqual([{ mode: 'recover' }]);
          const retry = [{ effectId: resumed.effectId, resolved: null, version: 2 }];
          yield* refused(
            pin(
              retry,
              { ...identity, ownerCall: { ...identity.ownerCall, effectIds: [resumed.effectId] } },
              tenantId,
              next,
            ),
          );
          expect(yield* pin(retry, identity, tenantId, next)).toEqual(applied);
          yield* refused(answer([second]));
          expect(yield* answer([{ ...second, version: 2 }], proof, next)).toEqual(applied);
          expect(yield* read(resumed.effectId)).toEqual([
            { call: identity.ownerCall, command: resumed.pin.resolved, receipt, state: 'settled' },
          ]);
          expect(yield* answer([{ effectId: fresh.effectId, release: true, version: 1 }])).toEqual(applied);
          expect(yield* read(fresh.effectId)).toEqual([
            { call: null, command: fresh.pin.resolved, receipt: null, state: 'indeterminate' },
          ]);
        }),
      ),
  );
});
