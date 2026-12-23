import '../d24/server-only.ts';
import { Effect } from 'effect';
import { Digest } from 'effect/crypto';
import { Base64 } from 'effect/encoding';

/** Response headers that tell a visitor how the server is built or how long it took; none is ever sent. */
const REVEALING_HEADERS = ['server', 'server-timing', 'x-modernjs-render', 'x-powered-by', 'x-processed-by'] as const;

/**
 * Request headers a browser uses to ask whether its copy is still good, or for a part of a page only; nothing derived
 * from an owner is revalidated or answered in parts.
 */
const CONDITIONAL_HEADERS = [
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-range',
  'if-unmodified-since',
  'range',
] as const;

export interface SecurityHeaderOptions {
  /**
   * Whether the HSTS policy covers the subdomains of the host. It does by default: turn it off where a subdomain of a
   * storefront host is served over plain HTTP by something else, since `includeSubDomains` would make a browser refuse it.
   */
  readonly hstsIncludeSubDomains?: boolean;
  /** The origins a page may load images from, beside its own and `data:`; none when none is stated. */
  readonly imageSources?: readonly string[];
  /**
   * The hash sources (`'sha256-...'`) of the inline scripts that are the same in every response of a build: the route
   * manifest and the bundler's runtime, which the framework writes into its HTML templates when it builds. Nothing but
   * exactly that text matches one, so markup that gets into a page cannot run by looking like them.
   */
  readonly scriptHashes?: readonly string[];
  /**
   * The nonce of this response, the one the framework itself writes on the inline scripts it renders per request
   * (the SSR data, the router's stream parts). The guard never adds it to markup; none is allowed when none is stated.
   */
  readonly scriptNonce?: string;
}

/** The content security policy of a storefront page: its own origin only, no embedding, no plugins, no base rewrite. */
export const contentSecurityPolicy = ({
  imageSources = [],
  scriptHashes = [],
  scriptNonce,
}: SecurityHeaderOptions = {}): string =>
  [
    "default-src 'self'",
    ['script-src', "'self'", ...(scriptNonce === undefined ? [] : [`'nonce-${scriptNonce}'`]), ...scriptHashes].join(
      ' ',
    ),
    "style-src 'self' 'unsafe-inline'",
    ['img-src', "'self'", 'data:', ...imageSources].join(' '),
    "connect-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');

/** The headers every response of the storefront backend carries, an error page and a HEAD included. */
export const safeHeaders = (options: SecurityHeaderOptions = {}): Headers =>
  new Headers({
    'cache-control': 'no-store',
    'content-security-policy': contentSecurityPolicy(options),
    'permissions-policy': 'camera=(), geolocation=(), microphone=()',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'strict-transport-security': `max-age=31536000${options.hstsIncludeSubDomains === false ? '' : '; includeSubDomains'}`,
    // The page and the purchase facts of a Variant are two representations of one address, told apart by `Accept`.
    vary: 'Accept',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  });

/** What a response varies by, with `Accept` added to what the framework already named, and nothing named twice. */
const varyingByAccept = (vary: string | null): string => {
  const named = (vary ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  return named.some((name) => name === '*' || name.toLowerCase() === 'accept')
    ? named.join(', ')
    : [...named, 'Accept'].join(', ');
};

/**
 * A response's headers made safe: the safe set replaces whatever the framework set for the same name, every revealing
 * header is removed, and no validator (`etag`, `last-modified`) survives, so nothing can answer 304 for a page that was
 * derived from an owner.
 */
export const applySafeHeaders = (headers: Headers, options: SecurityHeaderOptions = {}): Headers => {
  for (const name of REVEALING_HEADERS) {
    headers.delete(name);
  }
  headers.delete('etag');
  headers.delete('last-modified');
  headers.delete('access-control-allow-origin');
  headers.delete('accept-ranges');
  headers.delete('content-range');
  for (const [name, value] of safeHeaders(options)) {
    if (name !== 'vary') {
      headers.set(name, value);
    }
  }
  headers.set('vary', varyingByAccept(headers.get('vary')));
  return headers;
};

/** Removes every conditional header, `Range` included, from a request's headers in place, for the framework that is about to render it. */
export const dropConditionalHeaders = (headers: Headers): Headers => {
  for (const name of CONDITIONAL_HEADERS) {
    headers.delete(name);
  }
  return headers;
};

/** The request's headers without any conditional, so that a framework cannot answer 304 for what it renders. */
export const withoutConditionalHeaders = (headers: Headers): Headers => dropConditionalHeaders(new Headers(headers));

/**
 * The headers of an asset the application serves and no owner's answer is behind (a script, a stylesheet, an icon): the
 * safe set without `no-store`, because a hashed asset is meant to be cached, and without removing its validator, because a
 * 304 for a file that is the same bytes discloses nothing. The framework's revealing headers go as they do everywhere.
 */
export const applyAssetHeaders = (headers: Headers, options: SecurityHeaderOptions = {}): Headers => {
  for (const name of REVEALING_HEADERS) {
    headers.delete(name);
  }
  headers.delete('access-control-allow-origin');
  for (const [name, value] of safeHeaders(options)) {
    if (name !== 'cache-control' && name !== 'vary') {
      headers.set(name, value);
    }
  }
  return headers;
};

const INLINE_SCRIPT = /<script(?<attributes>\s[^>]*)?>(?<text>[\s\S]*?)<\/script>/giu;

/**
 * A script nonce no visitor can guess: 16 random bytes, one per response. The caller mints it from its `SecureRandom`.
 */
export const scriptNonceOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

/**
 * The hash source of the text of every inline script (one without `src`) of an HTML document, in the order they stand. It
 * is meant for the framework's own build output, whose inline scripts are the same in every response: a script of any other
 * text has another hash and stays blocked by the policy. Nothing here looks at what a script's text begins with, so no
 * markup of a page can be granted anything by how it reads.
 */
export const inlineScriptHashSources = Effect.fn('SecurityHeaders.inlineScriptHashSources')(function* hashSources(
  html: string,
) {
  const digest = yield* Digest.Digest;
  const texts = [...html.matchAll(INLINE_SCRIPT)].flatMap(({ groups }) =>
    /\ssrc\s*=/iu.test(groups?.['attributes'] ?? '') ? [] : [groups?.['text'] ?? ''],
  );
  const hashes = yield* Effect.forEach(texts, (text) => digest.digest(Digest.sha256, new TextEncoder().encode(text)), {
    concurrency: 1,
  });
  return hashes.map((bytes) => `'sha256-${Base64.encode(bytes)}'`);
});
