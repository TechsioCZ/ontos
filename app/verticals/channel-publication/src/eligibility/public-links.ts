import { Result, Schema } from 'effect';

import { PublicHttpsUrlSchema } from '../domain/identifiers.ts';
import { carriesCredential } from './credential-text.ts';

/*
 * Whether an address may appear in a public output (#1725 rule 6). The owner decides that a page or an image is public;
 * this module only refuses what can never be: an address that is not a credential-free canonical https URL, one that
 * carries a token, a signature or a session in its query, one that points at a preview, a draft or an internal path, and
 * one outside the hosts the target's own application publishes under. A refusal is never repaired by stripping the part,
 * because an address that needed stripping was never meant to be public.
 */

export const LinkRefusalSchema = Schema.Literals([
  'NOT_PUBLIC_HTTPS',
  'CREDENTIAL_IN_QUERY',
  'CREDENTIAL_IN_PATH',
  'PREVIEW_OR_INTERNAL_PATH',
  'HOST_NOT_OF_THIS_APPLICATION',
]);
export type LinkRefusal = typeof LinkRefusalSchema.Type;

/** Fragments of a query key that carry access, not content: tokens, signatures, sessions and keys. */
const CREDENTIAL_KEY_FRAGMENTS = [
  'token',
  'signature',
  'secret',
  'passw',
  'credential',
  'session',
  'apikey',
  'api-key',
  'api_key',
  'access-key',
  'access_key',
  'jwt',
  'bearer',
];
/** `auth`, `oauth`, `authorization` carry access; `author`, `authorId` and `authority` name content. */
const AUTHORIZATION_KEY = /auth(?!or(?!i[sz]))/u;
/** Whole keys that carry access: a bare signature or key of a signed address. */
const CREDENTIAL_KEYS = new Set(['sig', 'key', 'se', 'sp', 'sv']);
/** The expiry stamp of a signed address is one when it holds a time or a duration. */
const EXPIRY_KEYS = new Set(['expire', 'expires']);
/** Prefixes of the signed-address parameters of the large storage providers. */
const CREDENTIAL_KEY_PREFIXES = ['x-amz-', 'x-goog-'];
const PREVIEW_OR_INTERNAL_SEGMENTS = new Set(['preview', 'draft', 'internal', 'staff', 'admin']);
const PREVIEW_KEYS = new Set(['preview', 'draft', 'staging']);

const isCredentialParameter = ([key, value]: readonly [string, string]): boolean => {
  const lower = key.toLowerCase();
  return (
    (EXPIRY_KEYS.has(lower) && /\d/u.test(value)) ||
    AUTHORIZATION_KEY.test(lower) ||
    CREDENTIAL_KEYS.has(lower) ||
    CREDENTIAL_KEY_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
    CREDENTIAL_KEY_FRAGMENTS.some((fragment) => lower.includes(fragment))
  );
};

const isPublicHttps = Schema.is(PublicHttpsUrlSchema);

/** The text with percent escapes decoded; an escape that is not valid UTF-8 is kept as it is, and judged as written. */
const unescaped = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** A leading language segment, under which an application mounts the same areas as at its root. */
const LANGUAGE_SEGMENT = /^[a-z]{2}(?:-[a-z]{2})?$/u;

/**
 * Whether the address points into a preview, draft or internal area. An application mounts such an area at its root or
 * right under the language, so only that segment is judged: `/napoje/draft/pivo` is a category of draught beer.
 */
const isPreviewOrInternalPath = (pathname: string): boolean => {
  const [first = '', second = ''] = pathname
    .split('/')
    .slice(1)
    .map((segment) => unescaped(segment).toLowerCase());
  return PREVIEW_OR_INTERNAL_SEGMENTS.has(LANGUAGE_SEGMENT.test(first) ? second : first);
};

export interface LinkRules {
  /** The hosts the target's own application publishes under. Absent for an image on a content delivery host. */
  readonly hosts?: readonly string[];
}

export const publicLinkVerdict = (value: string, rules: LinkRules = {}): Result.Result<string, LinkRefusal> => {
  if (!isPublicHttps(value)) {
    return Result.fail('NOT_PUBLIC_HTTPS');
  }
  const url = new URL(value);
  const keys = [...url.searchParams.keys()];
  if ([...url.searchParams].some(isCredentialParameter) || [...url.searchParams.values()].some(carriesCredential)) {
    return Result.fail('CREDENTIAL_IN_QUERY');
  }
  if (url.pathname.split('/').map(unescaped).some(carriesCredential)) {
    return Result.fail('CREDENTIAL_IN_PATH');
  }
  if (isPreviewOrInternalPath(url.pathname) || keys.some((key) => PREVIEW_KEYS.has(key.toLowerCase()))) {
    return Result.fail('PREVIEW_OR_INTERNAL_PATH');
  }
  if (rules.hosts !== undefined && !rules.hosts.includes(url.hostname)) {
    return Result.fail('HOST_NOT_OF_THIS_APPLICATION');
  }
  return Result.succeed(value);
};
