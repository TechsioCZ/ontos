import { StorefrontProductListingRequestSchema } from '@app/assortment-storefront-contracts/storefront-product-listing';
import { executeStorefrontProductListingWithAuthorization } from '@app/assortment-storefront-contracts/storefront-product-listing/client';
import type { PublicOfferPriceAnswer } from '@app/pricing-contracts/public-offer-price';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontCatalogPrices,
  StorefrontCatalogPricesQuestion,
} from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import { StorefrontExactQuantitySchema } from '@app/commerce-storefront-api-contracts/price';
import {
  CatalogPagePriceAbsentSchema,
  CatalogPagePriceItemSchema,
  CatalogPagePricesPageSchema,
  CatalogPagePricesResponseSchema,
} from '@app/pricing-contracts/catalog-page-prices';
import type {
  CatalogPagePrice,
  CatalogPagePricesPage,
  CatalogPagePricesResponse,
} from '@app/pricing-contracts/catalog-page-prices';
import { PRICING_CZK_PUBLICATION_PROFILE } from '@app/pricing-contracts/domain/exact-decimal';
import { roundPricingExactDecimalHalfUp } from '@app/pricing-contracts/domain/rounding-boundary';
import { compareQuantityTierDecimalValues } from '@app/pricing-contracts/domain/quantity-tier';
import { Effect, Schema } from 'effect';
import type { HttpServerRequest } from 'effect/http';

import { callStorefrontOwner } from './channel-gateway.ts';
import { beginOwnerWork } from './overlapped-owner-work.ts';
import { answerWithCookies, callRealm, realmAnswer } from './portal-realm.ts';
import { asked, prepareQuantities } from './product-price.ts';
import { askCategories, askPublicPrices, askGrossPrices, sameAmount } from './product-price-tax.ts';
import { ownerJson, ownerReadCause } from './owner-json.ts';
import { mapAssortmentReadFailure, productVisibilityRefusals } from './owner-outcome-mapping.ts';
import { purchaseContextFor } from './purchasing-context.ts';
import { assortmentCredential, finishByOf, ownerCall, ownerRequest } from './visible-product.ts';

const unavailable = { code: 'PRODUCT_DATA_UNAVAILABLE' } as const;
const sameSelection = Schema.toEquivalence(CatalogPagePriceItemSchema);
const validThreshold = Schema.is(StorefrontExactQuantitySchema);
type Selection = StorefrontCatalogPricesQuestion['items'][number];
type Item = StorefrontCatalogPrices['items'][number];

const id = Schema.toEncoded(
  Schema.String.check(Schema.isUUID(), Schema.isLowercased()).pipe(Schema.brand('CatalogIdentifier')),
);
const refSchema = Schema.Struct({ resourceId: id, tenantId: id });
const productPage = Schema.Struct({
  count: Schema.Int,
  items: Schema.Array(
    Schema.Struct({
      catalogReady: Schema.Boolean,
      lifecycle: Schema.Literal('ACTIVE'),
      localized: Schema.Struct({
        kind: Schema.Literals(['PRESENT', 'MISSING_TRANSLATION']),
        locale: Schema.optionalKey(Schema.String),
      }),
      productRef: refSchema,
      variants: Schema.Array(
        Schema.Struct({
          lifecycle: Schema.String,
          unit: Schema.optionalKey(Schema.Struct({ unitId: id })),
          variantRef: refSchema,
        }),
      ),
    }),
  ),
});

/** A Price key is not a disclosure grant. Neither price list sees an absent or hidden selection. */
const visibleSelections = Effect.fnUntraced(function* visibleSelections(
  channel: StorefrontChannelRequestContext,
  { items, locale, marketId }: StorefrontCatalogPricesQuestion,
) {
  const productIds = [...new Set(items.map(({ productId }) => productId))];
  const question = yield* ownerRequest(channel, StorefrontProductListingRequestSchema, { marketId, productIds });
  const [credential, options] = ownerCall(yield* assortmentCredential(channel));
  const visibility = yield* callStorefrontOwner(
    channel,
    executeStorefrontProductListingWithAuthorization(question, credential, channel.correlationId, options),
    mapAssortmentReadFailure,
  );
  if (visibility.outcome !== 'EVALUATED') {
    return yield* channel.refuse(productVisibilityRefusals[visibility.outcome]);
  }
  const visible = new Set<string>(visibility.disclosableProductIds);
  const ids = productIds.filter((productId) => visible.has(productId));
  if (
    visibility.channel !== channel.channel ||
    visibility.marketId !== marketId ||
    ids.length !== visibility.disclosableProductIds.length
  ) {
    return yield* channel.refuse({ code: 'ASSORTMENT_VERIFICATION_UNAVAILABLE' });
  }
  if (ids.length === 0) {
    return [];
  }
  const page = yield* callStorefrontOwner(
    channel,
    ownerJson(channel, {
      answer: productPage,
      body: { lifecycles: ['ACTIVE'], limit: ids.length, locale, offset: 0, productIds: ids },
      method: 'POST',
      owner: 'catalog',
      path: '/reads/product-page',
    }),
    ownerReadCause({ code: 'STOREFRONT_NOT_PERMITTED' }, unavailable),
  );
  if (page.count !== page.items.length) {
    return yield* channel.refuse(unavailable);
  }
  const variants = new Map<string, { productId: string; unitId: string | undefined }>();
  for (const row of page.items) {
    const productId = row.productRef.resourceId;
    if (!visible.delete(productId) || row.productRef.tenantId !== channel.tenantId) {
      return yield* channel.refuse(unavailable);
    }
    if (!row.catalogReady || row.localized.kind !== 'PRESENT' || row.localized.locale !== locale) {
      continue;
    }
    for (const variant of row.variants) {
      if (variant.lifecycle !== 'ACTIVE') {
        continue;
      }
      const variantId = variant.variantRef.resourceId;
      if (variants.has(variantId) || variant.variantRef.tenantId !== channel.tenantId) {
        return yield* channel.refuse(unavailable);
      }
      variants.set(variantId, { productId, unitId: variant.unit?.unitId });
    }
  }
  return items.filter(({ productId, unitId, variantId }) => {
    const variant = variants.get(variantId);
    return variant?.productId === productId && variant.unitId === unitId;
  });
});

const pageOf = (
  channel: StorefrontChannelRequestContext,
  { items, marketId }: StorefrontCatalogPricesQuestion,
  currencyCode: string,
) => {
  const ref = (resourceType: string, resourceId: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType,
    tenantId: channel.tenantId,
  });
  return Schema.decodeUnknownEffect(CatalogPagePricesPageSchema)({
    channelId: channel.channel,
    currencyCode,
    items: items.map(({ productId, unitId, variantId }) => ({
      catalogSelection: {
        productRef: ref('commerce.catalog.product', productId),
        variantRef: ref('commerce.catalog.variant', variantId),
      },
      unitBasis: { quantity: '1', unitRef: ref('commerce.catalog.product-unit', unitId) },
    })),
    marketId,
  }).pipe(Effect.catchTag('SchemaError', () => channel.refuse(unavailable)));
};

const checkedPage = (
  channel: StorefrontChannelRequestContext,
  page: CatalogPagePricesPage,
  answer: CatalogPagePricesResponse,
) => {
  if (
    !('prices' in answer) ||
    answer.prices.length !== page.items.length ||
    !answer.prices.every((price, index) => {
      const requested = page.items[index];
      return (
        requested !== undefined &&
        sameSelection(requested, price) &&
        (!('priceRevision' in price) ||
          (price.channelId === channel.channel &&
            price.priceRef.tenantId === channel.tenantId &&
            price.priceRevision.monetaryAmount.currencyCode === page.currencyCode &&
            (price.priceGroupSelector.kind === 'NO_GROUP' ||
              price.priceGroupSelector.priceGroupRef.tenantId === channel.tenantId)))
      );
    })
  ) {
    return channel.refuse(unavailable);
  }
  return Effect.succeed(answer);
};

const customerPage = Effect.fnUntraced(function* customerPage(
  channel: StorefrontChannelRequestContext,
  request: HttpServerRequest.HttpServerRequest,
  page: CatalogPagePricesPage,
) {
  const realm = yield* callRealm(channel, request, { body: page, method: 'POST', path: '/catalog-page-prices' });
  const answer = yield* realmAnswer(channel, realm, CatalogPagePricesResponseSchema, 'read');
  const priced = yield* checkedPage(channel, page, answer);
  return { priced, setCookies: realm.setCookies };
});

type Net = Extract<PublicOfferPriceAnswer, { outcome: 'PRICED' }>;
const missing = (selection: Selection): Item => ({ ...selection, outcome: 'UNAVAILABLE' });
const stated = (
  selection: Selection,
  net: Net,
  personal: CatalogPagePrice | undefined,
  taxInclusive: NonNullable<Effect.Success<ReturnType<typeof askGrossPrices>>[number]>,
): Item => {
  const { schedule } = net;
  if (schedule === undefined || (personal !== undefined && !('priceRevision' in personal))) {
    return missing(selection);
  }
  let forOne = schedule.baseNetAmount;
  for (const tier of schedule.tiers) {
    if (!validThreshold(tier.thresholdQuantity)) {
      return missing(selection);
    }
    if (compareQuantityTierDecimalValues(tier.thresholdQuantity, '1') <= 0) {
      forOne = tier.netAmount;
    }
  }
  // Confirm the owner's published line against its exact Unit schedule, not the unrounded source value.
  const published = roundPricingExactDecimalHalfUp(forOne, PRICING_CZK_PUBLICATION_PROFILE.publishedScale);
  if (
    net.currencyCode !== PRICING_CZK_PUBLICATION_PROFILE.currencyCode ||
    published === undefined ||
    !sameAmount(published, net.netAmount)
  ) {
    return missing(selection);
  }
  const display = {
    ...asked({ ...selection, quantity: '1' }),
    amount: net.netAmount,
    currencyCode: net.currencyCode,
    evaluatedAt: net.observedAt,
    outcome: 'PRICED' as const,
    taxBasis: net.monetaryBoundary,
    taxInclusive,
  };
  const base = {
    ...selection,
    baseNetAmount: schedule.baseNetAmount,
    display,
    outcome: 'PRICED' as const,
    tiers: schedule.tiers,
  };
  if (personal === undefined) {
    return base;
  }
  if (!('tiers' in personal.quantityTiers)) {
    return missing(selection);
  }
  if (personal.priceGroupSelector.kind === 'NO_GROUP') {
    const { tiers } = personal.quantityTiers;
    const same =
      personal.priceRef.resourceId === schedule.priceId &&
      personal.priceRevision.revisionId === schedule.revisionId &&
      sameAmount(personal.priceRevision.monetaryAmount.amount, schedule.baseNetAmount) &&
      tiers.length === schedule.tiers.length &&
      tiers.every(({ thresholdQuantity, unitPrice }, index) => {
        const tier = schedule.tiers[index];
        return (
          tier !== undefined &&
          unitPrice.currencyCode === net.currencyCode &&
          sameAmount(thresholdQuantity, tier.thresholdQuantity) &&
          sameAmount(unitPrice.amount, tier.netAmount)
        );
      });
    return same ? base : missing(selection);
  }
  // A group has its own Price identity. The order claim represents one amount, not graduated group breaks.
  if (personal.quantityTiers.tiers.length !== 0) {
    return missing(selection);
  }
  return {
    ...base,
    group: {
      netAmount: personal.priceRevision.monetaryAmount.amount,
      priceGroupId: personal.priceGroupSelector.priceGroupRef.resourceId,
    },
  };
};

const publicPage = Effect.fnUntraced(function* publicPage(
  channel: StorefrontChannelRequestContext,
  items: readonly Selection[],
  marketId: string,
  currencyCode: string,
  personal: readonly CatalogPagePrice[] | undefined,
) {
  const purchases = items.map((item) => ({ ...item, quantity: '1' }));
  const prepared = yield* callStorefrontOwner(channel, prepareQuantities(channel, purchases));
  const answers = new Map<string, Item>();
  const ready = purchases.flatMap((purchase, index) => {
    const answer = prepared[index];
    return answer?.status === 'PRICEABLE' ? [{ handoff: answer.handoff, index, purchase }] : [];
  });
  if (ready.length === 0) {
    return answers;
  }
  // Catalog and Pricing can overlap, but neither may be blamed for the other's refusal.
  const pricing = yield* beginOwnerWork(
    callStorefrontOwner(
      channel,
      askPublicPrices(channel, ready, { channelId: channel.channel, marketId }, currencyCode),
    ),
  );
  const categories = yield* callStorefrontOwner(
    channel,
    askCategories(
      channel,
      ready.map(({ purchase }) => purchase),
    ),
  );
  const nets = yield* pricing.answer;
  const taxable = ready.flatMap(({ index, purchase }, position) => {
    const category = categories[position];
    const net = nets[position];
    const selection = items[index];
    if (selection === undefined) {
      return [];
    }
    if (
      net?.outcome === 'NO_PRICE' &&
      (personal === undefined || Schema.is(CatalogPagePriceAbsentSchema)(personal[index]))
    ) {
      answers.set(selection.variantId, { ...selection, outcome: 'NO_PRICE' });
    }
    return category?.outcome === 'STATED' &&
      net?.outcome === 'PRICED' &&
      net.currencyCode === currencyCode &&
      net.schedule !== undefined
      ? [{ category, net, personal: personal?.[index], purchase, selection }]
      : [];
  });
  if (taxable.length > 0) {
    const gross = yield* callStorefrontOwner(channel, askGrossPrices(channel, taxable));
    for (const [index, entry] of taxable.entries()) {
      const tax = gross[index];
      if (tax !== undefined) {
        answers.set(entry.selection.variantId, stated(entry.selection, entry.net, entry.personal, tax));
      }
    }
  }
  return answers;
}, Effect.scoped);

export const readCatalogPrices = Effect.fn('StorefrontCatalog.prices')(function* readPrices(
  {
    payload,
    request,
  }: { readonly payload: StorefrontCatalogPricesQuestion; readonly request: HttpServerRequest.HttpServerRequest },
  channel: StorefrontChannelRequestContext,
) {
  const { marketId } = payload;
  const items = yield* visibleSelections(channel, payload);
  if (items.length === 0) {
    return yield* channel.refuse({ code: 'PRODUCT_NOT_FOUND_OR_VISIBLE' });
  }
  const finishBy = yield* finishByOf('storefront-catalog-reads.prices', channel.startedAtMillis).pipe(
    Effect.catchTag('ConfigError', () => channel.refuse(unavailable)),
  );
  const { purchasingContext } = yield* purchaseContextFor(channel, marketId, finishBy);
  const view = yield* callStorefrontOwner(channel, purchasingContext);
  if (
    view.outcome !== 'ISSUED' ||
    view.purchasingContext?.subject.kind !== 'GUEST' ||
    view.marketId !== marketId ||
    view.channelId !== channel.channel ||
    view.sellingLegalEntityId !== channel.sellingLegalEntityId
  ) {
    return yield* channel.refuse(unavailable);
  }
  const { currencyCode } = view;
  const customer = payload.customer
    ? yield* customerPage(channel, request, yield* pageOf(channel, { ...payload, items }, currencyCode))
    : undefined;
  const prices = yield* publicPage(channel, items, marketId, currencyCode, customer?.priced.prices);
  const body: StorefrontCatalogPrices = {
    currencyCode,
    items: payload.items.map((item) => prices.get(item.variantId) ?? missing(item)),
    marketId,
  };
  return customer === undefined
    ? answerWithCookies(body, { setCookies: [] })
    : answerWithCookies(
        { ...body, dealerDiscountBps: customer.priced.dealerDiscountBps ?? 0 },
        { setCookies: customer.setCookies },
      );
});
