// Exercise the migrated routines directly as the scoped runtime. In particular, the SQL controls must hold
// even for a request or reply the TypeScript decoder would have refused before it reached PostgreSQL.
import { findPostgresFailure, loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect } from 'effect-rstest';

import {
  symmyImportJobs,
  symmyIntegrationRelations,
  symmyJobEffects,
  symmyJobRetentionTombstones,
  symmyJobRoutes,
} from '../../src/db/schema.ts';

const catalog = 'commerce.catalog';
const actionKey = 'commerce.catalog.complete-source-products-bulk';
const reason = 'Symmy product import';
export const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const enrollment = defineDatabaseIdentityEnrollment([]);
const database = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );
interface EffectUpdates extends Record<string, unknown> {
  readonly updates: number;
}
const effectUpdates = sql`select
  pg_stat_get_xact_tuples_updated('symmy_integration.job_effects'::regclass)::integer as updates`;
export const refused = <A, E>(attempt: Effect.Effect<A, E>, code = '22023') =>
  Effect.gen(function* expectRefusal() {
    const failure = yield* Effect.flip(attempt);
    expect(Option.getOrThrow(findPostgresFailure(failure))).toMatchObject({ code });
  });

export const product = (tenantId: string, routeId: string, index: number, draft: 'new' | 'resumed' | 'active') => {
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
    complete,
    create,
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

export const ledger = Effect.gen(function* scopedLedger() {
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
  const run = (statement: SQL, installed: OperationalScope = scope) =>
    runtime.transaction((tx) =>
      installOperationalScope(tx, installed, enrollment).pipe(Effect.andThen(tx.execute(statement, 'objects'))),
    );
  /** Runs one statement as `run` does and counts the row versions of effects its own transaction wrote. */
  const counted = (statement: SQL) =>
    runtime.transaction(
      Effect.fnUntraced(function* countWrites(tx) {
        yield* installOperationalScope(tx, scope, enrollment);
        const [before] = yield* tx.execute<EffectUpdates>(effectUpdates, 'objects');
        const rows = yield* tx.execute(statement, 'objects');
        const [after] = yield* tx.execute<EffectUpdates>(effectUpdates, 'objects');
        return { rows, writes: (after?.updates ?? Number.NaN) - (before?.updates ?? Number.NaN) };
      }),
    );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanup() {
      yield* admin.delete(symmyJobRetentionTombstones).where(eq(symmyJobRetentionTombstones.tenantId, tenantId));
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
  const seed = (items: Schema.Json) =>
    Effect.gen(function* insertPlan() {
      const plan = encode({ items });
      yield* admin.execute(sql`insert into symmy_integration.import_jobs
    (tenant_id,job_id,route_id,route_key,route_revision,mapping_version,principal_id,fixture_id,phase,admitted_at,
      idempotency_digest,intent_digest,execution_plan)
    values (${tenantId}::uuid,${jobId}::uuid,${routeId}::uuid,'productsBatch','r1','v1',${principalId}::uuid,
      'complete-fixture','admitted',clock_timestamp()-interval '1 minute',${'a'.repeat(64)},${'b'.repeat(64)},${plan}::jsonb)`);
      yield* admin.execute(sql`insert into symmy_integration.job_effects
    (tenant_id,job_id,item_id,effect_id,effect_key,effect,state)
    select ${tenantId}::uuid,${jobId}::uuid,(item->>'itemId')::uuid,(pin#>>'{ref,effectId}')::uuid,pin->>'effectKey',pin,'planned'
    from jsonb_array_elements(${plan}::jsonb->'items') item, jsonb_array_elements(item->'effects') pin`);
    });
  const governanceLegalEntityId = crypto.randomUUID();
  const purge = (status: 'CURRENT_APPROVED' | 'DENIED') => {
    const policy = {
      governanceLegalEntityId,
      policyId: 'draft-retention',
      retentionMs: 1,
      revision: 'v1',
      routeId,
      targetLegalEntityId: null,
      tenantId,
    };
    const resourceRef = `integration.symmy.job:${jobId}`;
    const authority = {
      authorityReceiptRef: 'draft-disposition',
      authorityRevision: '1',
      contentScopeRef: `${resourceRef}#integration.symmy.job-intent`,
      resourceRef,
      status,
    };
    return run(
      sql`select status from symmy_integration.purge_symmy_job_intents(
       ${tenantId}::uuid,${jobId}::uuid,${encode(policy)}::jsonb,${encode(authority)}::jsonb)`,
      { ...scope, legalEntityId: governanceLegalEntityId },
    );
  };
  const result = (effectId: string) =>
    admin.execute(
      sql`select state, outcome, owner_receipt as receipt, owner_invocation_id as invocation,
       owner_request_hash as hash from symmy_integration.job_effects
       where tenant_id=${tenantId}::uuid and job_id=${jobId}::uuid and effect_id=${effectId}::uuid`,
      'objects',
    );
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
  const setParent = ({ createId, invocationId, parentStatus }: ReturnType<typeof product>, receipt: Schema.Json) =>
    admin.execute(sql`update symmy_integration.job_effects set state='settled',owner_invocation_id=${invocationId}::uuid,
        owner_receipt=${encode(receipt)}::jsonb,outcome=jsonb_build_object('status',${parentStatus}::text,'owner','commerce.catalog','effectId',effect_id)
      where tenant_id=${tenantId}::uuid and job_id=${jobId}::uuid and effect_id=${createId}::uuid`);
  return { counted, expire, jobId, purge, read, result, routeId, run, seed, setParent, tenantId, token };
});

export const fixture = Effect.gen(function* ledgerFixture() {
  const { expire, jobId, read, result, routeId, run, seed, setParent, tenantId, token } = yield* ledger;
  const fresh = product(tenantId, routeId, 0, 'new');
  const resumed = product(tenantId, routeId, 1, 'resumed');
  const active = product(tenantId, routeId, 2, 'active');
  const products = [fresh, resumed, active];
  yield* seed(products.map(({ item }) => item));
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
    result,
    resumed,
    run,
    setParent,
    settle,
    tenantId,
    token,
  };
});

export const provided = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Effect.scoped(test).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));
export const applied = [{ applied: true }];
