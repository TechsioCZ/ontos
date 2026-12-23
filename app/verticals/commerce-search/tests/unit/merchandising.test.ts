import { CoreSearchStructuredOrderSchema } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchRankAdjustment } from '@app/core-runtime/search/structured/contracts';
import { describe, expect, it } from 'effect-rstest';
import { DateTime, Effect, Result, Schema } from 'effect';

import { MerchandisingRuleSchema, MerchandisingRulesSchema } from '../../shared/configuration/merchandising.ts';
import { MerchandisingRejected, validateMerchandising } from '../../src/configuration/merchandising/rules.ts';
import { SearchSortSchema } from '../../src/configuration/policy/schema.ts';
import { rankAdjustments } from '../../src/query/merchandising.ts';
import type { MerchandisingSelectorTerms } from '../../src/query/merchandising.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const productId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const otherProductId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ref = (resourceId = productId, resourceType = 'commerce.catalog.product') => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const product = (resourceId = productId) => ({ kind: 'PRODUCT', ref: ref(resourceId) });
const pin = (id: string, position = 1, resourceId = productId, priority = 0) => ({
  id,
  kind: 'PIN',
  position,
  priority,
  revision: '1',
  selector: product(resourceId),
});
const boost = (id: string, resourceId = productId, priority = 0) => ({
  amount: 100,
  id,
  kind: 'BOOST',
  priority,
  revision: '1',
  selector: product(resourceId),
});
const bury = (id: string, resourceId = productId, priority = 0) => ({
  ...boost(id, resourceId, priority),
  amount: 1000,
  kind: 'BURY',
});
const brand = { kind: 'BRAND', ref: ref(productId, 'commerce.catalog.brand') };
const selectorTerms: MerchandisingSelectorTerms = {
  brandFacet: 'indexed-brand',
  categoryFacet: 'indexed-classification',
  referenceValue: (ownerRef) => `${ownerRef.resourceType}:${ownerRef.resourceId}`,
};
const input = <Rules>(rules: Rules, millis = 1000) => ({
  languageTag: 'cs',
  now: DateTime.makeUnsafe(millis),
  query: 'vrtačka',
  rules,
  selectorTerms,
  sort: 'RELEVANCE' as const,
  tenantId,
});
const validate = <Rules>(rules: Rules) => validateMerchandising({ rules, tenantId });
const decodeOrder = (adjustments: readonly CoreSearchRankAdjustment[]) =>
  Schema.decodeUnknownEffect(CoreSearchStructuredOrderSchema)({
    adjustments,
    classWeights: { A: 10, B: 5, C: 2, D: 1 },
    kind: 'relevance',
    priorities: ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'],
  });
const decodeRule = Schema.decodeUnknownResult(MerchandisingRuleSchema, { onExcessProperty: 'error' });
const codeOf = (error: MerchandisingRejected) => {
  expect(Schema.is(MerchandisingRejected)(error)).toBe(true);
  return error.reason;
};
const manyRules = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    boost(`rule-${index}`, `${index.toString(16).padStart(8, '0')}-dddd-4ddd-8ddd-dddddddddddd`),
  );

describe('Merchandising validation', () => {
  it('strictly admits at most 200 distinct rules with persistable authored text', () => {
    const decodeRules = Schema.decodeUnknownResult(MerchandisingRulesSchema, { onExcessProperty: 'error' });
    expect(Result.isSuccess(decodeRules([]))).toBe(true);
    expect(Result.isSuccess(decodeRules(manyRules(200)))).toBe(true);
    expect(Result.isFailure(decodeRules(manyRules(201)))).toBe(true);
    expect(Result.isFailure(decodeRules([pin('a'), pin('a', 1, productId, 1)]))).toBe(true);
    for (const invalidText of ['a\u0000b', 'a\uD800b']) {
      expect(Result.isFailure(decodeRules([pin(invalidText)]))).toBe(true);
      expect(
        Result.isFailure(
          decodeRules([{ ...pin('a'), condition: { languageTag: 'cs', manuallyAuthoredText: invalidText } }]),
        ),
      ).toBe(true);
    }
  });

  it.effect('blocks two pins on one position with equal priority, including future overlap', () =>
    Effect.gen(function* scenario() {
      const rules = [
        { ...pin('a'), startsAt: 2000 },
        { ...pin('b', 1, otherProductId), endsAt: 3000 },
      ];
      expect(codeOf(yield* validateMerchandising({ rules, tenantId }).pipe(Effect.flip))).toBe('PIN_CONFLICT');
    }),
  );

  it.effect('permits disjoint periods and exact query/locale conditions at the same pin position', () =>
    Effect.gen(function* scenario() {
      const periods = [
        { ...pin('a'), endsAt: 2000 },
        { ...pin('b', 1, otherProductId), startsAt: 2000 },
      ];
      expect((yield* validate(periods)).rules).toHaveLength(2);
      const conditioned = [
        { ...pin('a'), condition: { languageTag: 'cs', manuallyAuthoredText: 'vrtačka' } },
        { ...pin('b'), condition: { languageTag: 'cs', manuallyAuthoredText: 'kladivo' } },
        { ...pin('c'), condition: { languageTag: 'en', manuallyAuthoredText: 'vrtačka' } },
      ];
      expect((yield* validate(conditioned)).rules).toHaveLength(3);
    }),
  );

  it.effect('detects normalized condition collisions and wildcard condition overlap', () =>
    Effect.gen(function* scenario() {
      const a = { ...pin('a'), condition: { languageTag: 'cs', manuallyAuthoredText: 'VRTÁČKA' } };
      const b = { ...pin('b'), condition: { languageTag: 'cs', manuallyAuthoredText: 'vrtacka' } };
      expect(codeOf(yield* validateMerchandising({ rules: [a, b], tenantId }).pipe(Effect.flip))).toBe('PIN_CONFLICT');
      expect(codeOf(yield* validateMerchandising({ rules: [a, pin('c')], tenantId }).pipe(Effect.flip))).toBe(
        'PIN_CONFLICT',
      );
    }),
  );

  it.effect('strictly rejects malformed rules, duplicate ids and foreign selectors', () =>
    Effect.gen(function* scenario() {
      const foreign = { ...pin('a'), selector: { kind: 'PRODUCT', ref: { ...ref(), tenantId: otherProductId } } };
      expect(codeOf(yield* validateMerchandising({ rules: [foreign], tenantId }).pipe(Effect.flip))).toBe(
        'FOREIGN_SELECTOR',
      );
      expect(codeOf(yield* validateMerchandising({ rules: [pin('a'), pin('a', 2)], tenantId }).pipe(Effect.flip))).toBe(
        'INVALID_RULES',
      );
      expect(
        codeOf(yield* validateMerchandising({ rules: [{ ...pin('a'), hidden: true }], tenantId }).pipe(Effect.flip)),
      ).toBe('INVALID_RULES');
      expect(Result.isFailure(decodeRule({ ...pin('a'), selector: product(productId.toUpperCase()) }))).toBe(true);
      expect(Result.isFailure(decodeRule({ ...pin('a'), endsAt: 1000, startsAt: 1000 }))).toBe(true);
      expect(Result.isFailure(decodeRule({ ...boost('a'), amount: 0 }))).toBe(true);
      expect(Result.isFailure(decodeRule({ ...boost('a'), amount: 1_000_001 }))).toBe(true);
      expect(Result.isFailure(decodeRule(pin('a', 21)))).toBe(true);
      expect(Result.isFailure(decodeRule(pin('a', 0)))).toBe(true);
      expect(Result.isFailure(decodeRule({ ...pin('a'), id: 'a\u0000b' }))).toBe(true);
      expect(Result.isFailure(decodeRule({ ...pin('a'), revision: 'a\uD800b' }))).toBe(true);
    }),
  );

  it.effect('accepts 64 adjustments but rejects 65 simultaneous adjustments instead of truncating', () =>
    Effect.gen(function* scenario() {
      expect((yield* rankAdjustments(input(yield* validate(manyRules(64)))))?.adjustments).toHaveLength(64);
      expect(codeOf(yield* validateMerchandising({ rules: manyRules(65), tenantId }).pipe(Effect.flip))).toBe(
        'ADJUSTMENT_LIMIT',
      );
      const future = [...manyRules(64), { ...boost('future', otherProductId), startsAt: 9000 }];
      expect(codeOf(yield* validateMerchandising({ rules: future, tenantId }).pipe(Effect.flip))).toBe(
        'ADJUSTMENT_LIMIT',
      );
    }),
  );

  it.effect('rejects a future set of 21 distinct winning Product pins', () =>
    Effect.gen(function* scenario() {
      const rules = manyRules(21).map(({ id, selector }, index) => ({
        ...pin(id, 20, selector.ref.resourceId, index),
        startsAt: 9000,
      }));
      const adjustments = (yield* rankAdjustments(input(yield* validate(rules.slice(0, 20)), 9000)))?.adjustments;
      const order = yield* decodeOrder(adjustments ?? []);
      expect(order.kind).toBe('relevance');
      expect(adjustments).toHaveLength(20);
      expect(codeOf(yield* validate(rules).pipe(Effect.flip))).toBe('ADJUSTMENT_LIMIT');
    }),
  );

  it.effect('blocks opposing overlapping selectors only when both rules effectively win', () =>
    Effect.gen(function* scenario() {
      const productBoost = boost('product', productId, 10);
      const brandBury = { ...bury('brand', productId, 1), selector: brand };
      expect(codeOf(yield* validate([productBoost, brandBury]).pipe(Effect.flip))).toBe('OPPOSING_SELECTORS');
      expect(codeOf(yield* validate([brandBury, productBoost]).pipe(Effect.flip))).toBe('OPPOSING_SELECTORS');
      expect(
        (yield* validate([
          { ...productBoost, endsAt: 2000 },
          { ...brandBury, startsAt: 2000 },
        ])).rules,
      ).toHaveLength(2);
      expect(
        (yield* validate([
          { ...productBoost, condition: { languageTag: 'cs', manuallyAuthoredText: 'vrtacka' } },
          { ...brandBury, condition: { languageTag: 'cs', manuallyAuthoredText: 'kladivo' } },
        ])).rules,
      ).toHaveLength(2);
      expect((yield* validate([productBoost, bury('other', otherProductId)])).rules).toHaveLength(2);
      const brandBoost = { ...boost('brand boost', productId, 2), selector: brand };
      expect((yield* validate([productBoost, brandBoost])).rules).toHaveLength(2);
      expect((yield* validate([productBoost, brandBury, brandBoost])).rules).toHaveLength(3);
    }),
  );

  it.effect('rejects a manually authored condition that folds to the empty term', () =>
    Effect.gen(function* scenario() {
      const rule = { ...pin('a'), condition: { languageTag: 'cs', manuallyAuthoredText: '\u0301' } };
      expect(codeOf(yield* validate([rule]).pipe(Effect.flip))).toBe('INVALID_RULES');
    }),
  );

  it.effect('allows up to 200 non-overlapping rules while keeping every query within Core limits', () =>
    Effect.gen(function* scenario() {
      const rules = Array.from({ length: 200 }, (_, index) => ({
        ...boost(`rule-${index}`),
        endsAt: (index + 1) * 1000,
        startsAt: index * 1000,
      }));
      expect((yield* validate(rules)).rules).toHaveLength(200);
      expect((yield* rankAdjustments(input(yield* validate(rules))))?.adjustments).toHaveLength(1);
      expect(
        codeOf(yield* validateMerchandising({ rules: [...rules, boost('extra')], tenantId }).pipe(Effect.flip)),
      ).toBe('INVALID_RULES');
    }),
  );
});

describe('Core rank adjustment compilation', () => {
  it.effect('reuses one rule set across query changes and trusted time boundaries, only for its tenant', () =>
    Effect.gen(function* scenario() {
      const rules = yield* validate([
        {
          ...boost('season'),
          condition: { languageTag: 'cs', manuallyAuthoredText: 'VRTÁČKA' },
          endsAt: 2000,
          startsAt: 1000,
        },
        { ...pin('hammer'), condition: { languageTag: 'cs', manuallyAuthoredText: 'kladivo' } },
      ]);
      expect((yield* rankAdjustments(input(rules, 999)))?.adjustments).toStrictEqual([]);
      expect(yield* rankAdjustments({ ...input(rules, 1000), query: 'vrtacka' })).toStrictEqual({
        adjustments: [{ amount: 100, kind: 'boost', selector: { kind: 'resources', resourceIds: [productId] } }],
        ruleIds: ['season'],
      });
      expect(yield* rankAdjustments({ ...input(rules, 1999), query: 'kladivo' })).toStrictEqual({
        adjustments: [{ kind: 'pin', order: 0, resourceId: productId }],
        ruleIds: ['hammer'],
      });
      expect((yield* rankAdjustments(input(rules, 2000)))?.adjustments).toStrictEqual([]);
      expect(codeOf(yield* rankAdjustments({ ...input(rules), tenantId: otherProductId }).pipe(Effect.flip))).toBe(
        'TENANT_MISMATCH',
      );
    }),
  );

  it.effect('bypasses every non-relevance sort without even invoking the term encoder', () =>
    Effect.gen(function* scenario() {
      const rules = yield* validate([{ ...boost('brand'), selector: brand }]);
      const sorts = SearchSortSchema.literals.filter((sort) => sort !== 'RELEVANCE');
      yield* Effect.forEach(
        sorts,
        (sort) =>
          Effect.gen(function* checkSort() {
            const adjustments = yield* rankAdjustments({
              ...input(rules),
              selectorTerms: { ...selectorTerms, brandFacet: 'bad\u0000facet' },
              sort,
              tenantId: otherProductId,
            });
            expect(adjustments).toBeUndefined();
          }),
        { concurrency: 1 },
      );
    }),
  );

  it.effect('compiles Product, Brand and Category selectors using projection-owned term encoding', () =>
    Effect.gen(function* scenario() {
      const rules = [
        pin('a', 20),
        boost('b', otherProductId),
        { ...boost('c'), selector: { kind: 'BRAND', ref: ref(productId, 'commerce.catalog.brand') } },
        {
          ...boost('d'),
          selector: { kind: 'CATEGORY', ref: ref(otherProductId, 'commerce.catalog.product-category') },
        },
      ];
      const ranked = yield* rankAdjustments(input(yield* validate(rules)));
      // Each adjustment names the rule it was compiled from, by index.
      expect(ranked?.ruleIds).toStrictEqual(['a', 'b', 'c', 'd']);
      const adjustments = ranked?.adjustments;
      expect(adjustments).toStrictEqual([
        { kind: 'pin', order: 19, resourceId: productId },
        { amount: 100, kind: 'boost', selector: { kind: 'resources', resourceIds: [otherProductId] } },
        {
          amount: 100,
          kind: 'boost',
          selector: { facet: 'indexed-brand', kind: 'term', value: `commerce.catalog.brand:${productId}` },
        },
        {
          amount: 100,
          kind: 'boost',
          selector: {
            facet: 'indexed-classification',
            kind: 'term',
            value: `commerce.catalog.product-category:${otherProductId}`,
          },
        },
      ]);
      const order = yield* decodeOrder(adjustments ?? []);
      expect(order.kind).toBe('relevance');
    }),
  );

  it.effect('keeps competing pins in Core order even if the preferred Product is ineligible', () =>
    Effect.gen(function* scenario() {
      const drafts = [pin('a', 1, productId, 10), pin('b', 1, otherProductId, 1)];
      const baselineLeader = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      const eligible = new Set([otherProductId, baselineLeader]);
      yield* Effect.forEach([drafts, drafts.toReversed()], (rules) =>
        Effect.gen(function* checkOrder() {
          const order = yield* decodeOrder((yield* rankAdjustments(input(yield* validate(rules))))?.adjustments ?? []);
          expect(order.kind).toBe('relevance');
          if (order.kind === 'relevance') {
            expect(order.adjustments).toStrictEqual([
              { kind: 'pin', order: 0, resourceId: productId },
              { kind: 'pin', order: 1, resourceId: otherProductId },
            ]);
            expect(
              order.adjustments.filter(
                (adjustment) => adjustment.kind === 'pin' && eligible.has(adjustment.resourceId),
              ),
            ).toStrictEqual([{ kind: 'pin', order: 1, resourceId: otherProductId }]);
          }
        }),
      );
    }),
  );

  it.effect('resolves pins against Product score rules by priority then rule id before assigning slots', () =>
    Effect.gen(function* scenario() {
      const secondPin = pin('other', 1, otherProductId, 0);
      const cases = [
        { drafts: [pin('p', 1, productId, 1), bury('b', productId, 10), secondPin], pinWins: false },
        { drafts: [pin('p', 1, productId, 10), bury('b', productId, 1), secondPin], pinWins: true },
        { drafts: [pin('p', 1, productId, 1), bury('b', productId, 1), secondPin], pinWins: false },
        { drafts: [pin('a', 1, productId, 1), bury('b', productId, 1), secondPin], pinWins: true },
      ];
      yield* Effect.forEach(
        cases,
        ({ drafts, pinWins }) =>
          Effect.gen(function* checkWinner() {
            const expected = pinWins
              ? [
                  { kind: 'pin', order: 0, resourceId: productId },
                  { kind: 'pin', order: 1, resourceId: otherProductId },
                ]
              : [
                  { kind: 'pin', order: 0, resourceId: otherProductId },
                  { amount: 1000, kind: 'bury', selector: { kind: 'resources', resourceIds: [productId] } },
                ];
            expect((yield* rankAdjustments(input(yield* validate(drafts))))?.adjustments).toStrictEqual(expected);
            expect((yield* rankAdjustments(input(yield* validate(drafts.toReversed()))))?.adjustments).toStrictEqual(
              expected,
            );
          }),
        { concurrency: 1 },
      );
    }),
  );

  it.effect('uses the entire normalized query and actual locale, not prefix or cross-language fallback', () =>
    Effect.gen(function* scenario() {
      const rules = [
        { ...boost('a'), condition: { languageTag: 'cs', manuallyAuthoredText: ' AKU   VRTÁČKA '.trim() } },
      ];
      expect((yield* rankAdjustments({ ...input(yield* validate(rules)), query: 'aku vrtacka' }))?.ruleIds).toEqual([
        'a',
      ]);
      expect(
        (yield* rankAdjustments({ ...input(yield* validate(rules)), query: 'aku vrtacka baterie' }))?.adjustments,
      ).toStrictEqual([]);
      expect(
        (yield* rankAdjustments({ ...input(yield* validate(rules)), languageTag: 'en', query: 'aku vrtacka' }))
          ?.adjustments,
      ).toStrictEqual([]);
      const { query: omitted, ...withoutQuery } = input(yield* validate(rules));
      expect(omitted).toBe('vrtačka');
      expect((yield* rankAdjustments(withoutQuery))?.adjustments).toStrictEqual([]);
    }),
  );

  it.effect('rejects invalid injected Core encoding and defaults to no adjustments', () =>
    Effect.gen(function* scenario() {
      const rules = [{ ...boost('a'), selector: { kind: 'BRAND', ref: ref(productId, 'commerce.catalog.brand') } }];
      const error = yield* rankAdjustments({
        ...input(yield* validate(rules)),
        selectorTerms: { ...selectorTerms, brandFacet: 'bad\u0000facet' },
      }).pipe(Effect.flip);
      expect(codeOf(error)).toBe('INVALID_ADJUSTMENT');
      expect(yield* rankAdjustments(input(yield* validate([])))).toStrictEqual({ adjustments: [], ruleIds: [] });
    }),
  );
});
