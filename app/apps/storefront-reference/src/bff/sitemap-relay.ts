import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { PublicDocumentKeySchema } from './public-document.ts';
import {
  SITEMAP_RELAY_CONTRACT,
  SITEMAP_RELAY_INDEX_FILE,
  SITEMAP_RELAY_STATEMENT_FILE,
  SitemapRelayPartFileSchema,
  SitemapRelayStatementSchema,
  sitemapRelayDirectory,
} from './storefront-relay.ts';
import { applySafeHeaders } from '@app/storefront-foundation/bff';
import { HostAdmission, resolveIngress } from '@app/storefront-foundation/host';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { applicationIdentityEquivalence, NormalizedHostSchema } from '@app/storefront-url-contracts';
import type { NormalizedHost } from '@app/storefront-url-contracts';
import { Config, Context, Duration, Effect, Layer, Option, Predicate, Redacted, Result, Schema, Stream } from 'effect';
import { Digest } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { FetchHttpClient, HttpClient } from 'effect/http';

import { RETRY_HEADROOM } from './page-call-budget.ts';
import { withRequestIdentity } from './request-identity-seam.ts';
import { StorefrontStartupRefusedError } from './startup-refused-error.ts';
import { StorefrontSecurity } from './storefront-security.ts';

/*
 * The application's own address of a published sitemap (D27, the relay contract of
 * `./storefront-relay.ts`). Each request is passed through to the publication's public
 * address with its conditional header and nothing else, the answer is streamed back as it comes and nothing of it is
 * kept, so what the publication stops serving stops here with the next request. It is served only on a host the
 * Storefront Registry currently binds to this application, beside the statement of what is relayed and the `robots.txt`
 * that names the index.
 */

/** The relays of the deployment as JSON: `[{"host","pathPrefix","documentUrl"}]`; absent means it relays no sitemap. */
export const SITEMAP_RELAYS_ENV = 'ONTOS_STOREFRONT_SITEMAP_RELAYS';

const DOCUMENT_PATH = /^\/(?:[^/?#]+\/)*channel-publication\/public\/(?<key>[^/?#]+)$/u;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]', 'localhost']);
const PATH_PREFIX = /^(?:\/|(?:\/(?!\.{1,2}(?:\/|$))[^\s#/?\\]+)+)$/u;
const ROBOTS_PATH = '/robots.txt';
const UPSTREAM_TIMEOUT = Duration.seconds(10);
/** The answers of the publication that are passed on; anything else is a temporary refusal of the application's own. */
const PASSED_STATUSES: ReadonlySet<number> = new Set([200, 304, 404, 503]);
const CACHE_CONTROL = 'cache-control';
const PASSED_HEADERS = [CACHE_CONTROL, 'content-length', 'content-type', 'etag'] as const;

const isKey = Schema.is(PublicDocumentKeySchema);
const isPartFile = Schema.is(SitemapRelayPartFileSchema);

/** The public key of a publication's public document address; none for any other address. */
const documentKeyOf = (address: string): string | undefined => {
  const url = URL.parse(address);
  if (
    url === null ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) ||
    url.username !== '' ||
    url.password !== '' ||
    /[?#]/u.test(address)
  ) {
    return undefined;
  }
  const key = DOCUMENT_PATH.exec(url.pathname)?.groups?.['key'];
  return key !== undefined && isKey(key) ? key : undefined;
};

const StatedRelaysSchema = Schema.Array(
  Schema.Struct({
    documentUrl: Schema.String.check(
      Schema.makeFilter((address) =>
        documentKeyOf(address) === undefined ? 'Expected the public document address of a publication' : undefined,
      ),
    ),
    host: NormalizedHostSchema,
    pathPrefix: Schema.String.check(Schema.isMaxLength(2048), Schema.isPattern(PATH_PREFIX)),
  }),
).check(
  Schema.makeFilter((relays) =>
    new Set(relays.map(({ host, pathPrefix }) => `${host} ${pathPrefix}`)).size === relays.length
      ? undefined
      : 'A site scope relays one sitemap',
  ),
);

export interface SitemapRelay {
  /** The path of the scope's directory, ending with `/`. */
  readonly directory: string;
  readonly documentKeyDigest: string;
  /** Holds the public key, so it is never written to a log. */
  readonly documentUrl: Redacted.Redacted;
  readonly host: NormalizedHost;
  readonly pathPrefix: string;
}

const refused = (reason: string) =>
  new StorefrontStartupRefusedError({ message: `The sitemap relays ${SITEMAP_RELAYS_ENV} ${reason}` });

/** The relays stated by the deployment, checked once when the server starts. */
const statedRelays = Effect.fn('SitemapRelays.stated')(function* readRelays(profile: StorefrontDeploymentProfile) {
  const stated = yield* Config.option(Config.Redacted(SITEMAP_RELAYS_ENV));
  if (Option.isNone(stated) || Redacted.value(stated.value).trim() === '') {
    return [];
  }
  // The mismatch is not repeated: it would carry the public key.
  const relays = yield* stated.value.pipe(
    Redacted.value,
    Schema.decodeEffect(Schema.fromJsonString(StatedRelaysSchema), { onExcessProperty: 'error' }),
    Effect.catchTag('SchemaError', () => refused('are not a list of relays')),
  );
  // The Registry can release a host between requests. A stale deployment entry must
  // neither authorize that host nor disable independent scopes on remaining hosts.
  const digests = yield* Digest.Digest;
  return yield* Effect.forEach(
    relays.filter(({ host }) => profile.approvedHosts.some((approved) => approved.host === host)),
    ({ documentUrl, host, pathPrefix }) =>
      digests.digest(Digest.sha256, new TextEncoder().encode(documentKeyOf(documentUrl))).pipe(
        Effect.map((bytes): SitemapRelay => ({
          directory: pathPrefix === '/' ? '/' : `${pathPrefix}/`,
          documentKeyDigest: Hex.encode(bytes),
          documentUrl: Redacted.make(documentUrl),
          host,
          pathPrefix,
        })),
      ),
    { concurrency: 1 },
  );
});

export class SitemapRelays extends Context.Service<SitemapRelays, readonly SitemapRelay[]>()(
  '@app/storefront-reference/bff/sitemap-relay/SitemapRelays',
) {
  static readonly layer = Layer.effect(
    SitemapRelays,
    Effect.gen(function* makeSitemapRelays() {
      const { profile } = yield* StorefrontDeployment;
      return yield* statedRelays(profile);
    }),
  );
}

/** What a path of an admitted host asks of the relay. */
type Route =
  | { readonly kind: 'DOCUMENT'; readonly part: string | null; readonly relay: SitemapRelay }
  | { readonly kind: 'ROBOTS'; readonly relays: readonly SitemapRelay[] }
  | { readonly kind: 'STATEMENT'; readonly relay: SitemapRelay };

const routeOf = (relays: readonly SitemapRelay[], pathname: string): Route | undefined => {
  if (pathname === ROBOTS_PATH) {
    return { kind: 'ROBOTS', relays };
  }
  for (const relay of relays) {
    if (!pathname.startsWith(relay.directory)) {
      continue;
    }
    const file = pathname.slice(relay.directory.length);
    if (file === SITEMAP_RELAY_INDEX_FILE) {
      return { kind: 'DOCUMENT', part: null, relay };
    }
    if (file === SITEMAP_RELAY_STATEMENT_FILE) {
      return { kind: 'STATEMENT', relay };
    }
    if (isPartFile(file)) {
      return { kind: 'DOCUMENT', part: file, relay };
    }
  }
  return undefined;
};

/**
 * Every answer of the relay: not to be stored unless the publication states otherwise, and with the safe headers of every
 * response of the application.
 */
const answer = Effect.fnUntraced(function* answer(
  status: number,
  body: BodyInit | null,
  headers: Readonly<Record<string, string>> = {},
) {
  const answered = applySafeHeaders(new Headers(), yield* StorefrontSecurity);
  answered.set(CACHE_CONTROL, 'no-store');
  for (const [name, value] of Object.entries(headers)) {
    answered.set(name, value);
  }
  return new Response(body, { headers: answered, status });
});

const notFound = answer(404, null);
const unavailable = answer(503, null, { 'retry-after': '60' });

/** Whether the Storefront Registry binds the host to this application now; an owner that cannot answer says nothing. */
const admissionOf = Effect.fn('SitemapRelay.admission')(function* admission(host: NormalizedHost) {
  const { profile } = yield* StorefrontDeployment;
  const hosts = yield* HostAdmission;
  return yield* hosts.resolve(host).pipe(
    Effect.map((resolution) =>
      resolution.outcome === 'BOUND' &&
      applicationIdentityEquivalence(resolution.binding.application, profile.application)
        ? ('ADMITTED' as const)
        : ('REFUSED' as const),
    ),
    Effect.tapCause((cause) => Effect.logWarning('The host of a sitemap request could not be admitted', cause)),
    Effect.orElseSucceed(() => 'UNKNOWN' as const),
    withRequestIdentity(1 + RETRY_HEADROOM),
  );
});

/** The same fetch, which takes nothing from a cache and follows no redirect. */
const strictly =
  <Answer>(send: (input: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => Answer) =>
  (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Answer =>
    send(input, { ...init, cache: 'no-store', redirect: 'manual' });

/**
 * Passes one request on. Only `If-None-Match` travels, the address is not traced, and the body is streamed: a transfer
 * the publication aborts is aborted here too, never ended as a shorter file.
 */
const relayed = Effect.fn('SitemapRelay.passThrough')(function* passThrough(
  address: string,
  ifNoneMatch: string | null,
) {
  const client = yield* HttpClient.HttpClient;
  const encoding = { 'accept-encoding': 'identity' };
  const headers = ifNoneMatch === null ? encoding : { ...encoding, 'if-none-match': ifNoneMatch };
  const response = yield* client.get(address, { headers }).pipe(
    Effect.timeout(UPSTREAM_TIMEOUT),
    // Nothing is taken from a cache, no redirect is followed and the address, which holds the key, is not traced.
    Effect.updateService(FetchHttpClient.Fetch, strictly),
    Effect.updateService(HttpClient.TracerDisabledWhen, () => () => true),
    Effect.option,
  );
  if (Option.isNone(response) || !PASSED_STATUSES.has(response.value.status)) {
    yield* Effect.logWarning('A published sitemap could not be passed through');
    return yield* unavailable;
  }
  const { status, stream } = response.value;
  const passed = Object.fromEntries(
    PASSED_HEADERS.flatMap((name) => {
      const value = response.value.headers[name];
      return value === undefined ? [] : [[name, value] as const];
    }),
  );
  const context = yield* Effect.context();
  return yield* answer(status, status === 304 ? null : Stream.toReadableStreamWith(stream, context), passed);
});

const statementOf = Effect.fnUntraced(function* statementOf(relay: SitemapRelay) {
  const { profile } = yield* StorefrontDeployment;
  const statement = yield* Schema.encodeEffect(Schema.fromJsonString(SitemapRelayStatementSchema))({
    application: {
      storefrontAppId: profile.application.storefrontAppId,
      storefrontApplicationId: profile.application.storefrontApplicationId,
    },
    contract: SITEMAP_RELAY_CONTRACT,
    documentKeyDigest: relay.documentKeyDigest,
    host: relay.host,
    pathPrefix: relay.pathPrefix,
  }).pipe(Effect.orDie);
  return yield* answer(200, statement, {
    'content-length': String(new TextEncoder().encode(statement).byteLength),
    'content-type': 'application/json',
  });
});

/** Allows every crawler and names the index of every sitemap relayed on the host. */
const robotsOf = (relays: readonly SitemapRelay[]) => {
  const text = [
    'User-agent: *',
    'Disallow:',
    ...relays.map(
      ({ host, pathPrefix }) => `Sitemap: ${sitemapRelayDirectory(host, pathPrefix)}${SITEMAP_RELAY_INDEX_FILE}`,
    ),
    '',
  ].join('\n');
  return answer(200, text, {
    'content-length': String(new TextEncoder().encode(text).byteLength),
    'content-type': 'text/plain; charset=utf-8',
  });
};

const answerRoute = Effect.fnUntraced(function* answerRoute(request: Request, route: Route) {
  if (route.kind === 'ROBOTS') {
    return yield* robotsOf(route.relays);
  }
  if (route.kind === 'STATEMENT') {
    return yield* statementOf(route.relay);
  }
  const document = Redacted.value(route.relay.documentUrl);
  return yield* relayed(
    route.part === null ? document : `${document}/parts/${route.part}`,
    request.headers.get('if-none-match'),
  );
});

/**
 * Answers a request for a relayed sitemap; none for any other request, which the guard resolves as an address. GET and HEAD
 * are answered, and only on a host the Registry binds to this application now.
 */
export const answerSitemapRelay = Effect.fn('StorefrontBff.sitemapRelay')(function* answerRequest(request: Request) {
  const relays = yield* SitemapRelays;
  if (relays.length === 0) {
    return Option.none<Response>();
  }
  const { profile } = yield* StorefrontDeployment;
  const ingress = resolveIngress(profile, Object.fromEntries(request.headers));
  if (Result.isFailure(ingress)) {
    return Option.none<Response>();
  }
  const { host } = ingress.success;
  const ofHost = relays.filter((relay) => relay.host === host);
  const route = ofHost.length === 0 ? undefined : routeOf(ofHost, new URL(request.url).pathname);
  if (Predicate.isUndefined(route)) {
    return Option.none<Response>();
  }
  const admission = yield* admissionOf(host);
  if (admission !== 'ADMITTED') {
    return Option.some(yield* admission === 'UNKNOWN' ? unavailable : notFound);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Option.some(yield* answer(405, null, { allow: 'GET, HEAD' }));
  }
  const response = yield* answerRoute(request, route);
  if (request.method === 'HEAD') {
    // Ask the same publication endpoint so a withdrawal invalidates HEAD and GET together.
    const { body } = response;
    if (body !== null) {
      yield* Effect.tryPromise(body.cancel.bind(body, undefined)).pipe(Effect.timeout(UPSTREAM_TIMEOUT), Effect.ignore);
    }
    return Option.some(new Response(null, { headers: response.headers, status: response.status }));
  }
  return Option.some(response);
});
