import type { RunContext } from './context.ts';
import { madeBy } from '../callers.ts';
import { ProductSubjectSchema } from '../../../../../../packages/commerce-storefront-api-contracts/src/published-content/domain/subject.ts';
import { MediaAssetRefSchema } from '../../../../../../packages/commerce-storefront-api-contracts/src/published-content/domain/references.ts';
import { ContentRefSchema } from '../../../../../../packages/commerce-storefront-api-contracts/src/published-content/resources/content.ts';
import { ContentVariantRefSchema } from '../../../../../../packages/commerce-storefront-api-contracts/src/published-content/resources/content-variant.ts';
import { ContentRevisionRefSchema } from '../../../../../../packages/commerce-storefront-api-contracts/src/published-content/resources/content-revision.ts';
import type { StorefrontPageResponse } from '@app/commerce-storefront-api-contracts/host-bindings';
import {
  LocalizedProductResponseSchema,
  LocalizedArticleResponseSchema,
  HomepageResponseSchema,
} from '@app/commerce-storefront-api-contracts/host-bindings';
import { Match, Option, Predicate, Schema } from 'effect';
import type { RelayedCall } from '../owner-relay.ts';

const product = Schema.decodeUnknownOption(Schema.fromJsonString(LocalizedProductResponseSchema));
const article = Schema.decodeUnknownOption(Schema.fromJsonString(LocalizedArticleResponseSchema));
const homepage = Schema.decodeUnknownOption(Schema.fromJsonString(HomepageResponseSchema));

/** Validate against the requested resource contract, including absence of unrelated fields. */
export const resourceAnswer = (endpoint: string, body: string): StorefrontPageResponse | null => {
  const strict = { onExcessProperty: 'error' } as const;
  return Match.value(endpoint).pipe(
    Match.when('product-details', () => Option.getOrNull(product(body, strict))),
    Match.when('articles', () => Option.getOrNull(article(body, strict))),
    Match.when('homepage', () => Option.getOrNull(homepage(body, strict))),
    Match.orElse(() => null),
  );
};

export const pageAnswer = (call: RelayedCall | undefined) => {
  if (call?.request.method !== 'GET' || call.response.status !== 200) {
    return null;
  }
  const url = new URL(call.request.path, 'https://edge.invalid');
  const [, endpoint = ''] = url.pathname.split('/storefront/v1/');
  const page = resourceAnswer(endpoint, call.response.body)?.page;
  return Predicate.isTagged(page, 'FOUND') ? { page, query: url.searchParams } : null;
};

/** One authenticated detail request must supply both facts for the same selected unit. */
export const selectedPurchase = (calls: readonly RelayedCall[], productId: string, variantId: string) => {
  const answer = pageAnswer(calls[0]);
  if (
    calls.length !== 1 ||
    answer?.query.get('variantId') !== variantId ||
    answer.query.get('quantity') !== '1' ||
    answer.page.variantId !== variantId ||
    answer.page.product?.productId !== productId
  ) {
    return null;
  }
  const unitId = answer.page.product.variants.find((variant) => variant.variantId === variantId)?.unitId;
  const { purchase } = answer.page;
  if (purchase?.price.productId !== productId || purchase.availability.productId !== productId) {
    return null;
  }
  const facts = [purchase.price.price, purchase.availability.availability];
  return facts.every((fact) => fact.variantId === variantId && fact.quantity === '1' && fact.unitId === unitId)
    ? purchase
    : null;
};

// D23 publishes tenant-qualified references to the authenticated backend. The only occurrences
// accounted for here are the tenant fields on those references inside strictly decoded content.
const isPublishedRef = Schema.is(
  Schema.Union([
    ProductSubjectSchema,
    MediaAssetRefSchema,
    ContentRefSchema,
    ContentVariantRefSchema,
    ContentRevisionRefSchema,
  ]),
);
const ownReferences = (value: Schema.Json | undefined, tenant: string): number => {
  if (Array.isArray(value)) {
    return value.reduce<number>((n, item: Schema.Json) => n + ownReferences(item, tenant), 0);
  }
  if (
    value === undefined ||
    value === null ||
    Predicate.isString(value) ||
    Predicate.isBoolean(value) ||
    Predicate.isNumber(value)
  ) {
    return 0;
  }
  if (isPublishedRef(value)) {
    return value.tenantId === tenant ? 1 : 0;
  }
  return Object.values<Schema.Json>(value).reduce<number>((count, child) => count + ownReferences(child, tenant), 0);
};

export const declaredContentIds = (tenant: string | undefined, path: string, body: string) => {
  if (tenant === undefined || tenant.length === 0 || !body.includes(tenant)) {
    return [];
  }
  const endpoint = path.split('?')[0]?.split('/').at(-1) ?? '';
  const page = resourceAnswer(endpoint, body)?.page;
  if (!Predicate.isTagged(page, 'FOUND')) {
    return [];
  }
  const count =
    ownReferences(page.content, tenant) +
    (page.texts ?? []).reduce((total, entry) => total + ownReferences(entry.content, tenant), 0);
  return count > 0 && body.split(tenant).length === count + 1 ? [tenant] : [];
};

export const relayedContentIds = (context: RunContext, call: RelayedCall) => {
  const caller = context.acceptance.clients.find((client) => madeBy(client.principalId, call));
  return declaredContentIds(caller?.tenantId, call.request.path, call.response.body);
};
