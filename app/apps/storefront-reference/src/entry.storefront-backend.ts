import { answerAccount } from './bff/search-account.ts';
import { accountPath } from './search/account-wire.ts';
import type { ConnectionValue, StorefrontDeploymentValue } from '@app/storefront-foundation/host/deployment';
import { normalizeRequestPath } from '@app/storefront-foundation/address';
import {
  answer,
  CsrfTokens,
  selectionOfCookie,
  sessionOfCookie,
  visitorSelection,
} from '@app/storefront-foundation/bff';
import {
  CallLimits,
  D24DisclosureGate,
  D24HostAdmission,
  D24Reader,
  RetailPriceReads,
  readLocalizedResource,
  resourceOperation,
  StorefrontOwnerFacts,
  StorefrontTokenProvider,
  withNewD24Page,
} from '@app/storefront-foundation/d24';
import {
  connectionLayer,
  StorefrontConnection,
  StorefrontDeployment,
} from '@app/storefront-foundation/host/deployment';
import { normalizeHost, isApprovedHost } from '@app/storefront-foundation/host';
import { categoryPageUnavailable, isQuantity } from '@app/storefront-foundation/render';
import type { OwnerFactsError } from '@app/storefront-foundation/resolution';
import { registryPageLayer, resolutionOfOwnerFailure } from '@app/storefront-foundation/resolution';
import { Clock, Context, Duration, Effect, Layer, Option, Predicate, Result, Schema } from 'effect';
import { Digest, Kdf, Mac, SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { storefrontMediaDelivery } from './bff/core-media-public.ts';
import { answerSitemapRelay, SitemapRelays } from './bff/sitemap-relay.ts';
import { askedQuantityOf } from './bff/purchase-response.ts';
import { StorefrontSecurity } from './bff/storefront-security.ts';
import { checkStorefrontStartup } from './bff/startup-checks.ts';
import { exemptionOf, guardStorefrontRequest, redactMonitors, serveAsset } from './bff/storefront-guard.ts';
import type { GuardContext } from './bff/storefront-guard.ts';

// Only transport, credential caches and call limits have process lifetime.
const local = (url: string) => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);

export const storefrontServerLayer = D24Reader.connectionLayer.pipe(
  Layer.provideMerge(CallLimits.layer),
  Layer.provideMerge(StorefrontTokenProvider.connectionLayer),
  Layer.provideMerge(
    Layer.mergeAll(
      connectionLayer,
      StorefrontSecurity.layer,
      FetchHttpClient.layer,
      Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' }),
      SecureRandom.layerWebCrypto,
      Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
      Kdf.layerWebCrypto,
      Digest.layerWebCrypto,
    ),
  ),
);

const pageServices = Layer.mergeAll(
  registryPageLayer,
  D24HostAdmission,
  SitemapRelays.layer,
  categoryPageUnavailable,
  storefrontMediaDelivery,
  RetailPriceReads.layer,
  CsrfTokens.layer,
).pipe(Layer.provideMerge(D24DisclosureGate), Layer.provideMerge(StorefrontOwnerFacts.layer));

const usableOrigins = (hosts: readonly { readonly host: string }[], profile: ConnectionValue['profile']) =>
  !hosts.some(({ host }) => host === 'localhost') || (local(profile.d24.apiBaseUrl) && local(profile.d24.tokenUrl));
const validVariant = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
const pageQuery = (profile: ConnectionValue['profile'], request: Request) => {
  const stated = request.headers.get(profile.ingress.hostSource === 'HOST' ? 'host' : 'x-forwarded-host');
  if (stated === null || !/^\p{ASCII}+$/u.test(stated)) {
    return 404;
  }
  const host = normalizeHost(stated);
  if (Result.isFailure(host)) {
    return 404;
  }
  if (!isApprovedHost(profile, host.success)) {
    return 404;
  }
  const url = new URL(request.url);
  const normalized = normalizeRequestPath(url.pathname);
  if (normalized.outcome !== 'NORMALIZED') {
    return 400;
  }
  const visitor = selectionOfCookie(request.headers.get('cookie'));
  const selection =
    visitor?.sellingLegalEntityId === profile.d24.sellingLegalEntityId && visitor !== undefined
      ? visitor
      : visitorSelection(profile.d24);
  const base = { host: host.success, path: normalized.path, ...selection };
  const uses = profile.contentUses.homepage.map(({ scope, useKey }) => `${scope.kind}:${useKey}`);
  const query = uses.length === 0 ? base : { ...base, homepageUses: [...new Set(uses)].join(',') };
  const operation = resourceOperation(profile, normalized.path);
  if (operation === 'contents.list') {
    return query;
  }
  const detail = { ...query, includeHomepage: 'true' } as const;
  if (operation === 'contents.read') {
    return detail;
  }
  const notes = profile.contentUses.product.map(({ scope, useKey }) => `${scope.kind}:${useKey}`);
  const product = notes.length === 0 ? detail : { ...detail, productUses: [...new Set(notes)].slice(0, 8).join(',') };
  const values = url.searchParams.getAll(profile.queryClasses.variantParameter);
  const [variantId] = values;
  if (values.length !== 1 || !validVariant(variantId)) {
    return product;
  }
  const exact = { ...product, variantId };
  const signedIn = Option.isSome(sessionOfCookie(request.headers.get('cookie')));
  const quantity = askedQuantityOf(request.headers) ?? '1';
  return signedIn || !isQuantity(quantity) ? exact : { ...exact, quantity };
};
const fetchPage = Effect.fn('StorefrontServer.fetchPage')(function* fetchPage(
  input: Exclude<ReturnType<typeof pageQuery>, number>,
  profile: ConnectionValue['profile'],
) {
  return yield* readLocalizedResource(profile, input).pipe(
    Effect.map((reply) => (reply.outcome === 'ANSWER' ? Option.some(reply.value) : Option.none())),
    withNewD24Page(4),
    Effect.timeoutOption('10 seconds'),
    Effect.map(Option.flatten),
    Effect.result,
  );
});
const pageFailureStatus = (error: OwnerFactsError) =>
  Predicate.isTagged(error, 'OwnerConfigurationError') &&
  error.ownerCode === 'STOREFRONT_NOT_CURRENT' &&
  error.storefrontLifecycle === undefined
    ? 404
    : 503;
const isAsset = (profile: ConnectionValue['profile'], request: Request) =>
  (request.method === 'GET' || request.method === 'HEAD') &&
  exemptionOf(profile, new URL(request.url).pathname) === 'ASSET';

export const serveStorefrontRequest = Effect.fn('StorefrontServer.request')(function* serve(
  context: GuardContext,
  next: Parameters<typeof guardStorefrontRequest>[1],
) {
  const started = yield* Clock.monotonicTimeNanos;
  const { credentials, profile } = yield* StorefrontConnection;
  const monitors = context.get('monitors');
  if (monitors !== undefined) {
    redactMonitors(monitors, [credentials.clientId, credentials.clientSecret]);
  }
  const request = context.req.raw;
  if (isAsset(profile, request)) {
    return yield* serveAsset(context, next);
  }
  const security = yield* StorefrontSecurity;
  const refuse = (status: number) => Option.some(answer(context.req.raw.method, status, {}, security));
  const query = pageQuery(profile, request);
  if (Predicate.isNumber(query)) {
    return refuse(query);
  }
  // Session revocation must still run when catalog resolution is down.
  if (new URL(request.url).pathname === accountPath) {
    return Option.some(yield* answerAccount(profile, request).pipe(withNewD24Page(3)));
  }
  const outcome = yield* fetchPage(query, profile);
  if (Result.isFailure(outcome)) {
    const { diagnostic } = resolutionOfOwnerFailure(outcome.failure);
    yield* Effect.logWarning('Storefront page read failed', {
      ownerCode: outcome.failure.ownerCode,
      reason: diagnostic?.reason,
    });
    return outcome.failure.pipe(pageFailureStatus, refuse);
  }
  const result = outcome.success;
  if (Option.isNone(result)) {
    return refuse(503);
  }
  const { indexable, variantParameter } = result.value;
  if (result.value.context.channel !== profile.d24.channel || !usableOrigins(profile.approvedHosts, profile)) {
    return refuse(503);
  }
  if (variantParameter !== undefined && variantParameter !== profile.queryClasses.variantParameter) {
    return refuse(503);
  }
  const deployment: StorefrontDeploymentValue = {
    credentials,
    profile: { ...profile, indexable },
    requestHost: query.host,
    response: result.value,
  };
  const response = yield* Effect.scoped(
    Effect.gen(function* page() {
      const services = yield* Layer.build(
        pageServices.pipe(Layer.provideMerge(Layer.succeed(StorefrontDeployment, deployment))),
      );
      // The disclosure read can take longer for a hidden Product. Give the gate only the remaining
      // part of this request's 404 floor. It accounts for its own work and delays only a 404.
      const elapsed = Duration.nanos((yield* Clock.monotonicTimeNanos) - started);
      const notFoundFloor = Duration.subtract(security.notFoundFloor ?? Duration.zero, elapsed);
      return yield* checkStorefrontStartup.pipe(
        Effect.andThen(indexable ? answerSitemapRelay(context.req.raw) : Effect.succeed(Option.none<Response>())),
        Effect.flatMap((relay) =>
          Option.isSome(relay) ? Effect.succeed(relay) : guardStorefrontRequest(context, next),
        ),
        Effect.provideContext(Context.add(services, StorefrontSecurity, { ...security, notFoundFloor })),
      );
    }),
  ).pipe(Effect.orElseSucceed(() => refuse(503)));
  if (!indexable && Option.isNone(response)) {
    context.res.headers.set('x-robots-tag', 'noindex');
  }
  return response;
});
