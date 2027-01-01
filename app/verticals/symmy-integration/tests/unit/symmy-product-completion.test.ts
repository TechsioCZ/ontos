import { randomUUID } from 'node:crypto';
import { Context, Effect, Logger, Option, References, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { SymmyExecutionJobSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyExecutionJob } from '../../shared/domain/symmy-job-execution.ts';
import { priceOperation } from '../../src/persistence/symmy-price-list-plan.ts';
import { createProductOperation } from '../../src/persistence/symmy-product-plan.ts';
import { observeProductCompletion } from '../../src/services/symmy-product-completion.ts';

const tenantId = randomUUID();
const routeId = randomUUID();
const legalEntityId = randomUUID();
const ref = (moduleId: string, kind: string) => ({
  moduleId,
  resourceId: randomUUID(),
  resourceType: `${moduleId}.${kind}`,
  tenantId,
});
const group = () => ref('pricing.price-group-catalog', 'price-group');
const groups = [group(), group(), group()];
const time = '2026-01-01T00:00:00.000Z';
const unitBasis = { quantity: '1', unitRef: ref('commerce.catalog', 'product-unit') };
const monetaryAmount = { amount: '25', currencyCode: 'CZK' };
const product = ref('commerce.catalog', 'product');
const item = (index: number, position: number, recordId: string) => {
  const itemKey = `product-${index}`;
  const itemId = randomUUID();
  const price = position > 0;
  const operation = price ? priceOperation : createProductOperation;
  const priceGroupRef = groups[position - 2];
  const sourceRecordRef = `${recordId}-${position}`;
  const parent = { effectKey: 'product-create', itemKey };
  const intent = price
    ? {
        _tag: 'CatalogProductDependentEffect',
        parent,
        request: {
          _tag: 'DefinePrice',
          payload: {
            effectiveFrom: time,
            identityKey: {
              commercialScope: { channelId: 'B2C', marketId: 'cz', sellingLegalEntityId: legalEntityId },
              currencyCode: 'CZK',
              priceGroupSelector:
                priceGroupRef === undefined ? { kind: 'NO_GROUP' } : { kind: 'PRICE_GROUP', priceGroupRef },
              unitBasis,
            },
            monetaryAmount,
            priceRef: ref('commerce.pricing', 'price'),
            reason: 'fixture',
            sourceAssertion: {
              lineage: { kind: 'INITIAL' },
              mapping: { mappingContractRef: 'source', mappingContractVersion: '1' },
              originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis },
              sourceAssertionId: randomUUID(),
              sourceAuthority: { sourceAuthorityRef: 'test', sourceAuthorityVersion: '1' },
              sourceRecord: {
                sourceChangeCorrelation: 'fixture',
                sourceRecordRef,
                sourceRecordVersion: '1',
                sourceSystem: { ownerModuleId: 'external.symmy', sourceSystemRef: 'prices' },
              },
              timing: { importedAt: time, ownerBusinessEffectiveAt: time, sourceEffectiveAt: time },
            },
          },
        },
      }
    : {
        _tag: 'CatalogCreateProduct',
        payload: {
          name: 'private',
          sourceCorrelation: {
            issuerId: 'fixture',
            mappingRevision: '1',
            recordId,
            recordNamespace: 'fixture',
            routeScope: routeId,
          },
        },
      };
  const record = {
    entityKind: price ? 'PRICE' : 'PRODUCT',
    issuerId: 'fixture',
    route: { integrationRouteId: routeId, tenantId },
    sourceNamespace: 'fixture',
    sourceRecordId: price ? sourceRecordRef : recordId,
  };
  const effect = {
    dependsOn: price ? [parent] : [],
    effectKey: price ? 'price-define' : 'product-create',
    intent,
    itemId,
    ref: {
      effectId: randomUUID(),
      mappingVersion: '1',
      occurrence: { occurrenceId: randomUUID(), record },
      operation,
      routeRevision: '1',
    },
  };
  return { effects: [effect], itemId, itemKey: price ? `${itemKey}-variant-0-price-${position}` : itemKey };
};
// Five terminal rows: a changed product and its duplicate, a denied price, one missing group and a no-change replay.
const items = ['private', 'private', 'denied', 'short', 'existing'].flatMap((record, i) =>
  Array.from({ length: i === 3 ? 4 : 5 }, (_, j) => item(i, j, record)),
);
const outcomeAt = (index: number) => {
  if (index >= 5 && index < 10) {
    return { originalStatus: 'accepted_change', status: 'duplicate' };
  }
  if (index === 14) {
    return { status: 'denied' };
  }
  return { status: index >= 19 ? 'accepted_no_change' : 'accepted_change' };
};
const after = Schema.decodeUnknownSync(SymmyExecutionJobSchema)({
  effects: items
    .flatMap(({ effects }) => effects)
    .map((effect, index) => ({
      effect,
      outcome: {
        effectId: effect.ref.effectId,
        owner: effect.ref.operation.moduleId,
        ...outcomeAt(index),
      },
      ownerReceipt:
        index === 0 || index === 5
          ? {
              _tag: 'ProductCreated',
              actionInvocationId: randomUUID(),
              initialVariantRef: ref('commerce.catalog', 'variant'),
              productRef: product,
            }
          : null,
      state: 'settled',
      version: 2,
    })),
  jobId: randomUUID(),
  legalEntityId,
  mappingVersion: '1',
  originalPrincipalId: randomUUID(),
  plan: { items },
  routeId,
  routeKey: 'productsBatch',
  routeRevision: '1',
});
const before: SymmyExecutionJob = {
  ...after,
  effects: after.effects.map((saved, index) =>
    index === 0 ? saved : { ...saved, outcome: Option.none(), state: 'planned' },
  ),
};
const open = before.effects.length - 1;
class Ledger extends Map<string, SymmyExecutionJob['effects'][number]> {
  reads = 0;
  constructor(job: SymmyExecutionJob) {
    super(job.effects.map((saved) => [saved.effect.ref.effectId, saved] as const));
  }
  override get(key: string) {
    this.reads += 1;
    return super.get(key);
  }
}

it.effect('credits only the delivery closing the job; no retry, rollback, partial wave or ambient data', () =>
  Effect.gen(function* observe() {
    const entries: unknown[] = [];
    const logger = Logger.make(({ fiber, message }) =>
      entries.push({
        annotations: Context.get(fiber.context, References.CurrentLogAnnotations),
        message,
        spans: Context.get(fiber.context, References.CurrentLogSpans),
      }),
    );
    const record = (start: SymmyExecutionJob, finish: Ledger, settlements: number) =>
      observeProductCompletion(start, finish, settlements).pipe(
        Effect.annotateLogs('private', tenantId),
        Effect.withLogSpan('private'),
        Effect.provideService(References.CurrentLoggers, new Set([logger])),
      );
    const committed = new Ledger(after);
    yield* record(before, committed, 0);
    yield* record(before, new Ledger(before), open);
    yield* record(before, committed, open - 1);
    yield* record(before, committed, open);
    yield* record(after, committed, 0);
    expect(committed.reads).toBe(after.effects.length);
    expect(entries).toEqual([
      {
        annotations: {},
        message: [
          {
            acceptedRows: 4,
            distinctAcceptedCatalogProductsWithReceiptAndFourAcceptedPricesInJob: 1,
            distinctAcceptedCatalogProductsWithReceiptInJob: 1,
            distinctAcceptedSourcesInJob: 3,
            distinctAcceptedSourcesWithFourAcceptedPricesInJob: 2,
            distinctAcceptedSourcesWithFourChangedPricesInJob: 1,
            event: 'symmy.products.job_terminal',
            persistedPriceReadback: 'unavailable',
            terminalJobs: 1,
            terminalRows: 5,
          },
        ],
        spans: [],
      },
    ]);
  }),
);

it.effect('does not fail the job when the telemetry sink fails', () =>
  Effect.gen(function* failingSink() {
    let attempts = 0;
    const logger = Logger.make(() => {
      attempts += 1;
      throw new Error('test sink unavailable');
    });
    yield* observeProductCompletion(before, new Ledger(after), open).pipe(
      Effect.provideService(References.CurrentLoggers, new Set([logger])),
    );
    expect(attempts).toBe(1);
  }),
);
