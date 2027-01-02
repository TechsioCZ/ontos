import { Context, Duration, Effect, Option, Predicate, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Cookies } from 'effect/http';
import type { HttpServerRequest } from 'effect/http';

import { computeCanonicalValueHash } from '../actions/canonical-value-hash.ts';

/**
 * Restricted audit data about the client of one HTTP request, stored only beside durable evidence and never in
 * telemetry. Every value but `requestId` and `peerIp` is stated by the client or a proxy: it supports an
 * investigation, and is no identity and no input to authorization or throttling.
 */
interface RequestDetails {
  readonly acceptLanguage: string | null;
  readonly browser: string | null;
  readonly clientHints: Readonly<Record<string, string>>;
  /** Digest of the long-lived device cookie: the same browser profile across sessions, accounts and addresses. */
  readonly deviceId: string | null;
  /** How the browser says it made the request; scripts usually send none of it. */
  readonly fetchMetadata: Readonly<Record<string, string>>;
  /** Digest of the user agent, client hints and languages: the same browser build and settings, not one device. */
  readonly fingerprint: string | null;
  /** The `x-forwarded-for` chain, left to right. Only the hops our own proxies appended are trustworthy. */
  readonly forwardedFor: readonly string[];
  readonly method: string;
  readonly path: string;
  readonly peerIp: string | null;
  readonly platform: string | null;
  /** `x-real-ip`: the address that connected to the balancer, which overwrites anything the client sent. */
  readonly realIp: string | null;
  readonly refererPath: string | null;
  readonly requestId: string;
  readonly userAgent: string | null;
}

export type RequestEvidence = RequestDetails &
  (
    | { readonly version: 1 }
    | {
        readonly accept: string | null;
        readonly acceptEncoding: string | null;
        readonly apiKeyId?: string;
        readonly authMethod?: string;
        readonly clientId?: string;
        readonly clientKind: 'api' | 'browser' | 'mcp' | 'server';
        readonly clientReason: string;
        readonly grantId?: string;
        readonly headerFingerprint: string;
        readonly httpVersion: string | null;
        readonly mcp?: {
          readonly clientInfo?: { readonly name: string; readonly title?: string; readonly version: string };
          readonly method: string | null;
          readonly name: string | null;
          readonly protocolVersion: string | null;
          readonly sessionDigest: string | null;
        };
        readonly overflowCount?: number;
        readonly sdk: string | null;
        readonly suppressedCount?: number;
        readonly version: 2;
      }
  );

const apiKeyPrefix = 'better-auth-api-key:';
export const attributedEvidence = (
  evidence: RequestEvidence | null,
  principal: {
    readonly authContextRef?: string | null | undefined;
    readonly authMethod: string;
    readonly connection?: { readonly clientId: string; readonly grantId: string } | undefined;
  },
): RequestEvidence | null => {
  if (evidence?.version !== 2) {
    return evidence;
  }
  const { authContextRef, authMethod, connection } = principal;
  if (authMethod === 'api_key' && authContextRef?.startsWith(apiKeyPrefix) === true) {
    return {
      ...evidence,
      apiKeyId: authContextRef.slice(apiKeyPrefix.length, apiKeyPrefix.length + 256),
      authMethod,
      clientKind: 'api',
      clientReason: 'verified_api_key',
    };
  }
  if (connection !== undefined) {
    return {
      ...evidence,
      authMethod,
      clientId: connection.clientId.slice(0, 256),
      grantId: connection.grantId.slice(0, 256),
    };
  }
  return { ...evidence, authMethod };
};

/** Work a background job did with no HTTP request behind it: proven by its system identity, which no caller can state. */
interface InternalRequestEvidence {
  readonly internal: true;
  readonly version: 3;
}
/**
 * Nothing says who stood behind this work. Our own processes call each other like this, and so arrives an outside
 * request whose description one of them did not pass on: this is no proof that nobody outside was involved.
 */
interface UnrecordedRequestEvidence {
  readonly client: 'not_recorded';
  readonly version: 3;
}
type Version2 = Extract<RequestEvidence, { version: 2 }>;
/**
 * Evidence as a governed row keeps it. An absent field was empty, or the row's own columns hold it: `auth_method`, and
 * the API key in `auth_context_ref`. Rows of an earlier release keep every field of version 1 or 2.
 */
export type StoredRequestEvidence =
  | Extract<RequestEvidence, { version: 1 }>
  | InternalRequestEvidence
  | UnrecordedRequestEvidence
  | (Partial<Omit<Version2, 'version'>> & { readonly version: 2 });

const isLoopback = (peer: string | null) =>
  peer === null || peer === '::1' || peer.startsWith('127.') || peer.startsWith('::ffff:127.');

/**
 * Whether a request describes nobody: no address named by a proxy, from this machine, and nothing said beyond what
 * Node's own `fetch` says of itself (undici says nothing). A request that states anything more is kept whole.
 */
const describesNobody = (evidence: Version2) =>
  evidence.realIp === null &&
  evidence.forwardedFor.length === 0 &&
  isLoopback(evidence.peerIp) &&
  evidence.deviceId === null &&
  evidence.refererPath === null &&
  evidence.mcp === undefined &&
  Object.keys(evidence.clientHints).length === 0 &&
  (evidence.userAgent === null || evidence.userAgent === 'node') &&
  (evidence.acceptLanguage === null || evidence.acceptLanguage === '*') &&
  Object.entries(evidence.fetchMetadata).every(([name, value]) => name === 'sec-fetch-mode' && value === 'cors');

/** Lists and maps alike: a list without items has no keys. */
const isEmpty = <Value>(value: Value) =>
  Predicate.isNullish(value) || (Predicate.isObjectOrArray(value) && Object.keys(value).length === 0);

/**
 * The evidence one governed row keeps: no empty or repeated field, and a marker where nobody is described. A system identity alone
 * proves nothing about an HTTP request: the Shell issues one for a read it does while it serves an outside caller.
 */
export const storedEvidence = (
  evidence: RequestEvidence | null,
  principal: Parameters<typeof attributedEvidence>[1],
): StoredRequestEvidence | null => {
  if (evidence === null) {
    return principal.authMethod === 'system' ? { internal: true, version: 3 } : { client: 'not_recorded', version: 3 };
  }
  const attributed = attributedEvidence(evidence, principal);
  if (attributed === null || attributed.version === 1) {
    return attributed;
  }
  if (describesNobody(attributed)) {
    return { client: 'not_recorded', version: 3 };
  }
  const { apiKeyId: _apiKeyId, authMethod: _authMethod, ...kept } = attributed;
  return { ...Object.fromEntries(Object.entries(kept).filter(([, value]) => !isEmpty(value))), version: 2 };
};

const classify = (
  path: string,
  headers: Readonly<Record<string, string>>,
  browser: string | null,
  sdk: string | null,
) => {
  if (path === '/mcp' || path.endsWith('/mcp')) {
    return { clientKind: 'mcp', clientReason: 'mcp_endpoint' } as const;
  }
  if (headers['x-api-key'] !== undefined) {
    return { clientKind: 'api', clientReason: 'api_key_header' } as const;
  }
  if (sdk !== null) {
    return { clientKind: 'api', clientReason: 'sdk_marker' } as const;
  }
  if (browser !== null || headers['sec-fetch-site'] !== undefined) {
    return { clientKind: 'browser', clientReason: 'browser_metadata' } as const;
  }
  if (headers['authorization'] !== undefined) {
    return { clientKind: 'api', clientReason: 'authorization_header' } as const;
  }
  return { clientKind: 'server', clientReason: 'no_client_marker' } as const;
};

export const CurrentRequestEvidence = Context.Reference<RequestEvidence | null>(
  '@app/core-runtime/http/CurrentRequestEvidence',
  { defaultValue: () => null },
);

/** Ask browsers for the hints that tell two devices with the same user agent apart. */
export const CLIENT_HINT_REQUEST =
  'Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Model';
const CLIENT_HINTS = [
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'sec-ch-ua-platform-version',
  'sec-ch-ua-full-version-list',
  'sec-ch-ua-arch',
  'sec-ch-ua-bitness',
  'sec-ch-ua-model',
] as const;
const FETCH_METADATA = ['sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user'] as const;

const DEVICE_COOKIE = 'ontos-device';
const isDevice = Schema.is(Schema.String.check(Schema.isUUID(4)));
const deviceOf = (cookies: Readonly<Record<string, string>>) => {
  const device = cookies[DEVICE_COOKIE];
  return device !== undefined && isDevice(device) ? device : undefined;
};

/** The cookie that gives a browser its device ID, or none when it already has one. Browsers cap the age at 400 days. */
export const newDeviceCookie = (
  cookies: Readonly<Record<string, string>>,
  secure: boolean,
): Cookies.Cookie | undefined =>
  deviceOf(cookies) === undefined
    ? Cookies.makeCookieUnsafe(DEVICE_COOKIE, SecureRandom.uuidV4Unsafe(), {
        httpOnly: true,
        maxAge: Duration.days(400),
        path: '/',
        sameSite: 'lax',
        secure,
      })
    : undefined;

const parseIp = Schema.decodeUnknownResult(Schema.IpAddressFromString);
const MAX_ADDRESS_LENGTH = 45;
const MAX_HOPS = 8;
const address = (value: string | undefined) => {
  const candidate = value?.trim();
  return candidate !== undefined && candidate.length <= MAX_ADDRESS_LENGTH && Result.isSuccess(parseIp(candidate))
    ? candidate
    : null;
};
/** Our proxies append the last hops, so keeping the end means a long forged prefix cannot push them out. */
const addressChain = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .slice(-MAX_HOPS)
    .flatMap((hop) => address(hop) ?? []);

const bounded = (value: string | undefined, maximum: number) =>
  value === undefined || value === '' ? null : value.slice(0, maximum);
const present = (headers: Readonly<Record<string, string>>, names: readonly string[]) =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = bounded(headers[name], 256);
      return value === null ? [] : [[name, value] as const];
    }),
  );
/** Paths name the record and the screen. Queries and fragments can carry customer text, so they are dropped. */
const pathOf = (url: string) => (url.split(/[?#]/u, 1)[0] ?? '').slice(0, 512);
const ORIGIN = /^[a-z]+:\/\/[^/?#]*/iu;

// Prefer specific tokens over compatibility tokens (Edge also advertises Chrome and Safari).
const browsers = [
  /\b(?:Edg|EdgA|EdgiOS)\/\d{1,4}\b/u,
  /\b(?:OPR|SamsungBrowser|HeadlessChrome)\/\d{1,4}\b/u,
  /\b(?:Chrome|CriOS|Firefox|FxiOS)\/\d{1,4}\b/u,
  /\bVersion\/\d{1,4}\b(?=.*Safari\/)/u,
];
const platforms = ['Android', 'iPhone', 'iPad', 'Windows', 'CrOS', 'Macintosh', 'Linux'];
const browserOf = (agent: string) => {
  for (const pattern of browsers) {
    const token = pattern.exec(agent)?.[0];
    if (token !== undefined) {
      return token.replace('Version/', 'Safari/');
    }
  }
  return null;
};

export const captureRequestEvidence = (
  request: Pick<HttpServerRequest.HttpServerRequest, 'cookies' | 'method' | 'peerAddress' | 'url'> & {
    readonly headers: Readonly<Record<string, string>>;
    readonly source?: object;
  },
) =>
  Effect.sync((): Extract<RequestEvidence, { version: 2 }> => {
    const { headers } = request;
    const userAgent = bounded(headers['user-agent'], 512);
    const acceptLanguage = bounded(headers['accept-language'], 256);
    const clientHints = present(headers, CLIENT_HINTS);
    const device = deviceOf(request.cookies);
    const anonymous = userAgent === null && acceptLanguage === null && Object.keys(clientHints).length === 0;
    const path = pathOf(request.url.replace(ORIGIN, ''));
    const browser = browserOf(userAgent ?? '');
    const sdk =
      /\b(?:curl|python-requests|python-httpx|node|undici|PostmanRuntime|axios|Go-http-client|okhttp|wget|Java|libwww-perl)\b/iu.exec(
        userAgent ?? '',
      )?.[0] ?? null;
    const client = classify(path, headers, browser, sdk);
    const { source } = request;
    const session = headers['mcp-session-id'];
    const details = {
      ...client,
      accept: bounded(headers['accept'], 256),
      acceptEncoding: bounded(headers['accept-encoding'], 128),
      acceptLanguage,
      browser,
      clientHints,
      deviceId: device === undefined ? null : computeCanonicalValueHash(device),
      fetchMetadata: present(headers, FETCH_METADATA),
      fingerprint: anonymous ? null : computeCanonicalValueHash({ acceptLanguage, clientHints, userAgent }),
      forwardedFor: addressChain(headers['x-forwarded-for']),
      headerFingerprint: computeCanonicalValueHash(Object.keys(headers).toSorted()),
      httpVersion:
        source !== undefined && 'httpVersion' in source && Schema.is(Schema.String)(source.httpVersion)
          ? bounded(source.httpVersion, 16)
          : null,
      method: request.method,
      path,
      peerIp: request.peerAddress.pipe(Option.getOrUndefined, address),
      platform: platforms.find((name) => userAgent?.includes(name) === true) ?? null,
      realIp: address(headers['x-real-ip']),
      refererPath: bounded(pathOf((headers['referer'] ?? '').replace(ORIGIN, '')), 512),
      requestId: SecureRandom.uuidV4Unsafe(),
      sdk,
      userAgent,
      version: 2 as const,
    };
    if (client.clientKind !== 'mcp') {
      return details;
    }
    return {
      ...details,
      mcp: {
        method: bounded(headers['mcp-method'], 80),
        name: bounded(headers['mcp-name'], 200),
        protocolVersion: bounded(headers['mcp-protocol-version'], 32),
        sessionDigest: session !== undefined && session !== '' ? computeCanonicalValueHash(session) : null,
      },
    };
  });
