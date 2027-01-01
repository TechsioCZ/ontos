// What the section resolver (#2466) asks Storefront Registry, Assortment, Catalog and Availability. Every missing,
// failed or refused answer leaves its variants out of the result, which the resolver reads as "cannot be verified".
import { publicationDisclosureOperation } from '@app/assortment-contracts/publication-disclosure';
import { storefrontProductListingOperation } from '@app/assortment-storefront-contracts/storefront-product-listing';
import type { StorefrontProductListingResponse } from '@app/assortment-storefront-contracts/storefront-product-listing';
import { currentAvailabilitySetOperation } from '@app/availability-contracts/current-availability-set';
import { CURRENT_AVAILABILITY_SET_MAXIMUM } from '@app/availability-contracts/current-availability-values';
import type { AvailabilityStockCoverage } from '@app/availability-contracts/current-availability-values';
import { publicationAvailabilityOperation } from '@app/availability-contracts/publication-availability';
import { productPageOperation } from '@app/catalog/api/product-page';
import { callAnswer } from '@app/core-runtime/sdk';
import type { AnyReadOperationRef, CallCapability, CallOutcome, DeclaredCall } from '@app/core-runtime/sdk';
import { trustedNow } from '@app/core-runtime';
import type {
  HomepageSectionContext,
  HomepageSectionsPreviewRequest,
  ResolvedHomepageSectionsRequest,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import type { VariantId } from '@app/merchandise-storefront-contracts/merchandise-model';
import { currentStorefrontApplicationOperation } from '@app/storefront-registry-contracts/current-storefront-application';
import { Array as EffectArray, DateTime, Effect, Option, Schema } from 'effect';

import type { StoreScope } from '../../merchandise-store.ts';
import type {
  HomepageSectionResolverPorts,
  HomepageStockCoverage,
  HomepageVariant,
  HomepageVariantAccess,
} from './ports.ts';

type ApplicationCall = DeclaredCall<typeof currentStorefrontApplicationOperation>;
type ProductsCall = DeclaredCall<typeof productPageOperation>;

type SectionOwners = Pick<HomepageSectionResolverPorts, 'access' | 'stock'>;

/** The most products one Assortment or Catalog question holds. */
const PRODUCTS_PER_CALL = 50;
/** The preview asks Availability about one variant at a time. */
const PREVIEW_BATCH = 8;
const CALLS_AT_ONCE = 8;
/** Assortment and Availability answer Merchandise for the public retail offer only. */
const CHANNEL = 'B2C';

const isCatalogId = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));

/** Decodes the question as its owner does; one the owner would refuse is not asked. */
const ask = <Ref extends AnyReadOperationRef, Answer>(
  operation: Ref,
  question: Ref['request']['Encoded'],
  send: (input: Ref['request']['Type']) => Effect.Effect<CallOutcome<Answer>>,
): Effect.Effect<Option.Option<Answer>> =>
  Schema.decodeUnknownEffect(operation.request)(question).pipe(
    Effect.flatMap(send),
    Effect.map(callAnswer),
    Effect.catchTag('SchemaError', () => Effect.succeedNone),
  );

const catalogProductsOf = (variants: readonly HomepageVariant[]) =>
  EffectArray.chunksOf(
    [...new Set(variants.flatMap(({ catalogProductId }) => catalogProductId ?? []))].filter((id) => isCatalogId(id)),
    PRODUCTS_PER_CALL,
  );

/** The current registered application of the domain, asked once for a whole read. */
const retailApplication = (
  call: CallCapability<{ application: ApplicationCall }>,
  { tenantId }: StoreScope,
  { domain }: HomepageSectionContext,
) =>
  trustedNow.pipe(
    Effect.flatMap((now) =>
      ask(
        currentStorefrontApplicationOperation,
        { effectiveAt: DateTime.formatIso(now), requestedChannel: CHANNEL, storefrontAppId: domain, tenantId },
        (input) => call('application', input),
      ),
    ),
    Effect.orElseSucceed(() => Option.none<typeof currentStorefrontApplicationOperation.response.Type>()),
    Effect.map(Option.filter(({ outcome }) => outcome === 'CURRENT')),
    Effect.cached,
  );

interface CatalogSelection {
  readonly productId: string;
  readonly unitId: string;
  readonly variantId: string;
}

/** The active Catalog variant behind each variant and the Unit it is sold in. */
const catalogSelections = Effect.fn('HomepageSections.catalogSelections')(function* catalogSelections(
  call: CallCapability<{ products: ProductsCall }>,
  variants: readonly HomepageVariant[],
) {
  const pages = yield* Effect.forEach(
    catalogProductsOf(variants),
    (productIds) =>
      ask(
        productPageOperation,
        { lifecycles: ['ACTIVE'], limit: PRODUCTS_PER_CALL, locale: 'cs', offset: 0, productIds },
        (input) => call('products', input),
      ),
    { concurrency: CALLS_AT_ONCE },
  );
  const selections = new Map<string, CatalogSelection>();
  for (const { productRef, variants: recorded } of pages.flatMap((page) =>
    Option.isSome(page) ? page.value.items : [],
  )) {
    for (const { lifecycle, unit, variantRef } of recorded) {
      if (lifecycle === 'ACTIVE' && unit !== undefined) {
        selections.set(variantRef.resourceId, {
          productId: productRef.resourceId,
          unitId: unit.unitId,
          variantId: variantRef.resourceId,
        });
      }
    }
  }
  return ({ catalogProductId, catalogVariantId }: HomepageVariant) =>
    Option.fromUndefinedOr(catalogVariantId === undefined ? undefined : selections.get(catalogVariantId)).pipe(
      Option.filter(({ productId }) => productId === catalogProductId),
    );
});

/** What each product's answer says about its variants; a product without an answer says nothing. */
const accessByProduct = (variants: readonly HomepageVariant[], answers: ReadonlyMap<string, HomepageVariantAccess>) =>
  new Map(
    variants.flatMap(({ catalogProductId, variant }) => {
      const answer = catalogProductId === undefined ? undefined : answers.get(catalogProductId);
      return answer === undefined ? [] : [[variant.variantId, answer] as const];
    }),
  );

/** A product the listing leaves out is not shown to this visitor; an answer about another market says nothing. */
const listedAccess =
  (marketId: string, productIds: readonly string[]) =>
  (answer: Option.Option<StorefrontProductListingResponse>): readonly (readonly [string, HomepageVariantAccess])[] => {
    if (Option.isNone(answer) || answer.value.outcome !== 'EVALUATED' || answer.value.marketId !== marketId) {
      return [];
    }
    const disclosed = new Set<string>(answer.value.disclosableProductIds);
    return productIds.map((id) => [id, disclosed.has(id) ? 'allowed' : 'refused']);
  };

const coverages = {
  COVERED: 'covered',
  INSUFFICIENT: 'insufficient',
  SOLD_OUT: 'sold-out',
  UNVERIFIABLE: 'unverifiable',
} as const satisfies Record<AvailabilityStockCoverage, HomepageStockCoverage>;

/**
 * The owners as the verified storefront client asks them: an anonymous visitor's view, which the product listings use
 * for a signed-in retail customer too.
 */
export const storefrontSectionOwners = Effect.fn('HomepageSections.storefrontOwners')(function* storefrontSectionOwners(
  call: CallCapability<{
    application: ApplicationCall;
    products: ProductsCall;
    stock: DeclaredCall<typeof currentAvailabilitySetOperation>;
    visibility: DeclaredCall<typeof storefrontProductListingOperation>;
  }>,
  scope: StoreScope,
  request: ResolvedHomepageSectionsRequest,
): Effect.fn.Return<SectionOwners> {
  const { contextResolutionRef, marketId } = request;
  const { tenantId } = scope;
  const application = yield* retailApplication(call, scope, request);
  const catalogRef = <Kind extends string>(resourceType: Kind, resourceId: string) => ({
    moduleId: 'commerce.catalog' as const,
    resourceId,
    resourceType,
    tenantId,
  });
  return {
    access: {
      decide: Effect.fn('HomepageSections.visibility')(function* decide(_context, variants) {
        if (Option.isNone(yield* application)) {
          return new Map();
        }
        const answers = yield* Effect.forEach(
          catalogProductsOf(variants),
          (productIds) =>
            ask(storefrontProductListingOperation, { marketId, productIds }, (input) => call('visibility', input)).pipe(
              Effect.map(listedAccess(marketId, productIds)),
            ),
          { concurrency: CALLS_AT_ONCE },
        );
        return accessByProduct(variants, new Map(answers.flat()));
      }),
    },
    stock: {
      batchSize: CURRENT_AVAILABILITY_SET_MAXIMUM,
      cover: Effect.fn('HomepageSections.stock')(function* cover(_context, questions) {
        if (contextResolutionRef === undefined) {
          return new Map();
        }
        const selectionOf = yield* catalogSelections(
          call,
          questions.map(({ variant }) => variant),
        );
        // Availability takes each Selection once, so a second variant of the same Catalog variant stays unanswered.
        const asked = new Map<
          string,
          { readonly amount: string; readonly id: VariantId; readonly of: CatalogSelection }
        >();
        for (const { requiredQuantity, variant } of questions) {
          const selection = selectionOf(variant);
          if (Option.isSome(selection) && !asked.has(selection.value.variantId)) {
            asked.set(selection.value.variantId, {
              amount: String(requiredQuantity),
              id: variant.variant.variantId,
              of: selection.value,
            });
          }
        }
        const answers = yield* Effect.forEach(
          EffectArray.chunksOf([...asked.values()], CURRENT_AVAILABILITY_SET_MAXIMUM),
          (batch) =>
            ask(
              currentAvailabilitySetOperation,
              {
                contextResolutionRef,
                items: batch.map(({ amount, of: { productId, unitId, variantId } }) => ({
                  requiredAmount: amount,
                  selection: {
                    productRef: catalogRef('commerce.catalog.product', productId),
                    variantRef: catalogRef('commerce.catalog.variant', variantId),
                  },
                  unitRef: catalogRef('commerce.catalog.product-unit', unitId),
                })),
              },
              (input) => call('stock', input),
            ).pipe(
              Effect.map(
                Option.filter(
                  ({ purchasingContext }) =>
                    purchasingContext.scope.channelId === CHANNEL &&
                    purchasingContext.scope.marketId === String(marketId),
                ),
              ),
            ),
          { concurrency: CALLS_AT_ONCE },
        );
        const covered = new Map<VariantId, HomepageStockCoverage>();
        for (const { coverage, requiredAmount, selection } of answers.flatMap((answer) =>
          Option.isSome(answer) ? answer.value.items : [],
        )) {
          const question = asked.get(selection.variantRef.resourceId);
          if (coverage !== undefined && question !== undefined && question.amount === requiredAmount) {
            covered.set(question.id, coverages[coverage]);
          }
        }
        return covered;
      }),
    },
  };
});

/** The owners as staff may ask them: what the domain offers to anyone. No storefront purchasing context exists here. */
export const previewSectionOwners = Effect.fn('HomepageSections.previewOwners')(function* previewSectionOwners(
  call: CallCapability<{
    application: ApplicationCall;
    disclosure: DeclaredCall<typeof publicationDisclosureOperation>;
    offer: DeclaredCall<typeof publicationAvailabilityOperation>;
    products: ProductsCall;
  }>,
  scope: StoreScope,
  { channel = CHANNEL, context }: HomepageSectionsPreviewRequest,
): Effect.fn.Return<SectionOwners> {
  const { domain, marketId } = context;
  const application = (yield* retailApplication(call, scope, context)).pipe(
    Effect.map(
      Option.flatMap((answer) =>
        channel === CHANNEL && answer.outcome === 'CURRENT'
          ? Option.fromUndefinedOr(answer.storefrontApplicationId)
          : Option.none(),
      ),
    ),
  );
  return {
    access: {
      decide: Effect.fn('HomepageSections.disclosure')(function* decide(_context, variants) {
        const storefrontApplicationId = yield* application;
        if (Option.isNone(storefrontApplicationId)) {
          return new Map();
        }
        const answers = yield* Effect.forEach(
          catalogProductsOf(variants),
          (productIds) =>
            ask(
              publicationDisclosureOperation,
              {
                channel: CHANNEL,
                kind: 'products',
                productIds,
                scopes: [{ marketId, sellingLegalEntityId: scope.legalEntityId }],
                storefrontApplicationId: storefrontApplicationId.value,
              },
              (input) => call('disclosure', input),
            ),
          { concurrency: CALLS_AT_ONCE },
        );
        const access = new Map<string, HomepageVariantAccess>();
        for (const answer of answers) {
          if (Option.isSome(answer) && answer.value.kind === 'products') {
            for (const { outcome, productId } of answer.value.products) {
              if (outcome !== 'INDETERMINATE') {
                access.set(productId, outcome === 'DISCLOSED' ? 'allowed' : 'refused');
              }
            }
          }
        }
        return accessByProduct(variants, access);
      }),
    },
    stock: {
      batchSize: PREVIEW_BATCH,
      cover: Effect.fn('HomepageSections.publicOffer')(function* cover(_context, questions) {
        const storefrontApplicationId = yield* application;
        if (Option.isNone(storefrontApplicationId)) {
          return new Map();
        }
        const selectionOf = yield* catalogSelections(
          call,
          questions.map(({ variant }) => variant),
        );
        const answers = yield* Effect.forEach(
          questions,
          Effect.fnUntraced(function* offer({ requiredQuantity, variant }) {
            const selection = selectionOf(variant);
            if (Option.isNone(selection)) {
              return [];
            }
            const { productId, unitId, variantId } = selection.value;
            const answer = yield* ask(
              publicationAvailabilityOperation,
              {
                channel: CHANNEL,
                marketId,
                quantity: { amount: String(requiredQuantity), unitId },
                selection: { productId, variantId },
                storefrontAppId: domain,
                storefrontApplicationId: storefrontApplicationId.value,
              },
              (input) => call('offer', input),
            );
            if (Option.isNone(answer)) {
              return [];
            }
            const { coverage, outcome } = answer.value;
            if (outcome === 'NOT_OFFERED') {
              return [[variant.variant.variantId, 'not-offered'] as const];
            }
            return coverage === undefined ? [] : [[variant.variant.variantId, coverages[coverage]] as const];
          }),
          { concurrency: CALLS_AT_ONCE },
        );
        return new Map<VariantId, HomepageStockCoverage>(answers.flat());
      }),
    },
  };
});
