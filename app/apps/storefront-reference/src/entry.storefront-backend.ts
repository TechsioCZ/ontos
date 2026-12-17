import type { ConnectionValue } from '@app/storefront-foundation/host/deployment';
import { normalizeRequestPath } from '@app/storefront-foundation/address';
import { answer, CsrfTokens, selectionOfCookie, visitorSelection } from '@app/storefront-foundation/bff';
import {
  CallLimits,
  D24DisclosureGate,
  D24HostAdmission,
  D24Reader,
  RetailPriceReads,
  StorefrontOwnerFacts,
  StorefrontTokenProvider,
  withNewD24Page,
} from '@app/storefront-foundation/d24';
import {
  connectionLayer,
  StorefrontConnection,
  StorefrontDeployment,
} from '@app/storefront-foundation/host/deployment';
import { normalizeHost, StorefrontDeploymentProfileSchema } from '@app/storefront-foundation/host';
import { categoryPageUnavailable, mediaDeliveryBlocked } from '@app/storefront-foundation/render';
import type { OwnerFactsError } from '@app/storefront-foundation/resolution';
import { registryPageLayer, resolutionOfOwnerFailure } from '@app/storefront-foundation/resolution';
import { Effect, Layer, Option, Predicate, Result, Schema } from 'effect';
import { Digest, Kdf, Mac, SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { answerSitemapRelay, SitemapRelays } from './bff/sitemap-relay.ts';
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
  mediaDeliveryBlocked,
  RetailPriceReads.layer,
  CsrfTokens.layer,
).pipe(Layer.provideMerge(D24DisclosureGate), Layer.provideMerge(StorefrontOwnerFacts.layer));

const usableOrigins = (hosts: readonly { readonly host: string }[], profile: ConnectionValue['profile']) =>
  !hosts.some(({ host }) => host === 'localhost') || (local(profile.d24.apiBaseUrl) && local(profile.d24.tokenUrl));
const pageQuery = (profile: ConnectionValue['profile'], request: Request) => {
  const stated = request.headers.get(profile.ingress.hostSource === 'HOST' ? 'host' : 'x-forwarded-host');
  if (stated === null || !/^\p{ASCII}+$/u.test(stated)) {
    return 404;
  }
  const host = normalizeHost(stated);
  if (Result.isFailure(host)) {
    return 404;
  }
  const normalized = normalizeRequestPath(new URL(request.url).pathname);
  if (normalized.outcome !== 'NORMALIZED') {
    return 400;
  }
  const visitor = selectionOfCookie(request.headers.get('cookie'));
  const selection =
    visitor?.sellingLegalEntityId === profile.d24.sellingLegalEntityId && visitor !== undefined
      ? visitor
      : visitorSelection(profile.d24);
  const notes = profile.contentUses.product.map(({ scope, useKey }) => `${scope.kind}:${useKey}`);
  const base = { host: host.success, includeHomepage: 'true', path: normalized.path, ...selection } as const;
  const page = notes.length === 0 ? base : { ...base, productUses: [...new Set(notes)].slice(0, 8).join(',') };
  const uses = profile.contentUses.homepage.map(({ scope, useKey }) => `${scope.kind}:${useKey}`);
  return uses.length === 0 ? page : { ...page, homepageUses: [...new Set(uses)].join(',') };
};
const fetchPage = Effect.fn('StorefrontServer.fetchPage')(function* fetchPage(
  query: Exclude<ReturnType<typeof pageQuery>, number>,
  profile: ConnectionValue['profile'],
) {
  const reader = yield* D24Reader;
  return yield* reader
    .read({
      call: (client) => client.pages.read({ query }),
      context: { application: profile.application, channel: profile.d24.channel },
      operation: 'pages.read',
    })
    .pipe(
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
  const { binding } = result.value;
  if (!binding.hosts.some((entry) => entry.host === query.host)) {
    return refuse(404);
  }
  if (result.value.context.channel !== profile.d24.channel) {
    return refuse(503);
  }
  const { application } = profile;
  if (
    binding.tenantId !== application.tenantId ||
    binding.storefrontAppId !== application.storefrontAppId ||
    binding.storefrontApplicationId !== application.storefrontApplicationId
  ) {
    return refuse(503);
  }
  if (binding.routing === undefined) {
    return refuse(503);
  }
  if (binding.routing.languages.length === 0 || binding.hosts.length === 0) {
    return refuse(404);
  }
  const { indexable, variantParameter, ...routing } = binding.routing;
  if (!usableOrigins(binding.hosts, profile)) {
    return refuse(503);
  }
  const approvedHosts = binding.hosts.map(({ host }) => ({
    host,
    origin: (host === 'localhost' ? 'http://' : 'https://') + host,
  }));
  const decoded = Schema.decodeUnknownOption(StorefrontDeploymentProfileSchema)({
    ...profile,
    ...routing,
    approvedHosts,
    indexable,
    profileVersion: 1,
    queryClasses: { ...profile.queryClasses, variantParameter: variantParameter ?? 'variant' },
  });
  if (Option.isNone(decoded)) {
    return refuse(503);
  }
  const deployment = { credentials, profile: decoded.value, response: result.value };
  const response = yield* Effect.scoped(
    Effect.gen(function* page() {
      const services = yield* Layer.build(
        pageServices.pipe(Layer.provideMerge(Layer.succeed(StorefrontDeployment, deployment))),
      );
      return yield* checkStorefrontStartup.pipe(
        Effect.andThen(indexable ? answerSitemapRelay(context.req.raw) : Effect.succeed(Option.none<Response>())),
        Effect.flatMap((relay) =>
          Option.isSome(relay) ? Effect.succeed(relay) : guardStorefrontRequest(context, next),
        ),
        Effect.provideContext(services),
      );
    }),
  ).pipe(Effect.orElseSucceed(() => refuse(503)));
  if (!indexable && Option.isNone(response)) {
    context.res.headers.set('x-robots-tag', 'noindex');
  }
  return response;
});
