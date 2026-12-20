import { createHash } from 'node:crypto';

import { SYMMY_BATCH_MAX_PLAN_ITEMS, symmyNamedSourceRecordId } from '@app/shared-contracts/symmy';

import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import { DateTime, Effect, Match, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { priceSourceFactFingerprint } from '../../../pricing/src/services/price-source-provenance.service.ts';
import { AdmitSymmyJobPayloadSchema, AdmitSymmyJobRejected } from '../../shared/domain/symmy-job-admission.ts';
import { mapAdmitSymmyJobBusinessProblem } from '../../shared/domain/admit-symmy-job-business-problems.ts';
import { encodeSymmyGtinCandidate } from '../../shared/domain/symmy-gtin-candidate.ts';
import { SymmyPriceFactsSchema } from '../../shared/domain/symmy-price-batch.ts';
import { SymmyCatalogPricingInventoryIntentSchema } from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import {
  SymmyFixtureExecutionPlanSchema,
  symmyPlanDependenciesValid,
} from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import {
  SymmyErpCategoryIdSchema,
  SymmyProductRowsSchema,
  symmyProductPlanItems,
} from '../../shared/domain/symmy-product-batch.ts';
import type { SymmyProductPriceGroupFacts } from '../../shared/domain/symmy-product-batch.ts';
import { uuidFromDigest } from '../../src/persistence/derived-identity.ts';
import { symmyRequestItemKey } from '../../src/persistence/symmy-job-execution-store.ts';
import {
  buildSymmyProductPlan,
  provisionStockItemOperation,
  readinessOperations,
} from '../../src/persistence/symmy-product-plan.ts';
import { priceKeepOf, priceReviseOf } from './symmy-price.fixtures.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const routeId = '55555555-5555-4555-8555-555555555555';
const ref = <Module extends string, Type extends string>(moduleId: Module, resourceType: Type, suffix: string) => ({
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
const priceDefine = operation('commerce.pricing', 'commerce.pricing.define-price', '2');
const priceRevise = operation('commerce.pricing', 'commerce.pricing.revise-price', '2');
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
      enroll('PRODUCT', 'enrolled-product', createProduct, updateProduct),
      enroll('VARIANT', 'enrolled-variant', createVariant, variantFacts),
      enroll('PRICE', 'enrolled-price', priceDefine),
    ],
    priceSource: defaults === undefined ? priceSource : { ...priceSource, defaults },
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
const product = (extra: Fields = {}, variants: readonly Json[] = [variant()]) => ({
  name: 'Chair',
  unsupported: [],
  variants,
  ...extra,
});
const sku = (value: string) => ({ type: 'sku', value });
const fieldsOf = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
/** Names every product and variant a test leaves unnamed by its place. */
const rowsOf = (...rows: readonly Json[]) =>
  Schema.decodeUnknownSync(SymmyProductRowsSchema)(
    rows.map((row, index) => {
      const fields = fieldsOf(row);
      const variants = Schema.decodeUnknownSync(Schema.Array(Schema.Json))(fields['variants']);
      return {
        identifier: sku(`P-${index}`),
        ...fields,
        variants: variants.map((entry, position) => ({
          identifier: sku(`P-${index}-V-${position}`),
          ...fieldsOf(entry),
        })),
      };
    }),
  );
const texts = (count: number): readonly Json[] =>
  Array.from({ length: count }, (_, index) => ({ locale: `en-x-l${index}`, name: 'Chair' }));

const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));
/** The source the default template writes under, and what Catalog holds for its products. */
const catalogSourceKey = {
  issuerId: 'route-issuer',
  recordNamespace: 'route-namespace',
  routeScope: '66666666-6666-4666-8666-666666666666',
};
type CatalogFacts = NonNullable<Parameters<typeof buildSymmyProductPlan>[0]['catalog']>;
const catalogFacts = (products: CatalogFacts['products'] = [], source: Partial<typeof catalogSourceKey> = {}) => ({
  ...catalogSourceKey,
  ...source,
  products,
});
const build = (
  rows: ReturnType<typeof rowsOf>,
  overrides: {
    readonly catalog?: CatalogFacts;
    readonly currentPrices?: Parameters<typeof buildSymmyProductPlan>[0]['currentPrices'];
    readonly groups?: SymmyProductPriceGroupFacts;
    readonly idempotencyKey?: string;
    readonly legalEntityId?: string;
    readonly receivedAt?: DateTime.Utc;
    readonly template?: SymmyFixtureExecutionPlan;
    readonly tenantId?: string;
    readonly withoutCatalog?: boolean;
    readonly withoutLegalEntity?: boolean;
  } = {},
) =>
  buildSymmyProductPlan({
    catalog: overrides.withoutCatalog === true ? undefined : (overrides.catalog ?? catalogFacts()),
    currentPrices: overrides.currentPrices ?? [],
    digest,
    idempotencyKey: overrides.idempotencyKey ?? 'product-key-1',
    legalEntityId: overrides.withoutLegalEntity === true ? undefined : (overrides.legalEntityId ?? legalEntityId),
    priceGroups: overrides.groups ?? [],
    receivedAt: overrides.receivedAt ?? DateTime.makeUnsafe('2026-01-01T12:00:00.000Z'),
    route: { mappingVersion: 'route-mapping', routeId },
    rows,
    template: overrides.template ?? template,
    tenantId: overrides.tenantId ?? tenantId,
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
      expect(gtinPayload).toMatchObject({ ...expectedGtin, reason: 'Symmy product import' });
    }
    expect(symmyProductPlanItems({ variants: [{ gtin }] })).toBe(2);
    expect(symmyProductPlanItems({ variants: [{ gtin }, { gtin: additionalGtin }] })).toBe(3);
    expect(Option.isNone(yield* build(rowsOf(product({}, [variant({ gtin })]))))).toBe(true);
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
      const admitted = Schema.decodeUnknownSync(AdmitSymmyJobPayloadSchema)({
        idempotencyKey: 'bounded-gtin-candidate',
        priceGroupFacts: [],
        products: Schema.encodeSync(SymmyProductRowsSchema)(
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
      const roundtrip = Schema.decodeUnknownSync(AdmitSymmyJobPayloadSchema)(
        Schema.encodeSync(AdmitSymmyJobPayloadSchema)(admitted),
      );
      const rows = Option.getOrThrow(Option.fromUndefinedOr(roundtrip.products));
      for (const withoutLegalEntity of [false, true]) {
        const built = Option.getOrThrow(yield* build(rows, { template: enrolled, withoutLegalEntity }));
        const plan = decodeTemplate(Schema.encodeSync(SymmyFixtureExecutionPlanSchema)(built));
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

/** The route's Categories, `count` of them. */
const categoriesOf = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    ref('commerce.catalog', 'commerce.catalog.product-category', String(81 + index)),
  );
const categoryTemplateInput = (count = 2) => {
  const source = templateInput(priceDefaults);
  return {
    ...source,
    catalogCategories: categoriesOf(count),
    items: [
      enroll('PRODUCT', 'enrolled-product', createProduct, updateProduct, categoryAssignment),
      ...source.items.slice(1),
    ],
  };
};

it.effect('assigns a new Product to each Category of the route before any of its Prices', () =>
  Effect.gen(function* categoryPlan() {
    const plan = Option.getOrThrow(
      yield* build(rowsOf(product({ lifecycle: 'ACTIVE' }, [variant({ prices: [price()] })])), {
        template: decodeTemplate(categoryTemplateInput()),
      }),
    );
    for (const [index, categoryRef] of categoriesOf(2).entries()) {
      expect(effectOf(plan, 'product-0', `category-assign-${index}`)).toMatchObject({
        dependsOn: [{ effectKey: 'product-create', itemKey: 'product-0' }],
        intent: {
          parent: { effectKey: 'product-create', itemKey: 'product-0' },
          request: { _tag: 'AddProductCategoryAssignment', payload: { categoryRef, reason: 'Symmy product import' } },
        },
        operation: categoryAssignment,
      });
      expect(effectOf(plan, 'product-0-variant-0-price-0', 'price-define').dependsOn).toContainEqual({
        effectKey: `category-assign-${index}`,
        itemKey: 'product-0',
      });
    }
  }),
);

it.effect(
  'plans no assignment without configured Categories and no plan for another tenant or an unenrolled route',
  () =>
    Effect.gen(function* categoryRefusals() {
      const source = categoryTemplateInput();
      const { catalogCategories, ...unconfigured } = source;
      const rows = rowsOf(product());
      const plain = Option.getOrThrow(yield* build(rows, { template: decodeTemplate(unconfigured) }));
      expect(itemOf(plain, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual(['product-create']);
      const foreign = decodeTemplate({
        ...source,
        catalogCategories: [{ ...catalogCategories[0], tenantId: legalEntityId }],
      });
      expect(Option.isNone(yield* build(rows, { template: foreign }))).toBe(true);
      const unenrolled = decodeTemplate({ ...templateInput(priceDefaults), catalogCategories });
      expect(Option.isNone(yield* build(rows, { template: unenrolled }))).toBe(true);
    }),
);

it('accepts between one and eight distinct route Categories', () => {
  const decode = Schema.decodeUnknownResult(SymmyFixtureExecutionPlanSchema);
  const withCategories = (catalogCategories: ReturnType<typeof categoriesOf>) =>
    decode({ ...categoryTemplateInput(), catalogCategories });
  expect(Result.isSuccess(withCategories(categoriesOf(8)))).toBe(true);
  expect(Result.isFailure(withCategories(categoriesOf(9)))).toBe(true);
  expect(Result.isFailure(withCategories([]))).toBe(true);
  expect(Result.isFailure(withCategories([...categoriesOf(1), ...categoriesOf(1)]))).toBe(true);
});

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
    const draft = yield* build(rowsOf(product({ lifecycle: 'DRAFT' })), { template: readyTemplate });
    expect(Option.isSome(draft)).toBe(true);
    if (Option.isNone(draft)) {
      return yield* Effect.die('Expected a DRAFT plan');
    }
    expect(itemOf(draft.value, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual(['product-create']);
    // A row that states no lifecycle is a card the ERP sells.
    const unstated = Option.getOrThrow(yield* build(rowsOf(product()), { template: readyTemplate }));
    expect(itemOf(unstated, 'product-0').effects.map(({ effectKey }) => effectKey)).toContain('readiness-activate');
    return yield* Effect.void;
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

it.effect('keeps eligible SKU work when another ACTIVE row cannot satisfy the readiness policy', () =>
  Effect.gen(function* mixedReadiness() {
    const readyTemplate = decodeTemplate({
      ...templateInput(priceDefaults),
      catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'cs-CZ', unitRef },
      items: [
        enroll('PRODUCT', 'enrolled-product', createProduct, ...readinessOperations),
        enroll('VARIANT', 'enrolled-variant', createVariant, variantFacts),
        enroll('PRICE', 'enrolled-price', priceDefine),
      ],
    });
    for (const ineligible of [
      product({ lifecycle: 'ACTIVE', unsupported: ['AttributeHint'] }, [variant({ prices: [price()] })]),
      product({ lifecycle: 'ACTIVE', unsupported: ['ClassificationHint'] }, [variant({ prices: [price()] })]),
    ]) {
      const plan = Option.getOrThrow(
        yield* build(rowsOf(ineligible, product({ lifecycle: 'ACTIVE' }, [variant({ prices: [price()] })])), {
          template: readyTemplate,
        }),
      );
      expect(itemOf(plan, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual(['product-create']);
      expect(itemOf(plan, 'product-0').unsupportedBranches).toEqual(
        expect.arrayContaining([
          { branchKey: 'PriceHint', kind: 'PriceHint' },
          { branchKey: ineligible.unsupported[0], kind: ineligible.unsupported[0] },
        ]),
      );
      expect(itemKeys(plan).some((key) => key.startsWith('product-0-variant-') && key.includes('-price-'))).toBe(false);
      expect(effectOf(plan, 'product-1', 'readiness-untyped').operation.entrypointKey).toBe(
        'commerce.catalog.decide-product-type-unnecessary',
      );
      expect(itemOf(plan, 'product-1-variant-0-price-0').effects[0]?.dependsOn).toContainEqual({
        effectKey: 'readiness-untyped',
        itemKey: 'product-1',
      });
    }
  }),
);
const variantCreateOf = (effect: Effect_) =>
  Option.getOrUndefined(
    Match.value(effect.intent).pipe(
      Match.when({ _tag: 'CatalogCreateVariantFromProductEffect' }, (intent) => intent),
      Match.option,
    ),
  );

describe('Symmy product plan from the public rows', () => {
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
        reason: 'Symmy product import',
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
    'derives every request identity from the idempotency key and the position, so a replay is the same plan',
    () =>
      Effect.gen(function* derives() {
        const rows = rowsOf(product({}, [variant({ prices: [price()] }), variant()]), product());
        const first = Option.getOrThrow(yield* build(rows));
        const second = Option.getOrThrow(yield* build(rows));
        const other = Option.getOrThrow(yield* build(rows, { idempotencyKey: 'product-key-2' }));
        const encode = Schema.encodeSync(SymmyFixtureExecutionPlanSchema);
        expect(encode(second)).toEqual(encode(first));
        expect(encode(other)).not.toEqual(encode(first));
        expect(first.items[0]?.source.sourceRecordId).toBe('product:sku:P-0');
      }),
  );

  it.effect('keeps the business intent of a new product the same under another key, so a re-send is a replay', () =>
    Effect.gen(function* replays() {
      const rows = rowsOf(
        product({ identifier: sku('P-1') }, [variant({ identifier: sku('V-1') }), variant({ identifier: sku('V-2') })]),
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

  it.effect('defines a new price with a later date from that date', () =>
    Effect.gen(function* startsLater() {
      const effectiveFrom = '2026-06-01T00:00:00.000Z';
      const plan = Option.getOrThrow(
        yield* build(
          rowsOf(
            product({ identifier: sku('P-1') }, [
              variant({ identifier: sku('V-1'), prices: [price({ effectiveFrom })] }),
            ]),
          ),
        ),
      );
      expect(priceRequestOf(effectOf(plan, 'product-0-variant-0-price-0', 'price-define'))).toMatchObject({
        effectiveFrom,
        sourceAssertion: { timing: { ownerBusinessEffectiveAt: effectiveFrom } },
      });
    }),
  );

  it.effect('keeps one native Price source fact across new-key deliveries without reusing request identities', () =>
    Effect.gen(function* replaysPriceSourceFact() {
      const rows = rowsOf(
        product({ identifier: sku('P-1') }, [
          variant({
            identifier: sku('V-1'),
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
      expect(request?.reason).toBe('Symmy price import');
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

  it.effect('takes the scope and unit of a price from the route and reports a price of a route without them', () =>
    Effect.gen(function* defaults() {
      const rows = rowsOf(product({}, [variant({ prices: [price()] })]));
      const plan = Option.getOrThrow(yield* build(rows));
      expect(priceRequestOf(effectOf(plan, 'product-0-variant-0-price-0', 'price-define'))?.identityKey).toMatchObject(
        priceDefaults,
      );
      const bare = Option.getOrThrow(yield* build(rows, { template: decodeTemplate(templateInput()) }));
      expect(itemKeys(bare)).toEqual(['product-0']);
      expect(itemOf(bare, 'product-0').unsupportedBranches).toEqual([{ branchKey: 'PriceHint', kind: 'PriceHint' }]);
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
        products: Schema.encodeSync(SymmyProductRowsSchema)(rows),
        routeKey: 'productsBatch',
      });
      expect(Result.isSuccess(payload)).toBe(true);
      const withoutFacts = Schema.decodeUnknownResult(AdmitSymmyJobPayloadSchema)({
        idempotencyKey: 'product-key-1',
        products: Schema.encodeSync(SymmyProductRowsSchema)(rows),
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
});

const named = { identifier: sku('P-1') };
const identified = (value: string, extra: Fields = {}) => variant({ identifier: sku(value), ...extra });
const initialVariantId = (plan: SymmyFixtureExecutionPlan) =>
  createPayloadOf(effectOf(plan, 'product-0', 'product-create'))?.variantId;
const createdVariantId = (plan: SymmyFixtureExecutionPlan, position: number) =>
  Option.getOrUndefined(
    Match.value(effectOf(plan, `product-0-variant-${position}`, 'variant-create').intent).pipe(
      Match.when({ _tag: 'CatalogCreateVariantFromProductEffect' }, ({ payload }) => payload.variantRef.resourceId),
      Match.option,
    ),
  );
/** A template of the same operations whose records live in another source. */
const templateOf = (source: Partial<typeof catalogSourceKey>) => {
  const base = templateInput(priceDefaults);
  const qualified = { ...catalogSourceKey, ...source };
  return decodeTemplate({
    ...base,
    items: base.items.map((item) => ({
      ...item,
      source: { ...item.source, issuerId: qualified.issuerId, sourceNamespace: qualified.recordNamespace },
    })),
    sourceRouteId: qualified.routeScope,
  });
};
/** The id a Variant was given before the source qualified it. Plans admitted with it keep it. */
const unqualifiedVariantId = (productRecord: string, variantRecord: string) => {
  const hex = createHash('sha256').update(`variant\u0000${tenantId}\u0000${productRecord}\u0000${variantRecord}`);
  return uuidFromDigest(hex.digest('hex'));
};

describe('Symmy product Variant identity', () => {
  const rows = rowsOf(product(named, [identified('V-1'), identified('V-2')]));

  it.effect('gives the same record texts of another issuer, namespace or source route other Variant ids', () =>
    Effect.gen(function* qualifiedSources() {
      const ids = yield* Effect.forEach(
        [
          {},
          { issuerId: 'other-issuer' },
          { recordNamespace: 'other-namespace' },
          { routeScope: '77777777-7777-4777-8777-777777777777' },
        ],
        (source) =>
          build(rows, { catalog: catalogFacts([], source), template: templateOf(source) }).pipe(
            Effect.map(Option.getOrThrow),
            Effect.map((plan) => [initialVariantId(plan), createdVariantId(plan, 1)]),
          ),
      );
      expect(new Set(ids.flat()).size).toBe(8);
      expect(ids.flat()).not.toContain(unqualifiedVariantId('product:sku:P-1', 'variant:sku:V-1'));
      // The parts are length prefixed, so moving a character between two of them is another source.
      const shifted = yield* Effect.forEach(
        [
          { issuerId: 'ab', recordNamespace: 'c' },
          { issuerId: 'a', recordNamespace: 'bc' },
        ],
        (source) =>
          build(rows, { catalog: catalogFacts([], source), template: templateOf(source) }).pipe(
            Effect.map(Option.getOrThrow),
            Effect.map(initialVariantId),
          ),
      );
      expect(new Set(shifted).size).toBe(2);
    }),
  );

  it.effect('keeps each SKU on its Variant id when a new product lists the further variants in another order', () =>
    Effect.gen(function* reordered() {
      const first = Option.getOrThrow(
        yield* build(rowsOf(product(named, [identified('V-1'), identified('V-2'), identified('V-3')]))),
      );
      const second = Option.getOrThrow(
        yield* build(rowsOf(product(named, [identified('V-1'), identified('V-3'), identified('V-2')])), {
          idempotencyKey: 'another-key',
        }),
      );
      expect(initialVariantId(second)).toBe(initialVariantId(first));
      expect(createdVariantId(second, 1)).toBe(createdVariantId(first, 2));
      expect(createdVariantId(second, 2)).toBe(createdVariantId(first, 1));
    }),
  );
});

const bind = operation('commerce.catalog', 'commerce.catalog.bind-initial-variant-source', '1');
const correct = operation('commerce.catalog', 'commerce.catalog.correct-product', '1');
const confirmGtin = operation('commerce.catalog', 'commerce.catalog.confirm-gtin', '1');
/** A route that enrolls what an upsert of a held product needs. */
const upsertTemplate = (extra: Fields = {}) => {
  const source = templateInput(priceDefaults);
  return decodeTemplate({
    ...source,
    ...extra,
    items: [
      enroll('PRODUCT', 'enrolled-product', createProduct, updateProduct, bind, correct),
      enroll(
        'VARIANT',
        'enrolled-variant',
        createVariant,
        variantFacts,
        confirmGtin,
        operation('commerce.catalog', 'commerce.catalog.retire-variant', '1'),
      ),
      source.items[2],
    ],
  });
};
const productRef = {
  ...ref('commerce.catalog', 'commerce.catalog.product', '41'),
  moduleId: 'commerce.catalog',
  resourceType: 'commerce.catalog.product',
} as const;
const heldVariant = (
  value: string,
  suffix: string,
  lifecycle: 'ACTIVE' | 'RETIRED' | 'WORK_IN_PROGRESS' = 'WORK_IN_PROGRESS',
) => ({
  lifecycle,
  recordId: `variant:sku:${value}`,
  variantId: `33333333-3333-4333-8333-${suffix.padStart(12, '0')}`,
});
const initialHeld = heldVariant('V-1', '51');
const furtherHeld = heldVariant('V-2', '52');
type HeldFacts = CatalogFacts['products'][number];
type ImportState = NonNullable<HeldFacts['importState']>;
const variantRefOf = (variantId: string) => ({
  ...productRef,
  resourceId: variantId,
  resourceType: 'commerce.catalog.variant' as const,
});
/** What Catalog answers for the held product when nothing but its lifecycle and Variants were ever written. */
const importStateOf = (facts: Omit<HeldFacts, 'importState'>, extra: Partial<ImportState> = {}): ImportState => ({
  axisRevision: 0,
  hasLocalizedName: false,
  lifecycle: facts.lifecycle,
  localized: [],
  productRef,
  productTypeAssigned: false,
  revision: facts.revision,
  supplementaryFacts: { revision: 0 },
  untypedDecision: { expectedValueRevisionTokens: [], expectedVariantRevisionTokens: [], revision: 0 },
  variants: facts.variants.map(({ lifecycle, variantId }) => ({
    lifecycle,
    localized: [],
    revision: 1,
    variantRef: variantRefOf(variantId),
  })),
  ...extra,
});
const heldCatalog = (extra: Partial<HeldFacts> = {}, state: Partial<ImportState> = {}) => {
  const facts = {
    createInvocationId: '33333333-3333-4333-8333-000000000061',
    initialVariantId: initialHeld.variantId,
    lifecycle: 'DRAFT' as const,
    name: 'Chair',
    productRef,
    recordId: 'product:sku:P-1',
    revision: 7,
    variants: [initialHeld, furtherHeld],
    ...extra,
  };
  return catalogFacts([{ ...facts, importState: importStateOf(facts, state) }]);
};
const unchanged = rowsOf(product(named, [identified('V-1'), identified('V-2')]));
const effectKeys = (plan: SymmyFixtureExecutionPlan) =>
  plan.items.flatMap(({ effects, itemKey }) => effects.map(({ effectKey }) => `${itemKey}/${effectKey}`));
const bindParent = { effectKey: 'product-bind', itemKey: 'product-0' };

/** The plan of a later run over a product Catalog holds. */
const held = (
  rows: ReturnType<typeof rowsOf>,
  catalog: CatalogFacts = heldCatalog(),
  selected: SymmyFixtureExecutionPlan = upsertTemplate(),
) => build(rows, { catalog, idempotencyKey: 'a-later-run', template: selected }).pipe(Effect.map(Option.getOrThrow));

describe('Symmy product upsert of a product Catalog holds', () => {
  it.effect('assigns it to each Category of the route through the binding', () =>
    Effect.gen(function* heldCategories() {
      const selected = decodeTemplate({
        ...categoryTemplateInput(),
        items: [
          enroll('PRODUCT', 'enrolled-product', createProduct, bind, correct, categoryAssignment),
          enroll(
            'VARIANT',
            'enrolled-variant',
            createVariant,
            operation('commerce.catalog', 'commerce.catalog.retire-variant', '1'),
          ),
          templateInput(priceDefaults).items[2],
        ],
      });
      const plan = yield* held(
        rowsOf(product(named, [identified('V-1', { prices: [price()] })])),
        heldCatalog(),
        selected,
      );
      for (const [index, categoryRef] of categoriesOf(2).entries()) {
        expect(effectOf(plan, 'product-0', `category-assign-${index}`)).toMatchObject({
          dependsOn: [bindParent],
          intent: { parent: bindParent, request: { _tag: 'AddProductCategoryAssignment', payload: { categoryRef } } },
        });
        expect(effectOf(plan, 'product-0-variant-0-price-0', 'price-define').dependsOn).toContainEqual({
          effectKey: `category-assign-${index}`,
          itemKey: 'product-0',
        });
      }
    }),
  );

  it.effect('writes nothing but the binding of the initial Variant when nothing differs', () =>
    Effect.gen(function* noop() {
      const plan = yield* held(unchanged);
      expect(effectKeys(plan)).toEqual(['product-0/product-bind']);
      const effect = effectOf(plan, 'product-0', 'product-bind');
      expect(effect.originalTarget).toEqual(productRef);
      expect(Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[4])(effect.intent)).toBe(true);
      expect(effect.intent).toMatchObject({
        payload: {
          expectedCreateInvocationId: '33333333-3333-4333-8333-000000000061',
          initialVariantRecordId: 'variant:sku:V-1',
          productSource: { mappingRevision: 'mapping-v1', recordId: 'product:sku:P-1' },
        },
      });
      expect(plan.items[0]?.unsupportedBranches).toBeUndefined();
    }),
  );

  it.effect('corrects a changed name and description, fenced by the current revision, before the lifecycle', () =>
    Effect.gen(function* renamed() {
      const plan = yield* held(
        rowsOf(
          product({ ...named, description: 'New', lifecycle: 'DRAFT', name: 'Renamed chair' }, [
            identified('V-1'),
            identified('V-2'),
          ]),
        ),
        heldCatalog({ description: 'Old', lifecycle: 'ACTIVE' }),
      );
      expect(effectOf(plan, 'product-0', 'product-correct')).toMatchObject({
        intent: {
          payload: {
            classification: { affectsOpenSelection: true, kind: 'COSMETIC_CORRECTION' },
            description: 'New',
            expectedRevision: 7,
            name: 'Renamed chair',
            productRef,
          },
        },
        originalTarget: productRef,
      });
      const update = effectOf(plan, 'product-0', 'product-update');
      expect(update.dependsOn).toEqual(['product-bind', 'product-correct']);
      expect(dependentOf(update)?.request).toMatchObject({ payload: { expectedRevision: 8 } });
      const nameOnly = yield* held(
        rowsOf(product({ ...named, description: 'Old', name: 'Renamed chair' }, [identified('V-1')])),
        heldCatalog({ description: 'Old' }),
      );
      const { intent } = effectOf(nameOnly, 'product-0', 'product-correct');
      expect(intent).toMatchObject({ payload: { classification: { affectsOpenSelection: false } } });
      expect(intent).not.toHaveProperty('payload.description');
    }),
  );

  it.effect('creates only the new SKU, on the current revision, and keeps a held price on its own Variant', () =>
    Effect.gen(function* added() {
      // The body lists the cards in another order than Catalog created them, and adds one.
      const plan = yield* held(
        rowsOf(
          product({ ...named, name: 'Renamed chair' }, [
            identified('V-3', { prices: [price()] }),
            identified('V-2', { prices: [price()] }),
            identified('V-1', { prices: [price()] }),
          ]),
        ),
      );
      const created = { effectKey: 'variant-create', itemKey: 'product-0-variant-0' };
      expect(variantCreateOf(effectOf(plan, 'product-0-variant-0', 'variant-create'))).toMatchObject({
        parent: bindParent,
        payload: { expectedProductRevision: 7 },
      });
      expect(effectKeys(plan).filter((key) => key.endsWith('/variant-create'))).toEqual([
        'product-0-variant-0/variant-create',
      ]);
      expect(effectOf(plan, 'product-0', 'product-correct').dependsOn).toEqual([bindParent, created]);
      const appended = dependentOf(effectOf(plan, 'product-0-variant-0-price-0', 'price-define'));
      expect(appended?.variantParent).toEqual(created);
      expect(appended?.variantRef).toBeUndefined();
      const further = dependentOf(effectOf(plan, 'product-0-variant-1-price-0', 'price-define'));
      expect(further?.variantRef?.resourceId).toBe(furtherHeld.variantId);
      expect(further?.parent).toEqual(bindParent);
      const initial = dependentOf(effectOf(plan, 'product-0-variant-2-price-0', 'price-define'));
      expect(initial?.variantRef).toBeUndefined();
      expect(initial?.variantParent).toBeUndefined();
    }),
  );

  it.effect('writes each text and GTIN to the Variant with that SKU, whatever order the body uses', () =>
    Effect.gen(function* reorderedFacts() {
      const gtin = {
        candidateJson: yield* encodeSymmyGtinCandidate('4006381333931'),
        effectiveAt: '2026-01-01T00:00:00.000Z',
      };
      const plan = yield* held(
        rowsOf(
          product(named, [
            identified('V-2', { gtin, localized: [{ locale: 'en', name: 'Second' }] }),
            identified('V-1', { localized: [{ locale: 'en', name: 'First' }] }),
          ]),
        ),
      );
      for (const effectKey of ['variant-facts-0', 'variant-gtin']) {
        const second = dependentOf(effectOf(plan, 'product-0-variant-0', effectKey));
        expect(second?.variantRef?.resourceId).toBe(furtherHeld.variantId);
        expect(second?.parent).toEqual(bindParent);
      }
      expect(dependentOf(effectOf(plan, 'product-0-variant-1', 'variant-facts-0'))?.variantRef).toBeUndefined();
    }),
  );

  it.effect('binds by the record of the initial Variant even when the request does not list it', () =>
    Effect.gen(function* unlisted() {
      const plan = yield* held(rowsOf(product(named, [identified('V-2')])));
      // The initial card the ERP no longer lists is retired; the binding still names its record.
      expect(effectKeys(plan)).toEqual(['product-0/product-bind', 'product-0-retired-variant-0/variant-retire']);
      expect(effectOf(plan, 'product-0', 'product-bind').intent).toMatchObject({
        payload: { initialVariantRecordId: 'variant:sku:V-1' },
      });
    }),
  );

  it.effect('reports a variant lifecycle Catalog does not already hold, and no other', () =>
    Effect.gen(function* lifecycles() {
      const catalog = heldCatalog({ variants: [heldVariant('V-1', '51', 'ACTIVE'), furtherHeld] });
      const same = yield* held(rowsOf(product(named, [identified('V-1', { lifecycle: 'ACTIVE' })])), catalog);
      expect(same.items[0]?.unsupportedBranches).toBeUndefined();
      const other = yield* held(rowsOf(product(named, [identified('V-2', { lifecycle: 'ACTIVE' })])), catalog);
      expect(other.items[0]?.unsupportedBranches?.map(({ kind }) => kind)).toEqual(['VariantUpdateHint']);
    }),
  );

  it.effect('lets the price of a held product run without waiting for a lifecycle change Catalog may refuse', () =>
    Effect.gen(function* priceNotGated() {
      const rows = rowsOf(product({ ...named, lifecycle: 'ACTIVE' }, [identified('V-1', { prices: [price()] })]));
      const plan = yield* held(rows);
      expect(effectKeys(plan)).toContain('product-0/product-update');
      const priced = effectOf(plan, 'product-0-variant-0-price-0', 'price-define');
      expect(JSON.stringify(priced.dependsOn)).not.toContain('product-update');
    }),
  );

  it.effect('yields no plan for a held product when the route enrolls no binding and correction', () =>
    Effect.gen(function* unenrolled() {
      expect(Option.isNone(yield* build(unchanged, { catalog: heldCatalog() }))).toBe(true);
    }),
  );
});

describe('Symmy product source qualification', () => {
  const rows = rowsOf(product(named, [identified('V-1'), identified('V-2')]));

  it.effect('yields no plan for facts read from another source', () =>
    Effect.gen(function* foreignFacts() {
      for (const source of [{ issuerId: 'other' }, { recordNamespace: 'other' }, { routeScope: 'other' }]) {
        expect(Option.isNone(yield* build(rows, { catalog: catalogFacts([], source) }))).toBe(true);
      }
    }),
  );

  it.effect('derives request ids from the tenant, issuer, namespace and source route as well as the key', () =>
    Effect.gen(function* scopedRequestIds() {
      const body = rowsOf(product(named, [identified('V-1', { prices: [price()] }), identified('V-2')]));
      const ids = Effect.fn('scopedRequestIds.ids')(function* ids(
        overrides: Parameters<typeof build>[1] & { readonly source?: Partial<typeof catalogSourceKey> },
      ) {
        const { source = {}, ...rest } = overrides;
        const plan = Option.getOrThrow(
          yield* build(body, {
            ...rest,
            catalog: catalogFacts([], source),
            template: templateOf(source),
          }),
        );
        const priced = priceRequestOf(effectOf(plan, 'product-0-variant-0-price-0', 'price-define'));
        return [
          itemOf(plan, 'product-0').sourceOccurrenceId,
          itemOf(plan, 'product-0-variant-1').sourceOccurrenceId,
          itemOf(plan, 'product-0-variant-0-price-0').sourceOccurrenceId,
          priced?.priceRef.resourceId,
        ];
      });
      const variations = [
        {},
        { tenantId: '99999999-9999-4999-8999-999999999999' },
        // Two companies may share a source route, and so an issuer, namespace and key.
        { legalEntityId: '88888888-8888-4888-8888-888888888888' },
        { source: { issuerId: 'other-issuer' } },
        { source: { recordNamespace: 'other-namespace' } },
        { source: { routeScope: '77777777-7777-4777-8777-777777777777' } },
      ];
      const derived = yield* Effect.forEach(variations, ids, { concurrency: 1 });
      expect(derived.flat().every((id) => id !== undefined)).toBe(true);
      // The price occurrence is the id of its source assertion.
      expect(new Set(derived.flat()).size).toBe(derived.length * 4);
      expect(yield* ids({})).toEqual(derived[0]);
      // Catalog's source has no company, so the same source record is the same Variant for both.
      const [own, other] = yield* Effect.forEach(
        [{}, { legalEntityId: '88888888-8888-4888-8888-888888888888' }],
        (overrides) => build(body, overrides).pipe(Effect.map(Option.getOrThrow)),
      );
      expect(own && createdVariantId(own, 1)).toBe(other && createdVariantId(other, 1));
      expect(own && initialVariantId(own)).toBe(other && initialVariantId(other));
    }),
  );

  it.effect(
    'gives the same price record texts of another issuer, namespace, source route or company another source record',
    () =>
      Effect.gen(function* qualifiedPriceRecords() {
        // Pricing keys an owner fact by tenant, source system, record, version, change and mapping, with no route or company.
        // Two routes may name the same source system and mapping, so only the record can tell their prices apart.
        const body = rowsOf(product(named, [identified('V-1', { prices: [price()] })]));
        const records = yield* Effect.forEach(
          [
            {},
            { legalEntityId: '88888888-8888-4888-8888-888888888888' },
            { source: { issuerId: 'other-issuer' } },
            { source: { recordNamespace: 'other-namespace' } },
            { source: { routeScope: '77777777-7777-4777-8777-777777777777' } },
            // The parts are length prefixed, so moving a character between two of them is another source.
            { source: { issuerId: 'ab', recordNamespace: 'c' } },
            { source: { issuerId: 'a', recordNamespace: 'bc' } },
          ] as const,
          (variation) => {
            const source = 'source' in variation ? variation.source : {};
            const company = 'legalEntityId' in variation ? { legalEntityId: variation.legalEntityId } : {};
            return build(body, { ...company, catalog: catalogFacts([], source), template: templateOf(source) }).pipe(
              Effect.map(Option.getOrThrow),
              Effect.map((plan) => {
                const sourceRecord = priceRequestOf(effectOf(plan, 'product-0-variant-0-price-0', 'price-define'))
                  ?.sourceAssertion.sourceRecord;
                return [sourceRecord?.sourceRecordRef, sourceRecord?.sourceChangeCorrelation];
              }),
            );
          },
          { concurrency: 1 },
        );
        expect(records.flat().every((value) => value !== undefined)).toBe(true);
        expect(new Set(records.map(([record]) => record)).size).toBe(records.length);
        expect(new Set(records.map(([, correlation]) => correlation)).size).toBe(records.length);
      }),
  );

  it.effect('yields no plan without Catalog facts', () =>
    Effect.gen(function* withoutFacts() {
      expect(Option.isNone(yield* build(rows, { withoutCatalog: true }))).toBe(true);
    }),
  );

  it.effect('keeps the source record ids earlier plans gave', () =>
    Effect.gen(function* recordIds() {
      const long = 'x'.repeat(300);
      expect(yield* symmyNamedSourceRecordId('product', { type: 'sku', value: 'CHAIR' }, digest)).toBe(
        'product:sku:CHAIR',
      );
      const hashed = createHash('sha256').update(`variant:sku:${long}`).digest('hex');
      expect(yield* symmyNamedSourceRecordId('variant', { type: 'sku', value: long }, digest)).toBe(
        `symmy-variant:${hashed}`,
      );
      expect(yield* symmyNamedSourceRecordId('product', { type: 'erpId', value: 'padded ' }, digest)).toMatch(
        /^symmy-product:[0-9a-f]{64}$/u,
      );
    }),
  );
});

/** Every variant adds one provisioning effect to the product item, which the request size does not count. */
const withVariants = (count: number) =>
  rowsOf(
    product(
      {},
      Array.from({ length: count }, () => variant()),
    ),
  );

describe('Symmy product plan size', () => {
  it.effect('gives each further variant its own stock item, so no product item grows with its variants', () =>
    Effect.gen(function* generatedProvisioningLimit() {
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
          enroll('PRODUCT', 'enrolled-product', createProduct, provisionStockItemOperation),
          ...source.items.slice(1),
        ],
      });
      const plan = Option.getOrThrow(yield* build(withVariants(40), { template: selected }));
      expect(itemOf(plan, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual([
        'product-create',
        'inventory-provision-0',
      ]);
      expect(itemOf(plan, 'product-0-variant-39').effects.map(({ effectKey }) => effectKey)).toEqual([
        'variant-create',
        'inventory-provision-39',
      ]);
    }),
  );

  it('projects plan capacity as an actionable invalid request rather than route authorization', () => {
    const problem = mapAdmitSymmyJobBusinessProblem(
      new AdmitSymmyJobRejected({ code: 'symmy_job_plan_limit_exceeded', reason: 'not public diagnostic detail' }),
    );
    expect(problem).toMatchObject({
      code: 'symmy_job_plan_limit_exceeded',
      status: 400,
    });
    expect(problem.detail).toContain('32 owner effects');
    expect(problem.detail).toContain('Split the batch');
    expect(problem.detail).not.toContain('not public diagnostic detail');
  });

  it('counts an item for the product, each variant with effects of its own and each price', () => {
    expect(symmyProductPlanItems({ variants: [{}] })).toBe(1);
    expect(
      symmyProductPlanItems({
        variants: [{ localized: [{ locale: 'en' }, { locale: 'cs-CZ' }], prices: [{}] }, { prices: [{}, {}] }],
      }),
    ).toBe(1 + 2 + 3);
  });

  it('accepts 20 localized texts of a variant and refuses one more, or one locale twice', () => {
    expect(() => rowsOf(product({}, [variant({ localized: texts(20) })]))).not.toThrow();
    expect(() => rowsOf(product({}, [variant({ localized: texts(21) })]))).toThrow();
    expect(() => rowsOf(product({}, [variant({ localized: [...texts(1), ...texts(1)] })]))).toThrow();
  });

  it('rejects a request that needs more plan items than one plan holds', () => {
    expect(() => rowsOf(...Array.from({ length: SYMMY_BATCH_MAX_PLAN_ITEMS }, () => product()))).not.toThrow();
    const priced = Array.from({ length: Math.floor(SYMMY_BATCH_MAX_PLAN_ITEMS / 2) + 1 }, () =>
      product({}, [variant({ prices: [price()] })]),
    );
    expect(() => rowsOf(...priced)).toThrow();
  });
});

const groupPricedRows = (extra: Fields = {}) =>
  rowsOf(product(named, [{ ...identified('V-1'), prices: [price({ priceGroupCode: 'wholesale', ...extra })] }]));
const revisingTemplate = () => {
  const source = templateInput(priceDefaults);
  return decodeTemplate({
    ...source,
    items: [
      enroll('PRODUCT', 'enrolled-product', createProduct, updateProduct, bind, correct),
      enroll('VARIANT', 'enrolled-variant', createVariant, variantFacts, confirmGtin),
      enroll('PRICE', 'enrolled-price', priceDefine, priceRevise),
    ],
  });
};

const heldVariantRef = {
  ...productRef,
  resourceId: initialHeld.variantId,
  resourceType: 'commerce.catalog.variant',
};
const heldPriceRef = {
  moduleId: 'commerce.pricing',
  resourceId: '33333333-3333-4333-8333-000000000070',
  resourceType: 'commerce.pricing.price',
  tenantId,
};
/** A price Pricing holds for the held Variant, in the wholesale list or, as a base price, outside any. */
const heldPrice = (selector: 'base' | 'wholesale') => {
  const identityKey = {
    catalogSelection: { productRef, variantRef: heldVariantRef },
    commercialScope: { channelId: 'B2B', marketId: 'cz-market', sellingLegalEntityId: legalEntityId },
    currencyCode: 'CZK',
    priceGroupSelector: selector === 'base' ? { kind: 'NO_GROUP' } : { kind: 'PRICE_GROUP', priceGroupRef: groupRef },
    unitBasis: { quantity: '1', unitRef },
  };
  return {
    current: {
      definition: {
        identityKey,
        priceRef: heldPriceRef,
        revision: {
          effectiveFrom: '2026-01-01T00:00:00.000Z',
          monetaryAmount: { amount: '25.50', currencyCode: 'CZK' },
          monetaryBoundary: 'PRE_TAX',
          revision: 1,
          revisionId: '44444444-4444-4444-8444-444444444444',
        },
      },
      effectivePeriod: { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null },
      lineage: { correctedRevisionId: null, kind: 'INITIAL', previousRevisionId: null },
      provenance: { kind: 'NO_SOURCE_ASSERTION' },
    },
    future: [],
    identityKey,
    outcome: 'CURRENT',
    priceRef: heldPriceRef,
    scheduleRevision: 1,
  };
};

const baseRows = (extra: Fields = {}) => rowsOf(product(named, [{ ...identified('V-1'), prices: [price(extra)] }]));

describe('Symmy product price Pricing already holds', () => {
  const currentPrices = Schema.decodeUnknownSync(SymmyPriceFactsSchema)({
    lists: [],
    prices: [heldPrice('wholesale'), heldPrice('base')],
    variants: [],
  }).prices;
  const planned = (selected: ReturnType<typeof groupPricedRows>, selectedTemplate: SymmyFixtureExecutionPlan) =>
    build(selected, {
      catalog: heldCatalog({ variants: [initialHeld] }),
      currentPrices,
      groups: [{ code: 'wholesale', priceGroupRef: groupRef }],
      template: selectedTemplate,
    }).pipe(Effect.map(Option.getOrThrow));
  const reviseKey = 'product-0-variant-0-price-0';

  it.effect.each([
    ['in a price list', groupPricedRows],
    ['outside a price list', baseRows],
  ] as const)('keeps a price %s at the same amount, so sending it again writes nothing', ([, rowsWith]) =>
    Effect.gen(function* keeps() {
      const plan = yield* planned(rowsWith(), revisingTemplate());
      const effect = effectOf(plan, reviseKey, 'price-revise');
      expect(effect.operation).toEqual(priceRevise);
      expect(priceKeepOf(effect)).toMatchObject({ priceRef: heldPriceRef });
      expect(itemOf(plan, 'product-0').unsupportedBranches).toBeUndefined();
    }),
  );

  it.effect.each([
    ['in a price list', groupPricedRows],
    ['outside a price list', baseRows],
  ] as const)('revises a price %s instead of defining it again when the amount changed', ([, rowsWith]) =>
    Effect.gen(function* revises() {
      const plan = yield* planned(rowsWith({ amount: '30' }), revisingTemplate());
      const effect = effectOf(plan, reviseKey, 'price-revise');
      expect(effect.operation).toEqual(priceRevise);
      expect(priceReviseOf(effect)).toMatchObject({
        payload: { intent: 'VALUE_ONLY_CURRENT', monetaryAmount: { amount: '30' } },
      });
    }),
  );

  it.effect('states a current amount for a retired price instead of reporting it', () =>
    Effect.gen(function* reopens() {
      const retired = Schema.decodeUnknownSync(SymmyPriceFactsSchema)({
        lists: [],
        prices: (['wholesale', 'base'] as const).map((selector) => {
          const { current, ...retiredPrice } = heldPrice(selector);
          return {
            ...retiredPrice,
            outcome: 'NO_CURRENT',
            previous: {
              ...current,
              effectivePeriod: { ...current.effectivePeriod, effectiveTo: '2026-01-01T01:00:00.000Z' },
            },
          };
        }),
        variants: [],
      }).prices;
      const plan = yield* build(baseRows(), {
        catalog: heldCatalog({ variants: [initialHeld] }),
        currentPrices: retired,
        template: revisingTemplate(),
      }).pipe(Effect.map(Option.getOrThrow));
      expect(priceReviseOf(effectOf(plan, reviseKey, 'price-revise'))).toMatchObject({
        payload: { intent: 'OPEN_PERIOD', monetaryAmount: { amount: '25.50' } },
      });
      expect(itemOf(plan, 'product-0').unsupportedBranches).toBeUndefined();
    }),
  );

  it.effect('schedules a later-dated amount', () =>
    Effect.gen(function* later() {
      const plan = yield* planned(
        groupPricedRows({ amount: '30', effectiveFrom: '2026-06-01T00:00:00.000Z' }),
        revisingTemplate(),
      );
      expect(priceReviseOf(effectOf(plan, reviseKey, 'price-revise'))).toMatchObject({
        payload: {
          effectivePeriod: { effectiveFrom: '2026-06-01T00:00:00.000Z', effectiveTo: null },
          intent: 'SCHEDULE_REVISION',
        },
      });
      expect(itemOf(plan, 'product-0').unsupportedBranches).toBeUndefined();
    }),
  );

  it.effect('states the amount with VAT of a row on the price it writes', () =>
    Effect.gen(function* vat() {
      const plan = yield* planned(baseRows({ amount: '30', amountWithVat: '36.30' }), revisingTemplate());
      expect(priceReviseOf(effectOf(plan, reviseKey, 'price-revise'))).toMatchObject({
        payload: {
          sourceAssertion: {
            originalAssertion: { monetaryAmount: { amount: '36.30' }, monetaryBoundary: 'TAX_INCLUSIVE' },
            preTaxNormalization: { normalizedMonetaryAmount: { amount: '30' } },
          },
        },
      });
    }),
  );

  it.effect('reports a price it cannot change on a route that enrolls no price revision', () =>
    Effect.gen(function* defines() {
      const plan = yield* planned(groupPricedRows(), upsertTemplate());
      expect(itemKeys(plan)).not.toContain(reviseKey);
      expect(itemOf(plan, 'product-0').unsupportedBranches).toEqual([{ branchKey: 'PriceHint', kind: 'PriceHint' }]);
    }),
  );
});

const supplementary = operation('commerce.catalog', 'commerce.catalog.set-product-supplementary-facts', '1');
const createUnit = operation('commerce.catalog', 'commerce.catalog.create-product-unit', '1');
const setCategories = operation('commerce.catalog', 'commerce.catalog.set-product-category-assignments', '1');
const reactivateProduct = operation('commerce.catalog', 'commerce.catalog.reactivate-product', '1');
const reactivateVariant = operation('commerce.catalog', 'commerce.catalog.reactivate-variant', '1');
const retireProduct = operation('commerce.catalog', 'commerce.catalog.retire-product', '1');
const retireVariant = operation('commerce.catalog', 'commerce.catalog.retire-variant', '1');
const removeVariantText = operation('commerce.catalog', 'commerce.catalog.remove-variant-localized-facts', '1');
const retireGtin = operation('commerce.catalog', 'commerce.catalog.retire-gtin', '1');
const erpCategoryId = Schema.decodeSync(SymmyErpCategoryIdSchema);
const readyRoute = (extra: Fields = {}, ...productOperations: ReturnType<typeof operation>[]) => {
  const source = templateInput(priceDefaults);
  return decodeTemplate({
    ...source,
    catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'cs-CZ', unitRef },
    ...extra,
    items: [
      enroll('PRODUCT', 'enrolled-product', createProduct, updateProduct, bind, correct, ...productOperations),
      enroll(
        'VARIANT',
        'enrolled-variant',
        createVariant,
        variantFacts,
        confirmGtin,
        retireGtin,
        reactivateVariant,
        removeVariantText,
        retireVariant,
      ),
      source.items[2],
    ],
  });
};
const fullRoute = (extra: Fields = {}) =>
  readyRoute(
    extra,
    ...readinessOperations,
    categoryAssignment,
    supplementary,
    createUnit,
    setCategories,
    reactivateProduct,
    retireProduct,
  );
const taxRoute = fullRoute({ catalogTaxCategories: { '12': 'cz.vat.reduced', '21': 'cz.vat.standard' } });
const oneVariant = (lifecycle: 'ACTIVE' | 'WORK_IN_PROGRESS') => [heldVariant('V-1', '51', lifecycle)];
const single = (extra: Fields = {}, variantExtra: Fields = {}) =>
  rowsOf(product({ ...named, ...extra }, [identified('V-1', variantExtra)]));
const requestOf = (plan: SymmyFixtureExecutionPlan, itemKey: string, effectKey: string) =>
  dependentOf(effectOf(plan, itemKey, effectKey))?.request;
const hintKinds = (plan: SymmyFixtureExecutionPlan) =>
  itemOf(plan, 'product-0').unsupportedBranches?.map(({ kind }) => kind);

const confirmedUntyped = {
  expectedValueRevisionTokens: [],
  expectedVariantRevisionTokens: [],
  revision: 1,
  state: 'CONFIRMED' as const,
};
const stated = { description: 'A chair', shortDescription: 'Sit' };
const statedVariant = { localized: [{ locale: 'en', name: 'Red chair' }] };
const settled = (state: Partial<ImportState> = {}) =>
  heldCatalog(
    { description: 'A chair', lifecycle: 'ACTIVE', variants: oneVariant('ACTIVE') },
    {
      localized: [{ description: 'A chair', locale: 'cs-CZ', name: 'Chair', revision: 3, shortDescription: 'Sit' }],
      untypedDecision: confirmedUntyped,
      variants: [
        {
          lifecycle: 'ACTIVE',
          localized: [{ locale: 'en', name: 'Red chair', revision: 2 }],
          revision: 4,
          unit: { divisible: false, revision: 1, unitRef },
          variantRef: variantRefOf(initialHeld.variantId),
        },
      ],
      ...state,
    },
  );
/** The evidence this source writes for the held product `P-1`, which marks the codes it confirmed itself. */
const ownEvidence = Effect.gen(function* evidence() {
  const record = heldCatalog().products[0]?.recordId ?? '';
  const hash = yield* digest(['evidence', tenantId, record].join('\u0000'));
  return `symmy-product:${hash}`;
});
const assignment = (
  code: string,
  state: 'CONFIRMED' | 'RETIRED',
  attributionEvidenceRef = 'earlier',
  variantId: string = initialHeld.variantId,
) => ({
  attributionEvidenceRef,
  code,
  revision: 3,
  state,
  target: { kind: 'VARIANT' as const, tenantId, variantId },
  variantRef: variantRefOf(variantId),
});
describe('Symmy product import as the ERP states the whole product', () => {
  it.effect('writes nothing when Catalog already states every text and the unit', () =>
    Effect.gen(function* identical() {
      const plan = yield* held(single(stated, statedVariant), settled(), taxRoute);
      expect(effectKeys(plan)).toEqual(['product-0/product-bind']);
    }),
  );

  it.effect('overwrites a changed text with the revision it was read at', () =>
    Effect.gen(function* overwrites() {
      const plan = yield* held(
        single({ description: 'A chair' }, { localized: [{ locale: 'en', name: 'Blue chair' }] }),
        settled(),
        taxRoute,
      );
      expect(requestOf(plan, 'product-0', 'product-texts')).toMatchObject({
        payload: { expectedRevision: 3, facts: { description: 'A chair', name: 'Chair' }, locale: 'cs-CZ' },
      });
      expect(requestOf(plan, 'product-0', 'product-texts')).not.toHaveProperty('payload.facts.shortDescription');
      expect(requestOf(plan, 'product-0-variant-0', 'variant-facts-0')).toMatchObject({
        payload: { expectedRevision: 2, facts: { name: 'Blue chair' } },
      });
    }),
  );

  it.effect('states the supplementary facts whole, and keeps the tax category of a rate it cannot map', () =>
    Effect.gen(function* facts() {
      const catalog = settled({
        supplementaryFacts: { internalDescription: 'old', revision: 5, taxCategory: 'cz.vat.reduced' },
      });
      const mapped = yield* held(single({ ...stated, vatRate: '21.0', warrantyMonths: 24 }), catalog, taxRoute);
      expect(requestOf(mapped, 'product-0', 'product-supplementary')).toMatchObject({
        payload: { expectedRevision: 5, taxCategory: 'cz.vat.standard', warrantyMonths: 24 },
      });
      expect(requestOf(mapped, 'product-0', 'product-supplementary')).not.toHaveProperty('payload.internalDescription');
      const unknown = yield* held(single({ ...stated, vatRate: '15' }), catalog, taxRoute);
      expect(requestOf(unknown, 'product-0', 'product-supplementary')).toMatchObject({
        payload: { taxCategory: 'cz.vat.reduced' },
      });
      expect(hintKinds(unknown)).toEqual(['TaxHint']);
      const same = yield* held(single({ ...stated, internalDescription: 'old', vatRate: '12' }), catalog, taxRoute);
      expect(effectKeys(same)).toEqual(['product-0/product-bind']);
      expect(
        Option.isNone(yield* build(single({ ...stated, vatRate: '21' }), { catalog, template: readyRoute() })),
      ).toBe(true);
    }),
  );

  it.effect('creates an unknown unit once and replaces the unit of each active Variant', () =>
    Effect.gen(function* units() {
      const rows = rowsOf(
        product({ ...named, ...stated, unit: 'bal' }, [identified('V-1', statedVariant)]),
        product({ identifier: sku('P-2'), lifecycle: 'DRAFT', unit: 'bal' }, [identified('W-1')]),
      );
      const plan = yield* held(rows, { ...settled(), units: [] }, taxRoute);
      const create = effectOf(plan, 'product-0', 'unit-create-0');
      expect(create.operation).toEqual(createUnit);
      expect(create.intent).toMatchObject({ payload: { code: 'bal', label: 'bal', rule: { step: '1' } } });
      expect(effectKeys(plan).filter((key) => key.includes('unit-create'))).toEqual(['product-0/unit-create-0']);
      const set = effectOf(plan, 'product-0', 'unit-0');
      expect(set.dependsOn).toContainEqual({ effectKey: 'unit-create-0', itemKey: 'product-0' });
      expect(requestTagOf(set)).toBe('SetVariantUnit');
      expect(dependentOf(set)?.request).toMatchObject({
        unitRef: { resourceId: create.originalTarget?.resourceId },
      });
      // A new draft product has no active Variant to give it to.
      expect(itemOf(plan, 'product-1').unsupportedBranches?.map(({ kind }) => kind)).toEqual(['VariantUpdateHint']);
      expect(Option.isNone(yield* build(rows, { catalog: settled(), template: taxRoute }))).toBe(true);
    }),
  );

  it.effect('takes a held draft through readiness from what Catalog holds', () =>
    Effect.gen(function* draft() {
      const catalog = heldCatalog({ variants: oneVariant('WORK_IN_PROGRESS') });
      const plan = yield* held(single({ lifecycle: 'ACTIVE' }, { prices: [price()] }), catalog, fullRoute());
      expect(itemOf(plan, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual([
        'product-bind',
        'readiness-axes',
        'readiness-confirm',
        'product-texts',
        'readiness-activate',
        'unit-0',
        'readiness-untyped',
      ]);
      expect(itemOf(plan, 'product-0-variant-0-price-0').effects[0]?.dependsOn).toContainEqual({
        effectKey: 'readiness-untyped',
        itemKey: 'product-0',
      });
    }),
  );

  it.effect('retires the codes the ERP no longer sends and confirms a retired one again', () =>
    Effect.gen(function* gtins() {
      const catalog = heldCatalog({ variants: oneVariant('ACTIVE') });
      const withGtins = (...assignments: ReturnType<typeof assignment>[]) => ({
        ...catalog,
        products: catalog.products.map((entry) => ({ ...entry, gtins: assignments })),
      });
      const gtin = {
        candidateJson: yield* encodeSymmyGtinCandidate('96385074'),
        effectiveAt: '2026-01-01T00:00:00.000Z',
      };
      const rows = single({}, { gtin });
      const own = yield* ownEvidence;
      const changed = yield* held(
        rows,
        withGtins(assignment('4006381333931', 'CONFIRMED', own), assignment('96385074', 'RETIRED')),
        fullRoute(),
      );
      expect(requestOf(changed, 'product-0-variant-0', 'variant-gtin-retire-0')).toMatchObject({
        payload: { code: '4006381333931', expectedRevision: 3, supersededEvidenceRef: own },
      });
      // A code somebody else confirmed is not this source's to retire.
      const others = yield* held(rows, withGtins(assignment('4006381333931', 'CONFIRMED', 'staff')), fullRoute());
      expect(effectKeys(others).filter((key) => key.includes('gtin'))).toEqual(['product-0-variant-0/variant-gtin']);
      expect(requestOf(changed, 'product-0-variant-0', 'variant-gtin')).toMatchObject({
        payload: { expectedRevision: 3 },
      });
      expect(effectOf(changed, 'product-0-variant-0', 'variant-gtin').dependsOn).toContain('variant-gtin-retire-0');
      const same = yield* held(rows, withGtins(assignment('96385074', 'CONFIRMED')), fullRoute());
      expect(itemKeys(same)).toEqual(['product-0']);
    }),
  );

  it.effect('releases a code from the card that held it before the card that now states it confirms it', () =>
    Effect.gen(function* swapped() {
      const own = yield* ownEvidence;
      const catalog = heldCatalog({
        lifecycle: 'ACTIVE',
        variants: [heldVariant('V-1', '51', 'ACTIVE'), heldVariant('V-2', '52', 'ACTIVE')],
      });
      const facts = {
        ...catalog,
        products: catalog.products.map((entry) => ({
          ...entry,
          gtins: [
            assignment('4006381333931', 'CONFIRMED', own),
            assignment('96385074', 'CONFIRMED', own, furtherHeld.variantId),
          ],
        })),
      };
      const gtinOf = Effect.fnUntraced(function* gtinOf(code: string) {
        return { candidateJson: yield* encodeSymmyGtinCandidate(code), effectiveAt: '2026-01-01T00:00:00.000Z' };
      });
      const swap = yield* held(
        rowsOf(
          product({ ...named }, [
            identified('V-1', { gtin: yield* gtinOf('96385074') }),
            identified('V-2', { gtin: yield* gtinOf('4006381333931') }),
          ]),
        ),
        facts,
        fullRoute(),
      );
      for (const [position, other] of [
        [0, 1],
        [1, 0],
      ]) {
        const item = `product-0-variant-${position}`;
        expect(requestOf(swap, item, 'variant-gtin')).toMatchObject({ payload: { expectedRevision: 4 } });
        expect(effectOf(swap, item, 'variant-gtin').dependsOn).toContainEqual({
          effectKey: 'variant-gtin-retire-0',
          itemKey: `product-0-variant-${other}`,
        });
      }
      expect(symmyPlanDependenciesValid(swap.items)).toBe(true);
      // The card the ERP no longer lists gives up the code another card states, and only then is retired.
      const moved = yield* held(single({}, { gtin: yield* gtinOf('96385074') }), facts, fullRoute());
      const unlisted = 'product-0-retired-variant-0';
      expect(requestOf(moved, unlisted, 'variant-gtin-retire-0')).toMatchObject({ payload: { code: '96385074' } });
      expect(effectOf(moved, unlisted, 'variant-retire').dependsOn).toContain('variant-gtin-retire-0');
      expect(effectOf(moved, 'product-0-variant-0', 'variant-gtin').dependsOn).toContainEqual({
        effectKey: 'variant-gtin-retire-0',
        itemKey: unlisted,
      });
      expect(symmyPlanDependenciesValid(moved.items)).toBe(true);
    }),
  );

  it.effect('releases every code of a Variant it retires because the ERP no longer lists it', () =>
    Effect.gen(function* droppedCard() {
      const own = yield* ownEvidence;
      const catalog = heldCatalog({
        lifecycle: 'ACTIVE',
        variants: [heldVariant('V-1', '51', 'ACTIVE'), heldVariant('V-2', '52', 'ACTIVE')],
      });
      const facts = {
        ...catalog,
        products: catalog.products.map((entry) => ({
          ...entry,
          gtins: [
            assignment('4006381333931', 'CONFIRMED', own, furtherHeld.variantId),
            assignment('96385074', 'CONFIRMED', 'staff', furtherHeld.variantId),
          ],
        })),
      };
      const plan = yield* held(single(), facts, fullRoute());
      const item = 'product-0-retired-variant-0';
      expect(requestOf(plan, item, 'variant-gtin-retire-0')).toMatchObject({ payload: { code: '4006381333931' } });
      expect(effectOf(plan, item, 'variant-retire').dependsOn).toContain('variant-gtin-retire-0');
      // A code somebody else confirmed stays.
      expect(effectKeys(plan).filter((key) => key.includes('gtin'))).toEqual([`${item}/variant-gtin-retire-0`]);
    }),
  );

  it.effect('releases every code of a listed Variant the ERP states as retired, and confirms none on it', () =>
    Effect.gen(function* retiredCard() {
      const own = yield* ownEvidence;
      const catalog = heldCatalog({ lifecycle: 'ACTIVE', variants: oneVariant('ACTIVE') });
      const facts = {
        ...catalog,
        products: catalog.products.map((entry) => ({
          ...entry,
          gtins: [assignment('96385074', 'CONFIRMED', own)],
        })),
      };
      const gtin = {
        candidateJson: yield* encodeSymmyGtinCandidate('96385074'),
        effectiveAt: '2026-01-01T00:00:00.000Z',
      };
      const plan = yield* held(single({}, { gtin, lifecycle: 'RETIRED' }), facts, fullRoute());
      const item = 'product-0-variant-0';
      expect(requestOf(plan, item, 'variant-gtin-retire-0')).toMatchObject({ payload: { code: '96385074' } });
      expect(effectOf(plan, item, 'variant-retire').dependsOn).toContain('variant-gtin-retire-0');
      expect(effectKeys(plan)).not.toContain(`${item}/variant-gtin`);
      expect(hintKinds(plan)).toContain('VariantUpdateHint');
    }),
  );

  it.effect('releases the codes a Variant retired earlier still holds, a few on each import', () =>
    Effect.gen(function* leftOver() {
      const own = yield* ownEvidence;
      const codes = ['10000001', '10000002', '10000003', '10000004', '10000005'];
      const catalog = heldCatalog({
        lifecycle: 'ACTIVE',
        variants: [heldVariant('V-1', '51', 'ACTIVE'), heldVariant('V-2', '52', 'RETIRED')],
      });
      const facts = {
        ...catalog,
        products: catalog.products.map((entry) => ({
          ...entry,
          gtins: codes.map((code) => assignment(code, 'CONFIRMED', own, furtherHeld.variantId)),
        })),
      };
      const plan = yield* held(single(), facts, fullRoute());
      expect(effectKeys(plan).filter((key) => key.startsWith('product-0-retired-variant-0/'))).toEqual(
        [0, 1, 2, 3].map((position) => `product-0-retired-variant-0/variant-gtin-retire-${position}`),
      );
      expect(symmyPlanDependenciesValid(plan.items)).toBe(true);
    }),
  );

  it.effect('takes a retired code from the revision Catalog holds it at, whichever card held it', () =>
    Effect.gen(function* retiredElsewhere() {
      const catalog = {
        ...heldCatalog({ variants: oneVariant('ACTIVE') }),
        gtinCodes: [assignment('96385074', 'RETIRED', 'earlier', furtherHeld.variantId)],
      };
      const gtin = {
        candidateJson: yield* encodeSymmyGtinCandidate('96385074'),
        effectiveAt: '2026-01-01T00:00:00.000Z',
      };
      const plan = yield* held(single({}, { gtin }), catalog, fullRoute());
      expect(requestOf(plan, 'product-0-variant-0', 'variant-gtin')).toMatchObject({
        payload: { expectedRevision: 3 },
      });
    }),
  );

  it.effect('keeps the tax category on a route that maps no VAT rates', () =>
    Effect.gen(function* unmapped() {
      const catalog = settled({ supplementaryFacts: { revision: 5, taxCategory: 'cz.vat.reduced' } });
      const plan = yield* held(single(stated), catalog, fullRoute());
      expect(effectKeys(plan)).not.toContain('product-0/product-supplementary');
    }),
  );

  it.effect('plans any number of named categories as one effect', () =>
    Effect.gen(function* manyCategories() {
      const refs = categoriesOf(50);
      const ids = refs.map((_, index) => erpCategoryId(String(index)));
      const catalog = {
        ...heldCatalog({ categoryRefs: [], variants: oneVariant('ACTIVE') }),
        categories: refs.map((categoryRef, index) => ({ categoryId: erpCategoryId(String(index)), categoryRef })),
      };
      const plan = yield* held(single({ categories: ids }), catalog, fullRoute());
      expect(itemOf(plan, 'product-0').effects.length).toBeLessThan(8);
      expect(requestOf(plan, 'product-0', 'category-set')).toMatchObject({ payload: { categoryRefs: refs } });
    }),
  );

  it.effect('removes a description the ERP no longer sends', () =>
    Effect.gen(function* cleared() {
      const plan = yield* held(single({}), heldCatalog({ description: 'Old' }), fullRoute());
      const { intent } = effectOf(plan, 'product-0', 'product-correct');
      expect(intent).toMatchObject({
        payload: { classification: { affectsOpenSelection: true }, clearDescription: true },
      });
      expect(intent).not.toHaveProperty('payload.description');
    }),
  );

  it.effect('removes the variant text of the route locale the ERP no longer sends, and no other', () =>
    Effect.gen(function* removedText() {
      const catalog = heldCatalog(
        { variants: oneVariant('ACTIVE') },
        {
          variants: [
            {
              lifecycle: 'ACTIVE',
              localized: [
                { locale: 'cs-CZ', name: 'Cervena', revision: 5 },
                { locale: 'en', name: 'Red', revision: 2 },
              ],
              revision: 4,
              variantRef: variantRefOf(initialHeld.variantId),
            },
          ],
        },
      );
      const plan = yield* held(single(), catalog, fullRoute());
      expect(effectOf(plan, 'product-0-variant-0', 'variant-facts-remove')).toMatchObject({
        intent: { _tag: 'CatalogRemoveVariantLocalizedFacts', payload: { expectedRevision: 5, locale: 'cs-CZ' } },
      });
      expect(effectKeys(plan).filter((key) => key.includes('facts'))).toEqual([
        'product-0-variant-0/variant-facts-remove',
      ]);
      const sent = yield* held(single({}, { localized: [{ locale: 'cs-CZ', name: 'Cervena' }] }), catalog, fullRoute());
      expect(effectKeys(sent).some((key) => key.endsWith('variant-facts-remove'))).toBe(false);
    }),
  );

  it.effect('reactivates a retired product and variant first, and fences every later write on what that leaves', () =>
    Effect.gen(function* revived() {
      const retired = heldCatalog(
        { description: 'Old', lifecycle: 'RETIRED', variants: [heldVariant('V-1', '51', 'RETIRED')] },
        {
          variants: [
            { lifecycle: 'RETIRED', localized: [], revision: 4, variantRef: variantRefOf(initialHeld.variantId) },
          ],
        },
      );
      const plan = yield* held(
        single({ description: 'New' }, { localized: [{ locale: 'en', name: 'Red' }] }),
        retired,
        fullRoute(),
      );
      expect(effectOf(plan, 'product-0', 'product-reactivate')).toMatchObject({
        intent: {
          _tag: 'CatalogReactivateProduct',
          payload: { expectedRevision: 7, untypedEvidenceRefs: [expect.stringContaining('symmy-product:')] },
        },
      });
      expect(effectOf(plan, 'product-0', 'product-correct').intent).toMatchObject({ payload: { expectedRevision: 8 } });
      const variantAgain = effectOf(plan, 'product-0-variant-0', 'variant-reactivate');
      expect(variantAgain).toMatchObject({
        intent: { _tag: 'CatalogReactivateVariant', payload: { expectedVariantRevision: 4 } },
      });
      const after = { effectKey: 'product-reactivate', itemKey: 'product-0' };
      expect(variantAgain.dependsOn).toContainEqual(after);
      expect(effectOf(plan, 'product-0', 'product-correct').dependsOn).toContainEqual(after);
      expect(effectOf(plan, 'product-0-variant-0', 'variant-facts-0').dependsOn).toContain('variant-reactivate');
      expect(effectKeys(plan)).not.toContain('product-0/product-update');
      const still = yield* held(single({ description: 'Old', lifecycle: 'RETIRED' }), retired, fullRoute());
      expect(effectKeys(still).some((key) => key.includes('reactivate'))).toBe(false);
      expect(Option.isNone(yield* build(single(), { catalog: retired, template: readyRoute() }))).toBe(true);
    }),
  );

  it.effect('states the confirmed untyped decision of a ready product again when its revision moves', () =>
    Effect.gen(function* restated() {
      const ready = settled({ untypedDecision: confirmedUntyped });
      const same = yield* held(single(stated, statedVariant), ready, fullRoute());
      expect(effectKeys(same)).toEqual(['product-0/product-bind']);
      const renamed = yield* held(single({ ...stated, name: 'Armchair' }, statedVariant), ready, fullRoute());
      const restate = effectOf(renamed, 'product-0', 'readiness-untyped');
      expect(restate.dependsOn).toContain('product-correct');
      expect(restate).toMatchObject({ intent: { request: { _tag: 'HeldCatalogReadiness', step: 'UNTYPED' } } });
    }),
  );

  it.effect('activates a held draft with every variant the row lists', () =>
    Effect.gen(function* severalVariants() {
      const catalog = heldCatalog(
        { variants: [initialHeld, furtherHeld] },
        {
          variants: [initialHeld, furtherHeld].map(({ variantId }) => ({
            lifecycle: 'WORK_IN_PROGRESS' as const,
            localized: [],
            revision: 1,
            variantRef: variantRefOf(variantId),
          })),
        },
      );
      const rows = rowsOf(
        product({ ...named, lifecycle: 'ACTIVE', unit: 'ks' }, [
          identified('V-1'),
          identified('V-2'),
          identified('V-3'),
        ]),
      );
      const plan = yield* held(
        rows,
        { ...catalog, units: [{ code: 'ks', label: 'ks', lifecycle: 'ACTIVE', ruleRevision: 1, unitRef }] },
        fullRoute(),
      );
      expect(itemOf(plan, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual([
        'product-bind',
        'readiness-axes',
        'readiness-confirm',
        'product-texts',
        'readiness-activate',
        'unit-0',
        'readiness-untyped',
      ]);
      // Every other card is confirmed, and given the Unit, from its own item.
      for (const position of [1, 2]) {
        const item = `product-0-variant-${position}`;
        expect(effectOf(plan, item, 'variant-confirm').dependsOn).toContainEqual({
          effectKey: 'readiness-axes',
          itemKey: 'product-0',
        });
        expect(effectOf(plan, item, `unit-${position}`).dependsOn).toContainEqual({
          effectKey: 'variant-confirm',
          itemKey: item,
        });
      }
      expect(effectOf(plan, 'product-0', 'readiness-activate').dependsOn).toContainEqual({
        effectKey: 'variant-create',
        itemKey: 'product-0-variant-2',
      });
      expect(hintKinds(plan)).toBeUndefined();
    }),
  );

  it.effect('makes the direct categories exactly those the row names, or reports why it cannot', () =>
    Effect.gen(function* categories() {
      const [kept, stale, wanted] = categoriesOf(3);
      if (kept === undefined || stale === undefined || wanted === undefined) {
        return yield* Effect.die('Expected three categories');
      }
      const catalog = heldCatalog({ categoryRefs: [kept, stale], variants: oneVariant('ACTIVE') });
      const known = {
        ...catalog,
        categories: [
          { categoryId: erpCategoryId('1'), categoryRef: kept },
          { categoryId: erpCategoryId('3'), categoryRef: wanted },
        ],
      };
      const plan = yield* held(single({ categories: ['1', '3'] }), known, fullRoute());
      expect(requestOf(plan, 'product-0', 'category-set')).toMatchObject({
        payload: { categoryRefs: [kept, wanted] },
      });
      expect(effectKeys(plan).filter((key) => key.includes('category-'))).toEqual(['product-0/category-set']);
      const emptied = yield* held(single({ categories: [] }), known, fullRoute());
      expect(requestOf(emptied, 'product-0', 'category-set')).toMatchObject({ payload: { categoryRefs: [] } });
      expect(stale).not.toEqual(wanted);
      for (const facts of [known, catalog]) {
        const unknown = yield* held(single({ categories: ['1', '9'] }), facts, fullRoute());
        expect(effectKeys(unknown).some((key) => key.includes('category-'))).toBe(false);
        expect(hintKinds(unknown)).toEqual(['CategoryHint']);
      }
      return yield* Effect.void;
    }),
  );
});

const mediaOperations = ['assign', 'reorder', 'remove'].map((verb) =>
  operation('commerce.catalog', `commerce.catalog.${verb}-catalog-media`, '1'),
);
const imageTemplate = (media: readonly ReturnType<typeof operation>[] = mediaOperations) => {
  const source = templateInput(priceDefaults);
  return decodeTemplate({
    ...source,
    catalogImageSources: ['https://www.akros.cz/data/'],
    items: [enroll('PRODUCT', 'enrolled-product', createProduct, updateProduct, ...media), ...source.items.slice(1)],
  });
};

it.effect('adds one gallery effect after the product root for its allowed images and reports the others', () =>
  Effect.gen(function* galleryPlan() {
    const images = Array.from({ length: 19 }, (_, index) => `https://www.akros.cz/data/${String(index)}.jpg`);
    const plan = Option.getOrThrow(
      yield* build(rowsOf(product({ images: [...images, 'https://elsewhere.example/a.jpg'] })), {
        template: imageTemplate(),
      }),
    );
    expect(effectOf(plan, 'product-0', 'product-gallery')).toMatchObject({
      dependsOn: [{ effectKey: 'product-create', itemKey: 'product-0' }],
      intent: { _tag: 'CatalogProductGallery', images },
    });
    expect(itemOf(plan, 'product-0').unsupportedBranches).toEqual([{ branchKey: 'MediaHint', kind: 'MediaHint' }]);
  }),
);

it.effect('plans no job for images of a route that enrolls no gallery write', () =>
  Effect.gen(function* galleryEnrollment() {
    const rows = rowsOf(product({ images: ['https://www.akros.cz/data/a.jpg'] }));
    expect(Option.isSome(yield* build(rows, { template: imageTemplate() }))).toBe(true);
    expect(Option.isNone(yield* build(rows, { template: imageTemplate([]) }))).toBe(true);
  }),
);

const heldStep = (step: 'RETIRE' | 'UNTYPED') =>
  Schema.TaggedStruct('HeldCatalogReadiness', { step: Schema.Literal(step) });
const confirmAt = (position: number) => ({ effectKey: 'variant-confirm', itemKey: `product-0-variant-${position}` });
const createdAt = (position: number) => ({ effectKey: 'variant-create', itemKey: `product-0-variant-${position}` });
const inProduct = (effectKey: string) => ({ effectKey, itemKey: 'product-0' });

describe('Symmy product whose every card is sold on its own', () => {
  it.effect('confirms each further Variant of a new ACTIVE product in the job that creates it', () =>
    Effect.gen(function* everyVariant() {
      const rows = rowsOf(
        product({ ...named, lifecycle: 'ACTIVE' }, [
          identified('V-1'),
          identified('V-2', { prices: [price()] }),
          identified('V-3'),
        ]),
      );
      const plan = Option.getOrThrow(yield* build(rows, { template: fullRoute() }));
      for (const position of [1, 2]) {
        const item = `product-0-variant-${position}`;
        const confirmation = effectOf(plan, item, 'variant-confirm');
        expect(confirmation.operation.entrypointKey).toBe('commerce.catalog.confirm-variant-combination');
        expect(requestOf(plan, item, 'variant-confirm')).toMatchObject({ step: 'CONFIRM' });
        expect(dependentOf(confirmation)?.variantParent).toEqual(createdAt(position));
        expect(confirmation.dependsOn).toContainEqual(inProduct('readiness-axes'));
        expect(effectOf(plan, item, `unit-${position}`).dependsOn).toEqual(
          expect.arrayContaining([confirmAt(position), inProduct('readiness-activate')]),
        );
      }
      expect(effectOf(plan, 'product-0', 'readiness-activate').dependsOn).toEqual(
        expect.arrayContaining([createdAt(1), createdAt(2)]),
      );
      const untyped = effectOf(plan, 'product-0', 'readiness-untyped');
      expect(Schema.is(heldStep('UNTYPED'))(dependentOf(untyped)?.request)).toBe(true);
      expect(untyped.dependsOn).toEqual(
        expect.arrayContaining([
          confirmAt(1),
          confirmAt(2),
          { effectKey: 'unit-1', itemKey: 'product-0-variant-1' },
          { effectKey: 'unit-2', itemKey: 'product-0-variant-2' },
        ]),
      );
      expect(effectOf(plan, 'product-0-variant-1-price-0', 'price-define').dependsOn).toEqual(
        expect.arrayContaining([confirmAt(1), inProduct('readiness-untyped')]),
      );
      expect(plan.items[0]?.unsupportedBranches).toBeUndefined();
    }),
  );

  it.effect('leaves a new single-variant product on the steps of its creation', () =>
    Effect.gen(function* oneCard() {
      const plan = Option.getOrThrow(
        yield* build(rowsOf(product({ ...named, lifecycle: 'ACTIVE' }, [identified('V-1')])), {
          template: fullRoute(),
        }),
      );
      expect(itemKeys(plan)).toEqual(['product-0']);
      expect(
        Schema.is(Schema.TaggedStruct('CatalogReadiness', {}))(requestOf(plan, 'product-0', 'readiness-untyped')),
      ).toBe(true);
    }),
  );

  it.effect('confirms a second card of a held single-variant product and states the decision again', () =>
    Effect.gen(function* secondCard() {
      const plan = yield* held(
        rowsOf(product({ ...named, ...stated }, [identified('V-1', statedVariant), identified('V-2')])),
        settled({ untypedDecision: confirmedUntyped }),
        fullRoute(),
      );
      expect(effectKeys(plan)).toEqual(
        expect.arrayContaining(['product-0-variant-1/variant-create', 'product-0-variant-1/variant-confirm']),
      );
      expect(effectOf(plan, 'product-0-variant-1', 'variant-confirm').dependsOn).toContainEqual(createdAt(1));
      expect(dependentOf(effectOf(plan, 'product-0-variant-1', 'unit-1'))?.variantParent).toEqual(createdAt(1));
      expect(effectOf(plan, 'product-0', 'readiness-untyped').dependsOn).toContainEqual(confirmAt(1));
      expect(effectKeys(plan)).not.toContain('product-0/readiness-confirm');
    }),
  );

  it.effect('completes a run that stopped before the further Variants were confirmed', () =>
    Effect.gen(function* rerun() {
      const catalog = heldCatalog(
        { description: 'A chair', lifecycle: 'ACTIVE', variants: [heldVariant('V-1', '51', 'ACTIVE'), furtherHeld] },
        {
          localized: [{ description: 'A chair', locale: 'cs-CZ', name: 'Chair', revision: 3, shortDescription: 'Sit' }],
        },
      );
      const plan = yield* held(
        rowsOf(product({ ...named, ...stated, lifecycle: 'ACTIVE' }, [identified('V-1'), identified('V-2')])),
        catalog,
        fullRoute(),
      );
      expect(effectOf(plan, 'product-0-variant-1', 'variant-confirm').intent).toMatchObject({
        request: { step: 'CONFIRM' },
        variantRef: variantRefOf(furtherHeld.variantId),
      });
      expect(effectOf(plan, 'product-0', 'readiness-untyped').dependsOn).toContainEqual(confirmAt(1));
    }),
  );

  it.effect('retires a held product the ERP states as retired', () =>
    Effect.gen(function* retired() {
      const plan = yield* held(
        single({ ...stated, lifecycle: 'RETIRED' }, statedVariant),
        settled({ untypedDecision: confirmedUntyped }),
        fullRoute(),
      );
      const retirement = effectOf(plan, 'product-0', 'product-retire');
      expect(retirement.operation.entrypointKey).toBe('commerce.catalog.retire-product');
      expect(Schema.is(heldStep('RETIRE'))(dependentOf(retirement)?.request)).toBe(true);
      expect(effectKeys(plan)).not.toContain('product-0/product-update');
      expect(effectKeys(plan)).not.toContain('product-0/readiness-untyped');
    }),
  );

  it.effect('retires a new product the ERP states as retired after its Variants exist', () =>
    Effect.gen(function* bornRetired() {
      const plan = Option.getOrThrow(
        yield* build(rowsOf(product({ ...named, lifecycle: 'RETIRED' }, [identified('V-1'), identified('V-2')])), {
          template: fullRoute(),
        }),
      );
      expect(effectOf(plan, 'product-0', 'product-retire').dependsOn).toContainEqual(createdAt(1));
      expect(effectKeys(plan)).not.toContain('product-0-variant-1/variant-confirm');
    }),
  );

  it.effect('retires the Variant the ERP no longer lists, and states the decision again after it', () =>
    Effect.gen(function* omitted() {
      const catalog = heldCatalog(
        { description: 'A chair', lifecycle: 'ACTIVE', variants: [heldVariant('V-1', '51', 'ACTIVE'), furtherHeld] },
        {
          localized: [{ description: 'A chair', locale: 'cs-CZ', name: 'Chair', revision: 3, shortDescription: 'Sit' }],
          untypedDecision: confirmedUntyped,
        },
      );
      const plan = yield* held(single(stated), catalog, fullRoute());
      const item = itemOf(plan, 'product-0-retired-variant-0');
      expect(item.source).toMatchObject({ entityKind: 'VARIANT', sourceRecordId: 'variant:sku:V-2' });
      const omittedRetirement = effectOf(plan, 'product-0-retired-variant-0', 'variant-retire');
      expect(Schema.is(Schema.TaggedStruct('CatalogRetireVariant', {}))(omittedRetirement.intent)).toBe(true);
      expect(omittedRetirement).toMatchObject({
        intent: {
          payload: { expectedVariantRevision: 1, variantRef: variantRefOf(furtherHeld.variantId) },
        },
        originalTarget: variantRefOf(furtherHeld.variantId),
      });
      expect(effectOf(plan, 'product-0', 'readiness-untyped').dependsOn).toContainEqual({
        effectKey: 'variant-retire',
        itemKey: 'product-0-retired-variant-0',
      });
    }),
  );

  it.effect('retires a listed Variant the ERP states as retired', () =>
    Effect.gen(function* listedRetired() {
      const plan = yield* held(
        single(stated, { lifecycle: 'RETIRED' }),
        settled({ untypedDecision: confirmedUntyped }),
        fullRoute(),
      );
      const { intent } = effectOf(plan, 'product-0-variant-0', 'variant-retire');
      expect(Schema.is(Schema.TaggedStruct('CatalogRetireVariant', {}))(intent)).toBe(true);
      expect(intent).toMatchObject({ payload: { expectedVariantRevision: 4 } });
      expect(plan.items[0]?.unsupportedBranches).toBeUndefined();
    }),
  );
});
