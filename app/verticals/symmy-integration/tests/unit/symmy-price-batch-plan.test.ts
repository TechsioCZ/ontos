import { DateTime, Effect, Option, Result, Schema } from 'effect';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { describe, expect, it } from 'effect-rstest';

import { AdmitSymmyJobPayloadSchema } from '../../shared/domain/symmy-job-admission.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyPriceBatchSchema, SymmyPriceFactsSchema } from '../../shared/domain/symmy-price-batch.ts';
import { buildSymmyPriceBatchPlan } from '../../src/persistence/symmy-price-batch-plan.ts';
import {
  currentPriceFact,
  decodeTemplate,
  digest,
  enroll,
  existingPriceRef,
  factsOf,
  legalEntityId,
  listFact,
  priceDefineOf,
  priceKeepOf,
  priceReviseOf,
  otherTenantId,
  priceDefine,
  priceGroupRef,
  priceRevise,
  row,
  template,
  templateInput,
  tenantId,
  tenantOf,
  unitRef,
  variantFact,
} from './symmy-price.fixtures.ts';

const code = 'wholesale';
const facts = factsOf({
  lists: [listFact(code)],
  variants: [variantFact('SKU-1', '7'), variantFact('SKU-2', '8')],
});
const held = factsOf({ ...facts, prices: [currentPriceFact('7')] });
const batchOf = (...prices: readonly unknown[]) =>
  Schema.decodeUnknownSync(SymmyPriceBatchSchema)({ priceListCode: code, prices });
const build = (
  batch: ReturnType<typeof batchOf>,
  overrides: {
    readonly facts?: ReturnType<typeof factsOf>;
    readonly idempotencyKey?: string;
    readonly legalEntityId?: string;
    readonly template?: SymmyFixtureExecutionPlan;
    readonly tenantId?: string;
    readonly withoutLegalEntity?: boolean;
  } = {},
) =>
  buildSymmyPriceBatchPlan({
    batch,
    digest,
    facts: overrides.facts ?? facts,
    idempotencyKey: overrides.idempotencyKey ?? 'price-key-1',
    legalEntityId: overrides.withoutLegalEntity === true ? undefined : (overrides.legalEntityId ?? legalEntityId),
    receivedAt: DateTime.makeUnsafe('2026-01-01T12:00:00.000Z'),
    template: overrides.template ?? template,
    tenantId: tenantOf(overrides.tenantId ?? tenantId),
  });
const itemsOf = (plan: Option.Option<SymmyFixtureExecutionPlan>) => Option.getOrThrow(plan).items;
const firstRecord = (plan: Option.Option<SymmyFixtureExecutionPlan>) => itemsOf(plan)[0]?.source.sourceRecordId;

describe('Symmy price batch plan from the ERP body', () => {
  it.effect('defines a price the list does not hold, at the route scope and unit, from the first admission', () =>
    Effect.gen(function* defines() {
      const [item] = itemsOf(yield* build(batchOf(row('SKU-1'))));
      const [effect] = item?.effects ?? [];
      expect(effect?.operation).toEqual(priceDefine);
      expect(effect?.dependsOn).toBeUndefined();
      expect(priceDefineOf(effect)).toMatchObject({
        payload: {
          effectiveFrom: '2026-01-01T12:00:00.000Z',
          identityKey: {
            catalogSelection: { variantRef: variantFact('SKU-1', '7').variantRef },
            commercialScope: { channelId: 'B2B', marketId: 'cz-market', sellingLegalEntityId: legalEntityId },
            currencyCode: 'CZK',
            priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef },
            unitBasis: { quantity: '1', unitRef },
          },
          monetaryAmount: { amount: '25.50', currencyCode: 'CZK' },
          sourceAssertion: {
            lineage: { kind: 'INITIAL' },
            sourceRecord: { sourceRecordVersion: '1', sourceSystem: templateInput.pricingSourceSystem },
          },
        },
      });
    }),
  );

  it.effect('keeps one define correlation per source record across keys, so a repeated define is a replay', () =>
    Effect.gen(function* stable() {
      const batch = batchOf(row('SKU-1'));
      const first = itemsOf(yield* build(batch));
      const second = itemsOf(yield* build(batch, { idempotencyKey: 'price-key-2' }));
      const recordId = first[0]?.source.sourceRecordId ?? '';
      expect(second[0]?.source.sourceRecordId).toBe(recordId);
      const correlation = `initial:${recordId.slice('symmy-price:'.length)}`;
      for (const [item] of [first, second]) {
        expect(priceDefineOf(item?.effects[0])).toMatchObject({
          payload: { sourceAssertion: { sourceRecord: { sourceChangeCorrelation: correlation } } },
        });
      }
    }),
  );

  it.effect('revises a price the list holds, fenced by the revision the owners held', () =>
    Effect.gen(function* revises() {
      const [item] = itemsOf(yield* build(batchOf(row('SKU-1', '30')), { facts: held }));
      const [effect] = item?.effects ?? [];
      expect(effect?.operation).toEqual(priceRevise);
      expect(effect?.originalTarget).toEqual(existingPriceRef);
      expect(item?.source.sourceRecordId).toBe('symmy-price:existing-record');
      expect(priceReviseOf(effect)).toMatchObject({
        payload: {
          effectiveFrom: '2026-01-01T12:00:00.000Z',
          expectedCurrent: {
            priceRef: existingPriceRef,
            revision: 2,
            revisionId: '44444444-4444-4444-8444-444444444444',
            scheduleRevision: 3,
          },
          intent: 'VALUE_ONLY_CURRENT',
          monetaryAmount: { amount: '30', currencyCode: 'CZK' },
          sourceAssertion: {
            lineage: { kind: 'SUPERSESSION', supersededSourceAssertionId: '55555555-5555-4555-8555-555555555555' },
          },
        },
        priceGroupRef,
      });
    }),
  );

  it.effect.each(['25.5', '25.50', '25.500'])('keeps a price sent again at the same amount, written as %s', (amount) =>
    Effect.gen(function* unchanged() {
      const [item] = itemsOf(yield* build(batchOf(row('SKU-1', amount)), { facts: held }));
      const [effect] = item?.effects ?? [];
      expect(effect?.operation).toEqual(priceRevise);
      expect(effect?.originalTarget).toEqual(existingPriceRef);
      expect(priceReviseOf(effect)).toBeNull();
      expect(priceKeepOf(effect)).toMatchObject({
        priceGroupRef,
        priceRef: existingPriceRef,
        sourceRecord: {
          sourceRecordRef: 'symmy-price:existing-record',
          sourceSystem: templateInput.pricingSourceSystem,
        },
      });
    }),
  );

  it.effect('takes a whole amount and its decimal form as the same amount', () =>
    Effect.gen(function* whole() {
      const facts25 = factsOf({ ...facts, prices: [currentPriceFact('7', '25')] });
      const [item] = itemsOf(yield* build(batchOf(row('SKU-1', '25.00')), { facts: facts25 }));
      expect(priceKeepOf(item?.effects[0])).not.toBeNull();
    }),
  );

  it.effect('defines the price in a currency the list does not hold it in, whatever the amount', () =>
    Effect.gen(function* otherCurrency() {
      const [item] = itemsOf(yield* build(batchOf({ ...row('SKU-1'), currencyCode: 'EUR' }), { facts: held }));
      expect(priceKeepOf(item?.effects[0])).toBeNull();
      expect(priceDefineOf(item?.effects[0])).not.toBeNull();
    }),
  );

  it.effect('writes nothing for a later-dated change of a current amount, and says so', () =>
    Effect.gen(function* later() {
      const [item] = itemsOf(
        yield* build(batchOf({ ...row('SKU-1', '30'), effectiveFrom: '2026-06-01T00:00:00.000Z' }), { facts: held }),
      );
      expect(item?.effects).toEqual([]);
      expect(item?.unsupportedBranches).toEqual([{ branchKey: 'price', kind: 'PriceHint' }]);
    }),
  );

  it.effect('gives a stock card without a variant its own unwritten item and plans the rest', () =>
    Effect.gen(function* unknownSku() {
      const items = itemsOf(yield* build(batchOf(row('SKU-1'), row('MISSING'), row('SKU-2'))));
      expect(items.map(({ itemKey }) => itemKey)).toEqual(['price-0', 'price-1', 'price-2']);
      expect(items.map(({ effects }) => effects.length)).toEqual([1, 0, 1]);
      expect(items[1]?.unsupportedBranches).toEqual([{ branchKey: 'price', kind: 'PriceHint' }]);
    }),
  );

  it.effect('gives the price of two companies two source records, and one per list scope', () =>
    Effect.gen(function* qualifies() {
      const batch = batchOf(row('SKU-1'));
      const first = firstRecord(yield* build(batch));
      const otherCompany = firstRecord(yield* build(batch, { legalEntityId: '88888888-8888-4888-8888-888888888888' }));
      expect(otherCompany).not.toBe(first);
    }),
  );

  it.effect('derives the same plan for the same Idempotency-Key', () =>
    Effect.gen(function* derives() {
      const batch = batchOf(row('SKU-1'), row('SKU-2'));
      expect(itemsOf(yield* build(batch))).toEqual(itemsOf(yield* build(batch)));
    }),
  );

  it.effect('admits no plan for a list the facts do not hold, or one of another tenant', () =>
    Effect.gen(function* denies() {
      expect(Option.isNone(yield* build(batchOf(row('SKU-1')), { facts: factsOf({}) }))).toBe(true);
      expect(Option.isNone(yield* build(batchOf(row('SKU-1')), { tenantId: otherTenantId }))).toBe(true);
    }),
  );

  it.effect('admits no plan for a route that cannot write what the prices need', () =>
    Effect.gen(function* denies() {
      const defineOnly = decodeTemplate({
        ...templateInput,
        items: [enroll('PRICE', 'price-enrollment', priceDefine)],
      });
      const reviseOnly = decodeTemplate({
        ...templateInput,
        items: [enroll('PRICE', 'price-enrollment', priceRevise)],
      });
      const { defaults: _defaults, ...grantOnly } = templateInput.priceSource;
      const { priceSource: _grant, ...withoutGrant } = templateInput;
      const { pricingSourceSystem: _system, ...withoutSystem } = templateInput;
      const batch = batchOf(row('SKU-1'));
      expect(Option.isSome(yield* build(batch, { template: defineOnly }))).toBe(true);
      expect(Option.isNone(yield* build(batch, { facts: held, template: defineOnly }))).toBe(true);
      expect(Option.isNone(yield* build(batch, { template: reviseOnly }))).toBe(true);
      expect(
        Option.isNone(yield* build(batch, { template: decodeTemplate({ ...templateInput, priceSource: grantOnly }) })),
      ).toBe(true);
      expect(Option.isNone(yield* build(batch, { template: decodeTemplate(withoutGrant) }))).toBe(true);
      expect(Option.isNone(yield* build(batch, { template: decodeTemplate(withoutSystem) }))).toBe(true);
      expect(Option.isNone(yield* build(batch, { withoutLegalEntity: true }))).toBe(true);
    }),
  );
});

describe('Symmy price batch admission payload', () => {
  const parse = Schema.decodeUnknownResult(AdmitSymmyJobPayloadSchema, { onExcessProperty: 'error' });
  const priceBatch = Schema.encodeSync(SymmyPriceBatchSchema)(batchOf(row('SKU-1')));
  const priceFacts = Schema.encodeSync(SymmyPriceFactsSchema)(held);
  const admission = { idempotencyKey: 'price-key', priceBatch, priceFacts, routeKey: 'priceListPricesBatch' };

  it('admits the batch with its facts only on the prices route', () => {
    expect(Result.isSuccess(parse(admission))).toBe(true);
    expect(Result.isFailure(parse({ ...admission, routeKey: 'priceListsBatchUpsert' }))).toBe(true);
    expect(Result.isFailure(parse({ ...admission, routeKey: 'productsBatch' }))).toBe(true);
  });

  it('refuses a batch without facts, facts without a batch, a code, a fixture, a plan or a wrong size', () => {
    const { priceFacts: _facts, ...withoutFacts } = admission;
    const { priceBatch: _batch, ...withoutBatch } = admission;
    expect(Result.isFailure(parse(withoutFacts))).toBe(true);
    expect(Result.isFailure(parse(withoutBatch))).toBe(true);
    expect(Result.isFailure(parse({ ...admission, code: 'price-list' }))).toBe(true);
    expect(Result.isFailure(parse({ ...admission, fixtureId: 'fixture-safe' }))).toBe(true);
    expect(Result.isFailure(parse({ ...admission, contractVersion: 'INTERNAL_C14' }))).toBe(true);
    expect(Result.isFailure(parse({ ...admission, priceBatch: { ...priceBatch, prices: [] } }))).toBe(true);
    expect(
      Result.isFailure(
        parse({
          ...admission,
          priceBatch: {
            ...priceBatch,
            prices: Array.from({ length: SYMMY_BATCH_MAX_PLAN_ITEMS + 1 }, () => priceBatch.prices[0]),
          },
        }),
      ),
    ).toBe(true);
  });
});
