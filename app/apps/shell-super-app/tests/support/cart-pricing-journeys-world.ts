import { randomUUID } from 'node:crypto';

import { DateTime, Effect, Schema } from 'effect';

import { assortmentPolicyOf } from './commerce-storefront-products.ts';
import { customerConfigurationId } from './commerce-storefront-availability.ts';
import { seedStorefrontStock } from '../../../../verticals/inventory/tests/support/storefront-stock.fixture.ts';
import { OwnerActionFailure, capabilitiesOf, ownerAction, ownerActionRaw } from './owner-actions.ts';
import {
  definePrices,
  initializeCartPopulationAuthority,
  seedCatalogProductByActions,
  staffOf,
} from './owner-seeds.ts';
import type { World } from './commerce-storefront-world.ts';

/*
 * Seeds of the pricing journeys of E29 (#2000, #1906): a second Product, its Commerce Quantity rule and a Quantity Tier,
 * all written by the owners' own Actions as the Tenant's staff. Nothing here decides an outcome. SUBSTITUTED as in the
 * rest of the world: the stock (Inventory's own fixture) and the Assortment rule (Assortment's own fixture).
 */

const REASON = 'E29 w88 pricing journeys';
const CATALOG = 'commerce.catalog';
const PRICING = 'commerce.pricing';
const UNIT = 'commerce.catalog.product-unit';
const VARIANT = 'commerce.catalog.variant';

type StaffWorld = Pick<
  World,
  'accessCase' | 'applicationId' | 'companyA' | 'marketId' | 'staff' | 'storefrontAppId' | 'tenantA'
>;

const ref = (tenantId: string, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});

const RowSchema = Schema.Struct({ value: Schema.String });

const sqlOne = (world: StaffWorld, statement: string) =>
  world.accessCase.admin.unsafe(statement).pipe(
    Effect.orDie,
    Effect.flatMap((rows) => Schema.decodeUnknownEffect(Schema.Array(RowSchema))(rows)),
    Effect.map((rows) => rows[0]?.value ?? ''),
    Effect.orDie,
  );

/**
 * A second Product for the Market, with its own Unit, price and stock. Seeded before any Cart exists: Catalog states a
 * Product Type on an empty Cart population.
 */
export const seedSecondProduct = Effect.fn('PricingJourneys.secondProduct')(function* seedSecondProduct(
  world: StaffWorld,
  input: { readonly amount: string; readonly onHand: string; readonly taxCategory?: string },
) {
  const staff = yield* staffOf(world);
  const { companyA: legalEntityId, marketId, tenantA: tenantId } = world;
  const authority = yield* initializeCartPopulationAuthority(staff);
  const { productId, unitId, variantId } = yield* seedCatalogProductByActions(staff, {
    cartPopulationGeneration: authority.generation,
    taxCategory: input.taxCategory ?? 'cz-standard-goods',
    tenantId,
  });
  yield* definePrices(staff, {
    currencyCode: 'CZK',
    legalEntityId,
    marketId,
    tenantId,
    variants: [{ amount: input.amount, productId, unitId, variantId }],
  });
  // Inventory's own fixture again, onto the Backend the world's first Product selected.
  const backend = yield* sqlOne(
    world,
    `select configuration_id::text as value from inventory.backend_configurations where tenant_id = '${tenantId}' limit 1`,
  );
  yield* seedStorefrontStock(world.accessCase.databases.admin.connectionString, {
    backendConfigurationId: backend,
    customerConfigurationId,
    legalEntityId,
    marketId,
    storefrontAppId: world.storefrontAppId,
    tenantId,
    unitId,
    variants: [
      {
        exactSelectionMeaningId: `catalog-variant:${variantId}`,
        positions: [{ onHand: input.onHand, shared: true }],
        productId,
        variantId,
      },
    ],
  });
  const bind = yield* assortmentPolicyOf(world.accessCase, {
    legalEntityId,
    marketId,
    storefrontApplicationId: world.applicationId,
    tenantId,
  });
  yield* bind({ effect: 'ALLOW', purpose: 'PURCHASE' }).pipe(Effect.orDie);
  return { productId, unitId, variantId };
});

/**
 * The Commerce Quantity rule of the second Variant for the Market in both Channels. The world's own rule covers every
 * selection of its Unit and overlaps another `ALL` rule, so this one is for its Variant; the generation is the one the
 * owner reports (it moves with every earlier policy revision).
 */
export const seedVariantQuantityRule = Effect.fn('PricingJourneys.variantRule')(function* seedVariantQuantityRule(
  world: StaffWorld,
  input: { readonly after: number; readonly unitId: string; readonly variantId: string },
) {
  const staff = yield* staffOf(world);
  const { companyA: legalEntityId, marketId, tenantA: tenantId } = world;
  let generation = input.after;
  for (const channelId of ['B2C', 'B2B'] as const) {
    const call = (expectedGeneration: number) => ({
      action: 'administer-commerce-quantity-rule',
      body: {
        _tag: 'CREATE_REVISION',
        expectedGeneration,
        revision: {
          effectiveFrom: '2026-01-01T00:00:00.000Z',
          effectiveTo: null,
          field: 'COMMERCE_QUANTITY_RULE',
          idempotencyKey: `e29-w88-quantity-${channelId}-${input.variantId}`,
          lifecycle: 'ACTIVE',
          reason: REASON,
          revisionId: randomUUID(),
          scope: {
            channelId,
            commerceMarketId: marketId,
            kind: 'MARKET_CHANNEL_SELLER',
            sellingLegalEntityId: legalEntityId,
          },
          value: {
            audience: 'SHARED',
            basis: { kind: 'PURCHASE_UNIT', unitRef: ref(tenantId, CATALOG, UNIT, input.unitId) },
            constraintMode: 'REPLACEABLE_ENVELOPE',
            envelope: { kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' },
            kind: 'COMMERCE_QUANTITY_RULE',
            selector: { kind: 'VARIANT', variantRef: ref(tenantId, CATALOG, VARIANT, input.variantId) },
          },
        },
      },
      legalEntityId,
      module: 'commerce-customer-context',
    });
    let written = false;
    for (let attempt = 0; attempt < 8 && !written; attempt += 1) {
      const answer = yield* ownerActionRaw(staff, call(generation));
      if (answer.status === 200) {
        written = true;
      } else if (answer.status === 409) {
        // The policy has moved on since the generation named: ask again one revision later.
        generation += 1;
      } else {
        return yield* new OwnerActionFailure({ reason: `quantity rule answered ${answer.status}` });
      }
    }
    if (!written) {
      return yield* new OwnerActionFailure({ reason: 'quantity rule: no generation was accepted' });
    }
    generation += 1;
  }
  return generation;
});

/** Lets the staff define Quantity Tiers: the Action's capability, as a second role of the seller company. */
export const grantTierActions = Effect.fn('PricingJourneys.grantTier')(function* grantTierActions(world: StaffWorld) {
  yield* world.accessCase.assignRole({
    capabilityKeys: capabilitiesOf(world.accessCase, ['commerce.pricing/manage-quantity-tier']),
    legalEntityId: world.companyA,
    persona: 'member',
  });
});

const DefinedTierSchema = Schema.Struct({
  definition: Schema.Struct({
    identityKey: Schema.Json,
    revision: Schema.Struct({
      effectiveFrom: Schema.String,
      revision: Schema.Number,
      revisionId: Schema.String.pipe(Schema.brand('QuantityTierRevisionId')),
    }),
  }),
});
export type DefinedTier = typeof DefinedTierSchema.Type;

/** One Quantity Tier of the Current price of a Variant: from `threshold` of the same selection each unit costs `amount`. */
export const defineTier = Effect.fn('PricingJourneys.defineTier')(function* defineTier(
  world: StaffWorld,
  input: {
    readonly amount: string;
    readonly productId: string;
    readonly threshold: string;
    readonly unitId: string;
    readonly variantId: string;
  },
) {
  const staff = yield* staffOf(world);
  const { tenantA: tenantId } = world;
  const priceId = yield* sqlOne(
    world,
    `select price_id::text as value from pricing.prices
      where tenant_id = '${tenantId}' and catalog_selection::text like '%${input.variantId}%' limit 1`,
  );
  const ruleRevision = yield* sqlOne(
    world,
    `select current_rule_revision::text as value from catalog.product_units where unit_id = '${input.unitId}'`,
  );
  const divisibilityRevision = yield* sqlOne(
    world,
    `select current_revision::text as value from catalog.variant_unit_divisibility where variant_id = '${input.variantId}'`,
  );
  const unitRef = ref(tenantId, CATALOG, UNIT, input.unitId);
  const effectiveFrom = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 5 }));
  const defined = yield* ownerAction(staff, {
    action: 'manage-quantity-tier',
    body: {
      effectivePeriod: { effectiveFrom, effectiveTo: null },
      expectedState: { state: 'ABSENT' },
      identityKey: {
        priceRef: ref(tenantId, PRICING, 'commerce.pricing.price', priceId),
        quantityBasis: {
          catalogQuantityBasis: {
            targetDivisibilityRevision: Number(divisibilityRevision),
            targetRef: ref(tenantId, CATALOG, VARIANT, input.variantId),
            unitRef,
            unitRuleRevision: Number(ruleRevision),
          },
          priceUnitBasis: { quantity: '1', unitRef },
        },
        thresholdQuantity: input.threshold,
      },
      intent: 'DEFINE',
      reason: REASON,
      resultingUnitPrice: { amount: input.amount, currencyCode: 'CZK' },
    },
    legalEntityId: world.companyA,
    module: 'pricing',
  });
  return yield* Schema.decodeUnknownEffect(DefinedTierSchema)(defined).pipe(Effect.orDie);
});

/** The Current value of a Tier changed from now on, by Pricing's own `VALUE_ONLY_CURRENT` revision of the defined Tier. */
export const reviseTierValue = Effect.fn('PricingJourneys.reviseTier')(function* reviseTierValue(
  world: StaffWorld,
  defined: DefinedTier,
  amount: string,
) {
  const staff = yield* staffOf(world);
  const { definition } = defined;
  return yield* ownerAction(staff, {
    action: 'manage-quantity-tier',
    body: {
      effectiveFrom: DateTime.formatIso(yield* DateTime.now),
      expectedCurrent: {
        effectivePeriod: { effectiveFrom: definition.revision.effectiveFrom, effectiveTo: null },
        identityKey: definition.identityKey,
        revision: definition.revision.revision,
        revisionId: definition.revision.revisionId,
        scheduleRevision: 1,
      },
      identityKey: definition.identityKey,
      intent: 'VALUE_ONLY_CURRENT',
      reason: REASON,
      resultingUnitPrice: { amount, currencyCode: 'CZK' },
    },
    legalEntityId: world.companyA,
    module: 'pricing',
  });
});
