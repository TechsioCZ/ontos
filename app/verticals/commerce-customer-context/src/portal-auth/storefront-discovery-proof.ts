import type { OperationalScope } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import {
  readVerifiedGatewayCompositionRevision,
  readVerifiedGatewayRecovery,
  readVerifiedGatewayWorkload,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { localCrypto } from '@app/core-runtime/crypto/local-crypto';
import { safeFailureOf } from '../../api/portal-auth/provider/safe-failure.ts';
import {
  AuthBindingIdSchema,
  PrincipalIdSchema,
  ProviderSubjectIdSchema,
  ReadPrincipalBindingPayloadSchema,
} from '@app/core-runtime/auth/external-identity-contracts';
import { ExternalIdentityClient } from '@app/shared-contracts/server/external-identity-client';
import type { IssueStorefrontDiscoveryProofRequest } from '@app/commerce-customer-context-contracts/issue-storefront-discovery-proof';
import { DateTime, Clock, Context, Effect, Layer, Option, Redacted, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';
import { CommercePortalAuthConfig } from '../../api/portal-auth/provider/config-service.ts';
import {
  CommerceCoreIdentityClientConfig,
  commerceCoreIdentityClientOptions,
} from '../../api/portal-auth/provider/core-identity-client-config.ts';
import { CommercePortalAuthSessionReaderService } from '../../api/portal-auth/provider/session-reader-service.ts';
import { parseCommerceSessionReference } from '../../api/portal-auth/provider/session-reference.ts';
import { liveCommerceSessionEnd } from '../../api/portal-auth/provider/verification.ts';
import {
  CommerceSessionReferenceSchema,
  COMMERCE_AUTHENTICATION_NAMESPACE_ID,
} from '../../shared/portal-auth-contracts.ts';
import { CommercePortalAuthTrustedScope } from './communications/trusted-scope.ts';

const uuid = Schema.String.check(Schema.isUUID());
const positiveRevision = Schema.Int.check(Schema.isGreaterThan(0));
const sealedPerson = {
  authBindingId: Schema.toEncoded(AuthBindingIdSchema),
  expiresAt: Schema.Int,
  issuedAt: Schema.Int,
  principalId: Schema.toEncoded(PrincipalIdSchema),
  profileRevision: Schema.NonEmptyString,
  providerSubjectId: Schema.toEncoded(ProviderSubjectIdSchema),
  sessionRef: CommerceSessionReferenceSchema,
};
const Proof = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      ...sealedPerson,
      bindingId: Schema.toEncoded(uuid.pipe(Schema.brand('RetailPortalBindingId'))),
      bindingRevision: positiveRevision,
      grantRevision: positiveRevision,
      kind: Schema.Literal('RETAIL'),
      retailProfileId: Schema.toEncoded(uuid.pipe(Schema.brand('RetailCustomerProfileId'))),
    }),
    // The grant revision names every Current grant the decision rested on, so a revoke and regrant ends the proof.
    Schema.Struct({
      ...sealedPerson,
      counterpartyId: Schema.toEncoded(uuid.pipe(Schema.brand('CounterpartyId'))),
      grantRevision: Schema.NonEmptyString,
      kind: Schema.Literal('COUNTERPARTY'),
      profileId: Schema.toEncoded(uuid.pipe(Schema.brand('CounterpartyPurchasingProfileId'))),
    }),
  ]),
);
export type DiscoveryProof = typeof Proof.Type;
type DiscoveryTuple = Pick<
  IssueStorefrontDiscoveryProofRequest,
  'channel' | 'languageTag' | 'marketId' | 'storefrontAppId' | 'tenantId'
>;
export type DiscoveryScope = DiscoveryTuple &
  Pick<OperationalScope, 'correlationId'> & {
    readonly compositionRevision: string;
    readonly sellingLegalEntityId: string;
  };
/** Bind the proof to the same admitted composition, channel, company and request at both entrypoints. */
export const discoveryScopeOf = (
  input: DiscoveryTuple,
  scope: OperationalScope,
  revision: string | undefined,
): Option.Option<DiscoveryScope> => {
  const { channel, languageTag, marketId, storefrontAppId, tenantId } = input;
  const { correlationId, legalEntityId } = scope;
  const compositionRevision = readVerifiedGatewayCompositionRevision(scope);
  if (
    tenantId !== scope.tenantId ||
    storefrontAppId !== scope.trustedStorefrontId ||
    legalEntityId === undefined ||
    compositionRevision === undefined ||
    revision !== compositionRevision ||
    !Schema.is(uuid)(correlationId) ||
    readVerifiedGatewayWorkload(scope) !== undefined ||
    readVerifiedGatewayRecovery(scope) !== undefined
  ) {
    return Option.none();
  }
  return Option.some({
    channel,
    compositionRevision,
    correlationId,
    languageTag,
    marketId,
    sellingLegalEntityId: legalEntityId,
    storefrontAppId,
    tenantId,
  });
};

// One in-flight storefront request, not a credential retained by a browser, a cursor or a projection.
export const discoveryLifetimeMillis = 30_000;
const purpose = 'commerce.customer-context/storefront-discovery/subject/v2';
const prefix = 'ccc:discovery:v1:';
const utf8 = (text: string) => new TextEncoder().encode(text);
const encodeScope = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const associatedData = (scope: DiscoveryScope) =>
  encodeScope([
    purpose,
    scope.correlationId,
    scope.compositionRevision,
    scope.tenantId,
    scope.sellingLegalEntityId,
    scope.storefrontAppId,
    scope.channel,
    scope.marketId,
    scope.languageTag,
  ]).pipe(Effect.map(utf8));
const decodePart = (text: string) => {
  const bytes = Base64Url.decode(text);
  return Result.isSuccess(bytes) && Base64Url.encode(bytes.success) === text
    ? Option.some(new Uint8Array(bytes.success))
    : Option.none();
};

/** A dedicated key and authenticated scope. No other owner reference or provider token can open here. */
export const makeDiscoveryCipher = Effect.fn('StorefrontDiscovery.makeCipher')(function* make(
  secret: Redacted.Redacted,
) {
  const random = yield* SecureRandom.SecureRandom;
  const { subtle } = globalThis.crypto;
  const key = localCrypto({
    catch: safeFailureOf,
    try: subtle.importKey.bind(subtle, 'raw', secret.pipe(Redacted.value, utf8), 'HKDF', false, ['deriveKey']),
  }).pipe(
    Effect.flatMap((base) =>
      localCrypto({
        catch: safeFailureOf,
        try: subtle.deriveKey.bind(
          subtle,
          { hash: 'SHA-256', info: utf8(purpose), name: 'HKDF', salt: utf8('commerce.customer-context.portal-auth') },
          base,
          { length: 256, name: 'AES-GCM' },
          false,
          ['encrypt', 'decrypt'],
        ),
      }),
    ),
  );
  const seal = Effect.fn('StorefrontDiscovery.seal')(function* seal(scope: DiscoveryScope, facts: DiscoveryProof) {
    const additionalData = yield* associatedData(scope);
    const iv = new Uint8Array(yield* random.randomBytes(12));
    const plain = yield* Schema.encodeEffect(Proof)(facts);
    const derived = yield* key;
    const body = yield* localCrypto({
      catch: safeFailureOf,
      try: subtle.encrypt.bind(subtle, { additionalData, iv, name: 'AES-GCM' }, derived, utf8(plain)),
    });
    return `${prefix}${Base64Url.encode(iv)}.${Base64Url.encode(new Uint8Array(body))}`;
  });
  const open = Effect.fn('StorefrontDiscovery.open')(function* open(scope: DiscoveryScope, token: string) {
    const [nonce, body, ...extra] = token.slice(prefix.length).split('.');
    if (!token.startsWith(prefix) || nonce === undefined || body === undefined || extra.length !== 0) {
      return Option.none();
    }
    const iv = decodePart(nonce);
    const bytes = decodePart(body);
    if (Option.isNone(iv) || iv.value.length !== 12 || Option.isNone(bytes)) {
      return Option.none();
    }
    const additionalData = yield* associatedData(scope);
    const derived = yield* key;
    const plain = yield* localCrypto({
      catch: safeFailureOf,
      try: subtle.decrypt.bind(subtle, { additionalData, iv: iv.value, name: 'AES-GCM' }, derived, bytes.value),
    }).pipe(Effect.option);
    if (Option.isNone(plain)) {
      return Option.none();
    }
    const now = yield* trustedNow.pipe(Effect.map(DateTime.toEpochMillis));
    return Schema.decodeUnknownOption(Proof)(new TextDecoder().decode(plain.value)).pipe(
      Option.filter(
        ({ expiresAt, issuedAt }) =>
          issuedAt <= now && now < expiresAt && expiresAt - issuedAt <= discoveryLifetimeMillis,
      ),
    );
  });
  return {
    open: (scope: DiscoveryScope, token: string) => open(scope, token).pipe(Effect.option),
    seal: (scope: DiscoveryScope, facts: DiscoveryProof) => seal(scope, facts).pipe(Effect.option),
  };
});

const denied = { outcome: 'DENIED' } as const;
const unavailable = { outcome: 'UNAVAILABLE' } as const;
export const readDiscoverySession = Effect.fn('StorefrontDiscovery.session')(function* session(
  sessions: CommercePortalAuthSessionReaderService['Service'],
  realm: CommercePortalAuthTrustedScope['Service'],
  scope: DiscoveryScope,
  sessionRef: string,
) {
  const tenant = yield* realm.current.pipe(Effect.option);
  if (Option.isNone(tenant)) {
    return unavailable;
  }
  if (
    tenant.value.tenantId !== scope.tenantId ||
    (tenant.value.legalEntityId !== undefined && tenant.value.legalEntityId !== scope.sellingLegalEntityId)
  ) {
    return denied;
  }
  const id = yield* parseCommerceSessionReference(sessionRef).pipe(Effect.option);
  if (Option.isNone(id)) {
    return denied;
  }
  const current = yield* sessions.findBySessionId(id.value).pipe(Effect.option);
  if (Option.isNone(current)) {
    return unavailable;
  }
  if (Option.isNone(current.value) || current.value.value.sessionId !== id.value) {
    return denied;
  }
  const record = current.value.value;
  const end = liveCommerceSessionEnd(record, yield* Clock.currentTimeMillis);
  return Option.isNone(end)
    ? denied
    : ({ expiresAt: end.value, outcome: 'CURRENT', providerSubjectId: record.providerSubjectId } as const);
});

/** Only verification uses the owner's existing Core identity transport. Never relay a person to Core. */
export const readDiscoveryBinding = Effect.fn('StorefrontDiscovery.binding')(function* binding(
  client: Pick<ExternalIdentityClient['Service'], 'readPrincipalBinding'>,
  configuration: CommerceCoreIdentityClientConfig['Service'],
  scope: DiscoveryScope,
  proof: DiscoveryProof,
) {
  const payload = Schema.decodeUnknownOption(ReadPrincipalBindingPayloadSchema)({
    authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
    lookup: 'subject',
    providerSubjectId: proof.providerSubjectId,
    subjectType: 'user',
  });
  if (Option.isNone(payload)) {
    return denied;
  }
  const response = yield* commerceCoreIdentityClientOptions(configuration, scope.tenantId, scope.correlationId).pipe(
    Effect.flatMap((options) => client.readPrincipalBinding(payload.value, options)),
    Effect.option,
  );
  if (Option.isNone(response)) {
    return unavailable;
  }
  const current = response.value;
  if (
    current.outcome !== 'FOUND' ||
    current.authenticationNamespaceId !== COMMERCE_AUTHENTICATION_NAMESPACE_ID ||
    current.authBindingId !== proof.authBindingId ||
    current.principalId !== proof.principalId ||
    current.tenantStatus !== 'active' ||
    current.principalStatus !== 'active' ||
    current.bindingStatus !== 'active'
  ) {
    return denied;
  }
  return { outcome: 'CURRENT', revision: current.bindingRevision } as const;
});

export class StorefrontDiscoveryAuth extends Context.Service<
  StorefrontDiscoveryAuth,
  Effect.Success<ReturnType<typeof makeDiscoveryCipher>> & {
    readonly binding: (scope: DiscoveryScope, proof: DiscoveryProof) => ReturnType<typeof readDiscoveryBinding>;
    readonly session: (scope: DiscoveryScope, sessionRef: string) => ReturnType<typeof readDiscoverySession>;
  }
>()('@app/commerce-customer-context/portal-auth/storefront-discovery-proof/StorefrontDiscoveryAuth') {}

export const StorefrontDiscoveryAuthLive = Layer.effect(
  StorefrontDiscoveryAuth,
  Effect.gen(function* discoveryAuth() {
    const { secret } = yield* CommercePortalAuthConfig;
    const sessions = yield* CommercePortalAuthSessionReaderService;
    const realm = yield* CommercePortalAuthTrustedScope;
    const client = yield* ExternalIdentityClient;
    const configuration = yield* CommerceCoreIdentityClientConfig;
    return StorefrontDiscoveryAuth.of({
      ...(yield* makeDiscoveryCipher(secret)),
      binding: (scope, proof) => readDiscoveryBinding(client, configuration, scope, proof),
      session: (scope, sessionRef) => readDiscoverySession(sessions, realm, scope, sessionRef),
    });
  }),
);
