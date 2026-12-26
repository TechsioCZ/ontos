import '../d24/server-only.ts';
import { Layer, Logger, Redacted, Schema, Tracer } from 'effect';
import { Headers } from 'effect/http';

const WITHHELD = '[REDACTED]';
const PLACEHOLDER = ':id';

/**
 * Request and response headers that carry a credential, a session or a token: never logged, traced or shown. Effect's own
 * list (`Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key`) is kept and these are added to it.
 */
export const REDACTED_HEADER_NAMES: readonly string[] = [
  'authorization',
  'cookie',
  'ontos-customer-session',
  'ontos-guest-session',
  'proxy-authorization',
  'set-cookie',
  'x-api-key',
  'x-csrf-token',
];

const SENSITIVE_HEADERS: ReadonlySet<string> = new Set(REDACTED_HEADER_NAMES);

const SENSITIVE_QUERY_NAMES =
  'access_token|api[-_]?key|client[-_]?secret|code|guest[-_]?(?:session|evidence)(?:[-_]?(?:ref|id))?|id_token|password|refresh_token|secret|session|sig|signature|token|voucher(?:[-_]?(?:code|ref))?';
const SENSITIVE_QUERY = new RegExp(`^(?:${SENSITIVE_QUERY_NAMES})$`, 'iu');

/**
 * A credential in a query of free text (`?token=abc`, `&sig=abc`), or in a value that starts with one: the name stays,
 * the value goes. A backslash belongs to the value unless it escapes the quote that ends it.
 */
const QUERY_CREDENTIAL = new RegExp(
  `(?<name>(?:^|[?&"'])(?:${SENSITIVE_QUERY_NAMES})=)(?:[^&\\s"'#\\\\]|\\\\+(?!["\\\\]))+`,
  'giu',
);

/**
 * A credential of the `Bearer` or `Basic` scheme, whoever issued it: the scheme stays, the credential goes. A short one
 * is told from the next word of a sentence by a digit or a sign no word has.
 */
const SCHEME_CREDENTIAL = /\b(?<scheme>Bearer|Basic)\s+(?:[\w.~+/=-]{8,}|(?=[\w.~+/=-]*[\d~+/=_])[\w.~+/=-]+)/gu;

/** A token or secret member of a quoted answer of a token issuer, however many times its quotes were escaped. */
const TOKEN_MEMBER = /(?<name>(?:access_token|client_secret|id_token|refresh_token)\\*"\s*:\s*\\*")[^"\\]+/giu;

/** The member names of a quoted Cart request or answer that carry a Guest reference, a Guest session or a voucher code. */
const CART_SECRET_NAMES =
  'guest[-_]?(?:session|evidence)(?:[-_]?(?:ref|id))?|voucher[-_]?(?:code|ref)|ontos-(?:guest|customer)-session|password';

/**
 * Every Guest reference the Customer Context owner issues, wherever it appears (a header value, a member, a sentence): the
 * reference is `ccc:guest-session:<uuid>` or `ccc:guest-evidence:<uuid>` and the uuid is the same secret in both. The
 * Guest cookie of the application's own backend holds it percent-encoded, so that form is withheld as well.
 */
const GUEST_REFERENCE = /ccc(?::|%3A)guest-(?:session|evidence)(?::|%3A)[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/giu;

/**
 * A Guest reference, session or voucher code member of a quoted Cart request or answer: the name stays, the value goes. A
 * value that holds an escaped quote is withheld whole; a log line that quotes a line that was JSON escapes the quotes of
 * both its names and its values, and the value ends at the quote that is escaped as often as the name's.
 */
const CART_SECRET_MEMBER = new RegExp(
  `(?<name>(?:${CART_SECRET_NAMES})(?<quote>\\\\*)"\\s*:\\s*\\k<quote>")(?:(?!(?<!\\\\)\\k<quote>")[\\s\\S])*`,
  'giu',
);

/** The voucher codes of a Cart request or answer (`"voucherCodes":["A","B"]`) and the code of a nested voucher. */
const VOUCHER_CODES_MEMBER = /(?<name>voucher[-_]?codes\\*"\s*:\s*)\[[^\]]*\]/giu;
const NESTED_VOUCHER_CODE = /(?<name>voucher\\*"\s*:\s*\{\s*\\*"code\\*"\s*:\s*\\*")[^"\\]+/giu;

/** A session header written as `name: value` or `name=value` in free text. */
const SESSION_HEADER_TEXT = /(?<name>ontos-(?:guest|customer)-session\s*[:=]\s*)[^\s,;"']+/giu;

/** A session cookie as free text: the portal's `<realm>.session_token` and the storefront's own `__Host-ontos-session`. */
const SESSION_COOKIE_TEXT = /(?<name>(?:session_token|__Host-ontos-session)=)[^\s;,"']+/giu;

/** Headers whose value is a URL, so it is redacted as one: a referrer or an origin carries the page a visitor came from. */
const URL_HEADERS: ReadonlySet<string> = new Set(['content-location', 'location', 'origin', 'referer']);

/**
 * The path segments after which the next one is an identifier of a person or an account (a Retail profile, a Counterparty,
 * an address, an invitation, a consent, an access grant, an enrollment attempt). Catalog ids in a path are public and stay.
 */
const IDENTIFIER_COLLECTIONS: ReadonlySet<string> = new Set([
  'access-grants',
  'addresses',
  'consents',
  'counterparties',
  'customer-enrollments',
  'invitations',
  'profiles',
  'retail-profiles',
]);

export const isSensitiveHeader = (name: string): boolean => SENSITIVE_HEADERS.has(name.toLowerCase());

/** The headers of a Node-style request, whose repeated headers are arrays, as pairs `redactHeaders` takes. */
export const headerPairs = (
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): readonly (readonly [string, string])[] =>
  Object.entries(headers).flatMap(([name, value]): readonly (readonly [string, string])[] =>
    value === undefined ? [] : [[name, [value].flat().join(', ')]],
  );

/** A path with the identifier of every person or account it names withheld. */
export const redactPath = (path: string): string => {
  const segments = path.split('/');
  return segments
    .map((segment, position) => {
      const collection = segments[position - 1];
      return collection !== undefined && IDENTIFIER_COLLECTIONS.has(collection.toLowerCase()) && segment !== ''
        ? PLACEHOLDER
        : segment;
    })
    .join('/');
};

/**
 * A URL as a trace attribute may carry it (`url.full`, `url.path`): without user information, without a fragment, with the
 * value of every credential-looking query parameter withheld and the identifier of every person or account in its path.
 */
export const redactUrl = (raw: string): string => {
  // The opaque origin names nothing, and resolving it as a path would say something else was sent.
  if (raw === 'null') {
    return raw;
  }
  try {
    const url = new URL(raw, 'https://redacted.invalid');
    url.username = '';
    url.password = '';
    url.hash = '';
    for (const name of new Set(url.searchParams.keys())) {
      if (SENSITIVE_QUERY.test(name)) {
        url.searchParams.set(name, WITHHELD);
      }
    }
    url.pathname = redactPath(url.pathname);
    const text = raw.startsWith('/') ? `${url.pathname}${url.search}` : url.toString();
    return text.replaceAll('%5BREDACTED%5D', WITHHELD).replaceAll('%3Aid', PLACEHOLDER);
  } catch {
    return WITHHELD;
  }
};

/** Free text with every credential that looks like one withheld: a credential in a query, a bearer or basic credential. */
const redactLooseCredentials = (text: string): string =>
  text
    .replaceAll(QUERY_CREDENTIAL, `$<name>${WITHHELD}`)
    .replaceAll(SCHEME_CREDENTIAL, `$<scheme> ${WITHHELD}`)
    .replaceAll(TOKEN_MEMBER, `$<name>${WITHHELD}`)
    .replaceAll(CART_SECRET_MEMBER, `$<name>${WITHHELD}`)
    .replaceAll(VOUCHER_CODES_MEMBER, `$<name>["${WITHHELD}"]`)
    .replaceAll(NESTED_VOUCHER_CODE, `$<name>${WITHHELD}`)
    .replaceAll(SESSION_HEADER_TEXT, `$<name>${WITHHELD}`)
    .replaceAll(SESSION_COOKIE_TEXT, `$<name>${WITHHELD}`)
    .replaceAll(GUEST_REFERENCE, WITHHELD);

const jsonEscaped = (text: string): string => text.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`);

/**
 * Free text (an error message, a stack) with each known secret value replaced, as it stands and as JSON escapes it once
 * or twice (a log line is JSON and may quote a line that was; a secret with a quote or a backslash in it is written
 * escaped); an empty secret replaces nothing.
 */
export const redactSecrets = (text: string, secrets: readonly Redacted.Redacted[]): string => {
  let redacted = text;
  for (const secret of secrets) {
    const value = Redacted.value(secret);
    if (value !== '') {
      const once = jsonEscaped(value);
      // The longest form first, so a shorter one never leaves its escapes behind.
      redacted = redacted
        .replaceAll(jsonEscaped(once), WITHHELD)
        .replaceAll(once, WITHHELD)
        .replaceAll(value, WITHHELD);
    }
  }
  return redacted;
};

const identifierInText = new RegExp(`\\b(${[...IDENTIFIER_COLLECTIONS].join('|')})/[^\\s/"'?#\\\\]+`, 'giu');

/** Free text with each known secret replaced and the identifier of every person or account in a path it quotes. */
export const redactText = (text: string, secrets: readonly Redacted.Redacted[]): string =>
  redactLooseCredentials(redactSecrets(text, secrets)).replaceAll(identifierInText, `$1/${PLACEHOLDER}`);

/** A header's value as a log may show it: withheld by its name, redacted as a URL by its kind, by what it looks like otherwise. */
const redactHeaderValue = (name: string, value: string): string => {
  if (isSensitiveHeader(name)) {
    return WITHHELD;
  }
  return URL_HEADERS.has(name.toLowerCase()) ? redactUrl(value) : redactLooseCredentials(value);
};

/** The headers of a request or response as a log may show them: names are kept, credential values are not. */
export const redactHeaders = (headers: Iterable<readonly [string, string]>): Record<string, string> =>
  Object.fromEntries(
    Array.from(headers, ([name, value]) => [name.toLowerCase(), redactHeaderValue(name, value)] as const),
  );

const isText = Schema.is(Schema.String);
const isHeaderRecord = Schema.is(
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)])),
);

const ABSOLUTE_URL = /^https?:\/\//iu;

const redactHeaderValues = (name: string, value: string | readonly string[]): string | readonly string[] =>
  isText(value) ? redactHeaderValue(name, value) : value.map((one) => redactHeaderValue(name, one));

/**
 * The arguments of a log call as the server may write them: a header record has its credentials withheld, a URL its
 * credentials and identifiers, a text its secrets. Anything else is left as it is, so a handler that reads an argument by
 * its shape (an error log of a not-found) still can.
 */
export const redactLogArguments = (
  args: readonly unknown[],
  secrets: readonly Redacted.Redacted[],
): readonly unknown[] =>
  args.map((argument) => {
    if (isText(argument)) {
      return ABSOLUTE_URL.test(argument) ? redactUrl(argument) : redactText(argument, secrets);
    }
    if (isHeaderRecord(argument) && Object.getPrototypeOf(argument) === Object.prototype) {
      return Object.fromEntries(
        Object.entries(argument).map(([name, value]) => [name, redactHeaderValues(name, value)] as const),
      );
    }
    return argument;
  });

const URL_ATTRIBUTES: ReadonlySet<string> = new Set(['http.target', 'http.url', 'url.full', 'url.path']);
/** The span attribute that holds a query on its own, with no path or `?` before it. */
const QUERY_ATTRIBUTE = 'url.query';

const redactQuery = (query: string): string => redactUrl(`/?${query}`).replace(/^\/\?/u, '');

const redactedAttribute = (key: string, value: Schema.Json): Schema.Json => {
  if (!isText(value)) {
    return value;
  }
  if (URL_ATTRIBUTES.has(key)) {
    return redactUrl(value);
  }
  return key === QUERY_ATTRIBUTE ? redactQuery(value) : value;
};

/** A span whose URL attributes are redacted as they are set, so no exporter ever receives an identifier of a person. */
class RedactingSpan extends Tracer.NativeSpan {
  override attribute(key: string, value: Schema.Json): void {
    super.attribute(key, redactedAttribute(key, value));
  }
}

/** The tracer of the storefront backend: spans of the native kind that withhold the identifiers in a URL. */
export const redactingTracer: Tracer.Tracer = Tracer.make({ span: (options) => new RedactingSpan(options) });

/**
 * What the backend's logs and traces show of a request: JSON log lines with every known secret and path identifier
 * withheld, URL attributes of spans redacted, and Effect's header redaction list extended with the session and the
 * anti-forgery header.
 */
export const redactingLogger = (secrets: readonly Redacted.Redacted[]) =>
  Logger.formatJson.pipe(
    Logger.map((line) => redactText(line, secrets)),
    Logger.withConsoleLog,
  );

export const redactedObservability = (secrets: readonly Redacted.Redacted[]): Layer.Layer<never> =>
  Layer.mergeAll(
    Logger.layer([redactingLogger(secrets)]),
    Layer.succeed(Tracer.Tracer, redactingTracer),
    Layer.succeed(Headers.CurrentRedactedNames, REDACTED_HEADER_NAMES),
  );
