import { Effect, Option, Schema, SchemaGetter, SchemaIssue } from 'effect';

export const EXTERNAL_URL_MAX_LENGTH = 2048;
export const EXTERNAL_HOST_MAX_LENGTH = 253;

const HTTPS_PREFIX = 'https://';
/** The stored host form; the database constraint on an allowed host is the same expression. */
const HOST_PATTERN = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/u;
/** A parser rewrites every numeric spelling of an IPv4 address into this dotted form. */
const IPV4_PATTERN = /^\d+(?:\.\d+){3}$/u;
const FORBIDDEN_ANYWHERE = /[\s\p{Cc}\\]/u;
const AUTHORITY_PATTERN = /^[^/?#]*/u;
/** A host and, at most, the default port: no userinfo, percent-encoding, IPv6 literal or other port. */
const HOST_AND_DEFAULT_PORT_PATTERN = /^[^@%:[\]]+(?::443)?$/u;
const HOST_ONLY_FORBIDDEN = /[/?#:]/u;

const parseUrl = Option.liftThrowable((input: string) => new URL(input));

const isWritableUrl = (input: string): boolean =>
  input.length <= EXTERNAL_URL_MAX_LENGTH &&
  input.isWellFormed() &&
  !FORBIDDEN_ANYWHERE.test(input) &&
  input.startsWith(HTTPS_PREFIX) &&
  HOST_AND_DEFAULT_PORT_PATTERN.test(AUTHORITY_PATTERN.exec(input.slice(HTTPS_PREFIX.length))?.[0] ?? '');

const isCanonicalHostName = (host: string): boolean =>
  host.length <= EXTERNAL_HOST_MAX_LENGTH && HOST_PATTERN.test(host) && !IPV4_PATTERN.test(host);

/** Host administration still uses the database's plain-host format, independent of navigation. */
const canonicalHostUrl = (input: string): Option.Option<string> =>
  Option.liftPredicate(input, isWritableUrl).pipe(
    Option.flatMap(parseUrl),
    Option.flatMap((url) => {
      const host = url.hostname.endsWith('.') ? url.hostname.slice(0, -1) : url.hostname;
      if (!isCanonicalHostName(host)) {
        return Option.none();
      }
      url.hostname = host;
      return Option.liftPredicate(url.href, (href) => href.length <= EXTERNAL_URL_MAX_LENGTH);
    }),
  );

const canonicalHost = (input: string): Option.Option<string> =>
  HOST_ONLY_FORBIDDEN.test(input)
    ? Option.none()
    : canonicalHostUrl(`${HTTPS_PREFIX}${input}`).pipe(Option.map((href) => new URL(href).hostname));

const canonicalUrl = (input: string): Option.Option<string> =>
  Option.liftPredicate(
    input,
    (value) =>
      value.length <= EXTERNAL_URL_MAX_LENGTH &&
      value.isWellFormed() &&
      !/[\p{Cc}\\]/u.test(value) &&
      /^(?:https?:\/\/[^/?#\s]|(?:mailto|tel):\S)/iu.test(value) &&
      // A percent-encoded host only disguises where a link goes.
      !/^https?:\/\/[^/?#]*%/iu.test(value),
  ).pipe(
    Option.flatMap(parseUrl),
    // A user name or password before the host only disguises where a link goes.
    Option.filter(
      (url) =>
        ['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol) && url.username === '' && url.password === '',
    ),
    Option.map((url) => {
      if (url.hostname.endsWith('.') && url.hostname.length > 1) {
        url.hostname = url.hostname.slice(0, -1);
      }
      return url.href;
    }),
    Option.filter((href) => href.length <= EXTERNAL_URL_MAX_LENGTH),
  );

const canonicalising = (canonicalise: (input: string) => Option.Option<string>, message: string) =>
  SchemaGetter.transformEffect<string, string>((input, options) =>
    Option.match(canonicalise(input), {
      onNone: () => Effect.fail(new SchemaIssue.InvalidValue({ message }, input, options)),
      onSome: (canonical) => Effect.succeed(canonical),
    }),
  );

const isCanonical = (canonicalise: (input: string) => Option.Option<string>, message: string) =>
  Schema.makeFilter((value: string) => Option.contains(canonicalise(value), value) || message);

const URL_MESSAGE = 'Expected an HTTP, HTTPS, mailto or tel link';
const HOST_MESSAGE = 'Expected a plain host name';

const CanonicalExternalUrlSchema = Schema.String.check(isCanonical(canonicalUrl, URL_MESSAGE)).pipe(
  Schema.brand('ContentExternalUrl'),
);
const CanonicalExternalHostSchema = Schema.String.check(isCanonical(canonicalHost, HOST_MESSAGE)).pipe(
  Schema.brand('ContentExternalHost'),
);

/** Decodes any accepted spelling into the canonical `href`. */
export const ExternalUrlSchema = Schema.String.pipe(
  Schema.decodeTo(CanonicalExternalUrlSchema, {
    decode: canonicalising(canonicalUrl, URL_MESSAGE),
    encode: SchemaGetter.passthrough<string>(),
  }),
);
export type ExternalUrl = typeof ExternalUrlSchema.Type;

/** Decodes a host name into the database key used by host administration. */
export const ExternalHostSchema = Schema.String.pipe(
  Schema.decodeTo(CanonicalExternalHostSchema, {
    decode: canonicalising(canonicalHost, HOST_MESSAGE),
    encode: SchemaGetter.passthrough<string>(),
  }),
);
export type ExternalHost = typeof ExternalHostSchema.Type;
