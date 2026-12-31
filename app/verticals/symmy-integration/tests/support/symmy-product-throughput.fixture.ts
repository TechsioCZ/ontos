import { createHash, randomUUID } from 'node:crypto';

import { NodeCrypto } from '@effect/platform-node';
import { Clock, Context, DateTime, Effect, Layer, Match, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { assert, expect } from 'effect-rstest';

import {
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
import type { SymmyEffectAdapter } from '../../src/services/symmy-job-worker.service.ts';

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

const ownedOperations = (job: SymmyExecutionJob, adapters: readonly SymmyEffectAdapter[]) => {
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
    return { bulkActionKey: bulk?.actionKey, bulkItemLimit: bulk?.itemLimit, operation };
  });
};

/** Real admission split, planner, adapter registrations, scheduler and projection; simulated persistence and owner replies. */
const measure = Effect.fnUntraced(function* measure<E, R>(run: Run<E, R>, variant: Variant) {
  const layer = SymmyCatalogPricingInventoryAdaptersLive.pipe(Layer.provide(NodeCrypto.layer));
  const { adapters } = Context.get(yield* Layer.build(layer), SymmyCatalogPricingInventoryAdapters);
  const receivedAt = yield* DateTime.now;
  const started = yield* now;
  const input = yield* Effect.forEach(
    Array.from({ length: 150 }, (_, index) => index),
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
  const jobs = yield* Effect.forEach(
    symmyAdmissionUnits(rows, symmyProductPlanItems, SYMMY_PRODUCT_UNIT_ITEMS),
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
  expect(jobs).toHaveLength(1);
  const planned = yield* now;
  const byOperation = new Map<string, { bulk: Set<string>; single: number }>();
  const completed = new Set<string>();
  const work = { bulk: 0, single: 0, statements: 0, transactions: 0 };
  for (const job of jobs) {
    const result = yield* run(job, ownedOperations(job, adapters));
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
        if (outcome.status !== 'accepted_change') {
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
  expect(completed.size).toBe(rows.length);
  const summary = {
    benchmark: 'synthetic-product-worker',
    byOperation: Object.fromEntries(
      [...byOperation].map(([key, { bulk, single }]) => [key, { bulk: bulk.size, single }]),
    ),
    completedDistinct: completed.size,
    jobs: jobs.length,
    planMs: planned - started,
    simulated: work,
    variant,
    workerMs: (yield* now) - planned,
  };
  yield* Effect.sync(() => {
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  });
  return yield* Effect.void;
});

export const measureProductThroughput = <E, R>(run: Run<E, R>) =>
  Effect.forEach(variants, (variant) => measure(run, variant), {
    concurrency: 1,
    discard: true,
  });
