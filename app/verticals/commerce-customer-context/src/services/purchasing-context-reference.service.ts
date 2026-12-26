/**
 * The reference of one display Commerce Purchasing Context (ADR-0036). It is the owner's whole record: the facts it
 * was issued from, authenticated with the deployment key and bound to the Tenant, company and trusted Storefront.
 * Nothing is stored, so a reference lives only until it expires; the facts about a signed-in customer's rights are
 * never taken from it and are read again at every use. It holds identifiers its holder already knows, no secret.
 */
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Config, Duration, Effect, Option, Redacted, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Base64, Base64Url, Hex } from 'effect/encoding';

export const PURCHASING_CONTEXT_REFERENCE_PREFIX = 'ccc:storefront:';
/** One storefront request uses a context at once; five minutes matches the storefront's own access token. */
export const PURCHASING_CONTEXT_LIFETIME = Duration.minutes(5);
export const PURCHASING_CONTEXT_REVISION = '1';

const KEY_BYTES = 32;
const NONCE_BYTES = 16;

const uuidText = Schema.String.check(Schema.isUUID());
const MarketIdSchema = Schema.toEncoded(uuidText.pipe(Schema.brand('MarketId')));
const PrincipalIdSchema = Schema.toEncoded(uuidText.pipe(Schema.brand('PrincipalId')));
const ProfileIdSchema = Schema.toEncoded(uuidText.pipe(Schema.brand('ProfileId')));
const CounterpartyIdSchema = Schema.toEncoded(uuidText.pipe(Schema.brand('CounterpartyId')));
const GuestSessionIdSchema = Schema.toEncoded(uuidText.pipe(Schema.brand('GuestSessionId')));

/** What the reference may be used as. `MARKET` is only the storefront part a customer's context is issued from. */
const AudienceSchema = Schema.Literals(['MARKET', 'GUEST', 'RETAIL', 'COUNTERPARTY']);

/** The currencies Pricing supported when a storefront context was issued, so a customer's own context can decide again. */
const SupportedCurrenciesSchema = Schema.String.check(Schema.isPattern(/^[A-Z]{3}(?:,[A-Z]{3}){0,7}$/u));
/** A reference travels to Pricing: it stays short, so only a few currencies are sealed. */
export const MAX_SEALED_CURRENCIES = 8;

const PurchasingContextFactsSchema = Schema.Struct({
  audience: AudienceSchema,
  channel: Schema.Literals(['B2C', 'B2B']),
  counterpartyId: Schema.optionalKey(CounterpartyIdSchema),
  currencyCode: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u)),
  expiresAt: Schema.NumberFromString,
  /** `1` when `currencyCode` was the visitor's explicit choice, absent when it is the policy default. */
  explicitCurrency: Schema.optionalKey(Schema.Literal('1')),
  /** The owner's Guest session of a `GUEST` context; absent for the display-only one. */
  guestSessionId: Schema.optionalKey(GuestSessionIdSchema),
  issuedAt: Schema.NumberFromString,
  marketId: MarketIdSchema,
  nonce: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}$/u)),
  /** The Principal the context was issued to: the storefront workload, or the signed-in customer. */
  principalId: PrincipalIdSchema,
  profileId: Schema.optionalKey(ProfileIdSchema),
  /**
   * `1` when the storefront reference was issued without asking Pricing (the removal of a Cart line, #2002): Pricing's
   * supported currencies were NOT validated and none is sealed. Anything that prices, adds or changes refuses it.
   */
  supportUnvalidated: Schema.optionalKey(Schema.Literal('1')),
  /** Comma-separated; set on the storefront reference a customer's context is issued from. */
  supportedCurrencies: Schema.optionalKey(SupportedCurrenciesSchema),
});
export type PurchasingContextFacts = typeof PurchasingContextFactsSchema.Type;

/** The verified scope a reference belongs to. A reference of any other one does not open. */
export interface PurchasingContextBinding {
  readonly sellingLegalEntityId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

export class PurchasingContextKeyUnavailable extends Schema.TaggedError<PurchasingContextKeyUnavailable>()(
  'PurchasingContextKeyUnavailable',
  { reason: Schema.String },
) {}

const keyUnavailable = (cause?: unknown) => {
  const failure = new PurchasingContextKeyUnavailable({ reason: 'No usable purchasing context key is configured' });
  return cause === undefined ? failure : Object.defineProperty(failure, 'cause', { value: cause });
};

/** Required deployment configuration, 32 random bytes in base64: there is no default and no unsealed context. */
export const purchasingContextKey = Config.Redacted('ONTOS_PURCHASING_CONTEXT_KEY').pipe(
  Effect.flatMap((encoded) => encoded.pipe(Redacted.value, Base64.decode, Effect.fromResult)),
  Effect.mapError(keyUnavailable),
  Effect.filterOrFail(
    (bytes) => bytes.length === KEY_BYTES,
    () => keyUnavailable(),
  ),
  Effect.map((bytes) => Redacted.make(bytes)),
);
export type PurchasingContextKey = Effect.Success<typeof purchasingContextKey>;

/** The field order of the sealed body; an absent identifier is an empty field. */
const FIELDS = [
  'audience',
  'channel',
  'currencyCode',
  'marketId',
  'principalId',
  'profileId',
  'counterpartyId',
  'issuedAt',
  'expiresAt',
  'nonce',
  'explicitCurrency',
  'supportedCurrencies',
  'guestSessionId',
] as const;

/**
 * Fields that follow the base ones only when set, so a reference without them is sealed exactly as it always was.
 * `supportUnvalidated` marks a storefront reference issued without asking Pricing (#2002).
 */
const OPTIONAL_TRAILING_FIELDS = ['supportUnvalidated'] as const;

const authenticator = (key: PurchasingContextKey, binding: PurchasingContextBinding, body: string): Uint8Array =>
  hmac(
    sha256,
    Redacted.value(key),
    utf8ToBytes(
      [
        'ontos.commerce.purchasing-context.v1',
        binding.tenantId,
        binding.sellingLegalEntityId,
        binding.storefrontAppId,
        body,
      ].join('\u0000'),
    ),
  );

/** Compares through a second MAC, so the comparison time says nothing about the expected authenticator. */
const sameAuthenticator = (key: PurchasingContextKey, presented: Uint8Array, expected: Uint8Array): boolean => {
  const mask = (value: Uint8Array) => Hex.encode(hmac(sha256, Redacted.value(key), value));
  return mask(presented) === mask(expected);
};

export const purchasingContextNonce = Effect.gen(function* nonce() {
  const random = yield* SecureRandom.SecureRandom;
  return Base64Url.encode(yield* random.randomBytes(NONCE_BYTES));
});

export const sealPurchasingContextReference = (
  key: PurchasingContextKey,
  binding: PurchasingContextBinding,
  facts: PurchasingContextFacts,
): Effect.Effect<string> =>
  Schema.encodeEffect(PurchasingContextFactsSchema)(facts).pipe(
    Effect.orDie,
    Effect.map((encoded) => {
      const trailing = OPTIONAL_TRAILING_FIELDS.flatMap((field) => encoded[field] ?? []);
      const body = [...FIELDS.map((field) => encoded[field] ?? ''), ...trailing].join('.');
      return `${PURCHASING_CONTEXT_REFERENCE_PREFIX}${body}.${Base64Url.encode(authenticator(key, binding, body))}`;
    }),
  );

/** `none` for anything that is not a reference this owner sealed for exactly this scope. Expiry is the caller's. */
export const openPurchasingContextReference = (
  key: PurchasingContextKey,
  binding: PurchasingContextBinding,
  contextRef: string,
): Effect.Effect<Option.Option<PurchasingContextFacts>> => {
  const separator = contextRef.lastIndexOf('.');
  const body = contextRef.slice(PURCHASING_CONTEXT_REFERENCE_PREFIX.length, separator);
  const presented = Base64Url.decode(contextRef.slice(separator + 1));
  if (
    !contextRef.startsWith(PURCHASING_CONTEXT_REFERENCE_PREFIX) ||
    Result.isFailure(presented) ||
    !sameAuthenticator(key, presented.success, authenticator(key, binding, body))
  ) {
    return Effect.succeed(Option.none());
  }
  const parts = body.split('.');
  return Schema.decodeUnknownEffect(PurchasingContextFactsSchema)(
    Object.fromEntries(
      [...FIELDS, ...OPTIONAL_TRAILING_FIELDS].flatMap((field, index) => {
        const value = parts[index];
        return value === undefined || value === '' ? [] : [[field, value]];
      }),
    ),
  ).pipe(Effect.option);
};
