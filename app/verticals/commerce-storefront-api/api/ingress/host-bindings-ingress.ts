import type { StorefrontApplicationHostsResponse } from '@app/storefront-registry-contracts/storefront-application-hosts';
import { executeStorefrontApplicationHostsWithAuthorization } from '@app/storefront-registry-contracts/storefront-application-hosts/client';
import type { StorefrontProblem, StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontHostBindingsResponse,
  StorefrontAddressQuery,
  StorefrontAddressResponse,
} from '@app/commerce-storefront-api-contracts/host-bindings';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { StorefrontContentReadQuerySchema } from '@app/commerce-storefront-api-contracts/contents';
import { answerRead, answerProductRead } from './contents-ingress.ts';
import { finishByOf, readVisibleProduct } from './visible-product.ts';
import { Clock, Predicate, Effect, Redacted, Result, Schema, Option } from 'effect';
import { Digest } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import {
  MAXIMUM_ADDRESS_ALTERNATES,
  StorefrontHostBindingsResponseSchema,
} from '@app/commerce-storefront-api-contracts/host-bindings';
import type { HttpServerRequest } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callStorefrontOwner, publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';

export const hostBindingsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.host-bindings',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

const unavailable: StorefrontProblemCause = { code: 'AUTHORIZATION_UNAVAILABLE' };
const notCurrent: StorefrontProblemCause = { code: 'STOREFRONT_NOT_CURRENT' };

/** The route has no selector, so nothing of the request reaches the owner call; a query it carries is refused. */
interface UnselectedRequest {
  readonly request: HttpServerRequest.HttpServerRequest;
}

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
const bindingSnapshotOf = Effect.fn('HostBindingsIngress.snapshot')(function* snapshot(
  binding: StorefrontHostBindingsResponse,
  channel: StorefrontChannelRequestContext,
) {
  const digest = yield* Digest.Digest;
  const encoded = yield* encodeBinding(binding).pipe(Effect.catchTag('SchemaError', () => channel.refuse(unavailable)));
  const bytes = yield* digest.digest(Digest.sha256, new TextEncoder().encode(encoded));
  return Hex.encode(bytes);
});

/**
 * The Storefront Registry answers the hosts of the application the credential's own client binding names, on every
 * request and without a cache: a host released, or a binding revoked, stops being listed with the next read.
 */
const readHostBindings = Effect.fn('HostBindingsIngress.read')(function* readStorefrontHostBindings(
  { request }: UnselectedRequest,
  channel: StorefrontChannelRequestContext,
) {
  // The route has no selector, and a request that names one is refused as every Content route refuses it.
  const [, query = ''] = request.url.split('?', 2);
  if (new URLSearchParams(query).size > 0) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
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

const selectorOf = ({
  host,
  path,
  target,
}: {
  readonly host: string | undefined;
  readonly path: string | undefined;
  readonly target: string | undefined;
}) => {
  if (target === undefined && host !== undefined && path !== undefined) {
    return { _tag: 'ADDRESS', host, path } as const;
  }
  return target !== undefined && host === undefined && path === undefined
    ? ({ _tag: 'TARGET', reference: target } as const)
    : undefined;
};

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
const maskPath = Effect.fn('HostBindingsIngress.maskPath')(function* maskPath(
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

const verifyContent = Effect.fn('HostBindingsIngress.verifyContent')(function* verifyContentPage(
  channel: StorefrontChannelRequestContext,
  resource: Extract<Found['target'], { kind: 'CONTENT' }>,
  query: Pick<StorefrontAddressQuery, 'marketId'>,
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
  const content = yield* productId === undefined
    ? answerRead({ params: { useKey }, query: decoded.value }, channel)
    : answerProductRead({ params: { productId, useKey }, query: decoded.value }, channel);
  const { subject } = content;
  if (
    content.contentId !== contentId ||
    content.language !== language ||
    content.useKey !== useKey ||
    (subject === undefined ? productId !== undefined : !('productId' in subject) || subject.productId !== productId)
  ) {
    return yield* channel.refuse(unavailable);
  }
  return ['PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE'].includes(content.kind);
});

const discloseAddress = Effect.fn('HostBindingsIngress.disclose')(function* disclose(
  channel: StorefrontChannelRequestContext,
  address: Omit<Extract<StorefrontAddressResponse, { _tag: 'FOUND' }>, 'language'>,
  query: StorefrontAddressQuery,
  route: AddressRoute,
) {
  const { hintVariantId, language, marketId, variantId } = query;
  const market = marketId === undefined ? {} : { marketId };
  const resource = address.target;
  if (
    resource.kind === 'PRODUCT_CATEGORY' ||
    (resource.kind !== 'PRODUCT' && (variantId !== undefined || hintVariantId !== undefined))
  ) {
    return yield* maskPath(channel, query, route);
  }
  if (resource.kind === 'PRODUCT') {
    const { product } = yield* readVisibleProduct(channel, {
      ...market,
      locale: route.catalogLocale,
      productId: resource.productId,
    });
    if (product.productId !== resource.productId || product.locale !== route.catalogLocale) {
      return yield* channel.refuse(unavailable);
    }
    if (product.translationStatus !== 'PRESENT' || product.name === undefined) {
      return yield* maskPath(channel, query, route, 'PRODUCT');
    }
    const selected = variantId ?? hintVariantId;
    if (selected !== undefined) {
      const present = product.variants.some((variant) => variant.variantId === selected);
      if (variantId !== undefined) {
        return present ? { ...address, language, variantId } : yield* maskPath(channel, query, route, 'PRODUCT');
      }
      return {
        ...address,
        language,
        navigationHint: present ? 'APPLIED' : 'NOT_APPLIED',
      } satisfies StorefrontAddressResponse;
    }
  }
  if (resource.kind === 'CONTENT' && !(yield* verifyContent(channel, resource, market, language))) {
    return yield* maskPath(channel, query, route, resource.productId === undefined ? 'CONTENT' : 'BOTH');
  }
  return { ...address, language } satisfies StorefrontAddressResponse;
});

type Found = Extract<StorefrontAddressResponse, { _tag: 'FOUND' }>;
type Alternatives = NonNullable<Found['alternates']>;

const checkAlternates = Effect.fn('HostBindingsIngress.checkAlternates')(function* verify(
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
  if (candidates.length > MAXIMUM_ADDRESS_ALTERNATES) {
    return incomplete('LIMIT_REACHED');
  }
  if (new Set([primary.language, ...candidates.map((entry) => entry.language)]).size !== candidates.length + 1) {
    return incomplete('UNAVAILABLE');
  }
  const finishBy = yield* finishByOf('host-bindings.resolve', channel.startedAtMillis).pipe(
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
      return Predicate.isTagged(answer, 'FOUND') ? Option.some(entry) : Option.none();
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

const resolveAddress = Effect.fn('HostBindingsIngress.resolve')(function* resolve(
  { query, request }: { readonly query: StorefrontAddressQuery; readonly request: HttpServerRequest.HttpServerRequest },
  channel: StorefrontChannelRequestContext,
) {
  const { host, language, path, target } = query;
  const params = new URLSearchParams(request.url.split('?')[1]);
  const keys = new Set([
    'host',
    'path',
    'target',
    'language',
    'marketId',
    'variantId',
    'hintVariantId',
    'bindingSnapshot',
    'alternates',
  ]);
  if ([...params.keys()].some((key) => !keys.has(key) || params.getAll(key).length !== 1)) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  const selector = selectorOf({ host, path, target });
  if (selector === undefined || (query.variantId !== undefined && query.hintVariantId !== undefined)) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  const delegation = yield* channel.delegate('storefront-registry', 'tenant');
  const lookup = { channel: channel.channel, language, selector };
  const answer = yield* callStorefrontOwner(
    channel,
    executeStorefrontApplicationHostsWithAuthorization(
      { lookup: query.alternates === 'true' ? { ...lookup, alternates: true } : lookup },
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
  if (
    query.bindingSnapshot !== undefined &&
    query.bindingSnapshot !== (yield* bindingSnapshotOf(binding.success, channel))
  ) {
    return yield* channel.refuse({ code: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' });
  }
  const route = binding.success.routing?.languages.find((entry) => entry.language === language);
  if (route === undefined || (host !== undefined && !binding.success.hosts.some((h) => h.host === host))) {
    return unknownAddress;
  }
  const { address } = answer;
  if (!Predicate.isTagged(address, 'FOUND')) {
    return Predicate.isTagged(address, 'UNKNOWN') ? yield* maskPath(channel, query, route) : address;
  }
  if (!binding.success.hosts.some((h) => h.host === address.host)) {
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
  if (query.alternates !== 'true' || !Predicate.isTagged(primary, 'FOUND')) {
    return primary;
  }
  return { ...primary, alternates: yield* checkAlternates(channel, binding.success, query, primary, alternates) };
});

export const hostBindingsChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'host-bindings',
  (handlers) =>
    handlers
      .handle('resolve', publicRead({ channels: ['B2C'], routeKey: 'host-bindings.resolve' }, resolveAddress))
      .handle('read', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'host-bindings.read' }, readHostBindings)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(hostBindingsChannelEntrypoint)));
