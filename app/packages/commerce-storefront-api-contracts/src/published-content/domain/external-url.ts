import { Effect, Option, Schema, SchemaGetter, SchemaIssue } from 'effect';

const EXTERNAL_URL_MAX_LENGTH = 2048;
const EXTERNAL_HOST_MAX_LENGTH = 253;

const HTTPS_PREFIX = 'https://';
/** The stored host form; the database constraint on an allowed host is the same expression. */
const HOST_PATTERN = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/u;
/** A parser rewrites every numeric spelling of an IPv4 address into this dotted form. */
const IPV4_PATTERN = /^\d+(?:\.\d+){3}$/u;
const FORBIDDEN_ANYWHERE = /[\s\p{Cc}\\]/u;
const AUTHORITY_PATTERN = /^[^/?#]*/u;
/** A host and, at most, the default port: no userinfo, percent-encoding, IPv6 literal or other port. */
const HOST_AND_DEFAULT_PORT_PATTERN = /^[^@%:[\]]+(?::443)?$/u;

const parseUrl = Option.liftThrowable((input: string) => new URL(input));

const isWritableUrl = (input: string): boolean =>
  input.length <= EXTERNAL_URL_MAX_LENGTH &&
  input.isWellFormed() &&
  !FORBIDDEN_ANYWHERE.test(input) &&
  input.startsWith(HTTPS_PREFIX) &&
  HOST_AND_DEFAULT_PORT_PATTERN.test(AUTHORITY_PATTERN.exec(input.slice(HTTPS_PREFIX.length))?.[0] ?? '');

const isCanonicalHostName = (host: string): boolean =>
  host.length <= EXTERNAL_HOST_MAX_LENGTH && HOST_PATTERN.test(host) && !IPV4_PATTERN.test(host);

/**
 * The one judgement of an external link: the document, the allow-list Action and the allow-list row all use it, so the
 * string that is stored is the string whose host is judged.
 */
const canonicalUrl = (input: string): Option.Option<string> =>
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

const canonicalising = (canonicalise: (input: string) => Option.Option<string>, message: string) =>
  SchemaGetter.transformEffect<string, string>((input, options) =>
    Option.match(canonicalise(input), {
      onNone: () => Effect.fail(new SchemaIssue.InvalidValue({ message }, input, options)),
      onSome: (canonical) => Effect.succeed(canonical),
    }),
  );

const isCanonical = (canonicalise: (input: string) => Option.Option<string>, message: string) =>
  Schema.makeFilter((value: string) => Option.contains(canonicalise(value), value) || message);

const URL_MESSAGE = 'Expected an HTTPS URL with a plain host name';

const CanonicalExternalUrlSchema = Schema.String.check(isCanonical(canonicalUrl, URL_MESSAGE)).pipe(
  Schema.brand('ContentExternalUrl'),
);

/** Decodes any accepted spelling into the canonical `href`. */
export const ExternalUrlSchema = Schema.String.pipe(
  Schema.decodeTo(CanonicalExternalUrlSchema, {
    decode: canonicalising(canonicalUrl, URL_MESSAGE),
    encode: SchemaGetter.passthrough<string>(),
  }),
);
