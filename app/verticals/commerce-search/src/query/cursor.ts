import {
  CoreSearchDigestSchema,
  CoreSearchStructuredCursorSchema,
  coreSearchStableJson,
  isCoreSearchPostgresText,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredCursorInput } from '@app/core-runtime/search/structured/contracts';
import { DateTime, Effect, Redacted, Schema } from 'effect';
import { Base64Url } from 'effect/encoding';

import { CommerceSearchCustomerClaimsSchema } from '../../shared/domain/context.ts';
import { CommerceSearchLanguageSchema } from '@app/commerce-search-contracts/domain/identity';
import {
  CURSOR_BINDING_ALGORITHM,
  CURSOR_ENCRYPTION_ALGORITHM,
  CursorKeyring,
  cursorCrypto,
} from './cursor-keyring.ts';
import type { CursorKey } from './cursor-keyring.ts';

const VERSION = 'v1';
const SEPARATOR = '.';
const NONCE_BYTES = 12;
const TAG_BITS = 128;
const MAX_TOKEN_LENGTH = 1024;
/** Technical token lifetime, not a retention policy. Earlier owner validity ends take precedence. */
export const MAX_DISCOVERY_CURSOR_AGE_MS = 300_000;

const text = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2000),
  Schema.makeFilter(isCoreSearchPostgresText),
);
const uuid = Schema.String.check(
  Schema.isUUID(),
  Schema.makeFilter((value) => value === value.toLowerCase()),
);

/**
 * In-flight only. The caller supplies canonical validated intent (without continuation or request
 * correlation) and freshly admitted scope/owner stamps. This is not an admission or owner verifier.
 * Bind the canonical intent before resolving lane-local filters. The encrypted request digest binds
 * the compiled predicates, sort and result mode without exposing a query or plan.
 */
export const CursorBindingSchema = Schema.Struct({
  group: Schema.Literals(['product', 'category', 'content']),
  intent: Schema.JsonObject,
  laneId: text.pipe(Schema.brand('CursorLaneId')),
  languageTag: CommerceSearchLanguageSchema,
  operation: Schema.Literals(['listing', 'full', 'suggestions']),
  purpose: Schema.Literals(['query', 'browse']),
  scope: Schema.Struct({
    channel: Schema.Literals(['B2C', 'B2B']),
    customer: CommerceSearchCustomerClaimsSchema,
    marketId: text.pipe(Schema.brand('CursorMarketId')),
    sellingLegalEntityId: uuid.pipe(Schema.brand('CursorSellingLegalEntityId')),
    storefrontAppId: text.pipe(Schema.brand('CursorStorefrontAppId')),
    tenantId: uuid.pipe(Schema.brand('CursorTenantId')),
  }),
  stamps: Schema.Struct({
    analyzer: text,
    assortmentBasis: text,
    catalogBasis: text,
    configuration: text,
    guestBasis: text,
    invalidationRevision: text,
    lexicon: text,
    model: Schema.optionalKey(text),
    projectionGeneration: text,
  }),
});
export type CursorBinding = typeof CursorBindingSchema.Type;
export type CursorBindingInput = typeof CursorBindingSchema.Encoded;

/** Identical, input-free failure for malformed, foreign, stale, expired and unauthentic tokens. */
export class RestartRequired extends Schema.TaggedError<RestartRequired>()('RestartRequired', {}) {}

const invalidTag = 'CursorSealInvalid';
const InvalidSchema = Schema.TaggedStruct(invalidTag, {});
export const CursorSealInvalid = Schema.TaggedError<typeof InvalidSchema.Type>()(invalidTag, {});

const unavailableTag = 'CursorSealUnavailable';
const UnavailableSchema = Schema.TaggedStruct(unavailableTag, {});
export const CursorSealUnavailable = Schema.TaggedError<typeof UnavailableSchema.Type>()(unavailableTag, {});

const instant = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PayloadSchema = Schema.Struct({
  cursor: CoreSearchStructuredCursorSchema,
  expiresAt: instant,
  issuedAt: instant,
  requestDigest: Schema.Union([CoreSearchDigestSchema, Schema.Null]),
}).check(
  Schema.makeFilter(
    ({ expiresAt, issuedAt }) => expiresAt > issuedAt && expiresAt - issuedAt <= MAX_DISCOVERY_CURSOR_AGE_MS,
  ),
);
const PayloadJson = Schema.fromJsonString(PayloadSchema);
const parseOptions = { onExcessProperty: 'error' } as const;
const decodeBinding = Schema.decodeUnknownEffect(CursorBindingSchema, parseOptions);
const encodePayload = Schema.encodeUnknownEffect(PayloadJson, parseOptions);
const decodePayload = Schema.decodeUnknownEffect(PayloadJson, parseOptions);
const TokenSchema = Schema.String.check(
  Schema.isMaxLength(MAX_TOKEN_LENGTH),
  Schema.isPattern(/^v1\.[a-z0-9-]{1,64}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/u),
);

const authenticatedHeader = Effect.fnUntraced(function* authenticatedHeader(binding: CursorBinding, key: CursorKey) {
  const canonical = coreSearchStableJson(binding);
  const signature = yield* cursorCrypto(() =>
    globalThis.crypto.subtle.sign.bind(
      globalThis.crypto.subtle,
      CURSOR_BINDING_ALGORITHM,
      Redacted.value(key.binding),
      new TextEncoder().encode(canonical),
    ),
  );
  return new TextEncoder().encode([VERSION, key.id, Base64Url.encode(new Uint8Array(signature))].join(SEPARATOR));
});

export interface SealDiscoveryCursorInput {
  readonly binding: CursorBindingInput;
  readonly cursor: CoreSearchStructuredCursorInput;
  readonly requestDigest?: string;
  readonly validUntil?: DateTime.Utc;
}

/** Call only after release verifies the whole relation and chooses the last safe keyset. */
export const sealDiscoveryCursor = Effect.fnUntraced(
  function* sealDiscoveryCursor(input: SealDiscoveryCursorInput) {
    const { active } = yield* CursorKeyring;
    const issuedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const expiresAt = Math.min(
      issuedAt + MAX_DISCOVERY_CURSOR_AGE_MS,
      input.validUntil === undefined ? Number.POSITIVE_INFINITY : DateTime.toEpochMillis(input.validUntil),
    );
    if (expiresAt <= issuedAt) {
      return yield* new CursorSealUnavailable();
    }
    const { cursor, requestDigest = null } = input;
    const [binding, payload] = yield* Effect.all(
      [decodeBinding(input.binding), encodePayload({ cursor, expiresAt, issuedAt, requestDigest })],
      { concurrency: 1 },
    ).pipe(Effect.catchTag('SchemaError', () => new CursorSealInvalid()));
    const additionalData = yield* authenticatedHeader(binding, active);
    const nonce = yield* Effect.try(() => globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
    const encrypted = yield* cursorCrypto(() =>
      globalThis.crypto.subtle.encrypt.bind(
        globalThis.crypto.subtle,
        { additionalData, iv: nonce, name: CURSOR_ENCRYPTION_ALGORITHM, tagLength: TAG_BITS },
        Redacted.value(active.encryption),
        new TextEncoder().encode(payload),
      ),
    );
    return yield* Schema.decodeUnknownEffect(TokenSchema)(
      [VERSION, active.id, Base64Url.encode(nonce), Base64Url.encode(new Uint8Array(encrypted))].join(SEPARATOR),
    ).pipe(Effect.catchTag('SchemaError', () => new CursorSealUnavailable()));
  },
  Effect.catchTags({
    TimeoutError: () => new CursorSealUnavailable(),
    UnknownError: () => new CursorSealUnavailable(),
  }),
);

export interface OpenDiscoveryCursorInput {
  readonly binding: CursorBindingInput;
  readonly token: string;
}

const decodeCanonicalBytes = Effect.fnUntraced(function* decodeCanonicalBytes(value: string) {
  const bytes = yield* Effect.fromResult(Base64Url.decode(value));
  if (Base64Url.encode(bytes) !== value) {
    return yield* new RestartRequired();
  }
  // Copy to an ArrayBuffer-backed view accepted by WebCrypto across runtimes.
  return new Uint8Array(bytes);
});

/** Re-admit D24 and recheck all owners before calling; successful decryption is never a grant. */
export const authenticateDiscoveryCursor = Effect.fnUntraced(
  function* authenticateDiscoveryCursor(input: OpenDiscoveryCursorInput) {
    const { active } = yield* CursorKeyring;
    const token = yield* Schema.decodeUnknownEffect(TokenSchema)(input.token);
    const [, id = '', encodedNonce = '', encodedCiphertext = ''] = token.split(SEPARATOR);
    if (id !== active.id) {
      return yield* new RestartRequired();
    }
    const [nonce, ciphertext, additionalData] = yield* Effect.all(
      [
        decodeCanonicalBytes(encodedNonce),
        decodeCanonicalBytes(encodedCiphertext),
        decodeBinding(input.binding).pipe(Effect.flatMap((binding) => authenticatedHeader(binding, active))),
      ],
      { concurrency: 3 },
    );
    if (nonce.byteLength !== NONCE_BYTES || ciphertext.byteLength <= TAG_BITS / 8) {
      return yield* new RestartRequired();
    }
    const decrypted = yield* cursorCrypto(() =>
      globalThis.crypto.subtle.decrypt.bind(
        globalThis.crypto.subtle,
        { additionalData, iv: nonce, name: CURSOR_ENCRYPTION_ALGORITHM, tagLength: TAG_BITS },
        Redacted.value(active.encryption),
        ciphertext,
      ),
    );
    const payload = yield* decodePayload(new TextDecoder().decode(decrypted));
    const checkLifetime = Effect.gen(function* checkLifetime() {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (payload.issuedAt > now || payload.expiresAt <= now) {
        return yield* new RestartRequired();
      }
      return yield* Effect.void;
    });
    yield* checkLifetime;
    // Dictionary resolution can take time. Release the keyset only for the same, still-live plan.
    return (requestDigest: string | null) =>
      payload.requestDigest === requestDigest
        ? Effect.as(checkLifetime, payload.cursor)
        : Effect.fail(new RestartRequired());
  },
  Effect.catchTags({
    EncodingError: () => new RestartRequired(),
    SchemaError: () => new RestartRequired(),
    TimeoutError: () => new RestartRequired(),
    UnknownError: () => new RestartRequired(),
  }),
);

export const openDiscoveryCursor = (input: OpenDiscoveryCursorInput) =>
  authenticateDiscoveryCursor(input).pipe(Effect.flatMap((open) => open(null)));
