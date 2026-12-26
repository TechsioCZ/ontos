import { createHash } from 'node:crypto';

import { DateTime, Effect, Schema } from 'effect';

import { assortmentPolicyOf } from './commerce-storefront-products.ts';
import { signInWorldStaff } from './owner-staff-session.ts';
import type { WorldStaffAuthentication } from './owner-staff-session.ts';
import { seedStock } from './commerce-storefront-availability.ts';
import { STOREFRONT_ORIGINS } from './commerce-storefront-customer.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import type { World } from './commerce-storefront-world.ts';
import { OwnerActionFailure, assignStaffRoles, ownerAction, resourceIdOf } from './owner-actions.ts';
import type { OwnerActionCall, OwnerActionStaff } from './owner-actions.ts';

/*
 * The owners' own Actions that write the facts of the composed world (E29 #1906, lane B). Each function is one owner's
 * group of facts, called as the Tenant's staff through the Shell (see `owner-actions.ts`); none writes SQL.
 */

const REASON = 'E29 composed world seed';
const uuid = () => globalThis.crypto.randomUUID();
const legalEntityRefOf = (tenantId: string, legalEntityId: string) => ({
  moduleId: 'core.identity',
  resourceId: legalEntityId,
  resourceType: 'core.identity.legal-entity',
  tenantId,
});

/** A past instant, so that no owner's clock sees a fact that is not yet effective. */
export const daysAgo = Effect.fn('OwnerSeeds.daysAgo')(function* daysAgo(days: number) {
  return DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days }));
});

/**
 * Storefront Registry: one ACTIVE application for the Channel, and the binding of its client Principal. Registry's own
 * `register-storefront-application` and `register-storefront-client-binding` Actions. Returns the Registry id of the application.
 */
const registerStorefront = Effect.fn('OwnerSeeds.registerStorefront')(function* registerStorefront(
  staff: OwnerActionStaff,
  input: {
    readonly allowedChannels: readonly ('B2B' | 'B2C')[];
    readonly appId: string;
    readonly clientPrincipalId: string;
    readonly effectiveFrom?: string;
    readonly sellingLegalEntityIds: readonly string[];
  },
) {
  const module = 'storefront-registry';
  const registered = yield* ownerAction(staff, {
    action: 'register-storefront-application',
    body: {
      allowedChannels: input.allowedChannels,
      allowedOrigins: STOREFRONT_ORIGINS,
      // Older than the Market's association, which asks Registry whether the application was Current at its start.
      effectiveInterval: { effectiveFrom: input.effectiveFrom ?? (yield* daysAgo(3)) },
      lifecycle: 'ACTIVE',
      reason: REASON,
      storefrontAppId: input.appId,
    },
    module,
  });
  yield* ownerAction(staff, {
    action: 'register-storefront-client-binding',
    body: {
      clientPrincipalId: input.clientPrincipalId,
      reason: REASON,
      sellingLegalEntityIds: input.sellingLegalEntityIds,
      storefrontAppId: input.appId,
    },
    module,
  });
  return yield* resourceIdOf(registered['storefrontApplicationRef'], 'the registered Storefront application');
});

/**
 * Market Catalog: one ACTIVE Market of the seller, associated with one Storefront for one Channel. Market Catalog's own
 * `create-market` (created ACTIVE) and `associate-storefront` Actions. Returns the Market id.
 */
export const createMarket = Effect.fn('OwnerSeeds.createMarket')(function* createMarket(
  staff: OwnerActionStaff,
  input: {
    readonly appId: string;
    readonly businessCode?: string;
    readonly channel?: 'B2B' | 'B2C';
    readonly sellingLegalEntityId: string;
    readonly tenantId: string;
  },
) {
  const module = 'commerce-market-catalog';
  const { appId, businessCode = 'D24_CZ', channel = 'B2C', sellingLegalEntityId, tenantId } = input;
  const startsAt = yield* daysAgo(2);
  const marketId = uuid();
  const sellingLegalEntityRef = legalEntityRefOf(tenantId, sellingLegalEntityId);
  const created = yield* ownerAction(staff, {
    action: 'create-market',
    body: {
      channels: [channel],
      effectivePeriod: { startsAt },
      jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
      lifecycle: 'ACTIVE',
      marketCode: businessCode,
      marketId,
      purpose: 'E29 composed world',
      reason: REASON,
      sellingLegalEntityRef,
      supportedLocales: ['cs-CZ'],
    },
    legalEntityId: sellingLegalEntityId,
    module,
  });
  yield* ownerAction(staff, {
    action: 'associate-storefront',
    body: {
      associationId: uuid(),
      channel,
      effectivePeriod: { startsAt },
      expectedMarketDefinitionRevisionRef: created['definitionRevisionRef'],
      marketRef: created['marketRef'],
      provenance: { kind: 'CONFIGURATION_ACTION', reference: 'e29-world' },
      reason: REASON,
      sellingLegalEntityRef,
      storefrontRef: { appId, tenantId },
    },
    legalEntityId: sellingLegalEntityId,
    module,
  });
  return yield* resourceIdOf(created['marketRef'], 'the created Market');
});

const catalogRef = (tenantId: string, resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const productRefOf = (tenantId: string, productId: string) =>
  catalogRef(tenantId, 'commerce.catalog.product', productId);
const unitRefOf = (tenantId: string, unitId: string) => catalogRef(tenantId, 'commerce.catalog.product-unit', unitId);
const variantRefOf = (tenantId: string, variantId: string) =>
  catalogRef(tenantId, 'commerce.catalog.variant', variantId);

/** The Tenant's Cart population authority: Commerce Cart's own `initialize-population-authority` Action. */
export const initializeCartPopulationAuthority = (staff: OwnerActionStaff) =>
  ownerAction(staff, { action: 'initialize-population-authority', body: {}, module: 'commerce-cart' }).pipe(
    Effect.flatMap((result) => Schema.decodeUnknownEffect(Schema.Struct({ generation: Schema.String }))(result)),
    Effect.mapError(() => new OwnerActionFailure({ reason: 'The Cart population authority states no generation' })),
  );

const effectiveFrom = '2026-01-01T00:00:00.000Z';

/**
 * TAX: a VAT payer seller and a NON_PAYER seller (each by TAX's own `declare-seller-vat-regime`, backdated with a reason as
 * a merchant's declaration is), and the Czech standard and reduced Tax Rules of the payer (`create-tax-rule`).
 */
export const seedTaxStateByActions = Effect.fn('OwnerSeeds.taxState')(function* seedTaxStateByActions(
  staff: OwnerActionStaff,
  input: { readonly nonPayerCompanyId: string; readonly payerCompanyId: string },
) {
  const module = 'tax';
  const declare = (legalEntityId: string, regime: 'NON_PAYER' | 'VAT_PAYER') =>
    ownerAction(staff, {
      action: 'declare-seller-vat-regime',
      body: {
        effectiveFrom,
        expectedCurrentRevision: 0,
        reason: 'Merchant-declared backdated effect for the Cart acceptance world',
        regime,
      },
      legalEntityId,
      module,
    });
  const createRule = (stableCode: string, taxClassificationCode: string, ratePercent: string) =>
    ownerAction(staff, {
      action: 'create-tax-rule',
      body: {
        initialRevision: {
          compositionKind: 'EXCLUSIVE',
          effectiveFrom,
          jurisdiction: 'CZ_DOMESTIC',
          ratePercent,
          taxClassificationCode,
          treatmentCategory: 'TAXABLE',
        },
        meaningKind: 'VAT_RATE',
        provenanceRef: `cart-acceptance:${stableCode}`,
        reason: 'Czech VAT rate',
        stableCode,
      },
      legalEntityId: input.payerCompanyId,
      module,
    });
  yield* declare(input.payerCompanyId, 'VAT_PAYER');
  yield* declare(input.nonPayerCompanyId, 'NON_PAYER');
  yield* createRule('cz.standard', 'cz-standard-goods', '21');
  yield* createRule('cz.reduced', 'cz-reduced-food', '12');
});

const PRICING = 'commerce.pricing';
const PRICE_SOURCE = 'E29:world-price';

const minutesAgo = Effect.fn('OwnerSeeds.minutesAgo')(function* minutesAgo(minutes: number) {
  return DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes }));
});

/** Pricing: the Tenant's one Current Currency Support (`set-supported-currencies`, effective in the past). */
export const seedSupportedCurrency = Effect.fn('OwnerSeeds.currencySupport')(function* seedSupportedCurrency(
  staff: OwnerActionStaff,
  input: { readonly currencyCode: string },
) {
  return yield* ownerAction(staff, {
    action: 'set-supported-currencies',
    body: {
      expectedState: { state: 'ABSENT' },
      intendedEffectivePeriod: { effectiveFrom: yield* minutesAgo(5), effectiveTo: null },
      intent: 'ESTABLISH_CURRENT',
      reason: REASON,
      schemaVersion: '2',
      supportedCurrencies: [input.currencyCode],
    },
    module: 'pricing',
  });
});

export interface PricedVariantInput {
  readonly amount: string;
  readonly channelId?: 'B2B' | 'B2C';
  readonly productId: string;
  readonly unitId: string;
  readonly variantId: string;
}

/**
 * Pricing: one Current price of one unit of each Variant for the company's Market and Channel, with no Price Group, by
 * Pricing's own `define-price` Action. Returns the price ids by Variant.
 */
export const definePrices = Effect.fn('OwnerSeeds.definePrices')(function* definePrices(
  staff: OwnerActionStaff,
  input: {
    readonly currencyCode: string;
    readonly legalEntityId: string;
    readonly marketId: string;
    readonly tenantId: string;
    readonly variants: readonly PricedVariantInput[];
  },
) {
  const { currencyCode, legalEntityId, marketId, tenantId } = input;
  const effectiveAt = yield* minutesAgo(5);
  const prices = new Map<string, string>();
  for (const variant of input.variants) {
    const priceId = uuid();
    const monetaryAmount = { amount: variant.amount, currencyCode };
    const unitBasis = { quantity: '1', unitRef: unitRefOf(tenantId, variant.unitId) };
    // The price's source authority must be a standing policy of the seller (Pricing holds an unresolved one).
    yield* ownerAction(staff, {
      action: 'manage-external-price-source-policy',
      body: {
        intent: 'ESTABLISH',
        policy: {
          authority: { sourceAuthorityRef: PRICE_SOURCE, sourceAuthorityVersion: '1' },
          commercialScope: { channelId: variant.channelId ?? 'B2C', marketId, sellingLegalEntityId: legalEntityId },
          currencyCode,
          effectivePeriod: { effectiveFrom: yield* daysAgo(3) },
          mapping: { mappingContractRef: PRICE_SOURCE, mappingContractVersion: '1' },
          priceGroupCoverage: { kind: 'NO_GROUP' },
          unitBasis,
        },
        reason: REASON,
        verificationRef: `${PRICE_SOURCE}:policy`,
      },
      legalEntityId,
      module: 'pricing',
    });
    const defined = yield* ownerAction(staff, {
      action: 'define-price',
      body: {
        effectiveFrom: effectiveAt,
        identityKey: {
          catalogSelection: {
            productRef: productRefOf(tenantId, variant.productId),
            variantRef: variantRefOf(tenantId, variant.variantId),
          },
          commercialScope: { channelId: variant.channelId ?? 'B2C', marketId, sellingLegalEntityId: legalEntityId },
          currencyCode,
          priceGroupSelector: { kind: 'NO_GROUP' },
          unitBasis,
        },
        monetaryAmount,
        priceRef: { moduleId: PRICING, resourceId: priceId, resourceType: 'commerce.pricing.price', tenantId },
        reason: REASON,
        sourceAssertion: {
          lineage: { kind: 'INITIAL' },
          mapping: { mappingContractRef: PRICE_SOURCE, mappingContractVersion: '1' },
          originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis },
          sourceAssertionId: uuid(),
          sourceAuthority: { sourceAuthorityRef: PRICE_SOURCE, sourceAuthorityVersion: '1' },
          sourceRecord: {
            sourceChangeCorrelation: uuid(),
            sourceRecordRef: priceId,
            sourceRecordVersion: '1',
            sourceSystem: { ownerModuleId: PRICING, sourceSystemRef: PRICE_SOURCE },
          },
          timing: { importedAt: effectiveAt, ownerBusinessEffectiveAt: effectiveAt, sourceEffectiveAt: effectiveAt },
        },
      },
      legalEntityId,
      module: 'pricing',
    });
    const { outcome } = yield* Schema.decodeUnknownEffect(Schema.Struct({ outcome: Schema.String }))(defined).pipe(
      Effect.mapError(() => new OwnerActionFailure({ reason: 'Pricing answered a price without an outcome' })),
    );
    if (outcome.includes('HELD')) {
      return yield* new OwnerActionFailure({ reason: `Pricing held the price: ${JSON.stringify(defined)}` });
    }
    prices.set(variant.variantId, priceId);
  }
  return prices;
});

const EVIDENCE = ['e29-world:catalog-seed'] as const;
const EFFECTIVE_FROM = '2026-01-01T00:00:00.000Z';

/** Catalog: the tax category the source states for a Product (`set-product-supplementary-facts`), before any attribute. */
export const stateProductTaxCategory = Effect.fn('OwnerSeeds.productTaxCategory')(function* stateProductTaxCategory(
  staff: OwnerActionStaff,
  input: { readonly productId: string; readonly taxCategory: string; readonly tenantId: string },
) {
  return yield* ownerAction(staff, {
    action: 'set-product-supplementary-facts',
    body: {
      evidenceRefs: EVIDENCE,
      expectedRevision: 0,
      productRef: productRefOf(input.tenantId, input.productId),
      reason: REASON,
      taxCategory: input.taxCategory,
    },
    module: 'catalog',
  });
});

const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex');

/** The population token Catalog's own read of an empty Cart population derives, which `set-product-type` must be given. */
const emptyPopulationBasis = (tenantId: string, generation: string) =>
  `cart:v2:${tenantId}:${generation}:${sha256Hex(sha256Hex('[]'))}`;

const ProductResultSchema = Schema.Struct({
  product: Schema.Struct({
    productRef: Schema.Json,
    revision: Schema.Number,
    variants: Schema.Array(Schema.Struct({ variantRef: Schema.Json })),
  }),
});
const ActivatedProductSchema = Schema.Struct({ product: Schema.Struct({ revision: Schema.Number }) });
const AttributeDefinitionResultSchema = Schema.Struct({ attributeDefinitionRef: Schema.Json, revision: Schema.Number });
const ProductTypeResultSchema = Schema.Struct({ productTypeRef: Schema.Json });
const RevisionResultSchema = Schema.Struct({ revision: Schema.Number });
const ConfirmedVariantSchema = Schema.Struct({ variantRevision: Schema.Number });
const UnitResultSchema = Schema.Struct({ unit: Schema.Json });
const CategoryResultSchema = Schema.Struct({ category: Schema.Struct({ categoryRef: Schema.Json }) });

/** One of Catalog's Actions as the Tenant's staff, its result read through the schema of what the seed needs of it. */
const catalogActionAs = <Fields extends Schema.Struct.Fields>(
  staff: OwnerActionStaff,
  action: string,
  body: OwnerActionCall['body'],
  schema: Schema.Struct<Fields>,
) =>
  ownerAction(staff, { action, body, module: 'catalog' }).pipe(
    Effect.flatMap((result) =>
      Schema.decodeUnknownEffect(schema)(result).pipe(
        Effect.mapError(
          (failure) =>
            new OwnerActionFailure({
              reason: `catalog/${action} answered what the seed cannot read: ${String(failure)}`,
            }),
        ),
      ),
    ),
  );

/**
 * One Catalog-ready, ACTIVE Product with a single confirmed Variant, its Unit and its Category, every fact written by
 * Catalog's own Actions as the Tenant's staff: an attribute definition and a Product Type that requires it of a Variant,
 * the Product (born with one Variant), the Type assigned against the Cart's empty open-selection population (Catalog reads
 * it from Cart as its own module), the Variant's one axis with its one allowed value, the confirmed combination, the
 * Product's English name, the tax category, the Product Unit with the Variant's divisibility, the Category with the
 * Product's assignment, then the activation.
 */
export const seedCatalogProductByActions = Effect.fn('OwnerSeeds.catalogProduct')(function* seedCatalogProductByActions(
  staff: OwnerActionStaff,
  input: { readonly cartPopulationGeneration: string; readonly taxCategory: string; readonly tenantId: string },
) {
  const { tenantId } = input;
  const evidenceRefs = EVIDENCE;
  const reason = REASON;
  const definition = yield* catalogActionAs(
    staff,
    'create-attribute-definition',
    {
      label: 'Finish',
      levels: ['PRODUCT', 'VARIANT'],
      meaning: 'The finish that tells the Variants of the Product apart',
      multiplicity: 'SINGLE',
      reason,
      specialStates: [],
      valueKind: 'TEXT',
    },
    AttributeDefinitionResultSchema,
  );
  const definitionRef = definition.attributeDefinitionRef;
  const type = yield* catalogActionAs(
    staff,
    'create-product-type',
    {
      name: 'E29 world product type',
      reason,
      rules: [{ attributeDefinitionRef: definitionRef, level: 'VARIANT', required: true }],
    },
    ProductTypeResultSchema,
  );
  const { product } = yield* catalogActionAs(
    staff,
    'create-product',
    { name: 'E29 world product', reason },
    ProductResultSchema,
  );
  const productId = yield* resourceIdOf(product.productRef, 'The created Product');
  const variantId = yield* resourceIdOf(product.variants[0]?.variantRef, 'The initial Variant');
  const productRef = productRefOf(tenantId, productId);
  const variantRef = variantRefOf(tenantId, variantId);
  const typed = yield* catalogActionAs(
    staff,
    'set-product-type',
    {
      expectedProductRevision: product.revision,
      impactBasis: emptyPopulationBasis(tenantId, input.cartPopulationGeneration),
      nextProductTypeRef: type.productTypeRef,
      productRef,
      reason,
    },
    RevisionResultSchema,
  );
  const catalogAction = (action: string, body: OwnerActionCall['body']) =>
    ownerAction(staff, { action, body, module: 'catalog' });
  yield* catalogAction('govern-product-attribute-applicability', {
    attributeDefinitionRef: definitionRef,
    expectedRevision: null,
    productLevel: false,
    productRef,
    reason,
    variantLevel: true,
  });
  yield* catalogAction('set-variant-attribute-override', {
    attributeDefinitionRef: definitionRef,
    classification: { evidenceRefs, kind: 'NON_MATERIAL', reason },
    expectedRevision: null,
    productRef,
    reason,
    values: [{ kind: 'TEXT', text: 'standard' }],
    variantRef,
  });
  yield* catalogAction('govern-variant-axes', {
    axes: [
      { attributeDefinitionRef: definitionRef, definitionRevision: definition.revision, expectedAllowanceRevision: 0 },
    ],
    classification: { evidenceRefs, kind: 'AXIS_ADDITION', reason },
    expectedAxisRevision: 0,
    productRef,
    reason,
  });
  yield* catalogAction('govern-variant-allowed-values', {
    attributeDefinitionRef: definitionRef,
    definitionRevision: definition.revision,
    evidenceRefs,
    expectedAllowanceRevision: 0,
    expectedAxisRevision: 1,
    productRef,
    reason,
    values: [{ kind: 'TEXT', text: 'standard' }],
  });
  const confirmed = yield* catalogActionAs(
    staff,
    'confirm-variant-combination',
    { evidenceRefs, expectedAxisRevision: 1, expectedVariantRevision: 1, productRef, reason, variantRef },
    ConfirmedVariantSchema,
  );
  yield* catalogAction('set-product-localized-facts', {
    evidenceRefs,
    expectedRevision: 0,
    facts: { name: 'E29 world product' },
    locale: 'en',
    productRef,
    reason,
  });
  yield* stateProductTaxCategory(staff, { productId, taxCategory: input.taxCategory, tenantId });
  const activated = yield* catalogActionAs(
    staff,
    'update-product',
    { expectedRevision: typed.revision, productRef, reason, targetLifecycle: 'ACTIVE' },
    ActivatedProductSchema,
  );
  const unit = yield* catalogActionAs(
    staff,
    'create-product-unit',
    {
      code: `world-${globalThis.crypto.randomUUID()}`,
      evidenceRefs,
      label: 'Piece',
      reason,
      rule: { rounding: 'UP', step: '1' },
      unitRef: unitRefOf(tenantId, globalThis.crypto.randomUUID()),
    },
    UnitResultSchema,
  );
  const unitId = yield* resourceIdOf(unit.unit, 'The created Unit');
  yield* catalogAction('set-product-unit-target-divisibility', {
    divisible: false,
    evidenceRefs,
    expectedSources: {
      product: { resourceRef: productRef, revision: activated.product.revision },
      variant: { resourceRef: variantRef, revision: confirmed.variantRevision },
    },
    reason,
    target: { targetId: variantId, targetType: 'commerce.catalog.variant', tenantId, unit: unit.unit },
  });
  const category = yield* catalogActionAs(
    staff,
    'create-product-category',
    { name: `E29 world category ${productId}`, reason },
    CategoryResultSchema,
  );
  yield* catalogAction('add-product-category-assignment', {
    categoryRef: category.category.categoryRef,
    productRef,
    reason,
  });
  return { productId, unitId, variantId };
});

const CUSTOMER_CONTEXT = 'commerce-customer-context';

/** One Customer Context policy revision, ACTIVE from a past instant and open-ended, with the generation it expects. */
const policyRevision = (input: {
  readonly field: 'COMMERCE_QUANTITY_RULE' | 'PURCHASE_CURRENCY';
  readonly key: string;
  readonly scope: Readonly<Record<string, string>>;
  readonly value: object;
}) => ({
  effectiveFrom: EFFECTIVE_FROM,
  effectiveTo: null,
  field: input.field,
  idempotencyKey: input.key,
  lifecycle: 'ACTIVE',
  reason: REASON,
  revisionId: globalThis.crypto.randomUUID(),
  scope: input.scope,
  value: input.value,
});

/**
 * The company's Purchase Currency policy by Customer Context's own `administer-purchase-currency-policy` Action: the default
 * currency, then the allowed-currency constraint, each one new revision at the generation the owner reports.
 */
export const seedPurchaseCurrencyByActions = Effect.fn('OwnerSeeds.purchaseCurrency')(
  function* seedPurchaseCurrencyByActions(
    staff: OwnerActionStaff,
    input: { readonly currencyCode: string; readonly legalEntityId: string },
  ) {
    const scope = { kind: 'SELLER', sellingLegalEntityId: input.legalEntityId };
    for (const [generation, kind] of ['DEFAULT_CURRENCY', 'ALLOWED_CURRENCY_CONSTRAINT'].entries()) {
      yield* ownerAction(staff, {
        action: 'administer-purchase-currency-policy',
        body: {
          _tag: 'CREATE_REVISION',
          expectedGeneration: generation,
          revision: policyRevision({
            field: 'PURCHASE_CURRENCY',
            key: `e29-world-${kind}`,
            scope,
            value: { currencyCode: input.currencyCode, kind },
          }),
        },
        legalEntityId: input.legalEntityId,
        module: CUSTOMER_CONTEXT,
      });
    }
  },
);

/**
 * The open Commerce Quantity rule of the Markets' B2C and B2B Channels, by `administer-commerce-quantity-rule`: one revision
 * per Market and Channel for the purchase Unit, with no commercial quantity restriction.
 */
export const seedCommerceQuantityRuleByActions = Effect.fn('OwnerSeeds.quantityRule')(
  function* seedCommerceQuantityRuleByActions(
    staff: OwnerActionStaff,
    input: {
      readonly legalEntityId: string;
      readonly marketIds: readonly string[];
      readonly tenantId: string;
      readonly unitId: string;
    },
  ) {
    const revisions = input.marketIds.flatMap((commerceMarketId) =>
      (['B2C', 'B2B'] as const).map((channelId) => ({ channelId, commerceMarketId })),
    );
    for (const [generation, { channelId, commerceMarketId }] of revisions.entries()) {
      yield* ownerAction(staff, {
        action: 'administer-commerce-quantity-rule',
        body: {
          _tag: 'CREATE_REVISION',
          expectedGeneration: generation,
          revision: policyRevision({
            field: 'COMMERCE_QUANTITY_RULE',
            key: `e29-world-quantity-${channelId}-${commerceMarketId}`,
            scope: {
              channelId,
              commerceMarketId,
              kind: 'MARKET_CHANNEL_SELLER',
              sellingLegalEntityId: input.legalEntityId,
            },
            value: {
              audience: 'SHARED',
              basis: {
                kind: 'PURCHASE_UNIT',
                unitRef: unitRefOf(input.tenantId, input.unitId),
              },
              constraintMode: 'REPLACEABLE_ENVELOPE',
              envelope: { kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' },
              kind: 'COMMERCE_QUANTITY_RULE',
              selector: { kind: 'ALL' },
            },
          }),
        },
        legalEntityId: input.legalEntityId,
        module: CUSTOMER_CONTEXT,
      });
    }
  },
);

const PromotionRefResultSchema = Schema.Struct({ technicalVersion: Schema.Number });

/**
 * One published Cart Voucher (10 percent) of the Seller for the Market and its typed code, by Promotion's own Actions:
 * the draft, the Cart ranking that names it, its publication and the provision of the code. No discount basis is stated: none is published in production
 * wiring (#1957, #1808).
 */
export const seedCartVoucherByActions = Effect.fn('OwnerSeeds.cartVoucher')(function* seedCartVoucherByActions(
  staff: OwnerActionStaff,
  input: { readonly code: string; readonly legalEntityId: string; readonly marketId: string },
) {
  const promotionId = globalThis.crypto.randomUUID();
  const voucherId = globalThis.crypto.randomUUID();
  const promotion = (action: string, body: OwnerActionCall['body']) =>
    ownerAction(staff, { action, body, legalEntityId: input.legalEntityId, module: 'promotion' });
  const drafted = yield* promotion('create-promotion-draft', {
    meaning: {
      activation: 'VOUCHER',
      benefit: { kind: 'PERCENTAGE', percentage: '10' },
      displayName: 'E29 world voucher',
      effectivePeriod: { from: EFFECTIVE_FROM },
      eligibility: {
        commercialScopes: [{ channelId: 'B2C', marketId: input.marketId, sellingLegalEntityId: input.legalEntityId }],
      },
      family: 'CART_VOUCHER',
      target: 'MERCHANDISE_CART',
    },
    promotionId,
    reason: REASON,
  }).pipe(
    Effect.flatMap((result) =>
      Schema.decodeUnknownEffect(PromotionRefResultSchema)(result).pipe(
        Effect.mapError(() => new OwnerActionFailure({ reason: 'Promotion drafted without stating its version' })),
      ),
    ),
  );
  yield* promotion('set-cart-ranking', { expectedVersion: 0, orderedPromotionIds: [promotionId], reason: REASON });
  yield* promotion('publish-promotion', { expectedVersion: drafted.technicalVersion, promotionId, reason: REASON });
  yield* promotion('provision-voucher', { code: input.code, promotionId, reason: REASON, voucherId });
  return { promotionId, voucherId };
});

/** The staff the world holds when it seeds by Actions; a world without them is a fixture failure. */
export const staffOf = (world: Pick<World, 'staff'>) =>
  world.staff === null
    ? Effect.fail(new OwnerActionFailure({ reason: 'The world seeds by SQL: start it with `seedByActions`' }))
    : Effect.succeed(world.staff);

/**
 * Assortment: one VISIBILITY Rule that allows one Catalog Product, and its Binding to the world's Market and Storefront
 * application, by Assortment's own `create-rule` (in the Tenant context, as the API key) and `create-applicability-binding` (in the
 * seller company, as the signed-in session) Actions. The Binding is proven by Storefront Registry's
 * `current-storefront-application` read, which accepts only the staff member's SESSION for a staff member's proposed Binding.
 */
const seedProductVisibilityByActions = Effect.fn('OwnerSeeds.productVisibility')(
  function* seedProductVisibilityByActions(
    staff: OwnerActionStaff,
    input: {
      readonly applicationId: string;
      readonly legalEntityId: string;
      readonly marketId: string;
      readonly productId: string;
      readonly tenantId: string;
    },
  ) {
    const { applicationId, legalEntityId, marketId, productId, tenantId } = input;
    const module = 'assortment';
    const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
      moduleId,
      resourceId,
      resourceType,
      tenantId,
    });
    const rule = yield* ownerAction(staff, {
      action: 'create-rule',
      body: {
        effect: 'ALLOW',
        provenanceRef: 'e29-world:visibility-rule',
        purpose: 'VISIBILITY',
        reason: REASON,
        selector: { kind: 'PRODUCT', productRef: ref('commerce.catalog', 'commerce.catalog.product', productId) },
        stableCode: `world.${uuid()}`,
      },
      module,
    });
    yield* ownerAction(staff, {
      action: 'create-applicability-binding',
      body: {
        audience: { kind: 'SHARED' },
        commercialScope: {
          channelRef: ref('commerce.channel', 'commerce.channel.channel', 'B2C'),
          commerceMarketRef: ref('commerce.market-catalog', 'commerce.market-catalog.market', marketId),
          sellingLegalEntityRef: legalEntityRefOf(tenantId, legalEntityId),
          storefrontRef: ref(
            'commerce.storefront-registry',
            'commerce.storefront-registry.storefront-application',
            applicationId,
          ),
        },
        effectiveFrom: yield* daysAgo(1),
        provenanceRef: 'e29-world:visibility-binding',
        reason: REASON,
        ruleRevisionRef: rule['initialRuleRevisionRef'] ?? null,
      },
      legalEntityId,
      module,
      via: 'session',
    });
  },
);

/**
 * One purchasable Variant of the Cart acceptance world, every fact written by its owner's own Action as the Tenant's staff:
 * the Cart's population authority, the TAX state, the Catalog Product (with its tax category and Unit), the company's
 * currency, the Assortment VISIBILITY and PURCHASE rules, the Current price, the stock and the Commerce Quantity rule.
 */
export const seedPurchasableByActions = Effect.fn('OwnerSeeds.purchasable')(function* seedPurchasableByActions(
  world: Pick<
    World,
    | 'accessCase'
    | 'applicationId'
    | 'companyA'
    | 'customer'
    | 'marketId'
    | 'siblingCompany'
    | 'staff'
    | 'storefrontAppId'
    | 'tenantA'
  >,
  options: {
    readonly additionalMarketIds?: readonly string[];
    readonly amount?: string;
    readonly onHand?: string;
  } = {},
) {
  const staff = yield* staffOf(world);
  const { companyA: legalEntityId, marketId, tenantA: tenantId } = world;
  const authority = yield* initializeCartPopulationAuthority(staff);
  yield* seedTaxStateByActions(staff, { nonPayerCompanyId: world.siblingCompany, payerCompanyId: legalEntityId });
  const { productId, unitId, variantId } = yield* seedCatalogProductByActions(staff, {
    cartPopulationGeneration: authority.generation,
    taxCategory: 'cz-standard-goods',
    tenantId,
  });
  yield* seedSupportedCurrency(staff, { currencyCode: 'CZK' });
  yield* seedPurchaseCurrencyByActions(staff, { currencyCode: 'CZK', legalEntityId });
  yield* seedProductVisibilityByActions(staff, {
    applicationId: world.applicationId,
    legalEntityId,
    marketId,
    productId,
    tenantId,
  });
  // SUBSTITUTED (Assortment PURCHASE Rule). Assortment's `create-rule` answers 503 `action_permission_check_failed` for
  // a PURCHASE Rule: Assortment's own fail-closed owner authorization (`assortment-currentness.ts`) knows a Rule as Current
  // only as a VISIBILITY Rule on a Catalog PRODUCT, and every other Rule (a PURCHASE Rule, an ALL or Category selector) has
  // no Current contract, so it answers `local_currentness_unavailable`. The Cart's purchase admission needs that PURCHASE
  // Rule (docs/evidence/1906/w94-assortment.md), so it stays Assortment's own fixture until the owner specifies it.
  const bind = yield* assortmentPolicyOf(world.accessCase, {
    legalEntityId,
    marketId,
    storefrontApplicationId: world.applicationId,
    tenantId,
  });
  yield* bind({ effect: 'ALLOW', purpose: 'PURCHASE' }).pipe(Effect.orDie);
  yield* definePrices(staff, {
    currencyCode: 'CZK',
    legalEntityId,
    marketId,
    tenantId,
    variants: [{ amount: options.amount ?? '100', productId, unitId, variantId }],
  });
  // SUBSTITUTED (inventory stock): Inventory's Actions can set a Position up (`select-inventory-backend`,
  // `register-stock-item`, `establish-catalog-to-stock-binding`, `create-stock-location`, `establish-stock-position`,
  // `establish-external-stock-correlation`, `import-source-assertion` all answered 200 for an external backend), but no
  // public operation yields a quantity Availability can buy against: the OntOS WMS owner evidence of
  // `correct-stock-position` has no Action, `establish-stock-sharing-eligibility` answers 503 (no Commerce scope validator
  // provider in a deployed Inventory), and the external-backend Position read back INDETERMINATE (CONFLICT, UNKNOWN,
  // REUSABLE_QUANTITY_UNPROVEN). The stock stays Inventory's own fixture.
  yield* seedStock(world.accessCase, {
    legalEntityId,
    marketId,
    storefrontAppId: world.storefrontAppId,
    tenantId,
    unitId,
    variants: [{ positions: [{ onHand: options.onHand ?? '25', shared: true }], productId, variantId }],
  });
  yield* seedCommerceQuantityRuleByActions(staff, {
    legalEntityId,
    marketIds: [marketId, ...(options.additionalMarketIds ?? [])],
    tenantId,
    unitId,
  });
  return { productId, unitId, variantId };
});

/**
 * The Tenant's staff of a world that seeds by Actions: the staff Principal's credential and its roles (`assignStaffRoles`), with
 * the Shell it calls and the composition it serves.
 */
export const enrollWorldStaff = Effect.fn('OwnerSeeds.enrollWorldStaff')(function* enrollWorldStaff(
  accessCase: AccessAdminCase,
  bindKey: (principalId: string, tenantId: string) => Effect.Effect<{ readonly secret: string }>,
  input: {
    readonly companies: readonly [string, ...string[]];
    readonly compositionRevision: string;
    /** The Shell's own authentication, when the staff also signs in (a few owners accept only a session). */
    readonly session?: WorldStaffAuthentication | null | undefined;
    readonly shellOrigin: string;
    readonly tenantId: string;
  },
) {
  const staffPrincipalId = (yield* accessCase.scopeFor('member')).principalId;
  const staffKey = yield* bindKey(staffPrincipalId, input.tenantId);
  yield* assignStaffRoles(accessCase, input.companies);
  const staff = {
    compositionRevision: input.compositionRevision,
    secret: staffKey.secret,
    shellOrigin: input.shellOrigin,
  } satisfies OwnerActionStaff;
  const session = input.session ?? null;
  if (session === null) {
    return staff;
  }
  return {
    ...staff,
    session: yield* signInWorldStaff(accessCase, session.authentication, {
      baseUrl: session.baseUrl,
      principalId: staffPrincipalId,
      sellerCompanyId: input.companies[0],
      shellOrigin: input.shellOrigin,
      tenantId: input.tenantId,
    }),
  } satisfies OwnerActionStaff;
});

/** The world's own Storefront application with its client binding, and its Market, by the owners' Actions. */
export const registerWorldFactsByActions = Effect.fn('OwnerSeeds.registerWorldFactsByActions')(
  function* registerWorldFactsByActions(
    staff: OwnerActionStaff,
    input: {
      readonly appId: string;
      readonly clientPrincipalId: string;
      readonly sellingLegalEntityId: string;
      readonly tenantId: string;
    },
  ) {
    const applicationId = yield* registerStorefront(staff, {
      allowedChannels: ['B2C'],
      appId: input.appId,
      clientPrincipalId: input.clientPrincipalId,
      sellingLegalEntityIds: [input.sellingLegalEntityId],
    });
    const marketId = yield* createMarket(staff, {
      appId: input.appId,
      sellingLegalEntityId: input.sellingLegalEntityId,
      tenantId: input.tenantId,
    });
    return { applicationId, marketId };
  },
);

/**
 * The world's staff, application and Market: by the owners' Actions when the world seeds by them, otherwise the ids the
 * world's SQL seeds returned and no staff.
 */
export const worldFactsOf = Effect.fn('OwnerSeeds.worldFacts')(function* worldFactsOf(
  accessCase: AccessAdminCase,
  bindKey: (principalId: string, tenantId: string) => Effect.Effect<{ readonly secret: string }>,
  input: {
    readonly appId: string;
    readonly clientPrincipalId: string;
    readonly companies: readonly [string, ...string[]];
    readonly compositionRevision: string;
    readonly seedByActions: boolean;
    readonly session?: WorldStaffAuthentication | null | undefined;
    readonly shellOrigin: string;
    readonly sql: { readonly applicationId: string; readonly marketId: string };
    readonly tenantId: string;
  },
) {
  if (!input.seedByActions) {
    return { ...input.sql, staff: null };
  }
  const staff = yield* enrollWorldStaff(accessCase, bindKey, input);
  const ids = yield* registerWorldFactsByActions(staff, {
    appId: input.appId,
    clientPrincipalId: input.clientPrincipalId,
    sellingLegalEntityId: input.companies[0],
    tenantId: input.tenantId,
  });
  return { ...ids, staff };
});
