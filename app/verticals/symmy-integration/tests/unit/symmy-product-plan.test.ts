import { createHash } from 'node:crypto';

import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import { DateTime, Effect, Match, Option, Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import { assert, describe, expect, it } from 'effect-rstest';

import { priceSourceFactFingerprint } from '../../../pricing/src/services/price-source-provenance.service.ts';
import { AdmitSymmyJobPayloadSchema } from '../../shared/domain/symmy-job-admission.ts';
import { SYMMY_PRICE_REASON } from '../../shared/domain/symmy-price-list-batch.ts';
import { encodeSymmyGtinCandidate } from '../../shared/domain/symmy-gtin-candidate.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import {
  SYMMY_PRODUCT_REASON,
  SymmyProductRowsSchema,
  symmyProductPlanSize,
} from '../../shared/domain/symmy-product-batch.ts';
import type { SymmyProductPriceGroupFacts } from '../../shared/domain/symmy-product-batch.ts';
import { symmyRequestItemKey } from '../../src/persistence/symmy-job-execution-store.ts';
import {
  buildSymmyProductPlan,
  provisionStockItemOperation,
  readinessOperations,
  symmyProductVariantSalesTerms,
} from '../../src/persistence/symmy-product-plan.ts';
import { identityDigest } from '../../src/persistence/derived-identity.ts';
import { priceContextOf } from '../../src/persistence/symmy-price-list-plan.ts';
import type { Digest } from '../../src/persistence/symmy-price-list-plan.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const routeId = '55555555-5555-4555-8555-555555555555';
const ref = (moduleId: string, resourceType: string, suffix: string) => ({
  moduleId,
  resourceId: `33333333-3333-4333-8333-${suffix.padStart(12, '0')}`,
  resourceType,
  tenantId,
});
const unitRef = ref('commerce.catalog', 'commerce.catalog.product-unit', '3');
const groupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: '33333333-3333-4333-8333-000000000009',
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
} as const;
const operation = (moduleId: string, entrypointKey: string, schemaVersion: string) => ({
  entrypointKey,
  moduleId,
  schemaVersion,
});
const enroll = (entityKind: string, sourceRecordId: string, ...operations: ReturnType<typeof operation>[]) => ({
  effects: operations.map((enrolled, index) => ({ effectKey: `authority-${index}`, operation: enrolled })),
  itemKey: `enrolled-${entityKind.toLowerCase()}`,
  source: { entityKind, issuerId: 'route-issuer', sourceNamespace: 'route-namespace', sourceRecordId },
});
const createProduct = operation('commerce.catalog', 'commerce.catalog.create-product', '2');
const updateProduct = operation('commerce.catalog', 'commerce.catalog.update-product', '1');
const createVariant = operation('commerce.catalog', 'commerce.catalog.create-variant', '2');
const variantFacts = operation('commerce.catalog', 'commerce.catalog.set-variant-localized-facts', '1');
const productFacts = operation('commerce.catalog', 'commerce.catalog.set-product-localized-facts', '1');
const variantSku = operation('commerce.catalog', 'commerce.catalog.assign-sku', '1');
const priceDefine = operation('commerce.pricing', 'commerce.pricing.define-price', '2');
const categoryAssignment = operation('commerce.catalog', 'commerce.catalog.add-product-category-assignment', '1');
const priceDefaults = {
  commercialScope: { channelId: 'B2B', marketId: 'cz-market' },
  unitBasis: { quantity: '1', unitRef },
};
const templateInput = (defaults?: typeof priceDefaults) => {
  const priceSource = {
    mapping: { mappingContractRef: 'SYMMY_PRICE_MAPPING', mappingContractVersion: 'mapping-v1' },
    sourceAuthority: { sourceAuthorityRef: 'SYMMY_PRICE_AUTHORITY', sourceAuthorityVersion: '1' },
  };
  return {
    items: [
      enroll('PRODUCT', 'enrolled-product', createProduct, updateProduct, productFacts),
      enroll('VARIANT', 'enrolled-variant', createVariant, variantFacts, variantSku),
      enroll('PRICE', 'enrolled-price', priceDefine),
    ],
    priceSource:
      defaults === undefined
        ? { ...priceSource, groupPolicy: priceSource }
        : { ...priceSource, defaults, groupPolicy: priceSource },
    pricingSourceSystem: { ownerModuleId: 'external.symmy', sourceSystemRef: 'SYMMY_PRICES' },
    sourceMappingVersion: 'mapping-v1',
    sourceRouteId: '66666666-6666-4666-8666-666666666666',
  };
};
const decodeTemplate = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema);
const template = decodeTemplate(templateInput(priceDefaults));

type Json = typeof Schema.Json.Type;
type Fields = Readonly<Record<string, Json>>;
const variant = (extra: Fields = {}) => ({ localized: [], prices: [], ...extra });
const price = (extra: Fields = {}) => ({ amount: '25.50', currencyCode: 'CZK', ...extra });
type ProductFixture = Fields & { readonly variants: readonly Fields[] };
const product = (extra: Fields = {}, variants: readonly Fields[] = [variant()]): ProductFixture => ({
  name: 'Chair',
  unsupported: [],
  ...extra,
  variants,
});
/** Names every row and variant that names no identifier of its own by its position, so each is its own record. */
const identified = (row: ProductFixture, index: number): ProductFixture => ({
  identifier: { type: 'erpId', value: `P-${index}` },
  ...row,
  variants: row.variants.map((entry, position) => ({
    identifier: { type: 'variantId', value: `P-${index}-V-${position}` },
    ...entry,
  })),
});
const rowsOf = (...rows: readonly ProductFixture[]) =>
  Schema.decodeUnknownSync(SymmyProductRowsSchema)(rows.map((row, index) => identified(row, index)));
const decodeRows = (rows: readonly ProductFixture[]) =>
  Schema.decodeUnknownResult(SymmyProductRowsSchema)(rows.map((row, index) => identified(row, index)));
const texts = (count: number): readonly Json[] =>
  Array.from({ length: count }, (_, index) => ({ locale: `en-x-l${index}`, name: 'Chair' }));

const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));
/** The digest every identity was named by before, so each one saved then is still the same record. */
const webCryptoDigest = (value: string) =>
  Effect.promise(() => globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))).pipe(
    Effect.map((bytes) => Hex.encode(new Uint8Array(bytes))),
  );
const build = (
  rows: ReturnType<typeof rowsOf>,
  overrides: {
    readonly digest?: Digest<never>;
    readonly groups?: SymmyProductPriceGroupFacts;
    readonly idempotencyKey?: string;
    readonly receivedAt?: DateTime.Utc;
    readonly template?: SymmyFixtureExecutionPlan;
    readonly withoutLegalEntity?: boolean;
  } = {},
) =>
  buildSymmyProductPlan({
    digest: overrides.digest ?? digest,
    idempotencyKey: overrides.idempotencyKey ?? 'product-key-1',
    legalEntityId: overrides.withoutLegalEntity === true ? undefined : legalEntityId,
    priceGroups: overrides.groups ?? [],
    receivedAt: overrides.receivedAt ?? DateTime.makeUnsafe('2026-01-01T12:00:00.000Z'),
    route: { mappingVersion: 'route-mapping', routeId },
    rows,
    template: overrides.template ?? template,
    tenantId,
  });

type Effect_ = SymmyFixtureExecutionPlan['items'][number]['effects'][number];
const itemKeys = (plan: SymmyFixtureExecutionPlan) => plan.items.map(({ itemKey }) => itemKey);
const itemOf = (plan: SymmyFixtureExecutionPlan, itemKey: string) => {
  const item = plan.items.find((candidate) => candidate.itemKey === itemKey);
  if (item === undefined) {
    throw new Error(`No plan item ${itemKey}`);
  }
  return item;
};
const effectOf = (plan: SymmyFixtureExecutionPlan, itemKey: string, effectKey: string) => {
  const effect = itemOf(plan, itemKey).effects.find((candidate) => candidate.effectKey === effectKey);
  if (effect === undefined) {
    throw new Error(`No effect ${effectKey} in ${itemKey}`);
  }
  return effect;
};
const createPayloadOf = (effect: Effect_) =>
  Option.getOrUndefined(
    Match.value(effect.intent).pipe(
      Match.when({ _tag: 'CatalogCreateProduct' }, ({ payload }) => payload),
      Match.option,
    ),
  );
const dependentOf = (effect: Effect_) =>
  Option.getOrUndefined(
    Match.value(effect.intent).pipe(
      Match.when({ _tag: 'CatalogProductDependentEffect' }, (intent) => intent),
      Match.option,
    ),
  );
const priceRequestOf = (effect: Effect_) =>
  Option.getOrUndefined(
    Match.value(dependentOf(effect)?.request).pipe(
      Match.when({ _tag: 'DefinePrice' }, ({ payload }) => payload),
      Match.option,
    ),
  );
const requestTagOf = (effect: Effect_) => dependentOf(effect)?.request._tag;
const textRequestOf = (effect: Effect_) =>
  Option.getOrUndefined(
    Match.value(dependentOf(effect)?.request).pipe(
      Match.when({ _tag: 'SetProductLocalizedFacts' }, ({ payload }) => payload),
      Match.when({ _tag: 'SetVariantLocalizedFacts' }, ({ payload }) => payload),
      Match.option,
    ),
  );
const skuRequestOf = (effect: Effect_) =>
  Option.getOrUndefined(
    Match.value(dependentOf(effect)?.request).pipe(
      Match.when({ _tag: 'AssignVariantSku' }, ({ payload }) => payload),
      Match.option,
    ),
  );

const on = (itemKey: string, effectKey: string) => ({ effectKey, itemKey });
const pricedKeys = (variantKey: string, positions: readonly number[]) =>
  positions.map((position) => `${variantKey}-price-${position}`);
const evidenceRefsOf = (plan: SymmyFixtureExecutionPlan) =>
  textRequestOf(effectOf(plan, 'product-0-variant-0', 'variant-facts-0'))?.evidenceRefs;
const created = (plan: SymmyFixtureExecutionPlan) => createPayloadOf(effectOf(plan, 'product-0', 'product-create'));
const priceRecordOf = (plan: SymmyFixtureExecutionPlan) =>
  priceRequestOf(effectOf(plan, 'product-0-variant-0-price-0', 'price-define'))?.sourceAssertion.sourceRecord;

it.effect('plans a GTIN on its exact variant and waits for an explicit ACTIVE transition', () =>
  Effect.gen(function* gtinPlan() {
    const source = templateInput(priceDefaults);
    const confirm = operation('commerce.catalog', 'commerce.catalog.confirm-gtin', '1');
    const enrolled = decodeTemplate({
      ...source,
      items: [
        source.items[0],
        enroll('VARIANT', 'enrolled-variant', createVariant, variantFacts, confirm),
        source.items[2],
      ],
    });
    const gtin = {
      candidateJson: yield* encodeSymmyGtinCandidate('4006381333931'),
      effectiveAt: '2026-01-01T00:00:00.000Z',
    };
    const additionalGtin = {
      candidateJson: yield* encodeSymmyGtinCandidate('96385074'),
      effectiveAt: gtin.effectiveAt,
    };
    const plan = Option.getOrThrow(
      yield* build(rowsOf(product({ lifecycle: 'ACTIVE' }, [variant({ gtin }), variant({ gtin: additionalGtin })])), {
        template: enrolled,
      }),
    );
    for (const [position, expectedGtin] of [gtin, additionalGtin].entries()) {
      const itemKey = `product-0-variant-${position}`;
      const effect = effectOf(plan, itemKey, 'variant-gtin');
      const dependent = dependentOf(effect);
      expect(dependent?.parent).toEqual({ effectKey: 'product-create', itemKey: 'product-0' });
      expect(effect.dependsOn).toContainEqual({ effectKey: 'product-update', itemKey: 'product-0' });
      if (position === 0) {
        expect(dependent?.variantParent).toBeUndefined();
        expect(effect.dependsOn).not.toContain('variant-create');
      } else {
        expect(dependent?.variantParent).toEqual({ effectKey: 'variant-create', itemKey });
        expect(effect.dependsOn).toContain('variant-create');
      }
      const gtinPayload = Option.getOrThrow(
        Match.value(dependent?.request).pipe(
          Match.when({ _tag: 'ConfirmVariantGtin' }, ({ payload }) => payload),
          Match.option,
        ),
      );
      expect(gtinPayload).toMatchObject({ ...expectedGtin, reason: SYMMY_PRODUCT_REASON });
    }
    expect(symmyProductPlanSize({ variants: [{ gtin }] })).toEqual({ effects: 2, items: 2 });
    expect(symmyProductPlanSize({ variants: [{ gtin }, { gtin: additionalGtin }] })).toEqual({ effects: 4, items: 3 });
    expect(Option.isNone(yield* build(rowsOf(product({}, [variant({ gtin })]))))).toBe(true);
  }),
);

it.effect('keeps demo Product text and Variant SKU effects alongside the new GTIN on one Variant item', () =>
  Effect.gen(function* combinedSourceMeanings() {
    const source = templateInput(priceDefaults);
    const enrolled = decodeTemplate({
      ...source,
      items: [
        source.items[0],
        enroll(
          'VARIANT',
          'enrolled-variant',
          createVariant,
          variantFacts,
          variantSku,
          operation('commerce.catalog', 'commerce.catalog.confirm-gtin', '1'),
        ),
        source.items[2],
      ],
    });
    const gtin = {
      candidateJson: yield* encodeSymmyGtinCandidate('4006381333931'),
      effectiveAt: '2026-01-01T00:00:00.000Z',
    };
    const rows = rowsOf(
      product({ localized: [{ locale: 'en', name: 'Chair' }] }, [variant({ gtin, sku: 'CHAIR-RED' })]),
    );
    const plan = Option.getOrThrow(yield* build(rows, { template: enrolled }));
    expect(itemOf(plan, 'product-0').effects).toHaveLength(2);
    expect(itemOf(plan, 'product-0-variant-0').effects.map(({ effectKey }) => effectKey)).toEqual([
      'variant-sku',
      'variant-gtin',
    ]);
    expect(skuRequestOf(effectOf(plan, 'product-0-variant-0', 'variant-sku'))?.code).toBe('CHAIR-RED');
    expect(
      Schema.is(Schema.TaggedStruct('ConfirmVariantGtin', {}))(
        dependentOf(effectOf(plan, 'product-0-variant-0', 'variant-gtin'))?.request,
      ),
    ).toBe(true);
    expect(symmyProductPlanSize(rows[0])).toEqual({ effects: 4, items: 2 });
  }),
);

it.effect('retains bounded invalid GTIN candidates through admission and the sealed dependent plan', () =>
  Effect.gen(function* admittedGtinCandidates() {
    const source = templateInput(priceDefaults);
    const enrolled = decodeTemplate({
      ...source,
      items: [
        source.items[0],
        enroll(
          'VARIANT',
          'enrolled-variant',
          createVariant,
          variantFacts,
          operation('commerce.catalog', 'commerce.catalog.confirm-gtin', '1'),
        ),
        source.items[2],
      ],
    });
    for (const code of [
      '1234567',
      'not-a-gtin',
      ' 4006381333931 ',
      '1'.repeat(64),
      '4006381333932',
      '\u0000',
      '\uD800',
    ]) {
      const admitted = yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)({
        idempotencyKey: 'bounded-gtin-candidate',
        priceGroupFacts: [],
        products: yield* Schema.encodeEffect(SymmyProductRowsSchema)(
          rowsOf(
            product({}, [
              variant({
                gtin: { candidateJson: yield* encodeSymmyGtinCandidate(code), effectiveAt: '2026-01-01T00:00:00.000Z' },
              }),
            ]),
          ),
        ),
        routeKey: 'productsBatch',
      });
      const roundtrip = yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)(
        yield* Schema.encodeEffect(AdmitSymmyJobPayloadSchema)(admitted),
      );
      const rows = Option.getOrThrow(Option.fromUndefinedOr(roundtrip.products));
      for (const withoutLegalEntity of [false, true]) {
        const built = Option.getOrThrow(yield* build(rows, { template: enrolled, withoutLegalEntity }));
        const plan = decodeTemplate(yield* Schema.encodeEffect(SymmyFixtureExecutionPlanSchema)(built));
        const request = dependentOf(effectOf(plan, 'product-0-variant-0', 'variant-gtin'))?.request;
        const payload = Option.getOrThrow(
          Match.value(request).pipe(
            Match.when({ _tag: 'ConfirmVariantGtin' }, ({ payload: candidatePayload }) => candidatePayload),
            Match.option,
          ),
        );
        expect(payload.candidateJson).toBe(yield* encodeSymmyGtinCandidate(code));
      }
    }
  }),
);

it.effect('pins source Categories after Product creation and makes every Price wait for their assignments', () =>
  Effect.gen(function* categoryPlan() {
    const categories = [
      ref('commerce.catalog', 'commerce.catalog.product-category', '81'),
      ref('commerce.catalog', 'commerce.catalog.product-category', '82'),
    ];
    const source = templateInput(priceDefaults);
    const enrolled = decodeTemplate({
      ...source,
      items: [
        enroll('PRODUCT', 'enrolled-product', createProduct, updateProduct, categoryAssignment),
        ...source.items.slice(1),
      ],
    });
    const plan = Option.getOrThrow(
      yield* build(rowsOf(product({ categories, lifecycle: 'ACTIVE' }, [variant({ prices: [price()] })])), {
        template: enrolled,
      }),
    );
    for (const [index, categoryRef] of categories.entries()) {
      expect(effectOf(plan, 'product-0', `category-assign-${index}`)).toMatchObject({
        dependsOn: [{ effectKey: 'product-create', itemKey: 'product-0' }],
        intent: {
          parent: { effectKey: 'product-create', itemKey: 'product-0' },
          request: { _tag: 'AddProductCategoryAssignment', payload: { categoryRef, reason: SYMMY_PRODUCT_REASON } },
        },
        operation: categoryAssignment,
      });
      expect(effectOf(plan, 'product-0-variant-0-price-0', 'price-define').dependsOn).toContainEqual({
        effectKey: `category-assign-${index}`,
        itemKey: 'product-0',
      });
    }
    expect(Option.isNone(yield* build(rowsOf(product({ categories }))))).toBe(true);
    expect(
      Option.isNone(
        yield* build(rowsOf(product({ categories: [{ ...categories[0], tenantId: legalEntityId }] })), {
          template: enrolled,
        }),
      ),
    ).toBe(true);
    const absent = Option.getOrThrow(yield* build(rowsOf(product()), { template: enrolled }));
    expect(itemOf(absent, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual(['product-create']);
    expect(symmyProductPlanSize({ categories, variants: [{}] }).effects).toBe(3);
  }),
);

it.effect('plans readiness only for explicit ACTIVE under an enrolled axis-free untyped policy', () =>
  Effect.gen(function* readinessPlan() {
    const source = templateInput(priceDefaults);
    const readyTemplate = decodeTemplate({
      ...source,
      catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'cs-CZ', unitRef },
      items: [
        enroll('PRODUCT', 'enrolled-product', createProduct, ...readinessOperations),
        enroll('VARIANT', 'enrolled-variant', createVariant, variantFacts),
        enroll('PRICE', 'enrolled-price', priceDefine),
      ],
    });
    const active = yield* build(rowsOf(product({ lifecycle: 'ACTIVE' }, [variant({ prices: [price()] })])), {
      template: readyTemplate,
    });
    expect(Option.isSome(active)).toBe(true);
    if (Option.isNone(active)) {
      return yield* Effect.die('Expected an ACTIVE plan');
    }
    const { effects } = itemOf(active.value, 'product-0');
    expect(
      effects.map(({ effectKey, operation: selectedOperation }) => [effectKey, selectedOperation.entrypointKey]),
    ).toEqual([
      ['product-create', 'commerce.catalog.create-product'],
      ['readiness-axes', 'commerce.catalog.govern-variant-axes'],
      ['readiness-confirm', 'commerce.catalog.confirm-variant-combination'],
      ['readiness-name', 'commerce.catalog.set-product-localized-facts'],
      ['readiness-activate', 'commerce.catalog.update-product'],
      ['readiness-unit', 'commerce.catalog.set-product-unit-target-divisibility'],
      ['readiness-untyped', 'commerce.catalog.decide-product-type-unnecessary'],
    ]);
    expect(effectOf(active.value, 'product-0', 'readiness-name').intent).toMatchObject({
      request: { kind: 'AXIS_FREE_UNTYPED', locale: 'cs-CZ', name: 'Chair', step: 'NAME' },
    });
    expect(itemOf(active.value, 'product-0-variant-0-price-0').effects[0]?.dependsOn).toContainEqual({
      effectKey: 'readiness-untyped',
      itemKey: 'product-0',
    });
    const draft = yield* build(rowsOf(product()), { template: readyTemplate });
    expect(Option.isSome(draft)).toBe(true);
    if (Option.isNone(draft)) {
      return yield* Effect.die('Expected a DRAFT plan');
    }
    expect(itemOf(draft.value, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual(['product-create']);
    return yield* Effect.void;
  }),
);

it.effect('orders readiness after every explicit product text, including the readiness locale', () =>
  Effect.gen(function* localizedReadinessOrder() {
    const readyTemplate = decodeTemplate({
      ...templateInput(priceDefaults),
      catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'cs-CZ', unitRef },
      items: [enroll('PRODUCT', 'enrolled-product', createProduct, ...readinessOperations)],
    });
    const textCases: readonly (readonly { description?: string; locale: string; name?: string }[])[] = [
      [
        { description: 'Zdrojový popis', locale: 'cs-CZ', name: 'Zdrojová židle' },
        { locale: 'en', name: 'Source chair' },
      ],
      [{ description: 'Pouze zdrojový popis', locale: 'cs-CZ' }],
    ];
    for (const localized of textCases) {
      const plan = Option.getOrThrow(
        yield* build(rowsOf(product({ lifecycle: 'ACTIVE', localized })), { template: readyTemplate }),
      );
      const axes = effectOf(plan, 'product-0', 'readiness-axes');
      for (const [index, { locale, ...facts }] of localized.entries()) {
        const effectKey = `product-facts-${index}`;
        expect(axes.dependsOn).toContainEqual({ effectKey, itemKey: 'product-0' });
        expect(textRequestOf(effectOf(plan, 'product-0', effectKey))).toMatchObject({ facts, locale });
      }
      // Every later readiness step waits for AXES, so NAME and activation cannot bypass a pending source text.
      for (const step of ['confirm', 'name', 'activate', 'unit', 'untyped']) {
        expect(effectOf(plan, 'product-0', `readiness-${step}`).dependsOn).toContainEqual({
          effectKey: 'readiness-axes',
          itemKey: 'product-0',
        });
      }
      expect(effectOf(plan, 'product-0', 'readiness-name').intent).toMatchObject({
        request: { locale: 'cs-CZ', name: 'Chair', step: 'NAME' },
      });
    }
  }),
);

it('rejects noncanonical readiness locales at route enrollment', () => {
  for (const locale of ['x', 'cs-cz', ' cs-CZ', 'cs-CZ ']) {
    expect(() =>
      decodeTemplate({
        ...templateInput(),
        catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale, unitRef },
      }),
    ).toThrow();
  }
  expect(
    decodeTemplate({
      ...templateInput(),
      catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'cs-CZ', unitRef },
    }).catalogReadiness?.locale,
  ).toBe('cs-CZ');
});

it.effect('readies, activates and prices an ACTIVE row whatever unsupported hints it reports', () =>
  Effect.gen(function* hintedReadiness() {
    const readyTemplate = decodeTemplate({
      ...templateInput(priceDefaults),
      catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'cs-CZ', unitRef },
      items: [
        enroll('PRODUCT', 'enrolled-product', createProduct, ...readinessOperations),
        enroll('VARIANT', 'enrolled-variant', createVariant, variantFacts),
        enroll('PRICE', 'enrolled-price', priceDefine),
      ],
    });
    for (const hint of ['AttributeHint', 'ClassificationHint'] as const) {
      const plan = Option.getOrThrow(
        yield* build(rowsOf(product({ lifecycle: 'ACTIVE', unsupported: [hint] }, [variant({ prices: [price()] })])), {
          template: readyTemplate,
        }),
      );
      expect(itemOf(plan, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual([
        'product-create',
        'readiness-axes',
        'readiness-confirm',
        'readiness-name',
        'readiness-activate',
        'readiness-unit',
        'readiness-untyped',
      ]);
      expect(effectOf(plan, 'product-0', 'readiness-untyped').operation.entrypointKey).toBe(
        'commerce.catalog.decide-product-type-unnecessary',
      );
      expect(itemOf(plan, 'product-0-variant-0-price-0').effects[0]?.dependsOn).toContainEqual({
        effectKey: 'readiness-untyped',
        itemKey: 'product-0',
      });
      expect(itemOf(plan, 'product-0').unsupportedBranches).toEqual([{ branchKey: hint, kind: hint }]);
    }
  }),
);

it.effect(
  'activates an ACTIVE product with several variants through its initial variant and prices every variant',
  () =>
    Effect.gen(function* severalVariants() {
      const readyTemplate = decodeTemplate({
        ...templateInput(priceDefaults),
        catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'cs-CZ', unitRef },
        items: [
          enroll('PRODUCT', 'enrolled-product', createProduct, ...readinessOperations),
          enroll('VARIANT', 'enrolled-variant', createVariant, variantFacts),
          enroll('PRICE', 'enrolled-price', priceDefine),
        ],
      });
      const plan = Option.getOrThrow(
        yield* build(
          rowsOf(product({ lifecycle: 'ACTIVE' }, [variant({ prices: [price()] }), variant({ prices: [price()] })])),
          { template: readyTemplate },
        ),
      );
      const parent = { effectKey: 'product-create', itemKey: 'product-0' };
      const further = { effectKey: 'variant-create', itemKey: 'product-0-variant-1' };
      // Catalog holds one ACTIVE Variant per axis combination: no untyped decision, the further Variant stays a draft.
      expect(itemOf(plan, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual([
        'product-create',
        'readiness-axes',
        'readiness-confirm',
        'readiness-name',
        'readiness-activate',
        'readiness-unit',
      ]);
      // Every Variant is created while the Product is still at revision 1.
      expect(effectOf(plan, 'product-0', 'readiness-axes').dependsOn).toEqual([parent, further]);
      expect(itemOf(plan, 'product-0').unsupportedBranches).toBeUndefined();
      expect(itemKeys(plan).filter((key) => key.includes('-price-'))).toHaveLength(2);
      expect(itemOf(plan, 'product-0-variant-1-price-0').effects[0]?.dependsOn).toEqual([
        parent,
        further,
        { effectKey: 'readiness-unit', itemKey: 'product-0' },
      ]);
    }),
);
const variantCreateOf = (effect: Effect_) =>
  Option.getOrUndefined(
    Match.value(effect.intent).pipe(
      Match.when({ _tag: 'CatalogCreateVariantFromProductEffect' }, (intent) => intent),
      Match.option,
    ),
  );

it.effect('names an identity exactly as WebCrypto does', () =>
  Effect.gen(function* sameDigest() {
    const identities = [
      '',
      'product:erpId:P-1',
      'product:sku:Příliš žluťoučký kůň',
      'evidence\u0000tenant\u0000record',
      'unpaired \uD800 surrogate',
      // Around the 64-byte block of SHA-256, and past it.
      ...[55, 56, 63, 64, 65, 400].map((length) => 'x'.repeat(length)),
    ];
    for (const text of identities) {
      expect(yield* identityDigest(text), text).toBe(yield* webCryptoDigest(text));
    }
  }),
);

describe('Symmy product plan from the public rows', () => {
  it.effect(
    'keeps each stated sales term for the very Catalog Variant the plan creates, and plans no effect for it',
    () =>
      Effect.gen(function* salesTermsByVariant() {
        const stated = rowsOf(
          product({}, [
            variant({ salesTerms: { orderMultiple: '10' } }),
            variant({ salesTerms: { orderMultiple: null } }),
            variant(),
          ]),
          product({}, [variant()]),
        );
        const plan = Option.getOrThrow(yield* build(stated));
        const terms = yield* symmyProductVariantSalesTerms({ digest, prices: Option.none(), rows: stated, tenantId });
        const initial = created(plan)?.variantId;
        const further = variantCreateOf(effectOf(plan, 'product-0-variant-1', 'variant-create'))?.payload.variantRef;
        assert.isDefined(initial);
        assert.isDefined(further);
        expect(terms).toEqual([
          { salesTerms: { orderMultiple: '10' }, variantId: initial },
          { salesTerms: { orderMultiple: null }, variantId: further.resourceId },
        ]);
        // A term is no owner write: the same rows without terms plan exactly the same effects.
        const unstated = rowsOf(product({}, [variant(), variant(), variant()]), product({}, [variant()]));
        const encode = Schema.encodeEffect(SymmyFixtureExecutionPlanSchema);
        expect(yield* encode(plan)).toEqual(yield* encode(Option.getOrThrow(yield* build(unstated))));
        expect(
          yield* symmyProductVariantSalesTerms({ digest, prices: Option.none(), rows: unstated, tenantId }),
        ).toEqual([]);
      }),
  );

  it.effect('keeps the SEO texts a product states for each of its variants', () =>
    Effect.gen(function* seoByVariant() {
      const rows = rowsOf(
        product({ seoDescription: null, seoTitle: 'Titulek' }, [
          variant({ salesTerms: { orderMultiple: '10' } }),
          variant(),
        ]),
        product({}, [variant()]),
      );
      const terms = yield* symmyProductVariantSalesTerms({ digest, prices: Option.none(), rows, tenantId });
      expect(terms.map(({ salesTerms }) => salesTerms)).toEqual([
        { orderMultiple: '10', seoDescription: null, seoTitle: 'Titulek' },
        { seoDescription: null, seoTitle: 'Titulek' },
      ]);
    }),
  );

  it('refuses a sales term that is not a positive decimal text', () => {
    for (const orderMultiple of ['0', '-1', '1.0000001', '2000000', 5]) {
      expect(Result.isFailure(decodeRows([product({}, [variant({ salesTerms: { orderMultiple } })])]))).toBe(true);
    }
    expect(Result.isSuccess(decodeRows([product({}, [variant({ salesTerms: { orderMultiple: '0.25' } })])]))).toBe(
      true,
    );
  });

  it.effect(
    'keeps the shop unit of each mapped ERP unit code with the sales terms, and reports an unmapped code as unsupported',
    () =>
      Effect.gen(function* unitByVariant() {
        const stated = rowsOf(
          product({}, [
            variant({ unitCode: 'St.' }),
            variant({ salesTerms: { orderMultiple: '2.5' }, unitCode: 'kg' }),
          ]),
          product({}, [variant({ unitCode: 'Xyz' })]),
        );
        const plan = Option.getOrThrow(yield* build(stated));
        const terms = yield* symmyProductVariantSalesTerms({ digest, prices: Option.none(), rows: stated, tenantId });
        const initial = created(plan)?.variantId;
        const further = variantCreateOf(effectOf(plan, 'product-0-variant-1', 'variant-create'))?.payload.variantRef;
        assert.isDefined(initial);
        assert.isDefined(further);
        expect(terms).toEqual([
          { salesTerms: { unit: 'ks' }, variantId: initial },
          { salesTerms: { orderMultiple: '2.5', unit: 'kg' }, variantId: further.resourceId },
        ]);
        expect(itemOf(plan, 'product-0').unsupportedBranches).toBeUndefined();
        expect(itemOf(plan, 'product-1').unsupportedBranches).toEqual([
          { branchKey: 'VariantUnitHint', kind: 'VariantUnitHint' },
        ]);
      }),
  );

  it('refuses an ERP unit code that is empty or longer than the identifier limit', () => {
    expect(Result.isFailure(decodeRows([product({}, [variant({ unitCode: '' })])]))).toBe(true);
    expect(Result.isFailure(decodeRows([product({}, [variant({ unitCode: 'x'.repeat(301) })])]))).toBe(true);
  });

  it.effect('maps a plain product to one Product create with a derived initial variant', () =>
    Effect.gen(function* maps() {
      const plan = Option.getOrThrow(
        yield* build(
          rowsOf(
            product({ description: 'A chair', identifier: { type: 'sku', value: 'CHAIR-1' } }, [
              variant({ identifier: { type: 'sku', value: 'CHAIR-1-RED' } }),
            ]),
          ),
        ),
      );
      expect(itemKeys(plan)).toEqual(['product-0']);
      const [item] = plan.items;
      expect(item?.source).toEqual({
        entityKind: 'PRODUCT',
        issuerId: 'route-issuer',
        sourceNamespace: 'route-namespace',
        sourceRecordId: 'product:sku:CHAIR-1',
      });
      expect(item?.unsupportedBranches).toBeUndefined();
      const effect = effectOf(plan, 'product-0', 'product-create');
      expect(effect.operation).toEqual(createProduct);
      expect(effect.dependsOn).toBeUndefined();
      const payload = createPayloadOf(effect);
      expect(payload).toMatchObject({
        classification: { kind: 'INDEPENDENT_PRODUCT' },
        description: 'A chair',
        name: 'Chair',
        reason: SYMMY_PRODUCT_REASON,
        sourceCorrelation: {
          initialVariantRecordId: 'variant:sku:CHAIR-1-RED',
          issuerId: 'route-issuer',
          mappingRevision: 'mapping-v1',
          recordId: 'product:sku:CHAIR-1',
          recordNamespace: 'route-namespace',
          routeScope: '66666666-6666-4666-8666-666666666666',
        },
      });
      expect(payload?.variantId).toMatch(/^[0-9a-f-]{36}$/u);
    }),
  );

  it.effect(
    'derives only the occurrences from the idempotency key, so a replay under the same key is the same plan',
    () =>
      Effect.gen(function* derives() {
        const rows = rowsOf(product({}, [variant({ prices: [price()] }), variant()]), product());
        const first = Option.getOrThrow(yield* build(rows));
        const second = Option.getOrThrow(yield* build(rows));
        const other = Option.getOrThrow(yield* build(rows, { idempotencyKey: 'product-key-2' }));
        const encode = Schema.encodeEffect(SymmyFixtureExecutionPlanSchema);
        expect(yield* encode(second)).toEqual(yield* encode(first));
        expect(other.items.map(({ sourceOccurrenceId }) => sourceOccurrenceId)).not.toEqual(
          first.items.map(({ sourceOccurrenceId }) => sourceOccurrenceId),
        );
        expect(other.items.map(({ source }) => source)).toEqual(first.items.map(({ source }) => source));
        expect(first.items[0]?.source.sourceRecordId).toBe('product:erpId:P-0');
      }),
  );

  it.effect('gives the same product under a new idempotency key the same record, evidence and Variant', () =>
    Effect.gen(function* resent() {
      const rows = rowsOf(
        product({ identifier: { type: 'erpId', value: '1111S999025000' } }, [
          variant({
            identifier: { type: 'variantId', value: 'OC60000101' },
            localized: [{ locale: 'cs', name: 'Šroub' }],
            prices: [price()],
          }),
        ]),
      );
      const first = Option.getOrThrow(yield* build(rows));
      const again = Option.getOrThrow(yield* build(rows, { idempotencyKey: 'product-key-resent' }));
      expect(evidenceRefsOf(again)).toEqual(evidenceRefsOf(first));
      expect(evidenceRefsOf(first)?.[0]).toMatch(/^symmy-product:[0-9a-f]{64}$/u);
      expect(itemOf(again, 'product-0').source.sourceRecordId).toBe('product:erpId:1111S999025000');
      expect(itemOf(again, 'product-0').source).toEqual(itemOf(first, 'product-0').source);
      expect(created(again)?.sourceCorrelation).toEqual(created(first)?.sourceCorrelation);
      expect(created(again)?.sourceCorrelation?.initialVariantRecordId).toBe('variant:variantId:OC60000101');
      expect(created(again)?.variantId).toBe(created(first)?.variantId);
      expect(created(again)?.variantId).toBeDefined();
      expect(priceRecordOf(again)).toEqual(priceRecordOf(first));
      expect(itemOf(again, 'product-0').sourceOccurrenceId).not.toBe(itemOf(first, 'product-0').sourceOccurrenceId);
    }),
  );

  it('refuses a row or a variant without an identifier and an identifier named twice', () => {
    const decode = Schema.decodeUnknownResult(SymmyProductRowsSchema);
    const named = identified(product({}, [variant(), variant()]), 0);
    expect(Result.isSuccess(decode([named]))).toBe(true);
    const { identifier: _product, ...unnamed } = named;
    expect(Result.isFailure(decode([unnamed]))).toBe(true);
    const [initial, further] = named.variants;
    const { identifier: _variant, ...unnamedVariant } = initial ?? {};
    expect(Result.isFailure(decode([{ ...named, variants: [unnamedVariant, further] }]))).toBe(true);
    expect(Result.isFailure(decode([{ ...named, variants: [initial, initial] }]))).toBe(true);
    expect(Result.isFailure(decode([named, named]))).toBe(true);
    // The same variant identifier under two products is two records, scoped by their products.
    expect(Result.isSuccess(decode([named, { ...named, identifier: { type: 'erpId', value: 'P-other' } }]))).toBe(true);
  });

  it.effect('keeps the business intent of a named product the same under another key, so a re-send is a replay', () =>
    Effect.gen(function* replays() {
      const rows = rowsOf(
        product({ identifier: { type: 'erpId', value: 'P-1' } }, [
          variant({ identifier: { type: 'variantId', value: 'V-1' } }),
          variant({ identifier: { type: 'variantId', value: 'V-2' } }),
        ]),
      );
      const first = Option.getOrThrow(yield* build(rows));
      const again = Option.getOrThrow(yield* build(rows, { idempotencyKey: 'another-key' }));
      expect(effectOf(again, 'product-0', 'product-create').intent).toEqual(
        effectOf(first, 'product-0', 'product-create').intent,
      );
      expect(effectOf(again, 'product-0-variant-1', 'variant-create').intent).toEqual(
        effectOf(first, 'product-0-variant-1', 'variant-create').intent,
      );
    }),
  );

  it.effect('keeps one native Price source fact across new-key deliveries without reusing request identities', () =>
    Effect.gen(function* replaysPriceSourceFact() {
      const rows = rowsOf(
        product({ identifier: { type: 'erpId', value: 'P-1' } }, [
          variant({
            identifier: { type: 'variantId', value: 'V-1' },
            prices: [price({ effectiveFrom: '2026-01-01T10:00:00.000Z' })],
          }),
        ]),
      );
      const first = Option.getOrThrow(yield* build(rows));
      const again = Option.getOrThrow(
        yield* build(rows, {
          idempotencyKey: 'another-key',
          receivedAt: DateTime.makeUnsafe('2026-01-02T12:00:00.000Z'),
        }),
      );
      const original = priceRequestOf(effectOf(first, 'product-0-variant-0-price-0', 'price-define'));
      const replay = priceRequestOf(effectOf(again, 'product-0-variant-0-price-0', 'price-define'));
      if (original === undefined || replay === undefined) {
        return yield* Effect.die('Expected both admitted Price requests');
      }
      const originalAssertion = yield* Schema.decodeUnknownEffect(PriceSourceAssertionInputSchema)(
        original.sourceAssertion,
      );
      const replayAssertion = yield* Schema.decodeUnknownEffect(PriceSourceAssertionInputSchema)(
        replay.sourceAssertion,
      );

      expect(replay.priceRef).not.toEqual(original.priceRef);
      expect(replayAssertion.sourceAssertionId).not.toBe(originalAssertion.sourceAssertionId);
      expect(replayAssertion.timing.importedAt).not.toBe(originalAssertion.timing.importedAt);
      expect(replayAssertion.sourceRecord).toEqual(originalAssertion.sourceRecord);
      expect(priceSourceFactFingerprint(replayAssertion)).toBe(priceSourceFactFingerprint(originalAssertion));
      expect(replayAssertion).toEqual({
        ...originalAssertion,
        sourceAssertionId: replayAssertion.sourceAssertionId,
        timing: { ...originalAssertion.timing, importedAt: replayAssertion.timing.importedAt },
      });
      // A real source change is not a delivery replay, even when it names the same native Price.
      for (const changed of [
        { ...replayAssertion, sourceAuthority: { ...replayAssertion.sourceAuthority, sourceAuthorityVersion: '2' } },
        { ...replayAssertion, mapping: { ...replayAssertion.mapping, mappingContractVersion: 'mapping-v2' } },
        {
          ...replayAssertion,
          sourceRecord: {
            ...replayAssertion.sourceRecord,
            sourceSystem: { ...replayAssertion.sourceRecord.sourceSystem, sourceSystemRef: 'OTHER_PRICES' },
          },
        },
        {
          ...replayAssertion,
          originalAssertion: {
            ...replayAssertion.originalAssertion,
            monetaryAmount: { ...replayAssertion.originalAssertion.monetaryAmount, amount: '26' },
          },
        },
      ]) {
        expect(priceSourceFactFingerprint(changed)).not.toBe(priceSourceFactFingerprint(originalAssertion));
      }
      return yield* Effect.void;
    }),
  );

  it.effect('orders the effects and names what each one waits for', () =>
    Effect.gen(function* orders() {
      const plan = Option.getOrThrow(
        yield* build(
          rowsOf(
            product({ lifecycle: 'ACTIVE' }, [
              variant({ localized: [{ locale: 'en', name: 'Chair' }], prices: [price()] }),
              variant({ localized: [{ locale: 'cs', name: 'Zidle' }], prices: [price()] }),
            ]),
          ),
        ),
      );
      expect(itemKeys(plan)).toEqual([
        'product-0',
        'product-0-variant-0',
        'product-0-variant-1',
        'product-0-variant-0-price-0',
        'product-0-variant-1-price-0',
      ]);
      const parent = { effectKey: 'product-create', itemKey: 'product-0' };
      const further = { effectKey: 'variant-create', itemKey: 'product-0-variant-1' };
      const update = { effectKey: 'product-update', itemKey: 'product-0' };
      expect(effectOf(plan, 'product-0', 'product-update').dependsOn).toEqual(['product-create', further]);
      const initialFacts = effectOf(plan, 'product-0-variant-0', 'variant-facts-0');
      expect(initialFacts.dependsOn).toEqual([parent]);
      expect(initialFacts.originalTarget).toBeUndefined();
      expect(dependentOf(initialFacts)?.variantParent).toBeUndefined();
      expect(dependentOf(effectOf(plan, 'product-0-variant-1', 'variant-facts-0'))?.variantParent).toEqual(further);
      const create = effectOf(plan, 'product-0-variant-1', 'variant-create');
      expect(create.dependsOn).toEqual([parent]);
      expect(variantCreateOf(create)).toBeDefined();
      expect(effectOf(plan, 'product-0-variant-1', 'variant-facts-0').dependsOn).toEqual([parent, 'variant-create']);
      expect(effectOf(plan, 'product-0-variant-0-price-0', 'price-define').dependsOn).toEqual([parent, update]);
      expect(effectOf(plan, 'product-0-variant-1-price-0', 'price-define').dependsOn).toEqual([
        parent,
        further,
        update,
      ]);
    }),
  );

  it.effect('a metre card keeps the enrolled one-sales-unit price identity', () =>
    Effect.gen(function* metre() {
      const plan = Option.getOrThrow(
        yield* build(rowsOf(product({}, [variant({ prices: [price()], unitCode: 'm' })]))),
      );
      const request = priceRequestOf(effectOf(plan, 'product-0-variant-0-price-0', 'price-define'));
      expect(request?.identityKey.unitBasis).toEqual(priceDefaults.unitBasis);
    }),
  );

  it.effect('links a price to its variant and the Product created by the same job', () =>
    Effect.gen(function* links() {
      const plan = Option.getOrThrow(
        yield* build(rowsOf(product({}, [variant({ prices: [price()] }), variant({ prices: [price()] })]))),
      );
      expect(itemKeys(plan)).toEqual([
        'product-0',
        'product-0-variant-1',
        'product-0-variant-0-price-0',
        'product-0-variant-1-price-0',
      ]);
      // The poll folds variants and prices back into their product: items[n] is product n.
      expect(new Set(itemKeys(plan).map(symmyRequestItemKey))).toEqual(new Set(['product-0']));
      const initial = effectOf(plan, 'product-0-variant-0-price-0', 'price-define');
      expect(initial.operation).toEqual(priceDefine);
      expect(dependentOf(initial)?.parent).toEqual({ effectKey: 'product-create', itemKey: 'product-0' });
      expect(dependentOf(initial)?.variantParent).toBeUndefined();
      const request = priceRequestOf(initial);
      expect(request?.identityKey).toMatchObject({
        commercialScope: { channelId: 'B2B', marketId: 'cz-market', sellingLegalEntityId: legalEntityId },
        currencyCode: 'CZK',
        priceGroupSelector: { kind: 'NO_GROUP' },
        unitBasis: { quantity: '1' },
      });
      expect(request?.identityKey).not.toHaveProperty('catalogSelection');
      expect(request?.reason).toBe(SYMMY_PRICE_REASON);
      expect(request?.effectiveFrom).toBe('2026-01-01T12:00:00.000Z');
      expect(request?.priceRef).toEqual(initial.originalTarget);
      expect(dependentOf(effectOf(plan, 'product-0-variant-1-price-0', 'price-define'))?.variantParent).toEqual({
        effectKey: 'variant-create',
        itemKey: 'product-0-variant-1',
      });
    }),
  );

  it.effect('names the price list of a price group code the route resolved, and refuses an unknown one', () =>
    Effect.gen(function* groups() {
      const rows = rowsOf(
        product({}, [
          variant({ prices: [price({ priceGroupCode: 'wholesale' }), price({ priceGroupCode: 'other' })] }),
        ]),
      );
      const plan = Option.getOrThrow(yield* build(rows, { groups: [{ code: 'wholesale', priceGroupRef: groupRef }] }));
      expect(itemKeys(plan)).toEqual(['product-0', 'product-0-variant-0-price-0']);
      const request = priceRequestOf(effectOf(plan, 'product-0-variant-0-price-0', 'price-define'));
      expect(request?.identityKey.priceGroupSelector).toEqual({ kind: 'PRICE_GROUP', priceGroupRef: groupRef });
      expect(itemOf(plan, 'product-0').unsupportedBranches).toEqual([{ branchKey: 'PriceHint', kind: 'PriceHint' }]);
    }),
  );

  it.effect('reports an ambiguous class as a PriceHint instead of choosing either list', () =>
    Effect.gen(function* ambiguous() {
      const rows = rowsOf(product({}, [variant({ prices: [price({ priceGroupCode: 'class' })] })]));
      const groups = [groupRef, { ...groupRef, resourceId: unitRef.resourceId }].map((priceGroupRef) => ({
        code: 'class',
        priceGroupRef,
      }));
      const plan = Option.getOrThrow(yield* build(rows, { groups }));
      expect(itemKeys(plan)).toEqual(['product-0']);
      expect(itemOf(plan, 'product-0').unsupportedBranches).toEqual([{ branchKey: 'PriceHint', kind: 'PriceHint' }]);
    }),
  );

  it.effect('uses the price-list policy for three class prices and the product policy only for base prices', () =>
    Effect.gen(function* policies() {
      const input = templateInput(priceDefaults);
      const groupPolicy = {
        ...input.priceSource.groupPolicy,
        mapping: { mappingContractRef: 'LISTS', mappingContractVersion: 'mapping-v1' },
      };
      const configured = decodeTemplate({ ...input, priceSource: { ...input.priceSource, groupPolicy } });
      const groups = ['TRIDA_0', 'SYMMY-T26-TRIDA_2', 'SYMMY-T26-TRIDA_3'].map((code, index) => ({
        code,
        priceGroupRef: { ...groupRef, resourceId: ref('', '', String(index + 1)).resourceId },
      }));
      const rows = rowsOf(
        ...Array.from({ length: 16 }, () =>
          product({}, [variant({ prices: [price(), ...groups.map(({ code }) => price({ priceGroupCode: code }))] })]),
        ),
      );
      const plan = Option.getOrThrow(yield* build(rows, { groups, template: configured }));
      expect(plan.items).toHaveLength(80);
      for (const index of rows.keys()) {
        const requests = [0, 1, 2, 3].map((position) =>
          priceRequestOf(effectOf(plan, `product-${index}-variant-0-price-${position}`, 'price-define')),
        );
        expect(requests.map((request) => request?.sourceAssertion.mapping)).toEqual([
          input.priceSource.mapping,
          groupPolicy.mapping,
          groupPolicy.mapping,
          groupPolicy.mapping,
        ]);
        expect(requests.slice(1).map((request) => request?.identityKey.priceGroupSelector)).toEqual(
          groups.map(({ priceGroupRef }) => ({ kind: 'PRICE_GROUP', priceGroupRef })),
        );
      }
    }),
  );

  it.effect('looks every price group fact up once for a unit of 128 priced products', () =>
    Effect.gen(function* factsOnce() {
      const unit = Array.from({ length: 128 }, (_, index) => index);
      let read = 0;
      const groups = unit.map((index) => ({
        get code() {
          read += 1;
          return `list-${index}`;
        },
        priceGroupRef: { ...groupRef, resourceId: ref('', '', String(index)).resourceId },
      }));
      const rows = rowsOf(
        ...unit.map((index) => product({}, [variant({ prices: [price({ priceGroupCode: `list-${index}` })] })])),
      );
      const plan = Option.getOrThrow(yield* build(rows, { groups }));
      expect(read).toBe(unit.length);
      expect(
        unit.map(
          (index) =>
            priceRequestOf(effectOf(plan, `product-${index}-variant-0-price-0`, 'price-define'))?.identityKey
              .priceGroupSelector,
        ),
      ).toEqual(groups.map(({ priceGroupRef }) => ({ kind: 'PRICE_GROUP', priceGroupRef })));
    }),
  );

  it.effect('keeps the bytes of the plan of a mixed product: a plan is hashed and replayed', () =>
    Effect.gen(function* sameBytes() {
      const other = { ...groupRef, resourceId: '33333333-3333-4333-8333-000000000010' };
      const rows = rowsOf(
        product({ lifecycle: 'ACTIVE', localized: texts(2) }, [
          variant({ localized: texts(1), prices: [price(), price({ priceGroupCode: 'wholesale' })], sku: 'A' }),
          variant({ prices: [price({ priceGroupCode: 'wholesale' }), price({ priceGroupCode: 'unknown' })], sku: 'B' }),
          variant({ prices: [price({ priceGroupCode: 'retail' })] }),
        ]),
        product({}, [variant({ prices: [price({ priceGroupCode: 'retail' })] })]),
      );
      const groups = [
        { code: 'wholesale', priceGroupRef: groupRef },
        { code: 'retail', priceGroupRef: other },
      ];
      const plan = Option.getOrThrow(yield* build(rows, { groups }));
      expect(yield* digest(JSON.stringify(plan))).toBe(
        'e3d5be6d540c502092cb43c780431d6a8a00e0bd2b3e331b6c31fc79cb202afe',
      );
    }),
  );

  it.effect(
    'plans four prices per variant in order, after all they wait for, and reports the ones it cannot name',
    () =>
      Effect.gen(function* fourPricesPerVariant() {
        const codes = ['wholesale', 'retail', 'partner'];
        const groups = codes.map((code, index) => ({
          code,
          priceGroupRef: { ...groupRef, resourceId: ref('', '', String(index + 20)).resourceId },
        }));
        const amounts = ['25.50', '20.10', '19.10', '18.10'];
        const startsAt = '2026-02-01T09:00:00.000Z';
        const receivedAt = '2026-01-01T12:00:00.000Z';
        const four = amounts.map((amount, index) =>
          price(index === 0 ? { amount, effectiveFrom: startsAt } : { amount, priceGroupCode: codes[index - 1] ?? '' }),
        );
        const tier = price({ amount: '15', minimumQuantity: '10' });
        const source = templateInput(priceDefaults);
        const ready = decodeTemplate({
          ...source,
          catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'cs-CZ', unitRef },
          items: [
            enroll('PRODUCT', 'enrolled-product', createProduct, ...readinessOperations),
            ...source.items.slice(1),
          ],
        });
        const rows = rowsOf(
          product({ lifecycle: 'ACTIVE', localized: texts(1) }, [
            variant({ prices: four, sku: 'A' }),
            variant({ prices: [tier, ...four], sku: 'B' }),
          ]),
          product({}, [variant({ prices: [...four, price({ priceGroupCode: 'unknown' })] })]),
          product({}, [variant({ prices: [tier] })]),
        );
        const named: string[] = [];
        const plan = Option.getOrThrow(
          yield* build(rows, {
            digest: (value) => {
              named.push(value);
              return identityDigest(value);
            },
            groups,
            receivedAt: DateTime.makeUnsafe(receivedAt),
            template: ready,
          }),
        );

        // The product, its variants, then its prices by variant and position; a tier takes a position but no item.
        expect(plan.items.map(({ effects, itemKey }) => [itemKey, effects.map(({ effectKey }) => effectKey)])).toEqual([
          [
            'product-0',
            [
              'product-create',
              'product-facts-0',
              'readiness-axes',
              'readiness-confirm',
              'readiness-name',
              'readiness-activate',
              'readiness-unit',
            ],
          ],
          ['product-0-variant-0', ['variant-sku']],
          ['product-0-variant-1', ['variant-create', 'variant-sku']],
          ...pricedKeys('product-0-variant-0', [0, 1, 2, 3]).map((itemKey) => [itemKey, ['price-define']]),
          ...pricedKeys('product-0-variant-1', [1, 2, 3, 4]).map((itemKey) => [itemKey, ['price-define']]),
          ['product-1', ['product-create']],
          ...pricedKeys('product-1-variant-0', [0, 1, 2, 3]).map((itemKey) => [itemKey, ['price-define']]),
          ['product-2', ['product-create']],
        ]);

        const furtherVariant = on('product-0-variant-1', 'variant-create');
        const readyLast = on('product-0', 'readiness-unit');
        const priced = [
          {
            dependsOn: [on('product-0', 'product-create'), readyLast],
            first: 0,
            itemKey: 'product-0-variant-0',
            parent: on('product-0', 'product-create'),
          },
          {
            dependsOn: [on('product-0', 'product-create'), furtherVariant, readyLast],
            first: 1,
            itemKey: 'product-0-variant-1',
            parent: on('product-0', 'product-create'),
          },
          {
            dependsOn: [on('product-1', 'product-create')],
            first: 0,
            itemKey: 'product-1-variant-0',
            parent: on('product-1', 'product-create'),
          },
        ];
        for (const { dependsOn, first, itemKey, parent } of priced) {
          for (const [index, amount] of amounts.entries()) {
            const effect = effectOf(plan, `${itemKey}-price-${first + index}`, 'price-define');
            const request = priceRequestOf(effect);
            const group = groups[index - 1];
            const effectiveFrom = index === 0 ? startsAt : receivedAt;
            expect(effect.dependsOn).toEqual(dependsOn);
            expect(dependentOf(effect)?.parent).toEqual(parent);
            expect(dependentOf(effect)?.variantParent).toEqual(
              dependsOn.find((dependency) => dependency === furtherVariant),
            );
            expect(request).toMatchObject({
              effectiveFrom,
              identityKey: {
                commercialScope: { ...priceDefaults.commercialScope, sellingLegalEntityId: legalEntityId },
                currencyCode: 'CZK',
                priceGroupSelector:
                  group === undefined
                    ? { kind: 'NO_GROUP' }
                    : { kind: 'PRICE_GROUP', priceGroupRef: group.priceGroupRef },
                unitBasis: priceDefaults.unitBasis,
              },
              monetaryAmount: { amount, currencyCode: 'CZK' },
              sourceAssertion: {
                timing: {
                  importedAt: receivedAt,
                  ownerBusinessEffectiveAt: effectiveFrom,
                  sourceEffectiveAt: effectiveFrom,
                },
              },
            });
            expect(effect.originalTarget).toEqual(request?.priceRef);
          }
        }

        // One digest per identity: two for a product, two for a variant and three for a written price, in plan order.
        const variantNames = ['variant', 'variant-occurrence'];
        const priceNames = amounts.flatMap(() => ['product-price', 'product-price-occurrence', 'product-price-record']);
        expect(named.map((text) => text.slice(0, text.indexOf('\u0000')))).toEqual([
          'product-occurrence',
          'evidence',
          ...variantNames,
          ...variantNames,
          ...priceNames,
          ...priceNames,
          'product-occurrence',
          'evidence',
          ...variantNames,
          ...priceNames,
          'product-occurrence',
          'evidence',
          ...variantNames,
        ]);
        expect(new Set(named).size).toBe(named.length);

        // A tier inside the base table is kept and not reported; an unknown group and a tier without a base price are.
        expect(
          plan.items.flatMap(({ itemKey, unsupportedBranches }) =>
            unsupportedBranches === undefined ? [] : [[itemKey, unsupportedBranches]],
          ),
        ).toEqual([
          ['product-1', [{ branchKey: 'PriceHint', kind: 'PriceHint' }]],
          ['product-2', [{ branchKey: 'PriceHint', kind: 'PriceHint' }]],
        ]);
      }),
  );

  it.effect('keeps the plan and the sales terms of a product with four prices under the digest admission uses', () =>
    Effect.gen(function* sameIdentities() {
      const codes = ['wholesale', 'retail', 'partner'];
      const groups = codes.map((code, index) => ({
        code,
        priceGroupRef: { ...groupRef, resourceId: ref('', '', String(index + 20)).resourceId },
      }));
      const amounts = ['10.123456789', '9.10', '0', '99999999999999999999999999999.000000001'];
      const rows = rowsOf(
        product({ localized: texts(1), name: 'Šroub \u0000 M8' }, [
          variant({
            identifier: { type: 'sku', value: ` Š${'x'.repeat(290)} ` },
            prices: amounts.map((amount, index) =>
              price(index === 0 ? { amount } : { amount, priceGroupCode: codes[index - 1] ?? '' }),
            ),
            sku: 'M8',
          }),
        ]),
        product(),
      );
      const outcomeOf = (hash: Digest<never>) =>
        Effect.all({
          plan: build(rows, { digest: hash, groups }).pipe(Effect.map(Option.getOrThrow)),
          terms: symmyProductVariantSalesTerms({
            digest: hash,
            prices: priceContextOf(template, legalEntityId),
            rows,
            tenantId,
          }),
        });
      const now = yield* outcomeOf(identityDigest);
      expect(JSON.stringify(now)).toBe(JSON.stringify(yield* outcomeOf(webCryptoDigest)));
      expect(
        amounts.map(
          (_, index) =>
            priceRequestOf(effectOf(now.plan, `product-0-variant-0-price-${index}`, 'price-define'))?.monetaryAmount
              .amount,
        ),
      ).toEqual(amounts);
    }),
  );

  it.effect('takes the route default for a missing scope or unit basis and reports a price it cannot name', () =>
    Effect.gen(function* defaults() {
      const rows = rowsOf(
        product({}, [
          variant({
            prices: [
              price({ commercialScope: { channelId: 'B2C' } }),
              price({ unitBasis: { quantity: '2', unitRef } }),
            ],
          }),
        ]),
      );
      const plan = Option.getOrThrow(yield* build(rows));
      const [scoped, unit] = [0, 1].map(
        (position) =>
          priceRequestOf(effectOf(plan, `product-0-variant-0-price-${position}`, 'price-define'))?.identityKey,
      );
      expect(scoped).toMatchObject({ commercialScope: { channelId: 'B2C', marketId: 'cz-market' } });
      expect(unit).toMatchObject({ unitBasis: { quantity: '2' } });
      const bare = Option.getOrThrow(
        yield* build(rowsOf(product({}, [variant({ prices: [price()] })])), {
          template: decodeTemplate(templateInput()),
        }),
      );
      expect(itemKeys(bare)).toEqual(['product-0']);
      expect(itemOf(bare, 'product-0').unsupportedBranches).toEqual([{ branchKey: 'PriceHint', kind: 'PriceHint' }]);
    }),
  );

  it.effect(
    'writes only the base price of a variant with quantity tiers and keeps the base table tiers for the shop',
    () =>
      Effect.gen(function* tiers() {
        const rows = rowsOf(
          product({}, [
            variant({
              prices: [
                price({ amount: '3.90' }),
                price({ amount: '3.60', minimumQuantity: '100' }),
                price({ amount: '3.46', minimumQuantity: '1000' }),
              ],
            }),
          ]),
        );
        const plan = Option.getOrThrow(yield* build(rows));
        expect(itemKeys(plan)).toEqual(['product-0', 'product-0-variant-0-price-0']);
        expect(priceRequestOf(effectOf(plan, 'product-0-variant-0-price-0', 'price-define'))?.monetaryAmount).toEqual({
          amount: '3.90',
          currencyCode: 'CZK',
        });
        expect(itemOf(plan, 'product-0').unsupportedBranches).toBeUndefined();
        const kept = yield* symmyProductVariantSalesTerms({
          digest,
          prices: priceContextOf(template, legalEntityId),
          rows,
          tenantId,
        });
        expect(kept[0]?.salesTerms).toEqual({
          priceTiers: [
            { minimumQuantity: '100', priceNetMinor: 360 },
            { minimumQuantity: '1000', priceNetMinor: 346 },
          ],
        });
      }),
  );

  it.effect('reports a tier outside the shop base price table as a PriceHint and keeps only the base table tiers', () =>
    Effect.gen(function* outsideTable() {
      const rows = rowsOf(
        product({}, [
          variant({
            prices: [
              price({ amount: '3.90' }),
              price({ amount: '3.60', minimumQuantity: '100' }),
              price({ amount: '3.50', minimumQuantity: '100', priceGroupCode: 'wholesale' }),
              price({
                amount: '3.40',
                commercialScope: { channelId: 'B2C', marketId: 'cz-market' },
                minimumQuantity: '100',
              }),
            ],
          }),
        ]),
      );
      const plan = Option.getOrThrow(yield* build(rows, { groups: [{ code: 'wholesale', priceGroupRef: groupRef }] }));
      expect(itemOf(plan, 'product-0').unsupportedBranches).toEqual([{ branchKey: 'PriceHint', kind: 'PriceHint' }]);
      const kept = yield* symmyProductVariantSalesTerms({
        digest,
        prices: priceContextOf(template, legalEntityId),
        rows,
        tenantId,
      });
      expect(kept[0]?.salesTerms).toEqual({
        priceTiers: [{ minimumQuantity: '100', priceNetMinor: 360 }],
      });
    }),
  );

  it.effect('keeps an imprecise tier without an amount and clears kept tiers when the ERP states none', () =>
    Effect.gen(function* impreciseAndCleared() {
      const rows = rowsOf(
        product({}, [
          variant({
            prices: [price({ amount: '3.90' }), price({ amount: '3.605', minimumQuantity: '100' })],
          }),
        ]),
      );
      const kept = yield* symmyProductVariantSalesTerms({
        digest,
        prices: priceContextOf(template, legalEntityId),
        rows,
        tenantId,
      });
      expect(kept[0]?.salesTerms).toEqual({
        priceTiers: [{ minimumQuantity: '100' }],
      });
      const baseOnly = rowsOf(product({}, [variant({ prices: [price({ amount: '3.90' })] })]));
      const cleared = yield* symmyProductVariantSalesTerms({
        digest,
        prices: priceContextOf(template, legalEntityId),
        rows: baseOnly,
        tenantId,
      });
      expect(cleared[0]?.salesTerms).toEqual({ priceTiers: [] });
      expect(
        yield* symmyProductVariantSalesTerms({
          digest,
          prices: priceContextOf(template, legalEntityId),
          rows: rowsOf(product()),
          tenantId,
        }),
      ).toEqual([]);
    }),
  );

  it.effect('reports a price for another selling legal entity instead of writing it', () =>
    Effect.gen(function* foreign() {
      const rows = rowsOf(
        product({}, [variant({ prices: [price({ commercialScope: { sellingLegalEntityId: tenantId } })] })]),
      );
      const plan = Option.getOrThrow(yield* build(rows));
      expect(itemKeys(plan)).toEqual(['product-0']);
      expect(itemOf(plan, 'product-0').unsupportedBranches?.map(({ kind }) => kind)).toEqual(['PriceHint']);
    }),
  );

  it.effect('reports every unsupported group of the product on its item, once', () =>
    Effect.gen(function* reports() {
      const kinds = [
        'AttributeHint',
        'MediaHint',
        'VariantUpdateHint',
        'DescriptiveHint',
        'ClassificationHint',
      ] as const;
      const plan = Option.getOrThrow(yield* build(rowsOf(product({ unsupported: kinds }))));
      expect(itemOf(plan, 'product-0').unsupportedBranches).toEqual(kinds.map((kind) => ({ branchKey: kind, kind })));
    }),
  );

  it.effect('yields no plan when the route does not enroll an operation the rows need', () =>
    Effect.gen(function* refuses() {
      const narrow = decodeTemplate({
        ...templateInput(priceDefaults),
        items: [enroll('PRODUCT', 'enrolled-product', createProduct)],
      });
      expect(Option.isSome(yield* build(rowsOf(product()), { template: narrow }))).toBe(true);
      for (const rows of [
        rowsOf(product({ lifecycle: 'ACTIVE' })),
        rowsOf(product({}, [variant(), variant()])),
        rowsOf(product({}, [variant({ localized: [{ locale: 'en', name: 'Chair' }] })])),
        rowsOf(product({ localized: [{ locale: 'cs-CZ', name: 'Židle' }] })),
        rowsOf(product({}, [variant({ sku: 'CHAIR-RED' })])),
        rowsOf(product({}, [variant({ prices: [price()] })])),
      ]) {
        expect(Option.isNone(yield* build(rows, { template: narrow }))).toBe(true);
      }
      expect(
        Option.isNone(
          yield* build(rowsOf(product({}, [variant({ prices: [price()] })])), { withoutLegalEntity: true }),
        ),
      ).toBe(true);
    }),
  );

  it.effect('builds a plan the admission payload accepts and the execution plan decodes', () =>
    Effect.gen(function* decodes() {
      const rows = rowsOf(product({ lifecycle: 'DRAFT' }, [variant({ localized: [{ locale: 'en', name: 'Chair' }] })]));
      expect(Option.isSome(yield* build(rows))).toBe(true);
      const payload = Schema.decodeUnknownResult(AdmitSymmyJobPayloadSchema)({
        idempotencyKey: 'product-key-1',
        priceGroupFacts: [],
        products: yield* Schema.encodeEffect(SymmyProductRowsSchema)(rows),
        routeKey: 'productsBatch',
      });
      expect(Result.isSuccess(payload)).toBe(true);
      const withoutFacts = Schema.decodeUnknownResult(AdmitSymmyJobPayloadSchema)({
        idempotencyKey: 'product-key-1',
        products: yield* Schema.encodeEffect(SymmyProductRowsSchema)(rows),
        routeKey: 'productsBatch',
      });
      expect(Result.isFailure(withoutFacts)).toBe(true);
    }),
  );

  it.effect('uses only the owner-known request kinds', () =>
    Effect.gen(function* kinds() {
      const plan = Option.getOrThrow(
        yield* build(
          rowsOf(
            product({ lifecycle: 'ACTIVE' }, [
              variant({ localized: [{ locale: 'en', name: 'Chair' }], prices: [price()] }),
            ]),
          ),
        ),
      );
      expect(requestTagOf(effectOf(plan, 'product-0', 'product-update'))).toBe('UpdateProduct');
      expect(requestTagOf(effectOf(plan, 'product-0-variant-0', 'variant-facts-0'))).toBe('SetVariantLocalizedFacts');
      expect(requestTagOf(effectOf(plan, 'product-0-variant-0-price-0', 'price-define'))).toBe('DefinePrice');
    }),
  );

  it.effect('plans one product and its initial variant without localized texts or prices', () =>
    Effect.gen(function* noProductTexts() {
      const textCases: readonly Fields[] = [{}, { localized: [] }];
      for (const extra of textCases) {
        const plan = Option.getOrThrow(yield* build(rowsOf(product(extra))));
        expect(itemKeys(plan)).toEqual(['product-0']);
        expect(itemOf(plan, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual(['product-create']);
        expect(createPayloadOf(effectOf(plan, 'product-0', 'product-create'))?.name).toBe('Chair');
        expect(Result.isSuccess(Schema.decodeUnknownResult(SymmyFixtureExecutionPlanSchema)(plan))).toBe(true);
      }
    }),
  );

  it.effect('writes each text of the product as its localized facts, on the first import and on every re-send', () =>
    Effect.gen(function* productTexts() {
      const rows = rowsOf(
        product(
          {
            identifier: { type: 'erpId', value: 'AKROS-1' },
            lifecycle: 'ACTIVE',
            localized: [
              { description: 'Ocelové kladivo', locale: 'cs-CZ', name: 'Kladivo' },
              { locale: 'en', name: 'Hammer' },
            ],
          },
          [variant({ identifier: { type: 'variantId', value: 'AKROS-1-A' } })],
        ),
      );
      const plan = Option.getOrThrow(yield* build(rows));
      expect(itemKeys(plan)).toEqual(['product-0']);
      const parent = { effectKey: 'product-create', itemKey: 'product-0' };
      const czech = effectOf(plan, 'product-0', 'product-facts-0');
      expect(czech.operation).toEqual(productFacts);
      expect(czech.dependsOn).toEqual(['product-create']);
      expect(czech.originalTarget).toBeUndefined();
      expect(dependentOf(czech)?.parent).toEqual(parent);
      expect(dependentOf(czech)?.variantParent).toBeUndefined();
      expect(requestTagOf(czech)).toBe('SetProductLocalizedFacts');
      expect(textRequestOf(czech)).toEqual({
        evidenceRefs: textRequestOf(effectOf(plan, 'product-0', 'product-facts-1'))?.evidenceRefs,
        facts: { description: 'Ocelové kladivo', name: 'Kladivo' },
        locale: 'cs-CZ',
        reason: SYMMY_PRODUCT_REASON,
      });
      // The owner's current revision is read when the text is written, never planned.
      expect(textRequestOf(czech)).not.toHaveProperty('expectedRevision');
      expect(textRequestOf(effectOf(plan, 'product-0', 'product-facts-1'))?.facts).toEqual({ name: 'Hammer' });
      // An activation needs a localized name, so the lifecycle waits for the texts.
      expect(effectOf(plan, 'product-0', 'product-update').dependsOn).toEqual([
        'product-create',
        'product-facts-0',
        'product-facts-1',
      ]);
      expect(itemOf(plan, 'product-0').unsupportedBranches).toBeUndefined();
      const resent = Option.getOrThrow(yield* build(rows, { idempotencyKey: 'product-key-2' }));
      expect(effectOf(resent, 'product-0', 'product-facts-0').intent).toEqual(czech.intent);
      expect(effectOf(resent, 'product-0', 'product-create').intent).toEqual(
        effectOf(plan, 'product-0', 'product-create').intent,
      );
    }),
  );

  it.effect('changes only the Czech display-name intent for the same AKROS source and SKU', () =>
    Effect.gen(function* renamedAkrosProduct() {
      const source = templateInput(priceDefaults);
      const enrolled = decodeTemplate({
        ...source,
        items: [
          source.items[0],
          enroll(
            'VARIANT',
            'enrolled-variant',
            variantSku,
            operation('commerce.catalog', 'commerce.catalog.confirm-gtin', '1'),
          ),
          source.items[2],
        ],
      });
      const sku = '10799700030020';
      const gtin = {
        candidateJson: yield* encodeSymmyGtinCandidate('4006381333931'),
        effectiveAt: '2026-01-01T00:00:00.000Z',
      };
      const row = (displayName: string) =>
        rowsOf(
          product(
            {
              identifier: { type: 'erpId', value: sku },
              lifecycle: 'ACTIVE',
              localized: [{ locale: 'cs', name: displayName }],
              name: 'Vrut DIN 7997 A2',
            },
            [variant({ gtin, identifier: { type: 'sku', value: sku }, prices: [price()], sku })],
          ),
        );
      const before = Option.getOrThrow(yield* build(row('Vrut původní'), { template: enrolled }));
      const changedRows = row('Vrut přejmenovaný');
      const changed = Option.getOrThrow(
        yield* build(changedRows, { idempotencyKey: 'akros-rename', template: enrolled }),
      );
      const identical = Option.getOrThrow(
        yield* build(changedRows, { idempotencyKey: 'akros-identical-resend', template: enrolled }),
      );
      const text = effectOf(changed, 'product-0', 'product-facts-0');
      expect(text.operation).toEqual(productFacts);
      expect(textRequestOf(text)).toEqual({
        evidenceRefs: textRequestOf(effectOf(before, 'product-0', 'product-facts-0'))?.evidenceRefs,
        facts: { name: 'Vrut přejmenovaný' },
        locale: 'cs',
        reason: SYMMY_PRODUCT_REASON,
      });
      expect(textRequestOf(text)).not.toHaveProperty('expectedRevision');
      expect(effectOf(identical, 'product-0', 'product-facts-0')).toEqual(text);
      expect(itemOf(changed, 'product-0').source).toEqual(itemOf(before, 'product-0').source);
      expect(effectOf(changed, 'product-0', 'product-create')).toEqual(effectOf(before, 'product-0', 'product-create'));
      expect(itemOf(changed, 'product-0-variant-0').source).toEqual(itemOf(before, 'product-0-variant-0').source);
      expect(itemOf(changed, 'product-0-variant-0').effects).toEqual(itemOf(before, 'product-0-variant-0').effects);
      const priceKey = 'product-0-variant-0-price-0';
      const previousPrice = priceRequestOf(effectOf(before, priceKey, 'price-define'));
      const changedPrice = priceRequestOf(effectOf(changed, priceKey, 'price-define'));
      assert.isDefined(previousPrice);
      assert.isDefined(changedPrice);
      expect(changedPrice.identityKey).toEqual(previousPrice.identityKey);
      expect(changedPrice.monetaryAmount).toEqual(previousPrice.monetaryAmount);
      const previousAssertion = yield* Schema.decodeUnknownEffect(PriceSourceAssertionInputSchema)(
        previousPrice.sourceAssertion,
      );
      const changedAssertion = yield* Schema.decodeUnknownEffect(PriceSourceAssertionInputSchema)(
        changedPrice.sourceAssertion,
      );
      expect(changedAssertion.sourceRecord).toEqual(previousAssertion.sourceRecord);
      expect(priceSourceFactFingerprint(changedAssertion)).toBe(priceSourceFactFingerprint(previousAssertion));
      expect(itemOf(changed, priceKey).source).toEqual(itemOf(before, priceKey).source);
      expect(itemOf(changed, 'product-0').unsupportedBranches).toBeUndefined();
    }),
  );

  it.effect('plans the SKU of each variant as its Catalog SKU assignment, the same on every re-send', () =>
    Effect.gen(function* variantSkus() {
      const rows = rowsOf(
        product({ identifier: { type: 'erpId', value: 'AKROS-10001' } }, [
          variant({ identifier: { type: 'variantId', value: 'AKROS-10001-V1' }, sku: 'DIN933-M8x40-ZN' }),
          variant({ identifier: { type: 'variantId', value: 'AKROS-10001-V2' }, sku: 'DIN933-M8x40-A2' }),
        ]),
      );
      const plan = Option.getOrThrow(yield* build(rows));
      // A SKU alone makes the initial variant an item of its own: its source record is the Variant's.
      expect(itemKeys(plan)).toEqual(['product-0', 'product-0-variant-0', 'product-0-variant-1']);
      expect(itemOf(plan, 'product-0-variant-0').source).toMatchObject({
        entityKind: 'VARIANT',
        sourceRecordId: 'variant:variantId:AKROS-10001-V1',
      });
      const parent = { effectKey: 'product-create', itemKey: 'product-0' };
      const initial = effectOf(plan, 'product-0-variant-0', 'variant-sku');
      expect(initial.operation).toEqual(variantSku);
      expect(initial.dependsOn).toEqual([parent]);
      expect(initial.originalTarget).toBeUndefined();
      expect(dependentOf(initial)?.variantParent).toBeUndefined();
      // The request names the code and its evidence only: the Variant and its source record are resolved later.
      expect(skuRequestOf(initial)).toEqual({
        code: 'DIN933-M8x40-ZN',
        evidenceRefs: skuRequestOf(effectOf(plan, 'product-0-variant-1', 'variant-sku'))?.evidenceRefs,
        reason: SYMMY_PRODUCT_REASON,
      });
      // A further variant's SKU waits for its own create and names it.
      const further = effectOf(plan, 'product-0-variant-1', 'variant-sku');
      expect(further.dependsOn).toEqual([parent, 'variant-create']);
      expect(dependentOf(further)?.variantParent).toEqual({
        effectKey: 'variant-create',
        itemKey: 'product-0-variant-1',
      });
      expect(itemOf(plan, 'product-0').unsupportedBranches).toBeUndefined();
      const resent = Option.getOrThrow(yield* build(rows, { idempotencyKey: 'product-key-2' }));
      expect(effectOf(resent, 'product-0-variant-0', 'variant-sku').intent).toEqual(initial.intent);
    }),
  );

  it.effect('plans a variant text without a revision, so a later change is written at the current one', () =>
    Effect.gen(function* variantTexts() {
      const plan = Option.getOrThrow(
        yield* build(rowsOf(product({}, [variant({ localized: [{ locale: 'cs-CZ', name: 'Červená' }] })]))),
      );
      const text = textRequestOf(effectOf(plan, 'product-0-variant-0', 'variant-facts-0'));
      expect(text).toEqual({
        evidenceRefs: text?.evidenceRefs,
        facts: { name: 'Červená' },
        locale: 'cs-CZ',
        reason: SYMMY_PRODUCT_REASON,
      });
      expect(text).not.toHaveProperty('expectedRevision');
    }),
  );
});

describe('Symmy product plan size', () => {
  it.effect('plans a product whose route-generated readiness needs more than thirty-two effects', () =>
    Effect.gen(function* generatedReadinessLimit() {
      const categories = Array.from({ length: 26 }, (_, index) => ({
        moduleId: 'commerce.catalog',
        resourceId: `99990000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        resourceType: 'commerce.catalog.product-category',
        tenantId,
      }));
      const source = templateInput(priceDefaults);
      const selected = decodeTemplate({
        ...source,
        catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'cs-CZ', unitRef },
        items: [
          enroll('PRODUCT', 'enrolled-product', createProduct, categoryAssignment, ...readinessOperations),
          ...source.items.slice(1),
        ],
      });
      const rows = rowsOf(product({ categories, lifecycle: 'ACTIVE' }));
      expect(symmyProductPlanSize(rows[0]).effects).toBe(28);
      // No effect count refuses a product: OntOS sizes its jobs itself.
      const large = Option.getOrThrow(yield* build(rows, { template: selected }));
      expect(itemOf(large, 'product-0').effects).toHaveLength(33);
      const fits = Option.getOrThrow(
        yield* build(rowsOf(product({ categories: categories.slice(0, 25), lifecycle: 'ACTIVE' })), {
          template: selected,
        }),
      );
      expect(itemOf(fits, 'product-0').effects).toHaveLength(32);
      const pricedFits = Option.getOrThrow(
        yield* build(
          rowsOf(
            product({ categories: categories.slice(0, 25), lifecycle: 'ACTIVE' }, [variant({ prices: [price()] })]),
          ),
          { template: selected },
        ),
      );
      expect(itemOf(pricedFits, 'product-0').effects).toHaveLength(32);
      expect(pricedFits.items).toHaveLength(2);
      const withoutReadiness = decodeTemplate({
        ...source,
        items: [
          enroll('PRODUCT', 'enrolled-product', createProduct, updateProduct, categoryAssignment),
          ...source.items.slice(1),
        ],
      });
      const ordinary = Option.getOrThrow(yield* build(rows, { template: withoutReadiness }));
      expect(itemOf(ordinary, 'product-0').effects).toHaveLength(28);
    }),
  );

  it.effect('plans generated Inventory provisioning past thirty-two effects of one product', () =>
    Effect.gen(function* generatedProvisioningLimit() {
      const categories = Array.from({ length: 31 }, (_, index) => ({
        moduleId: 'commerce.catalog',
        resourceId: `99990000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        resourceType: 'commerce.catalog.product-category',
        tenantId,
      }));
      const source = templateInput(priceDefaults);
      const selected = decodeTemplate({
        ...source,
        inventoryBackendId: 'budget-backend',
        inventorySource: {
          customerConfigurationId: 'budget-configuration',
          externalScope: 'budget-stock',
          issuer: { backendId: 'budget-backend', backendKind: 'external_business_system' },
          locations: [
            {
              locationKey: 'warehouse',
              stockLocationRef: {
                moduleId: 'commerce.inventory',
                resourceId: '88880000-0000-4000-8000-000000000001',
                resourceType: 'commerce.inventory.stock-location',
                tenantId,
              },
            },
          ],
          namespace: 'budget-stock',
          policyRef: {
            moduleId: 'commerce.inventory',
            resourceId: '88880000-0000-4000-8000-000000000002',
            resourceType: 'commerce.inventory.source-provisioning-policy',
            tenantId,
          },
          unitRef,
        },
        items: [
          enroll('PRODUCT', 'enrolled-product', createProduct, categoryAssignment, provisionStockItemOperation),
          ...source.items.slice(1),
        ],
      });
      const input = (count: number) =>
        rowsOf(product({ categories: categories.slice(0, count), identifier: { type: 'sku', value: 'budget-sku' } }));
      const large = Option.getOrThrow(yield* build(input(31), { template: selected }));
      expect(itemOf(large, 'product-0').effects).toHaveLength(33);
      const fits = Option.getOrThrow(yield* build(input(30), { template: selected }));
      expect(itemOf(fits, 'product-0').effects).toHaveLength(32);
      expect(effectOf(fits, 'product-0', 'inventory-provision-0')).toBeDefined();
    }),
  );

  it('counts a create, a lifecycle update, each further variant, each text and each price as an effect', () => {
    expect(symmyProductPlanSize({ variants: [{}] })).toEqual({ effects: 1, items: 1 });
    expect(
      symmyProductPlanSize({
        lifecycle: 'ACTIVE',
        variants: [{ localized: texts(2), prices: [{}] }, { prices: [{}, {}] }],
      }),
    ).toEqual({ effects: 1 + 1 + 1 + 2 + 3, items: 1 + 2 + 3 });
    expect(symmyProductPlanSize({ localized: texts(2), variants: [{}] })).toEqual({ effects: 1 + 2, items: 1 });
    // A SKU is one effect of its variant's item, and makes the initial variant an item when nothing else does.
    expect(symmyProductPlanSize({ variants: [{ sku: 'A' }] })).toEqual({ effects: 2, items: 2 });
    expect(symmyProductPlanSize({ variants: [{ localized: texts(1), prices: [{}], sku: 'A' }] })).toEqual({
      effects: 1 + 1 + 1 + 1,
      items: 1 + 1 + 1,
    });
  });

  it('refuses no product and no request by its size', () => {
    expect(Result.isSuccess(decodeRows([product({}, [variant({ localized: texts(32) })])]))).toBe(true);
    expect(
      Result.isSuccess(
        decodeRows([
          product(
            {},
            Array.from({ length: 200 }, () => variant()),
          ),
        ]),
      ),
    ).toBe(true);
    const priced = Array.from({ length: 129 }, () => product({}, [variant({ prices: [price()] })]));
    expect(Result.isSuccess(decodeRows(priced))).toBe(true);
  });
});
