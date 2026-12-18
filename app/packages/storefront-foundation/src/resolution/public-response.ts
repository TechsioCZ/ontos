import { isRedirectToApprovedOrigin } from '@app/storefront-url-contracts';
import type { PublicUrl, StorefrontPublicOutcome } from '@app/storefront-url-contracts';
import { Match } from 'effect';

/**
 * What a response says beyond its status, and nothing target-specific that a visitor may not be told. Every answer that
 * is not a page is one fixed text per status, so a hidden target, an unpublished page, a Variant link no Product lists
 * and an address nobody owns are answered with the same bytes; a page is rendered by the application.
 */
export type SafeBody =
  | { readonly kind: 'FIXED'; readonly text: string }
  | { readonly kind: 'NONE' }
  | { readonly kind: 'PAGE' };

export interface PublicResponse {
  readonly body: SafeBody;
  /** Only the headers the meaning of the answer needs; the deployment's own safe headers are added to every answer. */
  readonly headers: Readonly<Record<string, string>>;
  readonly status: 200 | 301 | 302 | 307 | 308 | 400 | 403 | 404 | 405 | 409 | 410 | 429 | 503;
}

/** The one text of each status that has one. A status never has two, whatever the reason behind it. */
export const FIXED_TEXT = {
  400: 'Bad request',
  403: 'Forbidden',
  404: 'Not found',
  405: 'Method not allowed',
  409: 'Market selection required',
  410: 'Gone',
  429: 'Too many requests',
  503: 'Service unavailable',
} as const;

const FIXED_TEXT_OF: ReadonlyMap<number, string> = new Map(
  Object.entries(FIXED_TEXT).map(([status, text]) => [Number(status), text]),
);

/** The fixed text of a status, or a generic one for a status no outcome of the resolution has. */
export const fixedTextOf = (status: number): string => FIXED_TEXT_OF.get(status) ?? 'Error';

const NO_STORE = 'no-store';

/** The longest wait a visitor is asked for: an owner that states a longer one does not get to keep them away. */
const LONGEST_STATED_WAIT_SECONDS = 300;

/** The wait an owner actually stated, up to the longest one passed on; none is made up. */
export const waitHeader = (seconds: number | undefined): Readonly<Record<string, string>> =>
  seconds === undefined ? {} : { 'retry-after': String(Math.min(seconds, LONGEST_STATED_WAIT_SECONDS)) };

const fixed = (status: keyof typeof FIXED_TEXT, extra: Readonly<Record<string, string>> = {}): PublicResponse => ({
  body: { kind: 'FIXED', text: FIXED_TEXT[status] },
  headers: { 'cache-control': NO_STORE, ...extra },
  status,
});

/**
 * The status, headers and body of one public outcome, decided from the outcome alone: neither a method nor a request
 * header changes them, so HEAD and GET, an alias and a direct request are one answer. Nothing is cacheable or carries a
 * validator. A `Location` leaves only for an origin the application approved: a redirect to any other is a defect and
 * is answered as an outage with no `Location` at all, never sent. A Market choice is a 409 that is never indexed and
 * names no target; an exact Variant that no disclosed Product lists is the same 404 as an absent address.
 */
export const publicResponseOf = (
  outcome: StorefrontPublicOutcome,
  approvedOrigins: Iterable<string>,
): PublicResponse => {
  const origins = [...approvedOrigins];
  const redirect = (status: 301 | 302 | 307 | 308, location: PublicUrl): PublicResponse =>
    isRedirectToApprovedOrigin(location, origins)
      ? { body: { kind: 'NONE' }, headers: { 'cache-control': NO_STORE, location }, status }
      : fixed(503);
  return Match.value(outcome).pipe(
    Match.discriminatorsExhaustive('outcome')({
      FORBIDDEN: () => fixed(403),
      GONE: () => fixed(410),
      NOT_FOUND: () => fixed(404),
      OK: () => ({ body: { kind: 'PAGE' as const }, headers: { 'cache-control': NO_STORE }, status: 200 as const }),
      PERMANENT_REDIRECT: ({ location, status }) => redirect(status, location),
      RATE_LIMITED: ({ retryAfterSeconds }) => fixed(429, waitHeader(retryAfterSeconds)),
      SELECTION_REQUIRED: () => fixed(409, { 'x-robots-tag': 'noindex' }),
      TEMPORARY_REDIRECT: ({ location, status }) => redirect(status, location),
      UNAVAILABLE: ({ retryAfterSeconds }) => fixed(503, waitHeader(retryAfterSeconds)),
    }),
  );
};

export interface MethodResponse {
  /** The fixed text of the answer; absent for HEAD and for a page the application renders itself. */
  readonly body: string | null;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: PublicResponse['status'];
}

const encoder = new TextEncoder();

/** The headers that describe the body of a plain answer: its length and type, or an empty body. */
const framingOf = (body: SafeBody): Readonly<Record<string, string>> =>
  Match.value(body).pipe(
    Match.when({ kind: 'FIXED' }, ({ text }) => ({
      'content-length': String(encoder.encode(text).byteLength),
      'content-type': 'text/plain; charset=utf-8',
    })),
    Match.when({ kind: 'NONE' }, () => ({ 'content-length': '0' })),
    Match.orElse(() => ({})),
  );

/**
 * The response for one method: HEAD has exactly the status and headers GET has, `Content-Length` included, and no body.
 * The text of a plain answer is carried; a page is rendered by the application.
 */
export const responseFor = (response: PublicResponse, method: string): MethodResponse => {
  const text = response.body.kind === 'FIXED' ? response.body.text : undefined;
  const headers = { ...response.headers, ...framingOf(response.body) };
  return {
    body: method.toUpperCase() === 'HEAD' || text === undefined ? null : text,
    headers,
    status: response.status,
  };
};
