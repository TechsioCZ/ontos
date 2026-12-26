import './server-only.ts';
import type { StorefrontPrice } from '@app/commerce-storefront-api-contracts/price';
import type {
  StorefrontPublicB2bAvailabilityResponse,
  StorefrontPublicB2bProductDetailResponse,
} from '@app/commerce-storefront-api-contracts/products';
import type { StorefrontMarketContext } from '@app/storefront-url-contracts';
import { Effect, Option } from 'effect';

import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { withOptional } from '../optional-key.ts';
import type { OwnerRefusal } from '../resolution/owner-answer.ts';
import { D24Reader } from './d24-reader.ts';
import type { D24Operation } from './outcomes.ts';

/**
 * The only Storefront API reads of the B2B product page. They are the three routes of a B2B Channel the registration
 * states public (`channel-routes.ts` of the API); no B2C read (`products.detail`, `products.price`, `contents.*`) is made
 * for a B2B deployment, because the API refuses each of them there.
 */
export const B2B_PRODUCT_OPERATIONS = [
  'products.b2b-availability',
  'products.b2b-detail',
  'products.b2b-price',
] as const satisfies readonly D24Operation[];

/** The quantity the page asks the public price and availability for: one Unit. The page offers no other. */
export const B2B_PRODUCT_QUANTITY = '1';

type AvailabilityOutcome = StorefrontPublicB2bAvailabilityResponse['availability']['outcome'];

/** The Variant the page shows facts of. A fact that could not be read is absent: it is never turned into another one. */
export interface B2bSelectedVariant {
  readonly availability?: AvailabilityOutcome;
  /** The PUBLIC price Pricing states to anybody for the offer: no Price Group, contract or buyer price. */
  readonly price?: StorefrontPrice;
  readonly quantity: typeof B2B_PRODUCT_QUANTITY;
  readonly unitId: string;
  readonly variantId: string;
}

export type B2bProductAnswer =
  | {
      readonly outcome: 'FOUND';
      readonly product: Pick<
        StorefrontPublicB2bProductDetailResponse,
        'description' | 'locale' | 'name' | 'productId' | 'variants'
      >;
      readonly selected?: B2bSelectedVariant;
    }
  | OwnerRefusal;

export interface B2bProductReadInput {
  readonly locale: string;
  readonly market?: StorefrontMarketContext;
  readonly productId: string;
  /** The Variant asked for; the first Variant that has a Unit when none, or an unknown one, is. */
  readonly variantId?: string;
}

/**
 * The B2B product page's reads: the Product, then the public price and availability of one of its Variants. It is made
 * for one request of the deployment `profile` and needs the reader of the Storefront API and a page's call budget.
 */
export const readB2bProduct = Effect.fn('B2bProductReads.read')(function* readProduct(
  profile: Pick<StorefrontDeploymentProfile, 'application' | 'd24'>,
  { locale, market, productId, variantId }: B2bProductReadInput,
) {
  const reader = yield* D24Reader;
  const context = withOptional({ application: profile.application, channel: profile.d24.channel }, 'market', market);
  const marketQuery = withOptional({}, 'marketId', market?.marketId);
  const detail = yield* reader.read({
    call: (client) => client.products['b2b-detail']({ params: { productId }, query: { locale, ...marketQuery } }),
    context,
    operation: 'products.b2b-detail',
  });
  if (detail.outcome === 'REFUSED') {
    return detail.refusal;
  }
  if (detail.outcome === 'SESSION_REFUSED' || detail.value.productId !== productId) {
    // No session is sent on a public read, so a session refusal is no answer; so is a Product that is not the one asked.
    return { outcome: 'NOT_DISCLOSED' } as const satisfies OwnerRefusal;
  }
  const { description, locale: answered, name, variants } = detail.value;
  const product = withOptional(
    withOptional({ locale: answered, productId, variants }, 'description', description),
    'name',
    name,
  );
  const chosen =
    variants.find((variant) => variant.variantId === variantId && variant.unitId !== undefined) ??
    variants.find((variant) => variant.unitId !== undefined);
  const unitId = chosen?.unitId;
  if (chosen === undefined || unitId === undefined) {
    return { outcome: 'FOUND', product } as const;
  }
  const purchase = { locale, quantity: B2B_PRODUCT_QUANTITY, unitId, ...marketQuery };
  const params = { productId, variantId: chosen.variantId };
  // Two independent reads of the same public offer; neither depends on the other, and the page's budget bounds both.
  const { available, priced } = yield* Effect.all(
    {
      available: reader
        .read({
          call: (client) => client.products['b2b-availability']({ params, query: purchase }),
          context,
          operation: 'products.b2b-availability',
        })
        .pipe(Effect.option, Effect.map(Option.getOrUndefined)),
      priced: reader
        .read({
          call: (client) => client.products['b2b-price']({ params, query: purchase }),
          context,
          operation: 'products.b2b-price',
        })
        .pipe(Effect.option, Effect.map(Option.getOrUndefined)),
    },
    { concurrency: 2 },
  );
  const price =
    priced?.outcome === 'ANSWER' &&
    priced.value.productId === productId &&
    priced.value.price.variantId === chosen.variantId
      ? priced.value.price
      : undefined;
  const availability =
    available?.outcome === 'ANSWER' &&
    available.value.productId === productId &&
    available.value.availability.variantId === chosen.variantId
      ? available.value.availability.outcome
      : undefined;
  const selected: B2bSelectedVariant = withOptional(
    withOptional({ quantity: B2B_PRODUCT_QUANTITY, unitId, variantId: chosen.variantId }, 'price', price),
    'availability',
    availability,
  );
  return { outcome: 'FOUND', product, selected } as const;
});
