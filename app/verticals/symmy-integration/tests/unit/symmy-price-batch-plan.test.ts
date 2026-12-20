import { DateTime, Effect, Option, Result, Schema } from 'effect';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { describe, expect, it } from 'effect-rstest';

import { AdmitSymmyJobPayloadSchema } from '../../shared/domain/symmy-job-admission.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyPriceBatchSchema, SymmyPriceFactsSchema } from '../../shared/domain/symmy-price-batch.ts';
import { buildSymmyPriceBatchPlan } from '../../src/persistence/symmy-price-batch-plan.ts';
import {
  currentPriceFact,
  currentRevisionId,
  decodeTemplate,
  digest,
  enroll,
  existingPriceRef,
  factsOf,
  futureRevisionId,
  legalEntityId,
  listFact,
  noCurrentPriceFact,
  priceDefineOf,
  priceKeepOf,
  priceReviseOf,
  provenance,
  sourceAssertionId,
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
        identity: { priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef } },
        payload: {
          effectiveFrom: '2026-01-01T12:00:00.000Z',
          expectedCurrent: {
            priceRef: existingPriceRef,
            revision: 2,
            revisionId: currentRevisionId,
            scheduleRevision: 3,
          },
          intent: 'VALUE_ONLY_CURRENT',
          monetaryAmount: { amount: '30', currencyCode: 'CZK' },
          sourceAssertion: {
            lineage: { kind: 'SUPERSESSION', supersededSourceAssertionId: '55555555-5555-4555-8555-555555555555' },
          },
        },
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
        identity: { priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef } },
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

  const future = '2026-06-01T00:00:00.000Z';
  const futureRow = (amount: string) => ({ ...row('SKU-1', amount), effectiveFrom: future });
  const scheduled = factsOf({
    ...facts,
    prices: [
      currentPriceFact('7', '25.50', {
        current: { effectiveTo: future },
        future: [{ amount: '30', effectiveFrom: future, revision: 3, revisionId: futureRevisionId }],
      }),
    ],
  });
  const reviseOf = Effect.fn('test.reviseOf')(function* reviseOf(
    batch: ReturnType<typeof batchOf>,
    holding: ReturnType<typeof factsOf>,
  ) {
    const [item] = itemsOf(yield* build(batch, { facts: holding }));
    return priceReviseOf(item?.effects[0]);
  });

  it.effect('schedules a later-dated amount of a price that exists, after the revision before it', () =>
    Effect.gen(function* schedules() {
      expect(yield* reviseOf(batchOf(futureRow('30')), held)).toMatchObject({
        payload: {
          effectivePeriod: { effectiveFrom: future, effectiveTo: null },
          expectedScheduleRevision: 3,
          intent: 'SCHEDULE_REVISION',
          monetaryAmount: { amount: '30', currencyCode: 'CZK' },
          sourceAssertion: {
            lineage: { kind: 'SUPERSESSION', supersededSourceAssertionId: sourceAssertionId },
            timing: { ownerBusinessEffectiveAt: future },
          },
        },
      });
    }),
  );

  it.effect('keeps a later-dated amount sent again and restates one sent with another amount', () =>
    Effect.gen(function* resent() {
      const [kept] = itemsOf(yield* build(batchOf(futureRow('30.00')), { facts: scheduled }));
      expect(priceKeepOf(kept?.effects[0])).toMatchObject({ revisionId: futureRevisionId });
      expect(yield* reviseOf(batchOf(futureRow('31')), scheduled)).toMatchObject({
        payload: {
          intent: 'CORRECT_REVISION',
          monetaryAmount: { amount: '31' },
          sourceAssertion: {
            lineage: { correctedSourceAssertionId: sourceAssertionId, kind: 'CORRECTION' },
            timing: { ownerBusinessEffectiveAt: future },
          },
          targetRevisionId: futureRevisionId,
        },
      });
    }),
  );

  it.effect('revises the amount in force under a scheduled one from the admission', () =>
    Effect.gen(function* underScheduled() {
      expect(yield* reviseOf(batchOf(row('SKU-1', '27')), scheduled)).toMatchObject({
        payload: {
          effectiveFrom: '2026-01-01T12:00:00.000Z',
          expectedCurrent: { effectivePeriod: { effectiveTo: future }, revisionId: currentRevisionId },
          intent: 'VALUE_ONLY_CURRENT',
        },
      });
    }),
  );

  it.effect.each([
    [
      'another source',
      provenance('1', { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'manual' }),
      { kind: 'SUPERSESSION', supersededSourceAssertionId: sourceAssertionId },
    ],
    ['no source assertion', { kind: 'NO_SOURCE_ASSERTION' }, { kind: 'INITIAL' }],
  ] as const)('overwrites a price written by %s under its own record', ([, held25, lineage]) =>
    Effect.gen(function* overwrites() {
      const holding = factsOf({
        ...facts,
        prices: [currentPriceFact('7', '25.50', { current: { provenance: held25 } })],
      });
      const revision = yield* reviseOf(batchOf(row('SKU-1', '30')), holding);
      expect(revision).toMatchObject({ payload: { sourceAssertion: { lineage } } });
      expect(JSON.stringify(revision)).not.toContain('symmy-price:existing-record');
      const [kept] = itemsOf(yield* build(batchOf(row('SKU-1')), { facts: holding }));
      expect(priceKeepOf(kept?.effects[0])).not.toBeNull();
    }),
  );

  it.effect('asserts an amount with VAT as tax inclusive, the net amount staying canonical', () =>
    Effect.gen(function* vat() {
      const gross = { ...row('SKU-1'), amountWithVat: '30.86' };
      const [defined] = itemsOf(yield* build(batchOf(gross)));
      expect(priceDefineOf(defined?.effects[0])).toMatchObject({
        payload: {
          monetaryAmount: { amount: '25.50' },
          sourceAssertion: {
            originalAssertion: { monetaryAmount: { amount: '30.86' }, monetaryBoundary: 'TAX_INCLUSIVE' },
            preTaxNormalization: {
              authority: templateInput.priceSource.sourceAuthority,
              normalizedMonetaryAmount: { amount: '25.50' },
            },
            sourceRecord: { sourceRecordVersion: '1;vat=30.86' },
          },
        },
      });
    }),
  );

  it.effect('keeps a price sent again with the same amount with VAT and restates a changed or dropped one', () =>
    Effect.gen(function* resentVat() {
      const holding = factsOf({
        ...facts,
        prices: [currentPriceFact('7', '25.50', { current: { provenance: provenance('occurrence;vat=30.86') } })],
      });
      const [kept] = itemsOf(yield* build(batchOf({ ...row('SKU-1'), amountWithVat: '30.860' }), { facts: holding }));
      expect(priceKeepOf(kept?.effects[0])).not.toBeNull();
      for (const changed of [{ ...row('SKU-1'), amountWithVat: '31.11' }, row('SKU-1')]) {
        expect(yield* reviseOf(batchOf(changed), holding)).toMatchObject({
          payload: {
            intent: 'CORRECT_REVISION',
            monetaryAmount: { amount: '25.50' },
            targetRevisionId: currentRevisionId,
          },
        });
      }
    }),
  );

  it('refuses an amount with VAT below the amount without it', () => {
    expect(() => batchOf({ ...row('SKU-1'), amountWithVat: '25.49' })).toThrow(
      'amountWithVat cannot be lower than amount',
    );
  });

  it.effect.each([
    ['a retired price', { previous: { effectiveTo: '2026-01-01T01:00:00.000Z' } }, batchOf(row('SKU-1'))],
    [
      'a price that only starts later',
      { future: [{ effectiveFrom: '2026-09-01T00:00:00.000Z' }] },
      batchOf(row('SKU-1')),
    ],
  ] as const)('states a current amount for %s from the admission', ([, held25, batch]) =>
    Effect.gen(function* opens() {
      const holding = factsOf({ ...facts, prices: [noCurrentPriceFact('7', held25)] });
      expect(yield* reviseOf(batch, holding)).toMatchObject({
        payload: {
          effectiveFrom: '2026-01-01T12:00:00.000Z',
          expectedScheduleRevision: 3,
          intent: 'OPEN_PERIOD',
          monetaryAmount: { amount: '25.50', currencyCode: 'CZK' },
          sourceAssertion: {
            lineage: { kind: 'SUPERSESSION', supersededSourceAssertionId: sourceAssertionId },
            timing: { ownerBusinessEffectiveAt: '2026-01-01T12:00:00.000Z' },
          },
        },
      });
    }),
  );

  it.effect('writes a future date of a price with nothing in force, before or after its scheduled start', () =>
    Effect.gen(function* dated() {
      const retired = factsOf({
        ...facts,
        prices: [noCurrentPriceFact('7', { previous: { effectiveTo: '2026-01-01T01:00:00.000Z' } })],
      });
      const onlyLater = factsOf({
        ...facts,
        prices: [noCurrentPriceFact('7', { future: [{ effectiveFrom: '2026-09-01T00:00:00.000Z' }] })],
      });
      expect(yield* reviseOf(batchOf(futureRow('30')), retired)).toMatchObject({
        payload: { effectivePeriod: { effectiveFrom: future, effectiveTo: null }, intent: 'SCHEDULE_REVISION' },
      });
      expect(yield* reviseOf(batchOf(futureRow('30')), onlyLater)).toMatchObject({
        payload: { effectiveFrom: future, intent: 'OPEN_PERIOD' },
      });
    }),
  );

  it.effect('creates a price that starts later, keeps and restates it, and opens it for a row without a date', () =>
    Effect.gen(function* startsLater() {
      const [created] = itemsOf(yield* build(batchOf(futureRow('30'))));
      expect(priceDefineOf(created?.effects[0])).toMatchObject({
        payload: {
          effectiveFrom: future,
          sourceAssertion: { lineage: { kind: 'INITIAL' }, timing: { ownerBusinessEffectiveAt: future } },
        },
      });

      const announced = factsOf({
        ...facts,
        prices: [
          noCurrentPriceFact('7', {
            future: [{ amount: '30', effectiveFrom: future, revision: 1, revisionId: futureRevisionId }],
          }),
        ],
      });
      const [kept] = itemsOf(yield* build(batchOf(futureRow('30.00')), { facts: announced }));
      expect(priceKeepOf(kept?.effects[0])).toMatchObject({ revisionId: futureRevisionId });
      expect(yield* reviseOf(batchOf(futureRow('31')), announced)).toMatchObject({
        payload: { intent: 'CORRECT_REVISION', targetRevisionId: futureRevisionId },
      });
      expect(yield* reviseOf(batchOf(row('SKU-1', '28')), announced)).toMatchObject({
        payload: {
          effectiveFrom: '2026-01-01T12:00:00.000Z',
          intent: 'OPEN_PERIOD',
          monetaryAmount: { amount: '28', currencyCode: 'CZK' },
        },
      });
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
