import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import { PrincipalIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { isVerifiedGatewayPrincipalContext, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  readVerifiedGatewayActor,
  readVerifiedGatewayCompositionRevision,
  readVerifiedStorefrontSearchRead,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Context, DateTime, Duration, Effect, Predicate, Redacted, Schema } from 'effect';
import type { Scope } from 'effect';
import { Aead, CryptoError, SecureRandom } from 'effect/crypto';
import { storefrontEdgeRelay } from '../services/guest-admission.ts';
import { QueryUnavailable } from './outcome.ts';
import type { StaffPreviewAuthorizeRequestSchema } from '@app/commerce-search-contracts/domain/preview';

type StaffQuestion = typeof StaffPreviewAuthorizeRequestSchema.Type;

interface PreviewRing {
  readonly activeKeyId: string;
  readonly keys: ReadonlyMap<string, Redacted.Redacted<CryptoKey>>;
}

/** Import only after authorization; the caller owns a fresh scope for each cryptographic operation. */
export class PreviewKeys extends Context.Service<
  PreviewKeys,
  { readonly open: Effect.Effect<PreviewRing, InstanceType<typeof QueryUnavailable>, Scope.Scope> }
>()('@app/commerce-search/query/preview-authorization/PreviewKeys') {}

const purpose = 'commerce.search.guest-preview.v2';
export const previewKeyId = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,64}$/u));
const receipt = Schema.String.check(Schema.isMaxLength(1024)).pipe(
  Schema.decodeTo(
    Schema.TemplateLiteralParser([
      previewKeyId,
      '.',
      Schema.Uint8ArrayFromBase64Url.check(Schema.isBetweenLength(12, 12)),
      '.',
      Schema.Uint8ArrayFromBase64Url.check(Schema.isMinLength(16)),
    ]),
  ),
);
const claims = Schema.fromJsonString(
  Schema.Struct({
    issuedAt: Schema.DateTimeUtcFromMillis,
    jti: Schema.String.check(Schema.isUUID(4)),
    /** The staff member may also manage the merchandising rules whose ids Explain would name. */
    namesMerchandisingRules: Schema.Boolean,
    principalId: PrincipalIdSchema,
  }),
);
const utf8 = (text: string) => new TextEncoder().encode(text);
const denied = () => new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'Preview denied' });
const unavailable = () => new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
const failUnavailable = () => Effect.fail(unavailable());
const failDenied = () => Effect.fail(denied());
const keyFor = Effect.fnUntraced(function* keyFor(ring: PreviewRing, id: string) {
  const entry = ring.keys.get(id);
  if (entry === undefined || !Schema.is(previewKeyId)(id)) {
    return yield* unavailable();
  }
  const key = yield* Effect.try(() => Redacted.value(entry)).pipe(Effect.catchTag('UnknownError', failUnavailable));
  if (key.extractable) {
    return yield* unavailable();
  }
  return yield* Aead.fromCryptoKey(Aead.aes256Gcm, key).pipe(Effect.catchTag('CryptoError', failUnavailable));
});
/**
 * What a receipt is sealed to: the Tenant, the selling company, the release and the exact request, its nonce included.
 * Not the correlation id: each read takes it unverified from its own caller's header, so it names a request in the logs
 * and proves nothing about who asks.
 */
const binding = (request: StaffQuestion, scope: OperationalScope, composition: string, id: string) =>
  utf8(coreSearchStableJson([purpose, id, scope.tenantId, scope.legalEntityId, composition, request]));

/**
 * Called only after the protected staff read has authorized the operation. Query text is AAD, never payload.
 * `namesMerchandisingRules` is the access gate's answer for the same staff member and scope, sealed into the receipt.
 */
export const issuePreviewAuthorization = Effect.fnUntraced(function* issuePreviewAuthorization(
  request: StaffQuestion,
  staff: OperationalScope,
  namesMerchandisingRules: boolean,
) {
  const composition = readVerifiedGatewayCompositionRevision(staff);
  if (
    !isVerifiedGatewayPrincipalContext(staff) ||
    readVerifiedGatewayActor(staff) !== undefined ||
    staff.authMethod !== 'session' ||
    staff.authenticationNamespaceId !== STAFF_AUTHENTICATION_NAMESPACE_ID ||
    !Schema.is(Schema.NonEmptyString)(staff.legalEntityId) ||
    !Schema.is(Schema.NonEmptyString)(composition) ||
    'cursor' in request.intent
  ) {
    return yield* denied();
  }
  const ring = yield* (yield* PreviewKeys).open;
  const id = ring.activeKeyId;
  const key = yield* keyFor(ring, id);
  const issuedAt = yield* DateTime.now;
  const principalId = yield* Schema.decodeEffect(PrincipalIdSchema)(staff.principalId).pipe(
    Effect.catchTag('SchemaError', failDenied),
  );
  const encrypted = yield* Effect.gen(function* encryptClaims() {
    const random = yield* SecureRandom.SecureRandom;
    const jti = yield* random.uuidV4();
    const plain = yield* Schema.encodeEffect(claims)({ issuedAt, jti, namesMerchandisingRules, principalId });
    const nonce = yield* random.randomBytes(Aead.aes256Gcm.nonceLength);
    const aad = binding(request, staff, composition, id);
    const body = yield* (yield* Aead.Aead).encrypt(key, utf8(plain), { aad, nonce });
    return { body, nonce };
  }).pipe(
    Effect.timeout('2 seconds'),
    Effect.catchTags({ CryptoError: failUnavailable, SchemaError: failUnavailable, TimeoutError: failUnavailable }),
  );
  const token = yield* Schema.encodeEffect(receipt)([id, '.', encrypted.nonce, '.', encrypted.body]).pipe(
    Effect.catchTag('SchemaError', failUnavailable),
  );
  return Redacted.make(token);
}, Effect.scoped);

export const verifyPreviewAuthorization = Effect.fnUntraced(function* verifyPreviewAuthorization(
  request: StaffQuestion,
  guest: OperationalScope,
  proof: Redacted.Redacted,
) {
  const composition = readVerifiedGatewayCompositionRevision(guest);
  const relay = storefrontEdgeRelay(guest);
  if (
    !Schema.is(Schema.NonEmptyString)(composition) ||
    !Schema.is(Schema.NonEmptyString)(guest.legalEntityId) ||
    // The shared storefront search read serves search.list, search.full and search.suggestions alone (ADR-0034,
    // amendment of 11 December 2026): the edge relays a preview on a fresh delegation of its own.
    readVerifiedStorefrontSearchRead(guest) !== undefined ||
    relay === undefined ||
    relay.storefrontAppId !== request.storefrontAppId ||
    'cursor' in request.intent
  ) {
    return yield* denied();
  }
  const ring = yield* (yield* PreviewKeys).open;
  const active = yield* keyFor(ring, ring.activeKeyId);
  const token = yield* Effect.try(() => Redacted.value(proof)).pipe(Effect.catchTag('UnknownError', failDenied));
  const parts = yield* Schema.decodeUnknownEffect(receipt)(token).pipe(Effect.catchTag('SchemaError', failDenied));
  const [id, , nonce, , body] = parts;
  // The decoder accepts padded forms and alternate trailing bits. Only the issuer's spelling is valid.
  const canonical = yield* Schema.encodeEffect(receipt)(parts).pipe(Effect.catchTag('SchemaError', failDenied));
  if (canonical !== token || !ring.keys.has(id)) {
    return yield* denied();
  }
  const key = id === ring.activeKeyId ? active : yield* keyFor(ring, id);
  const aad = binding(request, guest, composition, id);
  const cipher = yield* Aead.Aead;
  const decrypted = yield* Effect.suspend(() => cipher.decrypt(key, body, { aad, nonce })).pipe(
    Effect.timeout('2 seconds'),
    Effect.mapError((error) =>
      CryptoError.isCryptoError(error) && Predicate.isTagged(error.reason, 'DecryptionFailed')
        ? denied()
        : unavailable(),
    ),
  );
  const { issuedAt, jti, namesMerchandisingRules, principalId } = yield* Schema.decodeUnknownEffect(claims)(
    new TextDecoder().decode(decrypted),
  ).pipe(Effect.catchTag('SchemaError', failDenied));
  const expiresAt = DateTime.addDuration(issuedAt, '30 seconds');
  const allowsReleaseAt = (now: DateTime.Utc) =>
    DateTime.isGreaterThanOrEqualTo(now, issuedAt) && DateTime.isLessThan(now, expiresAt);
  if (principalId === guest.principalId || !allowsReleaseAt(yield* DateTime.now)) {
    return yield* denied();
  }
  const ledger = yield* GatewayAssertionRedemptionService;
  yield* ledger
    .consume({
      audience: 'commerce-search',
      expiresAtEpochSeconds: expiresAt.pipe(DateTime.toEpochMillis, Duration.millis, Duration.toSeconds),
      issuer: purpose,
      jti,
    })
    .pipe(
      Effect.catchTags({
        GatewayAssertionRedemptionUnavailableError: failUnavailable,
        GatewayAssertionReplayError: failDenied,
      }),
    );
  if (!allowsReleaseAt(yield* DateTime.now)) {
    return yield* denied();
  }
  return { allowsReleaseAt, namesMerchandisingRules };
}, Effect.scoped);
