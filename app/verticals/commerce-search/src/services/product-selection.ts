import {
  DiscoveryDisclosureRequestSchema,
  DiscoveryDisclosureResponseSchema,
  MAX_DISCOVERY_DISCLOSURE_PRODUCTS,
  discoveryDisclosureOperation,
} from '@app/assortment-contracts/discovery-disclosure';
import type { DiscoveryDisclosureResponse } from '@app/assortment-contracts/discovery-disclosure';
import { productDetailOperation } from '@app/catalog-selection-contracts/product-detail';
import type { ProductDetailResponse } from '@app/catalog-selection-contracts/product-detail';
import { catalogProductInventoryOperation } from '@app/catalog-selection-contracts/catalog-product-inventory';
import type { CatalogProductInventoryItem } from '@app/catalog-selection-contracts/catalog-product-inventory';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { guestStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { GuestStorefrontDiscoveryContext } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { declaredCall } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { representationResourceKey } from '@app/core-runtime/search/representations/contracts';
import { Array as Arr, DateTime, Effect, Option, Schema } from 'effect';

import {
  describeProductSearchCallFailure,
  logProductSearchFailure,
  productSearchUnavailable,
} from './guest-admission.ts';
import { traverseProductInventory } from './product-inventory.ts';

const productSearchCalls = {
  disclosure: declaredCall(discoveryDisclosureOperation, 'commerce.search.requirement.discovery-disclosure'),
  guest: declaredCall(guestStorefrontDiscoveryContextOperation, 'commerce.search.requirement.guest-discovery-context'),
  inventory: declaredCall(catalogProductInventoryOperation, 'commerce.search.requirement.product-inventory'),
  product: declaredCall(productDetailOperation, 'commerce.search.requirement.product-detail'),
};

export type ProductSearchRunContext = ReadRunContext<unknown, typeof productSearchCalls, NoAccessQuestions>;

export interface AuthorizedProductTitle {
  readonly productRef: ProductRef;
  readonly revision: ProductDetailResponse['product']['revision'];
  readonly title: string;
}

const sameDisclosureContext = Schema.toEquivalence(DiscoveryDisclosureResponseSchema.fields.context);

const disclosureContextMatches = (
  owner: DiscoveryDisclosureResponse['context'],
  guest: GuestStorefrontDiscoveryContext,
) => {
  const { trustedContext } = owner;
  return (
    owner.subject.kind === 'GUEST_PURCHASE_CONTEXT' &&
    owner.subject.guestEvidence.ownerModuleId === guest.guestEvidence.ownerModuleId &&
    owner.subject.guestEvidence.evidenceRef.resourceType === guest.guestEvidence.evidenceRef.resourceType &&
    trustedContext.tenantId === guest.tenantId &&
    trustedContext.sellingLegalEntityRef.resourceId === guest.sellingLegalEntityId &&
    trustedContext.storefrontRef?.resourceId === guest.storefrontAppId &&
    trustedContext.commerceMarketRef?.resourceId === guest.marketId &&
    trustedContext.channelRef.resourceId === guest.channel
  );
};

const readDisclosedProducts = Effect.fn('CommerceSearch.readDisclosedProducts')(function* readDisclosedProducts(
  context: ProductSearchRunContext,
  guest: GuestStorefrontDiscoveryContext,
  batch: readonly CatalogProductInventoryItem[],
) {
  const remaining = new Map(batch.map((item) => [representationResourceKey(item.productRef), item]));
  const request = yield* Schema.decodeUnknownEffect(DiscoveryDisclosureRequestSchema)({
    channel: 'B2C',
    languageTag: guest.languageTag,
    marketId: guest.marketId,
    productRefs: batch.map(({ productRef }) => productRef),
  }).pipe(Effect.catch((error) => productSearchUnavailable(context.scope, 'DisclosureInputInvalid', error)));
  const answer = yield* context.call('disclosure', request);
  if (!('value' in answer)) {
    return yield* productSearchUnavailable(context.scope, describeProductSearchCallFailure('Disclosure', answer));
  }
  const disclosure = answer.value;
  if (!disclosureContextMatches(disclosure.context, guest)) {
    return yield* productSearchUnavailable(context.scope, 'DisclosureContextMismatch');
  }
  const included: CatalogProductInventoryItem[] = [];
  for (const permit of disclosure.inclusions) {
    const key = representationResourceKey(permit.productRef);
    const product = remaining.get(key);
    if (product === undefined || !sameDisclosureContext(permit.context, disclosure.context)) {
      return yield* productSearchUnavailable(context.scope, 'DisclosureInclusionInvalid');
    }
    remaining.delete(key);
    included.push(product);
  }
  return included;
});

const readCurrentTitle = Effect.fn('CommerceSearch.readCurrentTitle')(function* readCurrentTitle(
  context: ProductSearchRunContext,
  locale: string,
  { currentRevision, productRef }: CatalogProductInventoryItem,
) {
  const answer = yield* context.call('product', { locale, productRef });
  if (!('value' in answer)) {
    return yield* productSearchUnavailable(context.scope, describeProductSearchCallFailure('Title', answer));
  }
  const detail = answer.value;
  if (
    representationResourceKey(detail.product.productRef) !== representationResourceKey(productRef) ||
    detail.product.revision < currentRevision ||
    detail.product.lifecycle !== 'ACTIVE'
  ) {
    return yield* productSearchUnavailable(context.scope, 'TitleIdentityMismatch');
  }
  const { localized, product } = detail;
  if (localized.kind === 'MISSING_TRANSLATION' && localized.requestedLocale === locale) {
    return Option.none<AuthorizedProductTitle>();
  }
  if (localized.kind !== 'PRESENT' || localized.locale !== locale) {
    return yield* productSearchUnavailable(context.scope, 'TitleLocalizationMismatch');
  }
  return Option.some<AuthorizedProductTitle>({ productRef, revision: product.revision, title: localized.name.trim() });
});

/** Current disclosure precedes even reading a title for Search. A partial tree never answers as zero. */
export const selectAuthorizedProductTitles = Effect.fn('CommerceSearch.selectAuthorizedProductTitles')(
  function* selectAuthorizedProductTitles(guest: GuestStorefrontDiscoveryContext, context: ProductSearchRunContext) {
    const inventory = yield* traverseProductInventory(guest.tenantId, (request) =>
      context
        .call('inventory', request)
        .pipe(
          Effect.tap((answer) =>
            'value' in answer
              ? Effect.void
              : logProductSearchFailure(context.scope, describeProductSearchCallFailure('Inventory', answer)),
          ),
        ),
    );
    if (inventory.kind === 'partial') {
      return yield* productSearchUnavailable(
        context.scope,
        (
          {
            changed_epoch: 'InventoryChangedEpoch',
            invalid_chain: 'InventoryInvalidChain',
            owner_unavailable: 'InventoryOwnerUnavailable',
            page_budget: 'InventoryPageBudget',
          } as const
        )[inventory.reason],
        inventory.reason,
      );
    }
    if (inventory.active.length === 0) {
      return [];
    }
    const batches = Arr.chunksOf(inventory.active, MAX_DISCOVERY_DISCLOSURE_PRODUCTS);
    const disclosed = yield* Effect.forEach(batches, (batch) => readDisclosedProducts(context, guest, batch), {
      concurrency: 1,
    });
    const titles = yield* Effect.forEach(
      disclosed.flat(),
      (item) => readCurrentTitle(context, guest.languageTag, item),
      {
        concurrency: 4,
      },
    );
    // This attests the population/lifecycle fence, not simultaneous revisions for the titles.
    const fenceAnswer = yield* context.call('inventory', { kind: 'root', limit: 1 });
    if (!('value' in fenceAnswer)) {
      return yield* productSearchUnavailable(
        context.scope,
        describeProductSearchCallFailure('InventoryFence', fenceAnswer),
      );
    }
    const finalFence = fenceAnswer.value;
    if (
      finalFence?.kind !== 'page' ||
      finalFence.interval.kind !== 'root' ||
      finalFence.basis.tenantId !== guest.tenantId ||
      finalFence.basis.epoch !== inventory.basis.epoch
    ) {
      return yield* productSearchUnavailable(context.scope, 'InventoryFenceMismatch');
    }
    const now = yield* DateTime.now;
    if (guest.nextApplicabilityBoundary !== undefined && DateTime.Order(now, guest.nextApplicabilityBoundary) >= 0) {
      return yield* productSearchUnavailable(context.scope, 'GuestBoundaryExpired');
    }
    return Arr.getSomes(titles);
  },
);
