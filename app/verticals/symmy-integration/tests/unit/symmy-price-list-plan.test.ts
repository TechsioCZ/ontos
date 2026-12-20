import { DateTime, Effect, Option, Result, Schema } from 'effect';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { describe, expect, it } from 'effect-rstest';

import { AdmitSymmyJobPayloadSchema } from '../../shared/domain/symmy-job-admission.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyPriceFactsSchema } from '../../shared/domain/symmy-price-batch.ts';
import { SymmyPriceListRowsSchema } from '../../shared/domain/symmy-price-list-batch.ts';
import { symmyRequestItemKey } from '../../src/persistence/symmy-job-execution-store.ts';
import { buildSymmyPriceListPlan } from '../../src/persistence/symmy-price-list-plan.ts';
import {
  currentPriceFact,
  existingPriceRef,
  decodeTemplate,
  definitionRevisionId,
  digest,
  enroll,
  factsOf,
  groupCreate,
  groupRevision,
  legalEntityId,
  listFact,
  priceDefineOf,
  priceDefineFromGroupEffectOf,
  priceGroupCreateAtCatalogHeadOf,
  priceGroupKeepOf,
  priceKeepOf,
  priceReviseOf,
  priceGroupReviseOf,
  priceDefine,
  priceGroupRef,
  priceRevise,
  row,
  template,
  templateInput,
  tenantId,
  tenantOf,
  variantFact,
} from './symmy-price.fixtures.ts';

const routeId = '55555555-5555-4555-8555-555555555555';
const variants = [variantFact('SKU-1', '7'), variantFact('SKU-2', '8')];
const list = (
  code: string,
  prices: readonly ReturnType<typeof row>[] = [],
  overrides: Readonly<Record<string, typeof Schema.Json.Type>> = {},
) => ({
  businessCode: code.toUpperCase().replaceAll('-', '_'),
  code,
  description: 'Wholesale prices',
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  name: `List ${code}`,
  prices,
  purpose: `Purpose of ${code}`,
  ...overrides,
});
const rowsOf = (...rows: readonly ReturnType<typeof list>[]) =>
  Schema.decodeUnknownSync(SymmyPriceListRowsSchema)(rows);
const build = (
  rows: ReturnType<typeof rowsOf>,
  overrides: {
    readonly facts?: ReturnType<typeof factsOf>;
    readonly idempotencyKey?: string;
    readonly template?: SymmyFixtureExecutionPlan;
  } = {},
) =>
  buildSymmyPriceListPlan({
    digest,
    facts: overrides.facts ?? factsOf({ variants }),
    idempotencyKey: overrides.idempotencyKey ?? 'price-key-1',
    legalEntityId,
    receivedAt: DateTime.makeUnsafe('2026-01-01T12:00:00.000Z'),
    route: { mappingVersion: 'route-mapping', routeId },
    rows,
    template: overrides.template ?? template,
    tenantId: tenantOf(tenantId),
  });
const itemsOf = (plan: Option.Option<SymmyFixtureExecutionPlan>) => Option.getOrThrow(plan).items;
const existing = (overrides: Readonly<Record<string, typeof Schema.Json.Type>> = {}) =>
  factsOf({ lists: [listFact('wholesale', overrides)], prices: [currentPriceFact('7')], variants });

describe('Symmy price list plan from the public rows', () => {
  it.effect('creates a list the source has not created, with its prices defined under it', () =>
    Effect.gen(function* creates() {
      const items = itemsOf(yield* build(rowsOf(list('wholesale', [row('SKU-1')]))));
      expect(items.map(({ itemKey }) => itemKey)).toEqual(['price-list-0', 'price-list-0-price-0']);
      const [group, price] = items;
      expect(group?.effects[0]?.operation).toEqual(groupCreate);
      expect(priceGroupCreateAtCatalogHeadOf(group?.effects[0])).toMatchObject({
        payload: {
          businessCode: 'WHOLESALE',
          effectiveFrom: '2026-01-01T00:00:00.000Z',
          sourceCorrelation: { recordKey: 'wholesale', routeId: templateInput.sourceRouteId },
        },
      });
      const [effect] = price?.effects ?? [];
      expect(effect?.operation).toEqual(priceDefine);
      expect(effect?.dependsOn).toEqual([{ effectKey: 'group-create', itemKey: 'price-list-0' }]);
      expect(priceDefineFromGroupEffectOf(effect)).toMatchObject({
        payload: { identityKey: { priceGroupSelector: { kind: 'PRICE_GROUP' } } },
      });
    }),
  );

  it.effect('defines a new nested price with a later date from that date, under a new and an existing list', () =>
    Effect.gen(function* startsLater() {
      const effectiveFrom = '2026-06-01T00:00:00.000Z';
      const later = { ...row('SKU-2'), effectiveFrom };
      const rows = rowsOf(list('wholesale', [later]));
      const payload = { effectiveFrom, sourceAssertion: { timing: { ownerBusinessEffectiveAt: effectiveFrom } } };
      const [, created] = itemsOf(yield* build(rows));
      expect(priceDefineFromGroupEffectOf(created?.effects[0])).toMatchObject({ payload });
      const [, added] = itemsOf(yield* build(rows, { facts: existing() }));
      expect(priceDefineOf(added?.effects[0])).toMatchObject({ payload });
    }),
  );

  it.effect('writes nothing for a list that already reads as sent, and writes its prices directly', () =>
    Effect.gen(function* unchanged() {
      const items = itemsOf(
        yield* build(rowsOf(list('wholesale', [row('SKU-1'), row('SKU-2'), row('MISSING')])), { facts: existing() }),
      );
      const [group, revised, defined, unwritten] = items;
      expect(group?.effects[0]?.operation).toEqual(groupRevision);
      expect(group?.effects[0]?.originalTarget).toEqual(priceGroupRef);
      expect(priceGroupKeepOf(group?.effects[0])).toMatchObject({ verdict: 'UNCHANGED' });
      expect(revised?.effects[0]?.operation).toEqual(priceRevise);
      expect(priceKeepOf(revised?.effects[0])).toMatchObject({ priceRef: existingPriceRef });
      expect(defined?.effects[0]?.operation).toEqual(priceDefine);
      expect(defined?.effects[0]?.dependsOn).toBeUndefined();
      expect(priceDefineOf(defined?.effects[0])).toMatchObject({
        payload: { identityKey: { priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef } } },
      });
      expect(unwritten?.effects).toEqual([]);
      expect(symmyRequestItemKey(unwritten?.itemKey ?? '')).toBe('price-list-0');
    }),
  );

  it.effect('revises a nested price whose amount changed, and keeps none of it', () =>
    Effect.gen(function* changes() {
      const [, priced] = itemsOf(yield* build(rowsOf(list('wholesale', [row('SKU-1', '30')])), { facts: existing() }));
      expect(priceKeepOf(priced?.effects[0])).toBeNull();
      expect(priceReviseOf(priced?.effects[0])).toMatchObject({ payload: { monetaryAmount: { amount: '30' } } });
    }),
  );

  it.effect.each([
    { description: 'New text' },
    { name: 'New name' },
    { purpose: 'Other' },
    { businessCode: 'OTHER' },
    { effectiveFrom: '2026-03-01T00:00:00.000Z' },
  ])('restates a list that changed %o by a source correction, fenced by the definition in force', (changes) =>
    Effect.gen(function* restates() {
      const [group] = itemsOf(yield* build(rowsOf(list('wholesale', [], changes)), { facts: existing() }));
      expect(group?.unsupportedBranches ?? []).toEqual([]);
      expect(priceGroupReviseOf(group?.effects[0])).toMatchObject({
        payload: {
          effectiveTo: null,
          expectedCurrent: { catalogRevision: 7, definitionRevisionId },
          semanticDecision: { comparedDefinitionRevisionId: definitionRevisionId, decision: 'SOURCE_CORRECTION' },
          sourceCorrelation: { recordKey: 'wholesale' },
        },
      });
    }),
  );

  it.effect('sends the whole restated definition, the start as the ERP states it', () =>
    Effect.gen(function* whole() {
      const rows = rowsOf(
        list('wholesale', [], {
          businessCode: 'OTHER',
          effectiveFrom: '2025-06-01T00:00:00.000Z',
          name: 'New name',
          purpose: 'Other',
        }),
      );
      const [group] = itemsOf(yield* build(rows, { facts: existing() }));
      expect(priceGroupReviseOf(group?.effects[0])).toMatchObject({
        payload: {
          businessCode: 'OTHER',
          classificationPurpose: 'Other',
          description: 'Wholesale prices',
          displayName: 'New name',
          effectiveFrom: '2025-06-01T00:00:00.000Z',
        },
      });
    }),
  );

  it.effect('keeps a list whose only difference is a start that has passed, fenced by the definition in force', () =>
    Effect.gen(function* passed() {
      const rows = rowsOf(list('wholesale', [], { effectiveFrom: '2025-06-01T00:00:00.000Z' }));
      const latestDefinitionRevisionId = '44444444-4444-4444-8444-000000000002';
      const [group] = itemsOf(yield* build(rows, { facts: existing({ latestDefinitionRevisionId }) }));
      expect(priceGroupKeepOf(group?.effects[0])).toMatchObject({
        definitionRevisionId,
        latestDefinitionRevisionId,
        verdict: 'UNCHANGED',
      });
    }),
  );

  it.effect('moves a list that has not started to a start that has passed', () =>
    Effect.gen(function* sooner() {
      const [group] = itemsOf(
        yield* build(rowsOf(list('wholesale')), {
          facts: existing({ effectiveFrom: '2026-09-01T00:00:00.000Z' }),
        }),
      );
      expect(priceGroupReviseOf(group?.effects[0])).toMatchObject({
        payload: { effectiveFrom: '2026-01-01T00:00:00.000Z' },
      });
    }),
  );

  it.effect('reports a changed retired list as a conflict', () =>
    Effect.gen(function* conflicts() {
      const [retired] = itemsOf(
        yield* build(rowsOf(list('wholesale', [], { name: 'New name' })), { facts: existing({ retiring: true }) }),
      );
      expect(priceGroupKeepOf(retired?.effects[0])).toMatchObject({ verdict: 'CONFLICT' });
    }),
  );

  it.effect('derives the same plan for the same Idempotency-Key and the same source record under another', () =>
    Effect.gen(function* derives() {
      const rows = rowsOf(list('wholesale', [row('SKU-1')]));
      const first = itemsOf(yield* build(rows));
      expect(itemsOf(yield* build(rows))).toEqual(first);
      const other = itemsOf(yield* build(rows, { idempotencyKey: 'price-key-2' }));
      expect(other[1]?.source).toEqual(first[1]?.source);
      expect(other[1]?.sourceOccurrenceId).not.toBe(first[1]?.sourceOccurrenceId);
    }),
  );

  it.effect('admits no plan for a route that does not enroll what a list needs', () =>
    Effect.gen(function* denies() {
      const groupsOnly = decodeTemplate({
        ...templateInput,
        items: [enroll('PRICE_GROUP', 'enrollment', groupCreate)],
      });
      expect(Option.isSome(yield* build(rowsOf(list('wholesale')), { template: groupsOnly }))).toBe(true);
      expect(Option.isNone(yield* build(rowsOf(list('wholesale', [row('SKU-1')])), { template: groupsOnly }))).toBe(
        true,
      );
      expect(Option.isNone(yield* build(rowsOf(list('wholesale')), { facts: existing(), template: groupsOnly }))).toBe(
        true,
      );
    }),
  );
});

describe('Symmy price list admission payload', () => {
  const parse = Schema.decodeUnknownResult(AdmitSymmyJobPayloadSchema, { onExcessProperty: 'error' });
  const rows = Schema.encodeSync(SymmyPriceListRowsSchema)(rowsOf(list('cz-wholesale')));
  const admission = {
    idempotencyKey: 'price-key',
    priceFacts: Schema.encodeSync(SymmyPriceFactsSchema)(factsOf({})),
    priceLists: rows,
    routeKey: 'priceListsBatchUpsert',
  };

  it('admits the rows only on the price list route', () => {
    expect(Result.isSuccess(parse(admission))).toBe(true);
    expect(Result.isFailure(parse({ ...admission, routeKey: 'productsBatch' }))).toBe(true);
    expect(Result.isFailure(parse({ ...admission, code: 'selected', routeKey: 'priceListPricesBatch' }))).toBe(true);
  });

  it('refuses a missing, empty or oversized list, a catalog head, and a plan or fixture beside the rows', () => {
    const { priceLists: _rows, ...withoutRows } = admission;
    expect(Result.isFailure(parse(withoutRows))).toBe(true);
    expect(Result.isFailure(parse({ ...admission, catalogHead: 0 }))).toBe(true);
    expect(Result.isFailure(parse({ ...admission, priceLists: [] }))).toBe(true);
    expect(
      Result.isFailure(
        parse({ ...admission, priceLists: Array.from({ length: SYMMY_BATCH_MAX_PLAN_ITEMS + 1 }, () => rows[0]) }),
      ),
    ).toBe(true);
    expect(Result.isFailure(parse({ ...admission, fixtureId: 'fixture-safe' }))).toBe(true);
    expect(Result.isFailure(parse({ ...admission, contractVersion: 'INTERNAL_C14' }))).toBe(true);
  });

  it('refuses a fixture or an internal plan on the price list route', () => {
    expect(
      Result.isFailure(
        parse({ fixtureId: 'fixture-safe', idempotencyKey: 'price-key', routeKey: 'priceListsBatchUpsert' }),
      ),
    ).toBe(true);
  });
});
