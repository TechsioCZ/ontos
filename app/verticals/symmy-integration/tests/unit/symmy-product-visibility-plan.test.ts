import { createHash } from 'node:crypto';

import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyProductRowsSchema } from '../../shared/domain/symmy-product-batch.ts';
import {
  SymmyEshopScopesSchema,
  SymmyProductVisibilityIntentSchema,
  SymmyProductVisibleInSchema,
} from '../../shared/domain/symmy-product-visibility.ts';
import { buildSymmyProductPlan } from '../../src/persistence/symmy-product-plan.ts';
import {
  setSourceProductVisibilityOperation,
  symmyProductVisibilityPlan,
} from '../../src/persistence/symmy-product-visibility-plan.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const marketId = '33333333-3333-4333-8333-333333333333';
const storefrontId = '44444444-4444-4444-8444-444444444444';
const eshops = Schema.decodeUnknownSync(SymmyEshopScopesSchema)([
  { channelId: 'B2C', code: 'shop.cz', marketId, storefrontId },
  { channelId: 'B2B', code: 'b2b.cz' },
]);
/** Decoding an empty record is how a test states a value that is not there. */
const RowVisibilitySchema = Schema.Struct({
  legalEntityId: Schema.optionalKey(Schema.String.pipe(Schema.brand('LegalEntityId'))),
  visibleIn: Schema.optionalKey(SymmyProductVisibleInSchema),
});
const parent = { effectKey: 'product-create', itemKey: 'product-0' };
const plan = (changes: Partial<Parameters<typeof symmyProductVisibilityPlan>[0]> = {}) =>
  symmyProductVisibilityPlan({
    eshops,
    legalEntityId,
    parent,
    sourceRef: 'erp/products',
    visibleIn: ['shop.cz'],
    ...changes,
  });
const offeredOf = (result: ReturnType<typeof plan>) =>
  result.effects.flatMap(({ intent }) => intent.scopes.map(({ offered }) => offered));

describe('Symmy product visibility request and configuration', () => {
  it('takes at most twenty unique trimmed e-shop codes', () => {
    const decode = Schema.decodeUnknownOption(SymmyProductVisibleInSchema);
    const many = Array.from({ length: 21 }, (_, index) => `shop-${String(index)}`);
    expect(Option.getOrThrow(decode([' shop.cz ']))).toEqual(['shop.cz']);
    expect(Option.isSome(decode([]))).toBe(true);
    expect(Option.isSome(decode(many.slice(0, 20)))).toBe(true);
    for (const refused of [many, ['a', 'a'], ['a', ' a'], [' '], ['x'.repeat(81)]]) {
      expect(Option.isNone(decode(refused))).toBe(true);
    }
  });

  it('configures each e-shop code and each commercial scope once', () => {
    const decode = Schema.decodeUnknownOption(SymmyEshopScopesSchema);
    expect(
      Option.isNone(
        decode([
          { channelId: 'B2C', code: 'a' },
          { channelId: 'B2B', code: 'a' },
        ]),
      ),
    ).toBe(true);
    expect(
      Option.isNone(
        decode([
          { channelId: 'B2C', code: 'a' },
          { channelId: 'B2C', code: 'b' },
        ]),
      ),
    ).toBe(true);
    expect(Option.isNone(decode([{ channelId: 'B2C', code: 'a', marketId: 'cz' }]))).toBe(true);
  });
});

describe('Symmy visibility effect of a product', () => {
  it('states every configured e-shop in one effect after the product root', () => {
    const result = plan();
    expect(result.unsupported).toBe(false);
    expect(result.effects).toEqual([
      {
        dependsOn: [parent],
        effectKey: 'product-visibility',
        intent: {
          _tag: 'AssortmentProductVisibility',
          parent,
          scopes: [
            { channelId: 'B2C', marketId, offered: true, storefrontId },
            { channelId: 'B2B', offered: false },
          ],
          sourceRef: 'erp/products',
        },
        operation: setSourceProductVisibilityOperation,
      },
    ]);
    expect(Schema.is(SymmyProductVisibilityIntentSchema)(result.effects[0]?.intent)).toBe(true);
  });

  it('offers a product in none of the e-shops for an empty list and leaves it alone without one', () => {
    expect(offeredOf(plan({ visibleIn: [] }))).toEqual([false, false]);
    const { visibleIn: absent } = Schema.decodeUnknownSync(RowVisibilitySchema)({});
    expect(plan({ visibleIn: absent })).toEqual({ effects: [], unsupported: false });
  });

  it('reports a code the route does not configure and still states the configured e-shops', () => {
    const result = plan({ visibleIn: ['other.cz', 'b2b.cz'] });
    expect(result.unsupported).toBe(true);
    expect(offeredOf(result)).toEqual([false, true]);
  });

  it('writes nothing where no e-shop or company is configured and reports the listed codes', () => {
    const { legalEntityId: companyless } = Schema.decodeUnknownSync(RowVisibilitySchema)({});
    for (const changes of [{ eshops: [] }, { legalEntityId: companyless }]) {
      expect(plan(changes)).toEqual({ effects: [], unsupported: true });
    }
    expect(plan({ eshops: [], visibleIn: [] })).toEqual({ effects: [], unsupported: false });
  });
});

const createProduct = {
  entrypointKey: 'commerce.catalog.create-product',
  moduleId: 'commerce.catalog',
  schemaVersion: '2',
};
const enroll = (...operations: readonly (typeof createProduct)[]) => ({
  effects: operations.map((operation, position) => ({ effectKey: `enrolled-${String(position)}`, operation })),
  itemKey: 'enrolled-product',
  source: {
    entityKind: 'PRODUCT',
    issuerId: 'route-issuer',
    sourceNamespace: 'route-namespace',
    sourceRecordId: 'enrolled',
  },
});
const sourceRouteId = '66666666-6666-4666-8666-666666666666';
const template = (operations: readonly (typeof createProduct)[]) =>
  Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
    catalogEshops: eshops,
    items: [enroll(...operations)],
    sourceMappingVersion: 'mapping-v1',
    sourceRouteId,
  });
const build = (row: Readonly<Record<string, typeof Schema.Json.Type>>, operations: readonly (typeof createProduct)[]) =>
  buildSymmyProductPlan({
    catalog: {
      issuerId: 'route-issuer',
      products: [],
      recordNamespace: 'route-namespace',
      routeScope: sourceRouteId,
    },
    currentPrices: [],
    digest: (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex')),
    idempotencyKey: 'visibility-key',
    legalEntityId,
    priceGroups: [],
    receivedAt: DateTime.makeUnsafe('2026-01-01T12:00:00.000Z'),
    route: { mappingVersion: 'route-mapping', routeId: '55555555-5555-4555-8555-555555555555' },
    rows: Schema.decodeUnknownSync(SymmyProductRowsSchema)([
      {
        identifier: { type: 'sku', value: 'P-1' },
        name: 'Chair',
        unsupported: [],
        variants: [{ identifier: { type: 'sku', value: 'P-1-A' }, localized: [], prices: [] }],
        ...row,
      },
    ]),
    template: template(operations),
    tenantId,
  });

describe('Symmy product plan with e-shops', () => {
  it.effect('adds the visibility effect to the product item and reports an unknown code on it', () =>
    Effect.gen(function* plansVisibility() {
      const built = Option.getOrThrow(
        yield* build({ visibleIn: ['shop.cz', 'other.cz'] }, [createProduct, setSourceProductVisibilityOperation]),
      );
      const [item] = built.items;
      expect(built.items).toHaveLength(1);
      expect(item?.effects.map(({ effectKey }) => effectKey)).toEqual(['product-create', 'product-visibility']);
      expect(item?.unsupportedBranches).toEqual([{ branchKey: 'AssortmentHint', kind: 'AssortmentHint' }]);
    }),
  );

  it.effect('plans nothing at all where the route does not enroll the visibility operation the row needs', () =>
    Effect.gen(function* requiresEnrollment() {
      expect(Option.isNone(yield* build({ visibleIn: [] }, [createProduct]))).toBe(true);
      expect(Option.isSome(yield* build({}, [createProduct]))).toBe(true);
    }),
  );
});
