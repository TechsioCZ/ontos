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
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import {
  SymmyProductPlanLimitError,
  SymmyProductRowsSchema,
  symmyProductPlanSize,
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
    expect(symmyProductPlanSize({ variants: [{ gtin }] })).toEqual({ effects: 2, items: 2 });
    expect(symmyProductPlanSize({ variants: [{ gtin }, { gtin: additionalGtin }] })).toEqual({ effects: 4, items: 3 });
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
    const draft = yield* build(rowsOf(product()), { template: readyTemplate });
    expect(Option.isSome(draft)).toBe(true);
    if (Option.isNone(draft)) {
      return yield* Effect.die('Expected a DRAFT plan');
    }
    expect(itemOf(draft.value, 'product-0').effects.map(({ effectKey }) => effectKey)).toEqual(['product-create']);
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
      product({ lifecycle: 'ACTIVE' }, [variant({ prices: [price()] }), variant({ prices: [price()] })]),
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
          {
            branchKey: ineligible.unsupported[0] ?? 'ClassificationHint',
            kind: ineligible.unsupported[0] ?? 'ClassificationHint',
          },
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
      enroll('VARIANT', 'enrolled-variant', createVariant, variantFacts, confirmGtin),
      source.items[2],
    ],
  });
};
const productRef = {
  ...ref('commerce.catalog', 'commerce.catalog.product', '41'),
  moduleId: 'commerce.catalog',
  resourceType: 'commerce.catalog.product',
} as const;
const heldVariant = (value: string, suffix: string, lifecycle: 'ACTIVE' | 'WORK_IN_PROGRESS' = 'WORK_IN_PROGRESS') => ({
  lifecycle,
  recordId: `variant:sku:${value}`,
  variantId: `33333333-3333-4333-8333-${suffix.padStart(12, '0')}`,
});
const initialHeld = heldVariant('V-1', '51');
const furtherHeld = heldVariant('V-2', '52');
const heldCatalog = (extra: Partial<CatalogFacts['products'][number]> = {}) =>
  catalogFacts([
    {
      createInvocationId: '33333333-3333-4333-8333-000000000061',
      initialVariantId: initialHeld.variantId,
      lifecycle: 'DRAFT',
      name: 'Chair',
      productRef,
      recordId: 'product:sku:P-1',
      revision: 7,
      variants: [initialHeld, furtherHeld],
      ...extra,
    },
  ]);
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
          enroll('VARIANT', 'enrolled-variant', createVariant),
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
          product({ ...named, description: 'New', lifecycle: 'RETIRED', name: 'Renamed chair' }, [identified('V-1')]),
        ),
        heldCatalog({ description: 'Old' }),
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
        rowsOf(product({ ...named, name: 'Renamed chair' }, [identified('V-1')])),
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
      expect(effectKeys(plan)).toEqual(['product-0/product-bind']);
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

  it.effect('updates a held product without the readiness chain of a new one', () =>
    Effect.gen(function* noReadiness() {
      const source = templateInput(priceDefaults);
      const ready = decodeTemplate({
        ...source,
        catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'cs-CZ', unitRef },
        items: [
          enroll('PRODUCT', 'enrolled-product', createProduct, ...readinessOperations, bind, correct),
          ...source.items.slice(1),
        ],
      });
      const rows = rowsOf(product({ ...named, lifecycle: 'ACTIVE' }, [identified('V-1')]));
      const draft = yield* held(rows, heldCatalog(), ready);
      expect(effectKeys(draft)).toEqual(['product-0/product-bind', 'product-0/product-update']);
      const active = yield* held(rows, heldCatalog({ lifecycle: 'ACTIVE' }), ready);
      expect(effectKeys(active)).toEqual(['product-0/product-bind']);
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
  it.effect('counts generated Inventory provisioning at the actual 32-effect boundary', () =>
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
      const failure = yield* build(withVariants(32), { template: selected }).pipe(Effect.flip);
      expect(Schema.is(SymmyProductPlanLimitError)(failure)).toBe(true);
      const fits = Option.getOrThrow(yield* build(withVariants(31), { template: selected }));
      expect(itemOf(fits, 'product-0').effects).toHaveLength(32);
      expect(effectOf(fits, 'product-0', 'inventory-provision-0')).toBeDefined();
      const assigned = decodeTemplate({
        ...Schema.encodeSync(SymmyFixtureExecutionPlanSchema)(selected),
        catalogCategories: categoriesOf(8),
        items: [
          enroll('PRODUCT', 'enrolled-product', createProduct, categoryAssignment, provisionStockItemOperation),
          ...source.items.slice(1),
        ],
      });
      const overflow = yield* build(withVariants(24), { template: assigned }).pipe(Effect.flip);
      expect(Schema.is(SymmyProductPlanLimitError)(overflow)).toBe(true);
      const full = Option.getOrThrow(yield* build(withVariants(23), { template: assigned }));
      expect(itemOf(full, 'product-0').effects).toHaveLength(32);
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

  it('counts a create, a lifecycle update, each further variant, each text and each price as an effect', () => {
    expect(symmyProductPlanSize({ variants: [{}] })).toEqual({ effects: 1, items: 1 });
    expect(
      symmyProductPlanSize({
        lifecycle: 'ACTIVE',
        variants: [{ localized: texts(2), prices: [{}] }, { prices: [{}, {}] }],
      }),
    ).toEqual({ effects: 1 + 1 + 1 + 2 + 3, items: 1 + 2 + 3 });
  });

  it('accepts a product of 32 effects and rejects one of 33', () => {
    expect(() => rowsOf(product({}, [variant({ localized: texts(31) })]))).not.toThrow();
    expect(() => rowsOf(product({}, [variant({ localized: texts(32) })]))).toThrow();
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

describe('Symmy product price a list already holds', () => {
  const currentPrices = Schema.decodeUnknownSync(SymmyPriceFactsSchema)({
    lists: [],
    prices: [
      {
        amount: '25.50',
        channelId: 'B2B',
        currencyCode: 'CZK',
        currentSourceAssertionId: '55555555-5555-4555-8555-555555555555',
        effectivePeriod: { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null },
        marketId: 'cz-market',
        priceGroupRef: groupRef,
        priceRef: {
          moduleId: 'commerce.pricing',
          resourceId: '33333333-3333-4333-8333-000000000070',
          resourceType: 'commerce.pricing.price',
          tenantId,
        },
        revision: 1,
        revisionId: '44444444-4444-4444-8444-444444444444',
        scheduleRevision: 1,
        sellingLegalEntityId: legalEntityId,
        sourceRecordRef: 'symmy-price:existing-record',
        unitBasis: { quantity: '1', unitRef },
        variantRef: { ...productRef, resourceId: initialHeld.variantId, resourceType: 'commerce.catalog.variant' },
      },
    ],
    variants: [],
  }).prices;
  const planned = (selected: ReturnType<typeof groupPricedRows>, selectedTemplate: SymmyFixtureExecutionPlan) =>
    build(selected, {
      catalog: heldCatalog(),
      currentPrices,
      groups: [{ code: 'wholesale', priceGroupRef: groupRef }],
      template: selectedTemplate,
    }).pipe(Effect.map(Option.getOrThrow));

  it.effect('keeps it at the same amount, so sending it again writes nothing', () =>
    Effect.gen(function* keeps() {
      const plan = yield* planned(groupPricedRows(), revisingTemplate());
      const effect = effectOf(plan, 'product-0-variant-0-price-0', 'price-revise');
      expect(effect.operation).toEqual(priceRevise);
      expect(priceKeepOf(effect)).not.toBeNull();
      expect(itemOf(plan, 'product-0').unsupportedBranches).toBeUndefined();
    }),
  );

  it.effect('revises it instead of defining it again when the amount changed', () =>
    Effect.gen(function* revises() {
      const plan = yield* planned(groupPricedRows({ amount: '30' }), revisingTemplate());
      const effect = effectOf(plan, 'product-0-variant-0-price-0', 'price-revise');
      expect(effect.operation).toEqual(priceRevise);
      expect(priceReviseOf(effect)).toMatchObject({ payload: { monetaryAmount: { amount: '30' } } });
    }),
  );

  it.effect('reports a later-dated change of its amount instead of applying it now', () =>
    Effect.gen(function* later() {
      const plan = yield* planned(
        groupPricedRows({ amount: '30', effectiveFrom: '2026-06-01T00:00:00.000Z' }),
        revisingTemplate(),
      );
      expect(itemKeys(plan)).not.toContain('product-0-variant-0-price-0');
      expect(itemOf(plan, 'product-0').unsupportedBranches).toEqual([{ branchKey: 'PriceHint', kind: 'PriceHint' }]);
    }),
  );

  it.effect('only defines on a route that enrolls no price revision', () =>
    Effect.gen(function* defines() {
      const plan = yield* planned(groupPricedRows(), upsertTemplate());
      expect(effectOf(plan, 'product-0-variant-0-price-0', 'price-define').operation).toEqual(priceDefine);
    }),
  );
});
