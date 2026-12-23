import { Option, Result, Schema } from 'effect';

/**
 * The version of the one host normalizer. A claim records the version it was made with and a request resolution reduces
 * its host with the same function, so a change of the rules is a new version, never a silent edit.
 *
 * One exception is on record: the rules were made stricter twice under version 1 (a last label with no letter, and a last
 * label that is a hexadecimal number) on 2026-12-11, in review fixes of the first change. Nothing is deployed and no claim
 * made under the looser rules exists, so no stored host changes meaning. It is not a precedent: once any shared
 * environment holds a claim, a change of these rules is version 2 with a migration for the hosts held under version 1.
 */
export const STOREFRONT_HOST_NORMALIZER_VERSION = 1 as const;

export const StorefrontHostRejectionReasonSchema = Schema.Literals([
  'EMPTY',
  'INVALID_CHARACTER',
  'INVALID_LABEL',
  'INVALID_PORT',
  'IP_ADDRESS',
  'TOO_LONG',
  'WILDCARD',
]);
export type StorefrontHostRejectionReason = typeof StorefrontHostRejectionReasonSchema.Type;

/** A host that no spelling rule can reduce to a public hostname. The reason names the rule, never the input. */
export class StorefrontHostRejected extends Schema.TaggedError<StorefrontHostRejected>()('StorefrontHostRejected', {
  reason: StorefrontHostRejectionReasonSchema,
}) {}

const MAX_HOST_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
const hostCharacters = /^[\p{L}\p{N}\p{M}.-]+$/u;
const asciiLabel = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const portDigits = /^\d{1,5}$/u;
const addressLiteral = /^[0-9a-f:.]+$/iu;
const letter = /[a-z]/u;
const dottedQuad = /^\d+\.\d+\.\d+\.\d+$/u;
const MAX_PORT = 65_535;

const parsedHostname = (host: string): string | undefined =>
  URL.canParse(`http://${host}`) ? new URL(`http://${host}`).hostname : undefined;

/** The URL parser keeps the name as spelled, and reads an `xn--` label with a Unicode neighbour the same way. */
const isReadAsSpelled = (host: string): boolean =>
  parsedHostname(host) === host && parsedHostname(`${host}.ü`) === `${host}.xn--tda`;

const reject = (reason: StorefrontHostRejectionReason): Result.Result<never, StorefrontHostRejected> =>
  Result.fail(new StorefrontHostRejected({ reason }));

type Split = Result.Result<string, StorefrontHostRejected>;

/** The host part of `host[:port]`. A port is checked and dropped: admission is per hostname, the origin states the port. */
const hostPart = (input: string): Split => {
  if (input.startsWith('[')) {
    return reject('IP_ADDRESS');
  }
  const colons = input.split(':').length - 1;
  if (colons > 1) {
    return addressLiteral.test(input) ? reject('IP_ADDRESS') : reject('INVALID_PORT');
  }
  if (colons === 0) {
    return Result.succeed(input);
  }
  const separator = input.lastIndexOf(':');
  const port = input.slice(separator + 1);
  return portDigits.test(port) && Number(port) >= 1 && Number(port) <= MAX_PORT
    ? Result.succeed(input.slice(0, separator))
    : reject('INVALID_PORT');
};

const withoutTrailingDot = (host: string): string => (host.endsWith('.') ? host.slice(0, -1) : host);

const asciiForm = (host: string): Result.Result<string, StorefrontHostRejected> => {
  if (host === '') {
    return reject('INVALID_LABEL');
  }
  if (!hostCharacters.test(host)) {
    return reject('INVALID_CHARACTER');
  }
  if (host.split('.').includes('')) {
    return reject('INVALID_LABEL');
  }
  const ascii = parsedHostname(host);
  if (ascii === undefined) {
    return reject('INVALID_LABEL');
  }
  return dottedQuad.test(ascii) ? reject('IP_ADDRESS') : Result.succeed(ascii);
};

const checkedForm = (ascii: string): Result.Result<string, StorefrontHostRejected> => {
  if (ascii.length > MAX_HOST_LENGTH) {
    return reject('TOO_LONG');
  }
  const labels = ascii.split('.');
  // The last label names a top-level domain, which has a letter; `1-2` has none, and no resolver serves a host under it.
  return labels.every((label) => label.length <= MAX_LABEL_LENGTH && asciiLabel.test(label)) &&
    letter.test(labels.at(-1) ?? '') &&
    isReadAsSpelled(ascii)
    ? Result.succeed(ascii)
    : reject('INVALID_LABEL');
};

/**
 * The one spelling of a public hostname: lower case, IDNA A-labels, no port, no trailing dot, no wildcard and no IP
 * address. A `Host` header value and an operator's claim are reduced by this function and no other, so two spellings of
 * one host are one host and nothing that is not a hostname becomes one.
 */
export const normalizeStorefrontHost = (input: string): Result.Result<string, StorefrontHostRejected> => {
  if (input === '') {
    return reject('EMPTY');
  }
  if (input.includes('*')) {
    return reject('WILDCARD');
  }
  return Result.flatMap(hostPart(input), (host) =>
    host === '' ? reject('EMPTY') : Result.flatMap(asciiForm(withoutTrailingDot(host)), checkedForm),
  );
};

/** A hostname that is its own normalized spelling: what a claim stores and what a binding is keyed by. */
export const StorefrontHostSchema = Schema.String.check(
  Schema.makeFilter((host) =>
    Result.match(normalizeStorefrontHost(host), {
      onFailure: () => 'Expected a normalized public hostname',
      onSuccess: (normalized) => (normalized === host ? undefined : 'Expected a normalized public hostname'),
    }),
  ),
).pipe(Schema.brand('StorefrontHost'));
export type StorefrontHost = typeof StorefrontHostSchema.Type;

const canonicalLanguage = Option.liftThrowable((tag: string) => Intl.getCanonicalLocales(tag)[0]);
const languageTag = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.makeFilter((tag) => Option.contains(canonicalLanguage(tag), tag) || 'Expected a canonical language tag'),
);
const segment = Schema.String.check(Schema.isMaxLength(35), Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u));
const languageRoute = Schema.Struct({
  catalogLocale: Schema.String.check(
    Schema.isMinLength(2),
    Schema.isMaxLength(64),
    Schema.isPattern(/^[^\s\p{Cc}]+$/u),
  ),
  enabled: Schema.Boolean,
  language: languageTag,
  namespaces: Schema.Struct({ content: segment, product: segment, productCategory: segment }),
  preferredHost: StorefrontHostSchema,
  /** The Storefront owner declares that the active application revision serves public Category pages in this language.
   * Missing or false means unsupported. This neither grants Catalog disclosure nor establishes an indexed hit. */
  servesProductCategories: Schema.optionalKey(Schema.Boolean),
  /** The active application revision serves published, subjectless Tenant Content page uses in this language.
   * Missing or false means unsupported. This grants no authorization and enables neither other scopes nor Category pages. */
  servesTenantContent: Schema.optionalKey(Schema.Boolean),
  /** Explicit support for subjectless Channel and Storefront Content, independent of Tenant pages. */
  servesScopedContent: Schema.optionalKey(Schema.Boolean),
  urlSegment: Schema.optionalKey(segment),
});

interface LanguageRoutes {
  readonly defaultLanguage?: string;
  readonly languages: readonly Pick<typeof languageRoute.Type, 'language' | 'namespaces' | 'urlSegment'>[];
  readonly xDefaultLanguage?: string;
}

const isUnique = (values: readonly string[]): boolean => new Set(values).size === values.length;

const reservedRoots = new Set(['api', 'health', 'static', 'upload', 'assets', '_next', 'storefront']);

export const languageProblem = ({
  defaultLanguage,
  languages,
  xDefaultLanguage,
}: LanguageRoutes): string | undefined => {
  const tags = languages.map((entry) => entry.language);
  const segments = languages.flatMap(({ urlSegment }) => (urlSegment === undefined ? [] : [urlSegment]));
  if (
    segments.some((root) => reservedRoots.has(root)) ||
    languages.some(
      (route) =>
        route.urlSegment === undefined && Object.values(route.namespaces).some((name) => reservedRoots.has(name)),
    )
  ) {
    return 'A language cannot claim a reserved storefront path';
  }
  if (!isUnique(tags) || !isUnique(segments)) {
    return 'Languages and their URL segments must be unique';
  }
  const bare = languages.find(({ urlSegment }) => urlSegment === undefined);
  if (bare !== undefined && languages.length > 1) {
    if (segments.length !== languages.length - 1 || bare.language !== defaultLanguage) {
      return 'Only the declared default language can retain unprefixed paths';
    }
    const claimed = new Set([bare.language, ...Object.values(bare.namespaces)]);
    if (segments.some((candidate) => claimed.has(candidate))) {
      return 'A language prefix cannot take over a default language path';
    }
  }
  if (languages.some(({ namespaces }) => !isUnique(Object.values(namespaces)))) {
    return 'The path namespaces of a language must differ';
  }
  if (xDefaultLanguage !== undefined && !tags.includes(xDefaultLanguage)) {
    return 'The x-default designation must name a configured language';
  }
  return defaultLanguage === undefined || tags.includes(defaultLanguage)
    ? undefined
    : 'The default language must be a configured language';
};

// Disabled routes still participate in collision checks. Enabling one must never displace another language.
export const StorefrontRoutingSchema = Schema.Struct({
  defaultLanguage: Schema.optionalKey(languageTag),
  indexable: Schema.Boolean,
  languages: Schema.Array(languageRoute).check(Schema.isMaxLength(200)),
  variantParameter: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^[A-Za-z0-9_.-]+$/u)),
  ),
  xDefaultLanguage: Schema.optionalKey(languageTag),
}).check(Schema.makeFilter(languageProblem));
export type StorefrontRouting = typeof StorefrontRoutingSchema.Type;

export { isLanguageTag } from './language-tag.ts';
