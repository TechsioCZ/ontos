import { CustomerProductPageRequestSchema } from '@app/catalog-customer-product-contracts/customer-product-page';
import type { CustomerProductPageRequest } from '@app/catalog-customer-product-contracts/customer-product-page';
import { executeCustomerProductPageWithAuthorization } from '@app/catalog-customer-product-contracts/customer-product-page/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { executeStorefrontApplicationHostsWithAuthorization } from '@app/storefront-registry-contracts/storefront-application-hosts/client';
import { CustomerProductIdSchema } from '@app/catalog-customer-product-contracts/customer-product';
import { Option, Effect, Predicate, Redacted, Schema } from 'effect';
import { callStorefrontOwner } from './channel-gateway.ts';
import { mapCatalogProductPageFailure } from './owner-outcome-mapping.ts';
import { catalogCredential, ownerCall, ownerRequest } from './visible-product.ts';
/** One question to Catalog's customer Product list read, under its own single-use credential. */
export const askCatalogList = Effect.fnUntraced(function* askCatalogList(
  channel: StorefrontChannelRequestContext,
  request: CustomerProductPageRequest['request'],
) {
  const payload = yield* ownerRequest(channel, CustomerProductPageRequestSchema, { request });
  const [credential, options] = ownerCall(yield* catalogCredential(channel));
  return yield* callStorefrontOwner(
    channel,
    executeCustomerProductPageWithAuthorization(payload, credential, channel.correlationId, options),
    mapCatalogProductPageFailure,
  );
});

/** Only IDs already disclosed by Assortment enter the batch. Missing enrichment leaves plain text. */
export const productDestinations = Effect.fn('Storefront.productDestinations')(
  function* destinations(
    channel: StorefrontChannelRequestContext,
    scope: { readonly language: string } | { readonly locale: string },
    ids: readonly string[],
    expectedRevision?: number,
  ) {
    const requested = new Set(ids);
    const [first, ...rest] = [...requested];
    if (first === undefined) {
      return [];
    }
    const binding = yield* channel.delegate('storefront-registry', 'tenant');
    const answer = yield* callStorefrontOwner(
      channel,
      executeStorefrontApplicationHostsWithAuthorization(
        { products: { channel: channel.channel, ...scope, ids: [first, ...rest] } },
        Redacted.value(binding.authorization),
        channel.correlationId,
        { baseUrl: binding.apiBaseUrl, compositionRevision: binding.compositionRevision },
      ),
    );
    if (
      answer.outcome !== 'BOUND' ||
      answer.lifecycle !== 'ACTIVE' ||
      answer.tenantId !== channel.tenantId ||
      answer.storefrontAppId !== channel.storefrontAppId
    ) {
      return [];
    }
    const routes = answer.routing?.languages.filter(
      (entry) =>
        entry.enabled &&
        ('language' in scope ? entry.language === scope.language : entry.catalogLocale === scope.locale),
    );
    const [route] = routes ?? [];
    if (route === undefined || routes?.length !== 1) {
      return [];
    }
    const links = (answer.destinations ?? []).flatMap((address) => {
      if (
        !Predicate.isTagged(address, 'FOUND') ||
        address.disposition !== 'CANONICAL' ||
        address.target.kind !== 'PRODUCT' ||
        !requested.has(address.target.productId) ||
        !answer.hosts.some((entry) => entry.state === 'CURRENT' && entry.host === address.host) ||
        !/^\/(?:[a-z0-9-]+\/)*[a-z0-9-]+$/u.test(address.path)
      ) {
        return [];
      }
      return [
        {
          productId: address.target.productId,
          revision: address.revision,
          url: (address.host === 'localhost' ? 'http://' : 'https://') + address.host + address.path,
        },
      ];
    });
    if (
      (expectedRevision !== undefined && links.some((link) => link.revision !== expectedRevision)) ||
      new Set(links.map((link) => link.revision)).size > 1 ||
      new Set(links.map((link) => link.productId)).size !== links.length
    ) {
      return [];
    }
    const projected = links.map(({ productId, url }) => ({ productId, url }));
    if ('locale' in scope || projected.length === 0) {
      return projected;
    }
    const decoded = Schema.decodeUnknownOption(Schema.NonEmptyArray(CustomerProductIdSchema))(
      links.map((link) => link.productId),
    );
    if (Option.isNone(decoded)) {
      return [];
    }
    const summaries = yield* askCatalogList(channel, {
      locale: route.catalogLocale,
      productIds: decoded.value,
      view: 'SUMMARIES',
    });
    if (summaries.view !== 'SUMMARIES') {
      return [];
    }
    return projected.filter((link) =>
      summaries.items.some(
        (item) =>
          item.productId === link.productId &&
          item.translationStatus === 'PRESENT' &&
          item.locale === route.catalogLocale,
      ),
    );
  },
  Effect.orElseSucceed(() => []),
);
