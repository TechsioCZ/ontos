import { Schema } from 'effect';

import { ExchangeOriginSchema } from './scenario.ts';

/*
 * A recorded HTTP exchange: the evidence a PASS or FAIL stands on. What is stored is sanitized: no credential, cookie or
 * token survives, bodies are cut to a bounded excerpt with their digest kept, and the headers of the request that the
 * client sent are listed so that "no secret in the URL or in a cookie" is checkable from the record alone.
 */

const HeaderListSchema = Schema.Array(Schema.Tuple([Schema.String, Schema.String]));

/**
 * A call a deployment made of the Storefront API while it answered an exchange, as the recording pass-through saw it.
 * A call made for another request of the same deployment in that time is listed too; its correlation id tells them apart.
 */
const OwnerCallSchema = Schema.Struct({
  /** When the call arrived, in milliseconds after the request of the exchange was sent. */
  afterMs: Schema.Number,
  bodyExcerpt: Schema.String,
  bodySha256: Schema.String,
  /** The id the deployment gave every read of one page. */
  correlation: Schema.optional(Schema.String),
  method: Schema.String,
  path: Schema.String,
  status: Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 100 })),
});
export type OwnerCall = typeof OwnerCallSchema.Type;

export const ExchangeSchema = Schema.Struct({
  /** Who sent the request, as the report names it (a deployment fixture and its Tenant), never an id or a secret. */
  caller: Schema.String.check(Schema.isNonEmpty()),
  /** Where a fault was injected and what it was, when the exchange ran under one. */
  injection: Schema.optional(Schema.Struct({ fault: Schema.String, point: Schema.String })),
  /** A short statement of what this exchange is in its scenario. */
  language: Schema.optional(Schema.String),
  note: Schema.String,
  /** Which side answered: a storefront deployment, or the Storefront API edge. A row's PASS asks for one of them. */
  origin: ExchangeOriginSchema,
  /** The owner side of a deployment's answer; none of an exchange with the edge. */
  ownerCalls: Schema.optional(Schema.Array(OwnerCallSchema)),
  request: Schema.Struct({
    /** The digest of the Cookie header sent, whose value the record does not keep: two cookies are told apart by it. */
    cookieSha256: Schema.optional(Schema.String),
    headers: HeaderListSchema,
    host: Schema.String,
    method: Schema.String,
    path: Schema.String,
    /** The loopback port the request was sent to: what was reached, whatever the Host header claimed. */
    port: Schema.Int,
  }),
  response: Schema.Struct({
    bodyBytes: Schema.Int,
    bodyExcerpt: Schema.String,
    bodySha256: Schema.String,
    /** When each body chunk arrived, in milliseconds after the request was sent. */
    chunks: Schema.Array(Schema.Struct({ atMs: Schema.Number, bytes: Schema.Int })),
    endAtMs: Schema.Number,
    firstByteAtMs: Schema.Number,
    headers: HeaderListSchema,
    headersAtMs: Schema.optional(Schema.Number),
    status: Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 100 })),
  }),
  /** The scenario that recorded the exchange: a row's PASS cites only its own. */
  scenario: Schema.String.check(Schema.isNonEmpty()),
  startedAt: Schema.DateTimeUtcFromString,
});
export type Exchange = typeof ExchangeSchema.Type;

/** Headers whose value is a credential or a session: the name stays, the value goes. */
const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'ontos-customer-session',
  'ontos-guest-session',
  'proxy-authorization',
  'set-cookie',
  'x-api-key',
]);

const JWT = /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/gu;
const BEARER = /\b(?:Bearer|Basic)\s+[\w.~+/=-]{8,}/gu;
const FORM_SECRET = /\b(?:client_secret|password|access_token|refresh_token|token|api_key|apikey|secret)=[^&\s"]+/gu;
const JSON_SECRET =
  /"(?:client_secret|password|access_token|refresh_token|token|api_key|apiKey|secret)"\s*:\s*"[^"]*"/gu;
/** A private network address of the machine a run was made on; loopback stays, the evidence names it. */
const PRIVATE_ADDRESS = /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2}\b/gu;
/** The same of an overlay network, which numbers its machines in 100.64.0.0/10, and of a link-local address. */
const OVERLAY_ADDRESS = /\b(?:169\.254|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))(?:\.\d{1,3}){2}\b/gu;
/** A Guest reference of the Customer Context owner, whatever carries it: the uuid is the same secret in both kinds. */
const GUEST_REFERENCE = /ccc:guest-(?:session|evidence):[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/giu;
const EXCERPT_LIMIT = 8192;

/** Removes the run's own secrets and anything shaped like a token from text. */
export const redactText = (text: string, secrets: readonly string[]): string => {
  let redacted = text;
  for (const secret of secrets) {
    if (secret.length >= 6) {
      redacted = redacted.replaceAll(secret, '[redacted]');
    }
  }
  return redacted
    .replaceAll(JWT, '[jwt]')
    .replaceAll(BEARER, '[credential]')
    .replaceAll(FORM_SECRET, '[form-secret]')
    .replaceAll(JSON_SECRET, '"[json-secret]"')
    .replaceAll(GUEST_REFERENCE, '[guest-reference]')
    .replaceAll(PRIVATE_ADDRESS, '[private-address]')
    .replaceAll(OVERLAY_ADDRESS, '[private-address]');
};

export const redactHeaders = (headers: readonly (readonly [string, string])[], secrets: readonly string[]) =>
  headers.map(([name, value]): readonly [string, string] => [
    name,
    SENSITIVE_HEADERS.has(name.toLowerCase()) ? '[redacted]' : redactText(value, secrets),
  ]);

/** The bounded, sanitized excerpt of a body. */
export const excerptOf = (text: string, secrets: readonly string[], limit = EXCERPT_LIMIT): string => {
  const cut = text.length > limit ? `${text.slice(0, limit)}\n[cut: ${text.length - limit} characters]` : text;
  return redactText(cut, secrets);
};
