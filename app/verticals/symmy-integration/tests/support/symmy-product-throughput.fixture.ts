import { createHash, randomUUID } from 'node:crypto';

import { NodeCrypto } from '@effect/platform-node';
import { Clock, Context, DateTime, Effect, Layer, Match, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { assert, expect } from 'effect-rstest';

import {
  SYMMY_ADMISSION_UNIT_ITEMS,
  SYMMY_PRODUCT_UNIT_ITEMS,
  symmyAdmissionUnits,
  symmyProductPlanItems,
} from '../../shared/domain/symmy-admission-units.ts';
import { encodeSymmyGtinCandidate } from '../../shared/domain/symmy-gtin-candidate.ts';
import { SymmyExecutionJobSchema, SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyExecutionJob, SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyProductPriceGroupFactsSchema, SymmyProductRowsSchema } from '../../shared/domain/symmy-product-batch.ts';
import { projectSymmyExecutionJob } from '../../src/persistence/symmy-job-execution-store.ts';
import { priceOperation } from '../../src/persistence/symmy-price-list-plan.ts';
import {
  buildSymmyProductPlan,
  createProductOperation,
  confirmGtinOperation,
  variantSkuOperation,
  provisionStockItemOperation,
  readinessOperations,
} from '../../src/persistence/symmy-product-plan.ts';
import {
  SymmyCatalogPricingInventoryAdapters,
  SymmyCatalogPricingInventoryAdaptersLive,
} from '../../src/services/symmy-catalog-pricing-inventory-adapters.ts';
import type { SymmyBulkEffectAdapter, SymmyEffectAdapter } from '../../src/services/symmy-effect-adapters.service.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const routeId = '10000000-0000-4000-8000-000000000005';
const legalEntityId = '10000000-0000-4000-8000-000000000009';
const ref = (moduleId: string, kind: string) => ({
  moduleId,
  resourceId: randomUUID(),
  resourceType: `${moduleId}.${kind}`,
  tenantId,
});
const unitRef = ref('commerce.catalog', 'product-unit');
const policy = {
  mapping: { mappingContractRef: 'source-prices', mappingContractVersion: 'v1' },
  sourceAuthority: { sourceAuthorityRef: 'source', sourceAuthorityVersion: '1' },
};
const groups = Schema.decodeUnknownSync(SymmyProductPriceGroupFactsSchema)(
  ['A', 'B', 'C'].map((code) => ({ code, priceGroupRef: ref('pricing.price-group-catalog', 'price-group') })),
);
const enroll = (
  entityKind: string,
  operations: readonly { readonly entrypointKey: string; readonly moduleId: string; readonly schemaVersion: string }[],
) => ({
  effects: operations.map((operation, index) => ({ effectKey: `op-${index}`, operation })),
  itemKey: entityKind,
  source: { entityKind, issuerId: 'fixture', sourceNamespace: 'fixture', sourceRecordId: 'enrollment' },
});
const template = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
  catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'en', unitRef },
  inventoryBackendId: 'fixture',
  inventorySource: {
    customerConfigurationId: 'fixture',
    externalScope: 'fixture',
    issuer: { backendId: 'fixture', backendKind: 'external_business_system' },
    locations: [{ locationKey: 'warehouse', stockLocationRef: ref('commerce.inventory', 'stock-location') }],
    namespace: 'fixture',
    policyRef: ref('commerce.inventory', 'source-provisioning-policy'),
    unitRef,
  },
  items: [
    enroll('PRODUCT', [createProductOperation, ...readinessOperations, provisionStockItemOperation]),
    enroll('PRICE', [priceOperation]),
    enroll('VARIANT', [variantSkuOperation, confirmGtinOperation]),
  ],
  priceSource: {
    ...policy,
    defaults: { commercialScope: { channelId: 'B2C', marketId: 'cz' }, unitBasis: { quantity: '1', unitRef } },
    groupPolicy: policy,
  },
  pricingSourceSystem: { ownerModuleId: 'external.symmy', sourceSystemRef: 'prices' },
  sourceRouteId: routeId,
});

const targetRef = (
  originalTarget: (typeof SymmyFixtureExecutionPlanSchema.Encoded)['items'][number]['effects'][number]['originalTarget'],
) => (originalTarget === undefined ? {} : { originalTarget });

// Stand in for the database's pin routine, retaining the real dependencies, commands and source identities.
const pinnedJob = (plan: SymmyFixtureExecutionPlan) => {
  const items = Schema.encodeSync(SymmyFixtureExecutionPlanSchema)(plan).items.map((item) => {
    const itemId = randomUUID();
    expect(item.unsupportedBranches ?? []).toHaveLength(0);
    return {
      effects: item.effects.map(({ operation, originalTarget, ...definition }) => ({
        ...definition,
        itemId,
        ref: {
          effectId: randomUUID(),
          mappingVersion: 'v1',
          occurrence: {
            occurrenceId: item.sourceOccurrenceId,
            record: { ...item.source, route: { integrationRouteId: routeId, tenantId } },
          },
          operation,
          ...targetRef(originalTarget),
          routeRevision: 'v1',
        },
      })),
      itemId,
      itemKey: item.itemKey,
    };
  });
  return Schema.decodeUnknownSync(SymmyExecutionJobSchema)({
    effects: items.flatMap(({ effects }) =>
      effects.map((effect) => ({ effect, outcome: null, state: 'planned', version: 0 })),
    ),
    jobId: '10000000-0000-4000-8000-000000000004',
    legalEntityId,
    mappingVersion: 'v1',
    originalPrincipalId: '10000000-0000-4000-8000-000000000002',
    plan: { items },
    routeId,
    routeKey: 'productsBatch',
    routeRevision: 'v1',
  });
};

interface OwnedOperation {
  readonly bulkActionKey: string | undefined;
  readonly bulkItemLimit: number | undefined;
  readonly operation: SymmyEffectAdapter['operation'];
  readonly settleUnsent?: NonNullable<SymmyBulkEffectAdapter['settleUnsent']>;
}
interface Delivery {
  readonly bulk: number;
  readonly job: SymmyExecutionJob;
  readonly single: number;
  readonly statements: number;
  readonly transactions: number;
}
const now = TestClock.withLive(Clock.currentTimeMillis);

type Run<E, R> = (job: SymmyExecutionJob, owned: readonly OwnedOperation[]) => Effect.Effect<Delivery, E, R>;
const variants = ['identifier', 'sku', 'sku+gtin'] as const;
type Variant = (typeof variants)[number];
/** The cut every new request is admitted in, and the larger one a repeated request may still be saved in. */
const cuts = [
  { split: true, unitItems: SYMMY_ADMISSION_UNIT_ITEMS },
  { split: false, unitItems: SYMMY_PRODUCT_UNIT_ITEMS },
] as const;
type Cut = (typeof cuts)[number];
/** Load, system eligibility, staff entry and the call of the next job. The end of a wave of bulk calls is read with its last answers. */
const DELIVERY_TRANSACTIONS = 4;
/** Claim, pins, and proof with answers. */
const BULK_CALL_TRANSACTIONS = 3;
/** Claim and outcomes of up to sixteen effects that need no call. */
const LOCAL_GROUP_TRANSACTIONS = 2;
/**
 * The products of an import: ones the owners do not hold yet, or ones they hold unchanged. Of the latter only the
 * creation and the prices are sent, and every other step of a bulk form ends without a call.
 */
const scenarios = [
  ...variants.map((variant) => ({ existing: false, variant })),
  { existing: true, variant: 'sku' as const },
];
type Scenario = (typeof scenarios)[number];
const settleUnchanged: OwnedOperation['settleUnsent'] = ({ effect }) =>
  Effect.succeed(
    Option.some({
      effectId: effect.ref.effectId,
      owner: effect.ref.operation.moduleId,
      status: 'accepted_no_change' as const,
    }),
  );
const sentForExisting: ReadonlySet<string> = new Set([
  createProductOperation.entrypointKey,
  priceOperation.entrypointKey,
]);

const variantFields = Effect.fnUntraced(function* fields(variant: Variant, sku: string, index: number) {
  if (variant === 'identifier') {
    return {};
  }
  if (variant === 'sku') {
    return { sku };
  }
  const digits = `200000000${String(index).padStart(3, '0')}`;
  const sum = digits
    .split('')
    .reduce((total, digit, position) => total + Number(digit) * (position % 2 === 0 ? 1 : 3), 0);
  const candidateJson = yield* encodeSymmyGtinCandidate(`${digits}${(10 - (sum % 10)) % 10}`);
  return { gtin: { candidateJson, effectiveAt: '2026-01-01T00:00:00.000Z' }, sku };
});

const ownedOperations = (
  job: SymmyExecutionJob,
  adapters: readonly SymmyEffectAdapter[],
  existing: boolean,
): readonly OwnedOperation[] => {
  const operations = new Map(
    job.effects.map(({ effect }) => [effect.ref.operation.entrypointKey, effect.ref.operation] as const),
  );
  return [...operations.values()].map((operation) => {
    const matches = adapters.filter(
      ({ operation: actual }) =>
        actual.entrypointKey === operation.entrypointKey &&
        actual.moduleId === operation.moduleId &&
        actual.schemaVersion === operation.schemaVersion,
    );
    expect(matches).toHaveLength(1);
    const bulk = matches[0]?.bulk;
    const owned = { bulkActionKey: bulk?.actionKey, bulkItemLimit: bulk?.itemLimit, operation };
    return existing && !sentForExisting.has(operation.entrypointKey)
      ? { ...owned, settleUnsent: settleUnchanged }
      : owned;
  });
};

const IMPORT_ROWS = 150;

const productJobs = Effect.fnUntraced(function* productJobs(
  variant: Variant,
  count: number,
  unitItems: number,
  receivedAt: DateTime.Utc,
) {
  const input = yield* Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    Effect.fnUntraced(function* row(index: number) {
      const identifier = { type: 'sku', value: `synthetic-${index}` };
      const prices = [
        { amount: '25', currencyCode: 'CZK' },
        ...groups.map(({ code }, i) => ({ amount: String(20 - i), currencyCode: 'CZK', priceGroupCode: code })),
      ];
      return {
        identifier,
        lifecycle: 'ACTIVE',
        name: identifier.value,
        unsupported: [],
        variants: [{ identifier, localized: [], prices, ...(yield* variantFields(variant, identifier.value, index)) }],
      };
    }),
  );
  const rows = yield* Schema.decodeUnknownEffect(SymmyProductRowsSchema)(input);
  return yield* Effect.forEach(
    symmyAdmissionUnits(rows, symmyProductPlanItems, unitItems),
    (unit, index) =>
      buildSymmyProductPlan({
        digest: (text) => Effect.succeed(createHash('sha256').update(text).digest('hex')),
        idempotencyKey: `synthetic-${index}`,
        legalEntityId,
        priceGroups: groups,
        receivedAt,
        route: { mappingVersion: 'v1', routeId },
        rows: unit,
        template,
        tenantId,
      }).pipe(Effect.flatMap(Effect.fromOption), Effect.map(pinnedJob)),
    { concurrency: 1 },
  );
});

export const smallPricedProductJob = Effect.fnUntraced(function* smallPricedProductJob() {
  const layer = SymmyCatalogPricingInventoryAdaptersLive.pipe(Layer.provide(NodeCrypto.layer));
  const { adapters } = Context.get(yield* Layer.build(layer), SymmyCatalogPricingInventoryAdapters);
  const jobs = yield* productJobs('sku', 2, SYMMY_ADMISSION_UNIT_ITEMS, yield* DateTime.now);
  expect(jobs).toHaveLength(1);
  const [job] = jobs;
  assert.isDefined(job);
  return { groups, job, owned: ownedOperations(job, adapters, false) };
});

/** Real admission split, planner, adapter registrations, scheduler and projection; simulated persistence and owner replies. */
const measure = Effect.fnUntraced(function* measure<E, R>(run: Run<E, R>, { existing, variant }: Scenario, cut: Cut) {
  const layer = SymmyCatalogPricingInventoryAdaptersLive.pipe(Layer.provide(NodeCrypto.layer));
  const { adapters } = Context.get(yield* Layer.build(layer), SymmyCatalogPricingInventoryAdapters);
  const receivedAt = yield* DateTime.now;
  const started = yield* now;
  const jobs = yield* productJobs(variant, IMPORT_ROWS, cut.unitItems, receivedAt);
  expect(jobs.length > 1).toBe(cut.split);
  const planned = yield* now;
  const byOperation = new Map<string, { bulk: Set<string>; single: number }>();
  const completed = new Set<string>();
  const work = { bulk: 0, local: 0, single: 0, statements: 0, transactions: 0 };
  for (const job of jobs) {
    const owned = ownedOperations(job, adapters, existing);
    const result = yield* run(job, owned);
    for (const { bulkItemLimit = 1, operation, settleUnsent } of owned) {
      const effects = job.effects.filter(
        ({ effect }) => effect.ref.operation.entrypointKey === operation.entrypointKey,
      );
      work.local += settleUnsent === undefined ? 0 : Math.ceil(effects.length / bulkItemLimit);
    }
    for (const { effect, ownerCall } of result.job.effects) {
      const key = effect.ref.operation.entrypointKey;
      const calls = byOperation.get(key) ?? { bulk: new Set<string>(), single: 0 };
      const bulk = Option.getOrUndefined(ownerCall ?? Option.none());
      if (bulk === undefined) {
        calls.single += 1;
      } else {
        calls.bulk.add(bulk.idempotencyKey);
      }
      byOperation.set(key, calls);
    }
    work.bulk += result.bulk;
    work.single += result.single;
    work.statements += result.statements;
    work.transactions += result.transactions;
    const projection = yield* projectSymmyExecutionJob(result.job);
    expect(projection.phase).toBe('completed_all');
    const byId = new Map(job.effects.map(({ effect }) => [effect.ref.effectId, effect]));
    for (const item of projection.items) {
      const prices: string[] = [];
      let record: string | undefined;
      for (const outcome of item.effects) {
        if (outcome.status !== 'accepted_change' && !(existing && outcome.status === 'accepted_no_change')) {
          return yield* Effect.die('Unexpected synthetic outcome');
        }
        const effect = byId.get(outcome.effectId);
        assert.isDefined(effect);
        if (effect.ref.operation.entrypointKey === createProductOperation.entrypointKey) {
          record = effect.ref.occurrence.record.sourceRecordId;
        }
        const group = Match.value(effect.intent).pipe(
          Match.when({ _tag: 'CatalogProductDependentEffect', request: { _tag: 'DefinePrice' } }, ({ request }) => {
            const selector = request.payload.identityKey.priceGroupSelector;
            return selector.kind === 'NO_GROUP' ? 'base' : selector.priceGroupRef.resourceId;
          }),
          Match.option,
        );
        prices.push(...Option.toArray(group));
      }
      expect(prices.toSorted()).toEqual(
        ['base', ...groups.map(({ priceGroupRef }) => priceGroupRef.resourceId)].toSorted(),
      );
      if (record !== undefined) {
        completed.add(record);
      }
    }
  }
  expect(completed.size).toBe(IMPORT_ROWS);
  if (work.single === 0) {
    expect(work.transactions).toBe(
      work.bulk * BULK_CALL_TRANSACTIONS + work.local * LOCAL_GROUP_TRANSACTIONS + jobs.length * DELIVERY_TRANSACTIONS,
    );
  }
  const summary = {
    benchmark: 'synthetic-product-worker',
    byOperation: Object.fromEntries(
      [...byOperation].map(([key, { bulk, single }]) => [key, { bulk: bulk.size, single }]),
    ),
    completedDistinct: completed.size,
    existing,
    jobs: jobs.length,
    planMs: planned - started,
    simulated: work,
    unitItems: cut.unitItems,
    variant,
    workerMs: (yield* now) - planned,
  };
  yield* Effect.sync(() => {
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  });
  return yield* Effect.void;
});

export const measureProductThroughput = <E, R>(run: Run<E, R>) =>
  Effect.forEach(
    cuts.flatMap((cut) => scenarios.map((scenario) => ({ cut, scenario }))),
    ({ cut, scenario }) => measure(run, scenario, cut),
    { concurrency: 1, discard: true },
  );
