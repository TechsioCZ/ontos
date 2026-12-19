import { Schema, SchemaTransformation } from 'effect';
import { HttpApiSchema } from 'effect/http-api';

/**
 * Request headers a storefront backend sends. `Authorization` is the Bearer security scheme of the OpenAPI document,
 * not a header of these schemas; the customer session is a secret the edge reads and never logs.
 */
export const storefrontHeaderNames = {
  channel: 'ontos-channel',
  correlationId: 'x-correlation-id',
  customerSession: 'ontos-customer-session',
  guestSession: 'ontos-guest-session',
  idempotencyKey: 'idempotency-key',
  ifMatch: 'if-match',
  traceparent: 'traceparent',
} as const;

/** The response headers of a change (ADR-0037 decisions 2 and 4). */
export const storefrontResponseHeaderNames = {
  entityTag: 'etag',
  idempotentReplayed: 'idempotent-replayed',
  location: 'location',
  retryAfter: 'retry-after',
} as const;

/** The methods that change something. Each carries an Idempotency-Key; none of the others may. */
export const storefrontChangeMethods = ['DELETE', 'PATCH', 'POST', 'PUT'] as const;
export type StorefrontChangeMethod = (typeof storefrontChangeMethods)[number];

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

/** An existing Guest session reference issued by Customer Context. It grants no access by itself. */
export const StorefrontGuestSessionRefSchema = Schema.String.check(
  Schema.isPattern(/^ccc:guest-session:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u),
);

/** The owner read an anonymous purchase asks for its context. */
export const STOREFRONT_PURCHASING_CONTEXT = 'commerce.customer-context.api.storefront-purchasing-context';

/** The owner read that proves a Product visible, which every anonymous purchase of it starts with. */
export const STOREFRONT_PRODUCT_VISIBILITY = 'commerce.assortment.api.storefront-product-visibility';

/**
 * Whether a route reads the optional Guest session header: exactly the ones that ask for a Guest's purchasing context of
 * a purchase of a visible Product on `B2C`, the only Channel a Guest session is issued for. The Market list asks the
 * same owner for display currencies only and reads none.
 */
export const storefrontAcceptsGuestSession = (ownerOperations: readonly string[], channels: readonly string[]) =>
  channels.includes('B2C') &&
  ownerOperations.includes(STOREFRONT_PRODUCT_VISIBILITY) &&
  ownerOperations.includes(STOREFRONT_PURCHASING_CONTEXT);

const readHeaderFields = {
  'ontos-channel': StorefrontChannelSchema,
  traceparent: Schema.optionalKey(StorefrontTraceparentSchema),
  'x-correlation-id': Schema.optionalKey(StorefrontCorrelationIdSchema),
};

/**
 * The customer's session as the storefront holds it. The edge judges it through the owner and the schema bounds
 * nothing: its only part in the OpenAPI document is to state the header.
 */
export const StorefrontCustomerSessionSchema = Schema.String;

export const StorefrontReadRequestHeadersSchema = Schema.Struct(readHeaderFields);
export type StorefrontReadRequestHeaders = typeof StorefrontReadRequestHeadersSchema.Type;

/** A public read of a Guest's purchase; without the session it is answered as an anonymous display. */
export const StorefrontGuestPurchaseRequestHeadersSchema = Schema.Struct({
  ...readHeaderFields,
  'ontos-guest-session': Schema.optionalKey(StorefrontGuestSessionRefSchema),
});

export const StorefrontActionRequestHeadersSchema = Schema.Struct({
  ...readHeaderFields,
  'idempotency-key': StorefrontIdempotencyKeySchema,
});
export type StorefrontActionRequestHeaders = typeof StorefrontActionRequestHeadersSchema.Type;

/**
 * An owner's revision of one resource, as the owner counts it. Some owners start at 0 (address defaults), so 0 is a
 * revision too.
 */
export const StorefrontRevisionSchema = Schema.Int.check(
  Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 }),
);
export type StorefrontRevision = typeof StorefrontRevisionSchema.Type;

const entityTagText = Schema.String.check(Schema.isPattern(/^"(?:0|[1-9]\d{0,15})"$/u));

/**
 * `ETag` and `If-Match`: exactly one strong entity tag holding the owner's revision in quotes, for example `"3"`. A weak
 * tag, a list and `*` say nothing about one revision and are refused, so a change never applies to an unseen state.
 */
export const StorefrontEntityTagSchema = entityTagText.pipe(
  Schema.decodeTo(
    StorefrontRevisionSchema,
    SchemaTransformation.transform({
      decode: (tag) => Number(tag.slice(1, -1)),
      encode: (revision) => `"${revision}"`,
    }),
  ),
);

/** `Idempotent-Replayed`: present only on the answer to a repeat of a change the owner had already recorded. */
export const StorefrontIdempotentReplayedSchema = Schema.Literal('true');

/** `Retry-After` in whole seconds, as the edge answers it. */
export const StorefrontRetryAfterSchema = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isBetween({ maximum: 86_400, minimum: 1 }),
);

/** The request headers of a change of a versioned resource. `If-Match` stays optional here: its absence is a `428`. */
export const StorefrontVersionedChangeRequestHeadersSchema = Schema.Struct({
  ...readHeaderFields,
  'idempotency-key': StorefrontIdempotencyKeySchema,
  'if-match': Schema.optionalKey(StorefrontEntityTagSchema),
});
export type StorefrontVersionedChangeRequestHeaders = typeof StorefrontVersionedChangeRequestHeadersSchema.Type;

const replayed = { 'idempotent-replayed': Schema.optionalKey(StorefrontIdempotentReplayedSchema) };

/** The response headers of a read of a versioned resource. */
export const StorefrontReadResponseHeadersSchema = Schema.Struct({ etag: StorefrontEntityTagSchema });

/** The response headers of a `200` change (PATCH, PUT): the resource's new revision where it has one. */
export const StorefrontChangedResponseHeadersSchema = Schema.Struct({
  ...replayed,
  etag: Schema.optionalKey(StorefrontEntityTagSchema),
});

/** `Location`: the path at which the storefront reads the created resource; never another host. */
export const StorefrontLocationSchema = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^\/(?!\/)[\w~.%/:@!$&'()*+,;=-]*$/u),
);

/** The response headers of a `201` create: where the created resource is read, and its first revision. */
export const StorefrontCreatedResponseHeadersSchema = Schema.Struct({
  ...replayed,
  etag: Schema.optionalKey(StorefrontEntityTagSchema),
  location: StorefrontLocationSchema,
});

/** The response headers of a `204` removal, which has no body. */
export const StorefrontRemovedResponseHeadersSchema = Schema.Struct(replayed);

/** A read of a versioned resource: its body, and its revision as `ETag` for the `If-Match` of a later change. */
export const storefrontVersionedReadSuccess = <Body extends Schema.Top>(body: Body) =>
  HttpApiSchema.WithHeaders(body, StorefrontReadResponseHeadersSchema);

/** A `201` create: the created resource, `Location` and, where it has one, its first revision. */
export const storefrontCreatedSuccess = <Body extends Schema.Top>(body: Body) =>
  HttpApiSchema.WithHeaders(body.pipe(HttpApiSchema.status(201)), StorefrontCreatedResponseHeadersSchema);

/**
 * A `200` of a create that created nothing because the resource already existed: its `Location` and, where the answer
 * repeats an earlier send under the same Idempotency-Key, `Idempotent-Replayed`.
 */
export const storefrontExistingSuccess = <Body extends Schema.Top>(body: Body) =>
  HttpApiSchema.WithHeaders(body, StorefrontCreatedResponseHeadersSchema);

/** A `200` PATCH or PUT: the changed resource and, where it has one, its new revision. */
export const storefrontChangedSuccess = <Body extends Schema.Top>(body: Body) =>
  HttpApiSchema.WithHeaders(body, StorefrontChangedResponseHeadersSchema);

/** A `204` DELETE. An item that was already removed answers the same, so a repeat never reads as a failure. */
export const StorefrontRemovedSuccessSchema = HttpApiSchema.WithHeaders(
  HttpApiSchema.NoContent,
  StorefrontRemovedResponseHeadersSchema,
);

/*
 * The answers of a change whose owner Action answers a repeat itself (no change record covers it): nothing tells the
 * edge that an answer is a repeat, so these never declare `Idempotent-Replayed`.
 */
const StorefrontOwnerLocatedResponseHeadersSchema = Schema.Struct({
  etag: Schema.optionalKey(StorefrontEntityTagSchema),
  location: StorefrontLocationSchema,
});

/** A `201` of an owner-idempotent change: `Location` of what it created and, where it has one, its revision. */
export const storefrontOwnerCreatedSuccess = <Body extends Schema.Top>(body: Body) =>
  HttpApiSchema.WithHeaders(body.pipe(HttpApiSchema.status(201)), StorefrontOwnerLocatedResponseHeadersSchema);

/** A `200` of an owner-idempotent create that created nothing: `Location` and revision of the existing resource. */
export const storefrontOwnerExistingSuccess = <Body extends Schema.Top>(body: Body) =>
  HttpApiSchema.WithHeaders(body, StorefrontOwnerLocatedResponseHeadersSchema);

/** A `204` DELETE of an owner-idempotent change, with no body and no `Idempotent-Replayed`. */
export const StorefrontOwnerRemovedSuccessSchema = HttpApiSchema.WithHeaders(
  HttpApiSchema.NoContent,
  Schema.Struct({}),
);
