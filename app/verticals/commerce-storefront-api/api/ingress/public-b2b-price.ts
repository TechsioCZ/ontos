/**
 * The price of one exact offer as anyone sees it on a public B2B Channel (D27 #1720, #1745; ADR-0038, proposed
 * amendment): Catalog states the quantity, Pricing the amount it publishes to everybody and Tax the amount with Tax. No
 * purchasing context of a buyer exists, so no Pricing decision is asked for, and no Price Group, contract or promotion
 * takes part. It is the same Pricing answer a published feed states. An offer Assortment does not answer as eligible
 * for a public purchase is given no amount.
 */
import type { StorefrontProductVisibilityResponse } from '@app/assortment-storefront-contracts/storefront-product-visibility';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import { STOREFRONT_DISPLAY_PRICE_REQUEST } from '@app/commerce-storefront-api-contracts/price';
import {
  STOREFRONT_OWNER_CAPABILITIES,
  STOREFRONT_PUBLIC_B2B_OWNER_CAPABILITIES,
} from '@app/commerce-storefront-api-contracts/provenance';
import type { StorefrontPublicB2bPriceProvenance } from '@app/commerce-storefront-api-contracts/provenance';
import type { StorefrontNotice } from '@app/commerce-storefront-api-contracts/notices';
import type { StorefrontPrice } from '@app/commerce-storefront-api-contracts/price';
import type { StorefrontPublicB2bPriceResponse } from '@app/commerce-storefront-api-contracts/products';
import { Duration, Effect, Option } from 'effect';

import { asked, prepareQuantities, remainingUntil } from './product-price.ts';
import type { ExactPurchase, PriceChannel } from './product-price.ts';
import { askPublicPrices, readGrossOfPublicPrice } from './product-price-tax.ts';
import type { StatedNetPrice } from './product-price-tax.ts';

/** What Customer Context states to anyone about the display of this Channel: its Market and Purchase Currency. */
export interface PublicPriceContext {
  readonly channelId: 'B2B' | 'B2C';
  readonly currencyCode: string;
  readonly marketId: string;
}

/** Assortment's answer whether anyone may buy the offer; absent where it gave none. */
type PurchaseEligibility = Extract<
  StorefrontProductVisibilityResponse,
  { readonly outcome: 'DISCLOSABLE' }
>['purchase'];

interface PublicPricedPurchase {
  readonly notices: readonly StorefrontNotice[];
  readonly price: StorefrontPrice;
  /** The merchant's declared reduction Pricing states beside the amount, stated to the page with Tax. */
  readonly reduction?: StatedNetPrice['reduction'];
  readonly suppliedBy?: StorefrontPublicB2bPriceProvenance['price'];
}

/** A conclusion with no amount; it names the price owner that reached it, when one did. */
const withoutAmount = (
  purchase: ExactPurchase,
  outcome: 'CONFLICT' | 'NO_PRICE',
  suppliedBy?: PublicPricedPurchase['suppliedBy'],
): PublicPricedPurchase => {
  const conclusion: PublicPricedPurchase = {
    notices: [
      outcome === 'NO_PRICE' ? storefrontNotice('PRICE_NOT_APPLICABLE') : storefrontNotice('PRICE_CONTEXT_CONFLICT'),
    ],
    price: { ...asked(purchase), outcome },
  };
  return suppliedBy === undefined ? conclusion : { ...conclusion, suppliedBy };
};

/** No answer now, which says nothing about whether a price exists. */
const unanswered = (purchase: ExactPurchase): PublicPricedPurchase => ({
  notices: [storefrontNotice('PRICE_TEMPORARILY_UNAVAILABLE')],
  price: { ...asked(purchase), outcome: 'INDETERMINATE' },
});

const askPublic = Effect.fnUntraced(function* ask(
  channel: PriceChannel,
  purchase: ExactPurchase,
  context: PublicPriceContext,
) {
  const [preparation] = yield* prepareQuantities(channel, [purchase]);
  if (preparation?.status === 'UNPRICEABLE') {
    return withoutAmount(purchase, 'NO_PRICE', STOREFRONT_OWNER_CAPABILITIES.priceQuantity);
  }
  if (preparation?.status !== 'PRICEABLE') {
    return unanswered(purchase);
  }
  const [stated] = yield* askPublicPrices(
    channel,
    [{ handoff: preparation.handoff, purchase }],
    context,
    context.currencyCode,
  );
  if (stated === undefined) {
    return unanswered(purchase);
  }
  const suppliedBy = STOREFRONT_PUBLIC_B2B_OWNER_CAPABILITIES.price;
  if (stated.outcome === 'NO_PRICE' || stated.outcome === 'CONFLICT') {
    return withoutAmount(purchase, stated.outcome, suppliedBy);
  }
  if (stated.outcome !== 'PRICED' || stated.currencyCode !== context.currencyCode) {
    return unanswered(purchase);
  }
  return {
    notices: [],
    ...(stated.reduction === undefined ? undefined : { reduction: stated.reduction }),
    price: {
      ...asked(purchase),
      amount: stated.netAmount,
      currencyCode: stated.currencyCode,
      evaluatedAt: stated.observedAt,
      outcome: 'PRICED',
      taxBasis: STOREFRONT_DISPLAY_PRICE_REQUEST.monetaryBoundary,
    },
    suppliedBy,
  } satisfies PublicPricedPurchase;
});

/** The amount with Tax beside the amount before it; no failure or late answer takes the latter away. */
const withTax = Effect.fnUntraced(function* withGross(
  channel: PriceChannel,
  purchase: ExactPurchase,
  priced: PublicPricedPurchase,
  finishBy: number,
) {
  const { price } = priced;
  if (price.outcome !== 'PRICED') {
    return priced;
  }
  const remaining = yield* remainingUntil(finishBy);
  const gross = yield* readGrossOfPublicPrice(channel, purchase, {
    currencyCode: price.currencyCode,
    netAmount: price.amount,
    ...(priced.reduction === undefined ? undefined : { reduction: priced.reduction }),
  }).pipe(
    Effect.timeout(Duration.millis(remaining)),
    Effect.tapError(({ _tag }) => Effect.logWarning('The price with Tax was not answered', { failure: _tag })),
    Effect.orElseSucceed(() => Option.none()),
  );
  return Option.match(gross, {
    onNone: () => priced,
    onSome: (taxInclusive): PublicPricedPurchase => ({ ...priced, price: { ...price, taxInclusive } }),
  });
});

/**
 * The public price beside an answer that stands without it. Only an offer anyone may buy is priced; an unverified
 * eligibility, like no context, failure or late answer, leaves the price unverified.
 */
export const readPublicB2bPrice = Effect.fn('StorefrontPrice.readPublicB2b')(function* read<
  ContextError extends { readonly _tag: string },
  ContextServices,
>(
  channel: PriceChannel,
  purchase: ExactPurchase,
  eligibility: PurchaseEligibility,
  context: Effect.Effect<Option.Option<PublicPriceContext>, ContextError, ContextServices>,
  finishBy: number,
) {
  if (eligibility !== 'ELIGIBLE') {
    return eligibility === 'NOT_ELIGIBLE' ? withoutAmount(purchase, 'NO_PRICE') : unanswered(purchase);
  }
  const remaining = yield* remainingUntil(finishBy);
  const priced = yield* context.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(unanswered(purchase)),
        onSome: (issued) => askPublic(channel, purchase, issued),
      }),
    ),
    Effect.timeout(Duration.millis(remaining)),
    Effect.tapError(({ _tag }) => Effect.logWarning('The public price was not answered', { failure: _tag })),
    Effect.orElseSucceed(() => unanswered(purchase)),
  );
  return yield* withTax(channel, purchase, priced, finishBy);
});

/** The public answer of the price of a visible Product's exact offer. */
export const projectPublicB2bPrice = (
  productId: string,
  { notices, price, suppliedBy }: PublicPricedPurchase,
): StorefrontPublicB2bPriceResponse => {
  const { visibility } = STOREFRONT_OWNER_CAPABILITIES;
  return {
    channel: 'B2B',
    notices,
    price,
    productId,
    provenance: suppliedBy === undefined ? { visibility } : { price: suppliedBy, visibility },
    visibilityContext: 'PUBLIC',
  };
};
