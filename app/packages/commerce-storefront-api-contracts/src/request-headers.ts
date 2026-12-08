import { Schema } from 'effect';

/**
 * Request headers a storefront backend sends. Authorization and the customer session are secrets
 * with their own handling and are not part of this transport contract.
 */
export const storefrontHeaderNames = {
  channel: 'ontos-channel',
  correlationId: 'x-correlation-id',
  idempotencyKey: 'idempotency-key',
  traceparent: 'traceparent',
} as const;

/** A selector the application is checked against; it grants nothing. */
export const StorefrontChannelSchema = Schema.Literals(['B2C', 'B2B']);
export type StorefrontChannel = typeof StorefrontChannelSchema.Type;

const correlationText = Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^[\w.:-]+$/u));

/**
 * A short token that cannot forge a log line. It identifies a request and authorizes nothing. The
 * bound holds on both sides, so `Schema.is` and decoding refuse the same values.
 */
export const StorefrontCorrelationIdSchema = correlationText.pipe(
  Schema.brand('StorefrontCorrelationId'),
  Schema.decodeTo(correlationText),
);

/** W3C Trace Context `traceparent`, version 00; all-zero identifiers are invalid. */
export const StorefrontTraceparentSchema = Schema.String.check(
  Schema.isPattern(/^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/u),
);

const idempotencyKeyText = Schema.String.check(Schema.isPattern(/^\P{Cc}{1,200}$/u));

/** The bound owners apply to the same header: 1..200 characters, no control characters. */
export const StorefrontIdempotencyKeySchema = idempotencyKeyText.pipe(
  Schema.brand('StorefrontIdempotencyKey'),
  Schema.decodeTo(idempotencyKeyText),
);

const readHeaderFields = {
  'ontos-channel': StorefrontChannelSchema,
  traceparent: Schema.optionalKey(StorefrontTraceparentSchema),
  'x-correlation-id': Schema.optionalKey(StorefrontCorrelationIdSchema),
};

export const StorefrontReadRequestHeadersSchema = Schema.Struct(readHeaderFields);
export type StorefrontReadRequestHeaders = typeof StorefrontReadRequestHeadersSchema.Type;

export const StorefrontActionRequestHeadersSchema = Schema.Struct({
  ...readHeaderFields,
  'idempotency-key': StorefrontIdempotencyKeySchema,
});
export type StorefrontActionRequestHeaders = typeof StorefrontActionRequestHeadersSchema.Type;
