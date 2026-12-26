import {
  ConsumerTargetSchema,
  encodeTargetReference,
  decodeTargetReference,
} from '@app/storefront-url-contracts/consumer';
import type { StorefrontApplicationHostsResponse } from '@app/storefront-registry-contracts/storefront-application-hosts';
import { executeStorefrontApplicationHostsWithAuthorization } from '@app/storefront-registry-contracts/storefront-application-hosts/client';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import type { StorefrontProblem, StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import {
  LocalizedProductResponseSchema,
  LocalizedArticleResponseSchema,
  HomepageResponseSchema,
  MAXIMUM_ADDRESS_ALTERNATES,
  MAXIMUM_HOMEPAGE_USES,
  StorefrontHostBindingsResponseSchema,
} from '@app/commerce-storefront-api-contracts/host-bindings';
import type {
  StorefrontHostBindingsResponse,
  StorefrontPageQuery,
  StorefrontAddressResponse,
  LocalizedProductQuerySchema,
  LocalizedArticleQuerySchema,
  HomepageQuerySchema,
} from '@app/commerce-storefront-api-contracts/host-bindings';
import { StorefrontContentUseKeySchema } from '@app/commerce-storefront-api-contracts/product-content';
import {
  StorefrontContentReadQuerySchema,
  StorefrontContentScopeSchema,
} from '@app/commerce-storefront-api-contracts/contents';
import {
  answerRead,
  answerProductRead,
  readVisibleProductText,
  withContentLinks,
  withProductLinks,
} from './read-content.ts';
import type { RefusedContentContexts } from './read-content.ts';
import { withField } from '../ingress/content-withholding.ts';
import { contentTargetOf } from '../ingress/content-scope.ts';
import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import type { StorefrontProductsDetailQuery } from '@app/commerce-storefront-api-contracts/products';
import { finishByOf, readVisibleProduct } from '../ingress/visible-product.ts';
import { Clock, Context, Layer, Predicate, Effect, Redacted, Result, Schema, Option } from 'effect';
import { Digest } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { isLanguageTag } from '@app/storefront-registry-contracts/storefront-host';
import { purchaseContextFor, issuedPriceContext } from '../ingress/purchasing-context.ts';
import { readProductAvailability } from '../ingress/product-availability.ts';
import { readOptionalPrice, remainingUntil } from '../ingress/product-price.ts';
import {
  projectProductPrice,
  projectProductAvailabilityAnswer,
  projectProductAvailability,
  projectProductDetail,
} from '../ingress/product-projection.ts';
import { loadContext } from '../ingress/market-context.ts';
import { variantAxisValueKeyring } from '../ingress/variant-axis-key.ts';

import { callStorefrontOwner } from '../ingress/channel-gateway.ts';

const unavailable: StorefrontProblemCause = { code: 'AUTHORIZATION_UNAVAILABLE' };
const notCurrent: StorefrontProblemCause = { code: 'STOREFRONT_NOT_CURRENT' };

/** Without its key no axis value can be stated without Catalog's own key, so the detail answers nothing. */
const axisKeyUnusable = (channel: StorefrontChannelRequestContext) => (error: { readonly _tag: string }) =>
  Effect.logError('The Variant Axis value key is unusable', { failure: error._tag }).pipe(
    Effect.andThen(channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' })),
  );

/** The key of the public Variant Axis value keys, read only when a detail states an axis. */
const axisValueKeyringFor = Effect.fn('Storefront.axisValueKeyring')(function* axisValueKeyringFor(
  channel: StorefrontChannelRequestContext,
) {
  return yield* variantAxisValueKeyring.pipe(Effect.catch(axisKeyUnusable(channel)));
});

/** The public detail of a Product the storefront's visibility shows. */
export const publicDetail = (
  channel: StorefrontChannelRequestContext,
  product: Parameters<typeof projectProductDetail>[0],
) => projectProductDetail(product, axisValueKeyringFor(channel), channel.tenantId);

/** Hosts are ordered by code unit, never by locale: the order is the same on every host the edge runs on. */
const hostOrder = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

/**
 * The Registry's answer for the credential's own binding as the public answer: only its Current hosts, ordered. An
 * answer that is not about the Tenant and Storefront of the verified token is one the edge cannot vouch for, so it is
 * never relayed; an application that does not serve answers as every other route does when it is not Current.
 */
export const projectHostBindings = (
  answer: StorefrontApplicationHostsResponse,
  channel: Pick<StorefrontChannelRequestContext, 'storefrontAppId' | 'tenantId'>,
): Result.Result<StorefrontHostBindingsResponse, StorefrontProblemCause> => {
  if (answer.outcome === 'UNAVAILABLE') {
    return Result.fail(unavailable);
  }
  if (answer.outcome === 'NOT_BOUND') {
    return Result.fail(notCurrent);
  }
  if (answer.tenantId !== channel.tenantId || answer.storefrontAppId !== channel.storefrontAppId) {
    return Result.fail(unavailable);
  }
  if (answer.lifecycle !== 'ACTIVE') {
    return Result.fail({ code: 'STOREFRONT_NOT_CURRENT', storefrontLifecycle: answer.lifecycle });
  }
  const hosts = answer.hosts
    .flatMap(({ host, revision, state }) => (state === 'CURRENT' ? [{ host, revision }] : []))
    .toSorted((left, right) => hostOrder(left.host, right.host));
  const identity = {
    hosts,
    storefrontAppId: answer.storefrontAppId,
    storefrontApplicationId: answer.storefrontApplicationId,
    tenantId: answer.tenantId,
  };
  if (answer.routing === undefined) {
    return Result.succeed(identity);
  }
  const current = new Set(hosts.map(({ host }) => host));
  const { defaultLanguage, indexable, variantParameter, xDefaultLanguage } = answer.routing;
  const languages = answer.routing.languages.flatMap(({ enabled, preferredHost, ...route }) =>
    enabled && current.has(preferredHost) ? [{ ...route, preferredHost }] : [],
  );
  const active = (tag: string) => languages.some(({ language }) => language === tag);
  const routes = { indexable, languages };
  const pathDefault =
    defaultLanguage !== undefined && active(defaultLanguage) ? { ...routes, defaultLanguage } : routes;
  const routing =
    xDefaultLanguage !== undefined && active(xDefaultLanguage) ? { ...pathDefault, xDefaultLanguage } : pathDefault;
  return Result.succeed({
    ...identity,
    routing: variantParameter === undefined ? routing : { ...routing, variantParameter },
  });
};

// Hash only the public projection. Hidden and disabled routes cannot influence this value.
const encodeBinding = Schema.encodeEffect(Schema.fromJsonString(StorefrontHostBindingsResponseSchema));
const bindingSnapshotOf = Effect.fn('Storefront.snapshot')(function* snapshot(
  binding: StorefrontHostBindingsResponse,
  channel: StorefrontChannelRequestContext,
) {
  const digest = yield* Digest.Digest;
  const encoded = yield* encodeBinding(binding).pipe(Effect.catchTag('SchemaError', () => channel.refuse(unavailable)));
  const bytes = yield* digest.digest(Digest.sha256, new TextEncoder().encode(encoded));
  return Hex.encode(bytes);
});

const currentBinding = Effect.fn('Storefront.currentBinding')(function* currentBinding(
  channel: StorefrontChannelRequestContext,
) {
  const delegation = yield* channel.delegate('storefront-registry', 'tenant');
  const answer = yield* callStorefrontOwner(
    channel,
    executeStorefrontApplicationHostsWithAuthorization(
      {},
      Redacted.value(delegation.authorization),
      channel.correlationId,
      { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
    ),
  );
  const bindings = projectHostBindings(answer, channel);
  if (Result.isFailure(bindings)) {
    return yield* channel.refuse(bindings.failure);
  }
  const projection = bindings.success;
  if (projection.routing === undefined || projection.routing.languages.length === 0) {
    return projection;
  }
  const bindingSnapshot = yield* bindingSnapshotOf(projection, channel);
  return { ...projection, routing: { ...projection.routing, bindingSnapshot } };
});

const unknownAddress = { _tag: 'UNKNOWN' } as const;

const homepageUse = Schema.Struct({
  contentScope: StorefrontContentScopeSchema,
  useKey: StorefrontContentUseKeySchema,
});
const operations = {
  CONTENT: 'contents.read',
  HOMEPAGE: 'contents.list',
  PRODUCT: 'products.detail',
} as const;
interface StorefrontAddressQuery {
  readonly hintVariantId?: string;
  readonly kind: keyof typeof operations;
  readonly language: string;
  readonly marketId?: string;
  readonly operationKey?: 'contents.product-read';
  readonly path?: string;
  readonly refused?: RefusedContentContexts;
  readonly resource?: string;
  readonly uses: readonly (typeof homepageUse.Type)[];
  readonly variantId?: string;
  readonly verifiedContent?: StorefrontContent;
  readonly verifiedProduct?: Effect.Success<ReturnType<typeof readVisibleProduct>>;
}

type AddressRoute = NonNullable<StorefrontHostBindingsResponse['routing']>['languages'][number];
const absentId = '00000000-0000-4000-8000-000000000000';
const hidden = (problem: StorefrontProblem) =>
  problem.code === 'PRODUCT_NOT_FOUND_OR_VISIBLE' ||
  problem.code === 'CONTENT_NOT_FOUND' ||
  problem.code === 'CONTENT_LANGUAGE_MISSING';

/**
 * Match the owner reads of a withheld path. Campaign aliases can belong to either family, and a
 * Content page can itself have a Product subject. Only issue the reads still missing. A probe can
 * never disclose an address, even if an owner unexpectedly recognises the sentinel.
 */
const maskPath = Effect.fn('Storefront.maskPath')(function* maskPath(
  channel: StorefrontChannelRequestContext,
  { language, marketId, path }: StorefrontAddressQuery,
  route: AddressRoute,
  checked?: 'PRODUCT' | 'CONTENT' | 'BOTH',
) {
  const prefix = route.urlSegment === undefined ? '/' : `/${route.urlSegment}/`;
  if (path === undefined || !path.startsWith(prefix)) {
    return unknownAddress;
  }
  const segments = path.slice(prefix.length).split('/');
  const [family] = segments;
  if (
    family === route.namespaces.productCategory ||
    !segments.every((part) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(part))
  ) {
    return unknownAddress;
  }
  const market = marketId === undefined ? {} : { marketId };
  if (checked === undefined || checked === 'CONTENT') {
    yield* readVisibleProduct(channel, { ...market, locale: route.catalogLocale, productId: absentId }).pipe(
      Effect.catchIf(hidden, () => Effect.void),
    );
  }
  if (family !== route.namespaces.product && (checked === undefined || checked === 'PRODUCT')) {
    const query = Schema.decodeUnknownOption(StorefrontContentReadQuerySchema)({
      ...market,
      contentId: absentId,
      contentScope: 'TENANT',
      language,
    });
    if (Option.isNone(query)) {
      return yield* channel.refuse(unavailable);
    }
    yield* answerRead({ params: { useKey: 'absent' }, query: query.value }, channel).pipe(
      Effect.catchIf(hidden, () => Effect.void),
    );
  }
  return unknownAddress;
});

const verifyContent = Effect.fn('Storefront.verifyContent')(function* verifyContentPage(
  channel: StorefrontChannelRequestContext,
  resource: Extract<Found['target'], { kind: 'CONTENT' }>,
  query: Pick<StorefrontAddressQuery, 'marketId' | 'refused' | 'verifiedContent'>,
  language: string,
) {
  const { contentId, contentScope, productId, useKey } = resource;
  const decoded = Schema.decodeUnknownOption(StorefrontContentReadQuerySchema)({
    ...query,
    contentId,
    contentScope,
    language,
  });
  if (Option.isNone(decoded)) {
    return yield* channel.refuse(unavailable);
  }
  const verified = query.verifiedContent;
  const content =
    verified?.language === language
      ? verified
      : yield* productId === undefined
          ? answerRead({ params: { useKey }, query: decoded.value }, channel, query.refused)
          : answerProductRead({ params: { productId, useKey }, query: decoded.value }, channel, query.refused);
  const { subject } = content;
  if (
    content.contentId !== contentId ||
    content.language !== language ||
    content.useKey !== useKey ||
    (subject === undefined ? productId !== undefined : !('productId' in subject) || subject.productId !== productId)
  ) {
    return yield* channel.refuse(unavailable);
  }
  return ['PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE'].includes(content.kind) ? content : undefined;
});

const marketMatches = (requested: string | undefined, verified: string) =>
  requested === undefined || requested === verified;

const discloseAddress = Effect.fn('Storefront.disclose')(function* disclose(
  channel: StorefrontChannelRequestContext,
  address: Omit<Extract<StorefrontAddressResponse, { _tag: 'FOUND' }>, 'language'>,
  query: StorefrontAddressQuery,
  route: AddressRoute,
) {
  const { language, marketId } = query;
  const market = marketId === undefined ? {} : { marketId };
  const resource = address.target;
  if (resource.kind === 'PRODUCT_CATEGORY') {
    return yield* maskPath(channel, query, route);
  }
  if (resource.kind === 'PRODUCT') {
    const verified = query.verifiedProduct;
    const { marketId: verifiedMarket, product } =
      verified?.product.locale === route.catalogLocale
        ? verified
        : yield* readVisibleProduct(channel, {
            ...market,
            locale: route.catalogLocale,
            productId: resource.productId,
          });
    if (
      !marketMatches(marketId, verifiedMarket) ||
      product.productId !== resource.productId ||
      product.locale !== route.catalogLocale
    ) {
      return yield* channel.refuse(unavailable);
    }
    if (product.translationStatus !== 'PRESENT' || product.name === undefined) {
      return yield* maskPath(channel, query, route, 'PRODUCT');
    }
    const result = { ...address, language, product: yield* publicDetail(channel, product) };
    const selected = query.variantId ?? query.hintVariantId;
    if (selected === undefined) {
      return result;
    }
    const present = product.variants.some((v) => v.variantId === selected);
    if (query.variantId !== undefined) {
      return present ? { ...result, variantId: selected } : yield* maskPath(channel, query, route, 'PRODUCT');
    }
    return { ...result, navigationHint: present ? 'APPLIED' : 'NOT_APPLIED' } satisfies StorefrontAddressResponse;
  }
  if (resource.kind === 'CONTENT') {
    const content = yield* verifyContent(channel, resource, query, language);
    if (content === undefined) {
      return yield* maskPath(channel, query, route, resource.productId === undefined ? 'CONTENT' : 'BOTH');
    }
    return { ...address, content, language };
  }
  if (query.uses.length > 0) {
    const homepage = yield* Effect.forEach(
      query.uses,
      Effect.fnUntraced(function* requiredText({ contentScope, useKey }) {
        const content = yield* answerRead(
          { params: { useKey }, query: { ...market, contentScope, language } },
          channel,
          query.refused,
        );
        if (content.language !== language || content.useKey !== useKey || content.subject !== undefined) {
          return yield* channel.refuse(unavailable);
        }
        return { content, contentScope };
      }),
      { concurrency: 1 },
    );
    return { ...address, language, texts: homepage };
  }
  return { ...address, language } satisfies StorefrontAddressResponse;
});

type Found = Extract<StorefrontAddressResponse, { _tag: 'FOUND' }>;
type Alternatives = NonNullable<Found['alternates']>;

const publicUrl = ({ host, path }: { readonly host: string; readonly path: string }) =>
  (host === 'localhost' ? 'http://' : 'https://') + host + path;

const checkAlternates = Effect.fn('Storefront.checkAlternates')(function* verify(
  channel: StorefrontChannelRequestContext,
  binding: StorefrontHostBindingsResponse,
  query: StorefrontAddressQuery,
  primary: Found,
  candidates: Alternatives['entries'] | undefined,
) {
  const { revision, target } = primary;
  const incomplete = (status: 'UNAVAILABLE' | 'LIMIT_REACHED'): Alternatives => ({ entries: [], revision, status });
  if (candidates === undefined) {
    return incomplete('UNAVAILABLE');
  }
  // Each required text costs one publication and at most two visibility reads.
  // Reserve two calls for the primary's optional link batch.
  const uses = target.kind === 'HOMEPAGE' ? query.uses.length : 0;
  if (candidates.length > MAXIMUM_ADDRESS_ALTERNATES || uses * (1 + candidates.length) > 15) {
    return incomplete('LIMIT_REACHED');
  }
  if (new Set([primary.language, ...candidates.map((entry) => entry.language)]).size !== candidates.length + 1) {
    return incomplete('UNAVAILABLE');
  }
  const finishBy = yield* finishByOf(query.operationKey ?? operations[query.kind], channel.startedAtMillis).pipe(
    Effect.orElseSucceed(() => 0),
  );
  const remaining = finishBy - (yield* Clock.currentTimeMillis);
  if (remaining <= 0) {
    return incomplete('UNAVAILABLE');
  }
  return yield* Effect.forEach(
    candidates,
    Effect.fnUntraced(function* check(entry) {
      const { host, language } = entry;
      const route = binding.routing?.languages.find((item) => item.language === language);
      if (route === undefined || !binding.hosts.some((item) => item.host === host)) {
        return yield* channel.refuse(unavailable);
      }
      const address = { ...entry, _tag: 'FOUND', disposition: 'CANONICAL', revision, target } as const;
      const { path: _path, ...selection } = query;
      const answer = yield* discloseAddress(channel, address, { ...selection, language }, route).pipe(
        Effect.catchIf(hidden, () => Effect.succeed(unknownAddress)),
      );
      return Predicate.isTagged(answer, 'FOUND') ? Option.some({ ...entry, url: publicUrl(entry) }) : Option.none();
    }),
    { concurrency: 2 },
  ).pipe(
    Effect.map((verified): Alternatives => ({
      entries: verified.flatMap(Option.toArray),
      revision,
      status: 'COMPLETE',
    })),
    Effect.catch((error) =>
      Effect.succeed(incomplete(error.code === 'REQUEST_LIMIT_EXCEEDED' ? 'LIMIT_REACHED' : 'UNAVAILABLE')),
    ),
    Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.succeed(incomplete('UNAVAILABLE')) }),
  );
});

const redirectOnly = (primary: Found): StorefrontAddressResponse => {
  if (primary.disposition === 'CANONICAL') {
    return unknownAddress;
  }
  return {
    _tag: 'REDIRECT',
    canonicalUrl: publicUrl(primary),
    disposition: primary.disposition,
    host: primary.host,
    language: primary.language,
    path: primary.path,
    revision: primary.revision,
  } satisfies StorefrontAddressResponse;
};
const permitsAlias = (disposition: string, query: StorefrontAddressQuery & { readonly primaryOnly?: boolean }) =>
  disposition !== 'CANONICAL' && query.path !== undefined && query.primaryOnly !== true;

// A known resource read cannot be answered by a different resource, even of the same kind.
const matchesReference = (reference: string | undefined, target: Found['target']) => {
  if (reference === undefined) {
    return true;
  }
  const requested = decodeTargetReference(reference);
  if (Option.isNone(requested)) {
    return false;
  }
  const expected = requested.value;
  if (expected.kind === 'PRODUCT') {
    return target.kind === 'PRODUCT' && target.productId === expected.productId;
  }
  if (expected.kind === 'CONTENT') {
    return (
      target.kind === 'CONTENT' &&
      target.contentId === expected.contentId &&
      target.useKey === expected.useKey &&
      target.contentScope === expected.scope.kind &&
      (expected.subject === undefined
        ? target.productId === undefined
        : expected.subject.kind === 'PRODUCT' && target.productId === expected.subject.id)
    );
  }
  return target.kind === 'HOMEPAGE' && expected.kind === 'HOMEPAGE';
};

const resolveAddress = Effect.fn('Storefront.resolvePage')(function* resolve(
  query: StorefrontAddressQuery & {
    readonly bindingSnapshot: string;
    readonly host: string;
    readonly primaryOnly?: boolean;
  },
  channel: StorefrontChannelRequestContext,
) {
  const { host, language, path } = query;
  const selector =
    path === undefined
      ? ({ _tag: 'TARGET', reference: query.resource ?? '' } as const)
      : ({ _tag: 'ADDRESS', host, path } as const);
  const delegation = yield* channel.delegate('storefront-registry', 'tenant');
  const lookup = { channel: channel.channel, language, selector };
  const answer = yield* callStorefrontOwner(
    channel,
    executeStorefrontApplicationHostsWithAuthorization(
      { lookup: { ...lookup, alternates: query.primaryOnly !== true } },
      Redacted.value(delegation.authorization),
      channel.correlationId,
      { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
    ),
  );
  const binding = projectHostBindings(answer, channel);
  if (Result.isFailure(binding)) {
    return yield* channel.refuse(binding.failure);
  }
  if (answer.outcome !== 'BOUND' || answer.address === undefined) {
    return yield* channel.refuse(unavailable);
  }
  if (query.bindingSnapshot !== (yield* bindingSnapshotOf(binding.success, channel))) {
    return yield* channel.refuse({ code: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' });
  }
  const route = binding.success.routing?.languages.find((entry) => entry.language === language);
  if (route === undefined || !binding.success.hosts.some((h) => h.host === host)) {
    return unknownAddress;
  }
  const { address } = answer;
  if (!Predicate.isTagged(address, 'FOUND')) {
    return Predicate.isTagged(address, 'UNKNOWN') ? yield* maskPath(channel, query, route) : address;
  }
  if (address.target.kind !== query.kind && !permitsAlias(address.disposition, query)) {
    return yield* maskPath(channel, query, route);
  }
  if (
    !matchesReference(query.resource, address.target) ||
    !binding.success.hosts.some((h) => h.host === address.host)
  ) {
    return yield* channel.refuse(unavailable);
  }
  const { alternates, ...base } = address;
  const primary = yield* discloseAddress(channel, base, query, route).pipe(
    Effect.catchIf(hidden, (problem) => {
      if (problem.code === 'PRODUCT_NOT_FOUND_OR_VISIBLE') {
        return maskPath(channel, query, route, 'PRODUCT');
      }
      const checked = address.target.kind === 'CONTENT' && address.target.productId !== undefined ? 'BOTH' : 'CONTENT';
      return maskPath(channel, query, route, checked);
    }),
  );
  if (!Predicate.isTagged(primary, 'FOUND')) {
    return primary;
  }
  if (primary.target.kind !== query.kind) {
    return redirectOnly(primary);
  }
  if (query.primaryOnly === true) {
    return primary;
  }
  return {
    ...primary,
    alternates: yield* checkAlternates(channel, binding.success, query, primary, alternates),
    canonicalUrl: publicUrl(primary),
  };
});

const routeForPath = (languages: readonly AddressRoute[], path: string) => {
  const segment = path.split('/')[1] ?? '';
  const prefixed = languages.find((route) => route.urlSegment === segment);
  if (prefixed !== undefined) {
    return { language: prefixed.language, path };
  }
  const fallback = languages.find((route) => route.urlSegment === undefined);
  if (fallback === undefined) {
    return null;
  }
  const known = new Set(languages.map(({ language }) => (language.split('-')[0] ?? language).toLowerCase()));
  if (
    !new Set(languages.flatMap(({ namespaces }) => Object.values(namespaces))).has(segment) &&
    isLanguageTag(segment, known)
  ) {
    const remainder = path.slice(segment.length + 1) || '/';
    if (segment !== fallback.language || languages.some((r) => r.urlSegment === remainder.split('/')[1])) {
      return null;
    }
    return { language: fallback.language, path: remainder };
  }
  return { language: fallback.language, path };
};

/**
 * The page with the optional notes its owners could prove. The primary already proved product visibility, and a note
 * cannot make a missing translation public. A note answered as not found or not translated is left out; that includes
 * a configuration conflict and Content's 422, which reach the edge as `CONTENT_NOT_FOUND`. Any other failure does not say
 * the note is absent, so the Product states that optional Content is unavailable (#1422).
 */
const readProductTexts = Effect.fn('Storefront.productTexts')(function* productTexts(
  page: Found,
  uses: StorefrontAddressQuery['uses'],
  refused: RefusedContentContexts,
  marketId: string,
  channel: StorefrontChannelRequestContext,
  finishBy: number | undefined,
) {
  if (page.target.kind !== 'PRODUCT' || page.product === undefined || uses.length === 0 || finishBy === undefined) {
    return page;
  }
  const product = {
    marketId,
    productId: page.target.productId,
    variantIds: new Set(page.product.variants.map(({ variantId }) => variantId)),
  };
  const notes = yield* Effect.forEach(
    uses,
    Effect.fnUntraced(function* note({ contentScope, useKey }) {
      const remaining = yield* remainingUntil(finishBy);
      if (remaining === 0 || refused.has(contentScope)) {
        return Option.none();
      }
      return yield* readVisibleProductText(
        channel,
        { contentScope, language: page.language, marketId },
        product,
        useKey,
      ).pipe(
        Effect.map((content) => Option.some([{ content, contentScope }])),
        Effect.catch((error) => {
          if (Predicate.isTagged(error, 'ContentContextRefused')) {
            error.recordIn(refused);
            return Effect.succeedNone;
          }
          return Effect.succeed(hidden(error) ? Option.some([]) : Option.none());
        }),
        Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.succeedNone }),
      );
    }),
    { concurrency: 2 },
  );
  // A refusal also invalidates texts that completed before it or were still in flight.
  const texts = notes.flatMap((note) =>
    Option.getOrElse(note, () => []).filter(({ contentScope }) => !refused.has(contentScope)),
  );
  return notes.every(Option.isSome)
    ? { ...page, texts }
    : {
        ...page,
        product: {
          ...page.product,
          notices: [...page.product.notices, storefrontNotice('OPTIONAL_CONTENT_UNAVAILABLE')],
        },
        texts,
      };
});
const resourceServices = {
  currentBinding,
  loadContext,
  readProductTexts,
  resolveAddress,
  withContentLinks,
  withProductLinks,
};
export class ResourceServices extends Context.Service<ResourceServices, typeof resourceServices>()(
  '@app/commerce-storefront-api/api/application/read-page/ResourceServices',
) {
  static readonly live = Layer.succeed(ResourceServices, resourceServices);
}

/** Resolve self links within the authenticated application, using only its approved language mapping. */
const identifierAddress = Effect.fn('Storefront.identifierAddress')(function* identifierAddress(
  selection: {
    readonly kind: 'PRODUCT' | 'CONTENT';
    readonly language?: string;
    readonly locale?: string;
    readonly marketId?: string;
    readonly operationKey?: 'contents.product-read';
    readonly resource: string;
    readonly verifiedContent?: StorefrontContent;
    readonly verifiedProduct?: NonNullable<StorefrontAddressQuery['verifiedProduct']>;
  },
  channel: StorefrontChannelRequestContext,
) {
  const services = yield* ResourceServices;
  const binding = yield* services.currentBinding(channel);
  const routes =
    binding.routing?.languages.filter((route) =>
      selection.locale === undefined ? route.language === selection.language : route.catalogLocale === selection.locale,
    ) ?? [];
  if (routes.length === 0) {
    return Option.none();
  }
  const [route] = routes;
  if (routes.length !== 1 || route === undefined || binding.routing?.bindingSnapshot === undefined) {
    return yield* channel.refuse({ code: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' });
  }
  const resolved = yield* services.resolveAddress(
    {
      ...selection,
      bindingSnapshot: binding.routing.bindingSnapshot,
      host: route.preferredHost,
      language: route.language,
      uses: [],
    },
    channel,
  );
  if (Predicate.isTagged(resolved, 'UNKNOWN') || Predicate.isTagged(resolved, 'GONE')) {
    return Option.none();
  }
  if (
    !Predicate.isTagged(resolved, 'FOUND') ||
    resolved.canonicalUrl === undefined ||
    resolved.alternates === undefined
  ) {
    return yield* channel.refuse(unavailable);
  }
  return Option.some({ alternates: resolved.alternates, canonicalUrl: resolved.canonicalUrl });
});

export const readIdentifierProduct = Effect.fn('Storefront.readIdentifierProduct')(function* identifierProduct(
  { params, query }: { readonly params: { readonly productId: string }; readonly query: StorefrontProductsDetailQuery },
  channel: StorefrontChannelRequestContext,
) {
  const verifiedProduct = yield* readVisibleProduct(channel, { ...query, productId: params.productId });
  if (
    verifiedProduct.product.productId !== params.productId ||
    verifiedProduct.product.locale !== query.locale ||
    !marketMatches(query.marketId, verifiedProduct.marketId)
  ) {
    return yield* channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' });
  }
  const product = yield* publicDetail(channel, verifiedProduct.product);
  // A product with no requested translation is still the existing noticed answer, never a public destination.
  if (verifiedProduct.product.translationStatus !== 'PRESENT' || verifiedProduct.product.name === undefined) {
    return product;
  }
  const metadata = Option.getOrUndefined(
    yield* identifierAddress(
      {
        kind: 'PRODUCT',
        locale: query.locale,
        marketId: verifiedProduct.marketId,
        resource: `product:${params.productId}`,
        verifiedProduct,
      },
      channel,
    ),
  );
  return metadata === undefined ? product : { ...product, ...metadata };
});

export const withArticleMetadata = Effect.fn('Storefront.articleMetadata')(function* articleMetadata(
  content: StorefrontContent,
  query: typeof StorefrontContentReadQuerySchema.Type,
  channel: StorefrontChannelRequestContext,
) {
  if (!['PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE'].includes(content.kind)) {
    return yield* withProductLinks(content, channel);
  }
  const { subject } = content;
  if (subject !== undefined && !('productId' in subject)) {
    return yield* withProductLinks(content, channel);
  }
  const contentScope = query.contentScope ?? 'TENANT';
  const resource = {
    contentId: content.contentId,
    kind: 'CONTENT' as const,
    scope: { kind: contentScope, ...contentTargetOf(channel, contentScope).context },
    useKey: content.useKey,
  };
  const target = Schema.decodeUnknownOption(ConsumerTargetSchema)(
    subject === undefined ? resource : { ...resource, subject: { id: subject.productId, kind: 'PRODUCT' } },
  );
  if (Option.isNone(target)) {
    return yield* channel.refuse(unavailable);
  }
  const selection = {
    kind: 'CONTENT' as const,
    language: query.language,
    resource: encodeTargetReference(target.value),
    verifiedContent: content,
  };
  const operation =
    subject === undefined ? selection : { ...selection, operationKey: 'contents.product-read' as const };
  const metadata = Option.getOrUndefined(
    yield* identifierAddress(withField(operation, 'marketId', query.marketId), channel),
  );
  const linked = yield* withProductLinks(content, channel, metadata?.alternates.revision);
  return metadata === undefined ? linked : { ...linked, ...metadata };
});

const parseUses = Effect.fn('Storefront.parseUses')(function* parseUses(
  input: string | undefined,
  limit: number,
  channel: StorefrontChannelRequestContext,
) {
  const selectors = input?.split(',') ?? [];
  const uses = Schema.decodeUnknownOption(Schema.Array(homepageUse).check(Schema.isMaxLength(limit)))(
    selectors.map((item) => {
      const separator = item.indexOf(':');
      return separator < 1 ? null : { contentScope: item.slice(0, separator), useKey: item.slice(separator + 1) };
    }),
  );
  if (Option.isNone(uses) || new Set(selectors).size !== selectors.length) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  return uses.value;
});

const pageUses = Effect.fn('Storefront.pageUses')(function* pageUses(
  query: StorefrontPageQuery,
  channel: StorefrontChannelRequestContext,
) {
  if (
    (query.quantity !== undefined && query.variantId === undefined) ||
    (query.variantId !== undefined && query.hintVariantId !== undefined) ||
    (query.path === undefined
      ? query.resource === undefined || query.language === undefined
      : query.resource !== undefined || query.language !== undefined)
  ) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  return {
    homepage: yield* parseUses(query.homepageUses, MAXIMUM_HOMEPAGE_USES, channel),
    product: yield* parseUses(query.productUses, 8, channel),
  };
});

const withPurchase = Effect.fn('Storefront.withPurchase')(function* withPurchase(
  page: Found,
  marketId: string,
  quantity: StorefrontPageQuery['quantity'],
  channel: StorefrontChannelRequestContext,
) {
  const { product, variantId } = page;
  if (product === undefined || variantId === undefined || quantity === undefined || page.disposition !== 'CANONICAL') {
    return page;
  }
  const unitId = product.variants.find((v) => v.variantId === variantId)?.unitId;
  if (unitId === undefined) {
    return page;
  }
  const purchase = { productId: product.productId, quantity, unitId, variantId };
  const finishBy = yield* finishByOf('products.detail', channel.startedAtMillis).pipe(
    Effect.catchTag('ConfigError', () => channel.refuse(unavailable)),
  );
  const { purchasingContext: asked } = yield* purchaseContextFor(channel, marketId, finishBy);
  const purchasingContext = yield* Effect.cached(asked);
  const [priced, available] = yield* Effect.all(
    [
      readOptionalPrice(
        channel,
        purchase,
        purchasingContext.pipe(Effect.map(issuedPriceContext)),
        channel.delegate('pricing'),
        finishBy,
      ),
      // Stock is asked only for the Market the purchasing context was issued for.
      readProductAvailability(channel, purchasingContext, { ...purchase, marketId }, finishBy),
    ],
    { concurrency: 2 },
  );
  return {
    ...page,
    purchase: {
      availability: projectProductAvailabilityAnswer(
        product.productId,
        projectProductAvailability(purchase, available),
      ),
      price: projectProductPrice(product.productId, priced),
    },
  };
});

const optionalHomepage = Effect.fn('Storefront.optionalHomepage')(function* optionalHomepage(
  primary: Found,
  requested: StorefrontPageQuery['includeHomepage'],
  query: Pick<Parameters<typeof resolveAddress>[0], 'bindingSnapshot' | 'host' | 'marketId' | 'refused' | 'uses'>,
  channel: StorefrontChannelRequestContext,
  finishBy: number | undefined,
) {
  if (requested !== 'true' || finishBy === undefined) {
    return null;
  }
  const remaining = yield* remainingUntil(finishBy);
  if (remaining === 0) {
    return null;
  }
  const services = yield* ResourceServices;
  const home = yield* services
    .resolveAddress(
      { ...query, kind: 'HOMEPAGE', language: primary.language, primaryOnly: true, resource: 'homepage' },
      channel,
    )
    .pipe(
      Effect.timeout(remaining),
      Effect.orElseSucceed(() => unknownAddress),
    );
  return Predicate.isTagged(home, 'FOUND') &&
    home.target.kind === 'HOMEPAGE' &&
    home.disposition === 'CANONICAL' &&
    home.revision === primary.revision &&
    home.language === primary.language
    ? { host: home.host, path: home.path }
    : null;
});

const requiredTextRefused = (page: Found, refused: RefusedContentContexts) =>
  (page.target.kind === 'CONTENT' && refused.has(page.target.contentScope)) ||
  (page.target.kind === 'HOMEPAGE' && page.texts?.some(({ contentScope }) => refused.has(contentScope)) === true);

const readResource = Effect.fn('Storefront.readResource')(function* readResource(
  kind: keyof typeof operations,
  query: StorefrontPageQuery,
  channel: StorefrontChannelRequestContext,
) {
  const uses = yield* pageUses(query, channel);
  const services = yield* ResourceServices;
  const binding = yield* services.currentBinding(channel);
  const { host, path } = query;
  const admitted = binding.hosts.find((entry) => entry.host === host);
  if (admitted === undefined) {
    return yield* channel.refuse({ code: 'STOREFRONT_NOT_CURRENT' });
  }
  const { routing } = binding;
  if (routing?.bindingSnapshot === undefined) {
    return yield* channel.refuse({ code: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' });
  }
  const context = yield* services.loadContext({ query }, channel);
  const route = path === undefined ? { language: query.language ?? '' } : routeForPath(routing.languages, path);
  const catalogLocale = routing.languages.find((entry) => entry.language === route?.language)?.catalogLocale;
  const base = { context, hostRevision: admitted.revision, indexable: routing.indexable };
  const localized = catalogLocale === undefined ? base : { ...base, catalogLocale };
  const alternates =
    routing.xDefaultLanguage === undefined ? localized : { ...localized, xDefaultLanguage: routing.xDefaultLanguage };
  const scope =
    routing.variantParameter === undefined ? alternates : { ...alternates, variantParameter: routing.variantParameter };
  if (route === null || context.market === undefined) {
    return { ...scope, page: unknownAddress };
  }
  // The Tenant, seller, Channel and application are fixed for this page, so the scope identifies the exact context.
  const refused: RefusedContentContexts = new Map();
  const pageContext = {
    bindingSnapshot: routing.bindingSnapshot,
    host,
    marketId: context.market.marketId,
    refused,
    uses: uses.homepage,
  };
  const resolved: StorefrontAddressResponse = yield* services.resolveAddress(
    { ...query, ...route, ...pageContext, kind },
    channel,
  );
  if (!Predicate.isTagged(resolved, 'FOUND')) {
    return { ...scope, page: resolved };
  }
  const primary = yield* withPurchase(resolved, context.market.marketId, query.quantity, channel);
  const finishBy =
    primary.target.kind === 'HOMEPAGE'
      ? undefined
      : yield* finishByOf(operations[kind], channel.startedAtMillis).pipe(Effect.orElseSucceed(() => 0));
  const homepage = yield* optionalHomepage(primary, query.includeHomepage, pageContext, channel, finishBy);
  if (requiredTextRefused(primary, refused)) {
    return yield* channel.refuse({ code: 'STOREFRONT_NOT_PERMITTED' });
  }
  const noted: Found = yield* services.readProductTexts(
    primary,
    uses.product,
    refused,
    context.market.marketId,
    channel,
    finishBy,
  );
  const page =
    homepage !== null && !uses.homepage.some(({ contentScope }) => refused.has(contentScope))
      ? { ...noted, homepage }
      : noted;
  if (page.content !== undefined) {
    return {
      ...scope,
      page: { ...page, content: yield* services.withProductLinks(page.content, channel, page.revision) },
    };
  }
  const { texts: entries } = page;
  if (entries === undefined) {
    return { ...scope, page };
  }
  const linked = yield* services.withContentLinks(
    entries.map(({ content }) => content),
    channel,
    page.revision,
    finishBy,
  );
  const texts = entries.map((entry, index) => ({ ...entry, content: linked[index] ?? entry.content }));
  return { ...scope, page: { ...page, texts } };
});

type Operation = ReturnType<typeof readResource>;
type ResourceResult<A> = Effect.Effect<A, Effect.Error<Operation>, Effect.Services<Operation>>;
const isLocalizedProduct = Schema.is(LocalizedProductResponseSchema);
export const readProductDetail: (
  request: { readonly query: typeof LocalizedProductQuerySchema.Type },
  channel: StorefrontChannelRequestContext,
) => ResourceResult<typeof LocalizedProductResponseSchema.Type> = Effect.fn('Storefront.readProductDetail')(
  function* readProductDetail(
    { query }: { readonly query: typeof LocalizedProductQuerySchema.Type },
    channel: StorefrontChannelRequestContext,
  ) {
    const result = yield* readResource('PRODUCT', query, channel);
    if (!isLocalizedProduct(result)) {
      return yield* channel.refuse(unavailable);
    }
    return result;
  },
);

const isLocalizedArticle = Schema.is(LocalizedArticleResponseSchema);
export const readArticle: (
  request: { readonly query: typeof LocalizedArticleQuerySchema.Type },
  channel: StorefrontChannelRequestContext,
) => ResourceResult<typeof LocalizedArticleResponseSchema.Type> = Effect.fn('Storefront.readArticle')(
  function* readArticle(
    { query }: { readonly query: typeof LocalizedArticleQuerySchema.Type },
    channel: StorefrontChannelRequestContext,
  ) {
    const result = yield* readResource('CONTENT', query, channel);
    if (!isLocalizedArticle(result)) {
      return yield* channel.refuse(unavailable);
    }
    return result;
  },
);

const isHomepage = Schema.is(HomepageResponseSchema);
export const readHomepage: (
  request: { readonly query: typeof HomepageQuerySchema.Type },
  channel: StorefrontChannelRequestContext,
) => ResourceResult<typeof HomepageResponseSchema.Type> = Effect.fn('Storefront.readHomepage')(function* readHomepage(
  { query }: { readonly query: typeof HomepageQuerySchema.Type },
  channel: StorefrontChannelRequestContext,
) {
  const result = yield* readResource('HOMEPAGE', query, channel);
  if (!isHomepage(result)) {
    return yield* channel.refuse(unavailable);
  }
  return result;
});
