import { RefusalObserver } from './db/access-refusals.ts';
import { apiKey } from '@better-auth/api-key';
import { betterAuth } from 'better-auth/minimal';
import { isAPIError } from 'better-auth/api';
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { Brand, Clock, Context, DateTime, Duration, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';

import { AuthConfig } from './config.ts';
import { AuthDatabase } from './db/client.ts';
import { apikey } from './db/schema.ts';

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

const apiKeyCredentialInvalidFields = {
  code: Schema.Literal('api_key_invalid'),
  reason: Schema.String,
};
const ApiKeyCredentialInvalidErrorSchema = Schema.TaggedStruct(
  'ApiKeyCredentialInvalidError',
  apiKeyCredentialInvalidFields,
);
const ApiKeyCredentialInvalidError = Schema.TaggedError<
  Schema.Schema.Type<typeof ApiKeyCredentialInvalidErrorSchema>
>()('ApiKeyCredentialInvalidError', apiKeyCredentialInvalidFields);
const apiKeyRateLimitedFields = {
  code: Schema.Literal('api_key_rate_limited'),
  reason: Schema.String,
  retryAfterSeconds: Schema.Finite,
};
const ApiKeyRateLimitedErrorSchema = Schema.TaggedStruct('ApiKeyRateLimitedError', apiKeyRateLimitedFields);
const ApiKeyRateLimitedError = Schema.TaggedError<Schema.Schema.Type<typeof ApiKeyRateLimitedErrorSchema>>()(
  'ApiKeyRateLimitedError',
  apiKeyRateLimitedFields,
);
const apiKeyProviderUnavailableFields = {
  code: Schema.Literal('api_key_provider_unavailable'),
  failureCause: Schema.optionalKey(Schema.Defect()),
  reason: Schema.String,
};
const ApiKeyProviderUnavailableErrorSchema = Schema.TaggedStruct(
  'ApiKeyProviderUnavailableError',
  apiKeyProviderUnavailableFields,
);
export const ApiKeyProviderUnavailableError = Schema.TaggedError<
  Schema.Schema.Type<typeof ApiKeyProviderUnavailableErrorSchema>
>()('ApiKeyProviderUnavailableError', apiKeyProviderUnavailableFields);
const apiKeyStateInconsistentFields = {
  code: Schema.Literal('api_key_state_inconsistent'),
  reason: Schema.String,
};
const ApiKeyStateInconsistentErrorSchema = Schema.TaggedStruct(
  'ApiKeyStateInconsistentError',
  apiKeyStateInconsistentFields,
);
export const ApiKeyStateInconsistentError = Schema.TaggedError<
  Schema.Schema.Type<typeof ApiKeyStateInconsistentErrorSchema>
>()('ApiKeyStateInconsistentError', apiKeyStateInconsistentFields);
export type ApiKeyProviderError =
  | Schema.Schema.Type<typeof ApiKeyCredentialInvalidErrorSchema>
  | Schema.Schema.Type<typeof ApiKeyProviderUnavailableErrorSchema>
  | Schema.Schema.Type<typeof ApiKeyRateLimitedErrorSchema>
  | Schema.Schema.Type<typeof ApiKeyStateInconsistentErrorSchema>;

const ApiKeyTimestampSchema = Schema.DateTimeUtcFromString;
type ApiKeyTimestamp = Schema.Codec.Encoded<typeof ApiKeyTimestampSchema>;
export interface SafeApiKeyMetadata {
  readonly createdAt: ApiKeyTimestamp;
  readonly enabled: boolean;
  readonly expiresAt: ApiKeyTimestamp | null;
  readonly name: null | string;
  readonly start: null | string;
}
export interface ProviderApiKeyMetadata extends SafeApiKeyMetadata {
  readonly providerKeyId: string;
}
export interface IssuedApiKey extends ProviderApiKeyMetadata {
  readonly secret: Redacted.Redacted;
}
export interface VerifiedApiKey {
  /** When the key ends (epoch ms), for a caller that acts on this verification later; none for a key without an end. */
  readonly expiresAt?: number | null;
  readonly providerKeyId: string;
}
interface PendingApiKeyCleanupBatch {
  readonly hasMore: boolean;
  readonly providerKeyIds: readonly string[];
}

export interface ApiKeyServiceContract {
  readonly clearPendingCleanup: (keyId: string) => Effect.Effect<void, ApiKeyProviderError>;
  readonly issue: (
    requestHeaders: Headers,
    input: {
      readonly expiresIn?: number;
      readonly issuerPrincipalId: string;
      readonly lifecycleOperationId: string;
      readonly name?: string;
      readonly prefix?: string;
      readonly tenantId: string;
    },
  ) => Effect.Effect<IssuedApiKey, ApiKeyProviderError>;
  /**
   * Server-side issuance with no request session: the key belongs to `ownerUserId`. Only the platform's module
   * credential provisioning calls it; no HTTP endpoint reaches it.
   */
  readonly issueServerOwned: (input: {
    /** The key's lifetime; it fails verification once it ends. */
    readonly expiresInSeconds: number;
    readonly issuerPrincipalId: string;
    readonly lifecycleOperationId: string;
    readonly name: string;
    readonly ownerUserId: string;
    readonly tenantId: string;
  }) => Effect.Effect<IssuedApiKey, ApiKeyProviderError>;
  readonly metadata: (keyId: string) => Effect.Effect<ProviderApiKeyMetadata, ApiKeyProviderError>;
  readonly pendingCleanup: (input: {
    readonly issuerPrincipalId: string;
    readonly lifecycleOperationId: string;
    readonly nowEpochMillis?: number;
    readonly tenantId: string;
  }) => Effect.Effect<PendingApiKeyCleanupBatch, ApiKeyProviderError>;
  /**
   * Registers a key value the integration already holds instead of a generated one. Better Auth stores it exactly as a
   * key it generated (its hash and starting characters); the value is never stored and never handed back.
   */
  readonly register: (
    requestHeaders: Headers,
    input: {
      readonly issuerPrincipalId: string;
      readonly lifecycleOperationId: string;
      readonly name?: string;
      readonly secret: Redacted.Redacted;
      readonly tenantId: string;
    },
  ) => Effect.Effect<ProviderApiKeyMetadata, ApiKeyProviderError>;
  /** The provider key holding this value, in any state; `auth.apikey(key)` is unique, so there is at most one. */
  readonly registeredKeyId: (rawKey: Redacted.Redacted) => Effect.Effect<Option.Option<string>, ApiKeyProviderError>;
  /** Removes a provider key no binding ever referenced: a registration whose binding was refused. */
  readonly removeUnbound: (keyId: string) => Effect.Effect<void, ApiKeyProviderError>;
  readonly setEnabled: (keyId: string, enabled: boolean) => Effect.Effect<ProviderApiKeyMetadata, ApiKeyProviderError>;
  readonly verify: (rawKey: string) => Effect.Effect<VerifiedApiKey, ApiKeyProviderError>;
}
export class ApiKeyService extends Context.Service<ApiKeyService, ApiKeyServiceContract>()(
  '@app/shell-super-app/api/auth/api-key-service/ApiKeyService',
) {}

const unavailable = (cause: unknown) =>
  new ApiKeyProviderUnavailableError({
    code: 'api_key_provider_unavailable',
    failureCause: cause,
    reason: 'The credential provider is temporarily unavailable',
  });
const invalid = () =>
  new ApiKeyCredentialInvalidError({
    code: 'api_key_invalid',
    reason: 'The API key is missing or unusable',
  });
const inconsistent = () =>
  new ApiKeyStateInconsistentError({
    code: 'api_key_state_inconsistent',
    reason: 'The API key lifecycle state is inconsistent',
  });
const mapProviderError = <Failure>(error: Failure): ApiKeyProviderError => {
  if (isAPIError(error) && error.statusCode === 429) {
    return new ApiKeyRateLimitedError({
      code: 'api_key_rate_limited',
      reason: 'The API key rate limit was exceeded',
      retryAfterSeconds: 60,
    });
  }
  if (isAPIError(error) && error.statusCode < 500) {
    return invalid();
  }
  return unavailable(error);
};
const API_KEY_EXTERNAL_IO_TIMEOUT = Duration.seconds(10);

/** Better Auth's stored form of an API key: SHA-256 of the key, base64url without padding. */
const apiKeyLookupHash = (digest: Digest.Digest['Service'], rawKey: string) =>
  digest.digest(Digest.sha256, new TextEncoder().encode(rawKey)).pipe(
    Effect.mapError(unavailable),
    Effect.map((hash) => Base64Url.encode(new Uint8Array(hash))),
  );
const PENDING_BINDING_LEASE = Duration.minutes(5);
const PENDING_CLEANUP_BATCH_SIZE = 100;
const IssuerPrincipalIdSchema = Schema.String.pipe(Schema.brand('ApiKeyIssuerPrincipalId'));
const TenantIdSchema = Schema.String.pipe(Schema.brand('ApiKeyTenantId'));
const LifecycleOperationIdSchema = Schema.String.pipe(Schema.brand('ApiKeyLifecycleOperationId'));
const PendingBindingScopeSchema = Schema.Struct({
  issuerPrincipalId: IssuerPrincipalIdSchema,
  ontosLifecycle: Schema.Literal('binding_pending_v1'),
  tenantId: TenantIdSchema,
});
const PendingBindingMarkerSchema = Schema.Struct({
  ...PendingBindingScopeSchema.fields,
  lifecycleOperationId: LifecycleOperationIdSchema,
});
const PendingBindingScopeJson = Schema.fromJsonString(PendingBindingScopeSchema);
const PendingBindingMarkerJson = Schema.fromJsonString(PendingBindingMarkerSchema);
const makeIssuerPrincipalId = Brand.nominal<Schema.Schema.Type<typeof IssuerPrincipalIdSchema>>();
const makeTenantId = Brand.nominal<Schema.Schema.Type<typeof TenantIdSchema>>();
const makeLifecycleOperationId = Brand.nominal<Schema.Schema.Type<typeof LifecycleOperationIdSchema>>();
interface PendingBindingScope {
  readonly issuerPrincipalId: string;
  readonly tenantId: string;
}
interface PendingBindingMarker extends PendingBindingScope {
  readonly lifecycleOperationId: string;
}
const pendingBindingScope = (input: PendingBindingScope): Schema.Schema.Type<typeof PendingBindingScopeSchema> => ({
  issuerPrincipalId: makeIssuerPrincipalId(input.issuerPrincipalId),
  ontosLifecycle: 'binding_pending_v1',
  tenantId: makeTenantId(input.tenantId),
});
const pendingBindingMarker = (input: PendingBindingMarker): Schema.Schema.Type<typeof PendingBindingMarkerSchema> => ({
  ...pendingBindingScope(input),
  lifecycleOperationId: makeLifecycleOperationId(input.lifecycleOperationId),
});
const decodePendingBindingMarker = (
  metadata: null | string,
): Schema.Schema.Type<typeof PendingBindingMarkerSchema> | undefined => {
  if (metadata === null) {
    return undefined;
  }
  return Option.getOrUndefined(Schema.decodeOption(PendingBindingMarkerJson)(metadata));
};
export const classifyPendingApiKeyCleanup = (
  records: readonly {
    readonly createdAt: Date;
    readonly metadata: null | string;
    readonly providerKeyId: string;
  }[],
  input: {
    readonly issuerPrincipalId: string;
    readonly lifecycleOperationId: string;
    readonly nowEpochMillis: number;
    readonly tenantId: string;
  },
): readonly string[] => {
  const staleBefore = input.nowEpochMillis - Duration.toMillis(PENDING_BINDING_LEASE);
  return records.flatMap((record) => {
    const marker = decodePendingBindingMarker(record.metadata);
    return marker !== undefined &&
      marker.issuerPrincipalId === input.issuerPrincipalId &&
      marker.tenantId === input.tenantId &&
      DateTime.toEpochMillis(DateTime.makeUnsafe(record.createdAt)) <= staleBefore
      ? [record.providerKeyId]
      : [];
  });
};
const toSafe = (value: {
  readonly createdAt: Date;
  readonly enabled: boolean | null;
  readonly expiresAt: Date | null;
  readonly id: string;
  readonly name: string | null;
  readonly start: string | null;
}): ProviderApiKeyMetadata => ({
  createdAt: DateTime.formatIso(DateTime.makeUnsafe(value.createdAt)),
  enabled: value.enabled === true,
  expiresAt: value.expiresAt === null ? null : DateTime.formatIso(DateTime.makeUnsafe(value.expiresAt)),
  name: value.name,
  providerKeyId: value.id,
  start: value.start,
});

const apiKeyExternalTimeout = Effect.timeoutOrElse({
  duration: API_KEY_EXTERNAL_IO_TIMEOUT,
  orElse: () => Effect.fail(unavailable('The API key provider operation timed out')),
});

export const makeApiKeyService = Effect.fn('ApiKeyService.make')(function* makeService() {
  const configuration = yield* AuthConfig;
  const digest = yield* Digest.Digest;
  const { adapter: databaseAdapter, executor: database } = yield* AuthDatabase;
  // Verification and metadata use SQL directly; only issuance needs the provider.
  const apiKeyOptions = {
    enableMetadata: true,
    enableSessionForAPIKeys: false,
    // Shell keys carry no per-key quota or rate limit; verify() is a read-only lookup.
    rateLimit: { enabled: false },
    references: 'user',
  } as const;
  // Registering a key the integration already holds: Better Auth's own create path hashes and stores it.
  const makeProvider = (suppliedSecret?: Redacted.Redacted) =>
    betterAuth({
      advanced: { useSecureCookies: configuration.secureCookies },
      baseURL: configuration.baseUrl,
      database: databaseAdapter,
      logger: { disabled: true },
      plugins: [
        apiKey(
          suppliedSecret === undefined
            ? apiKeyOptions
            : { ...apiKeyOptions, customKeyGenerator: (): string => Redacted.value(suppliedSecret) },
        ),
      ],
      secret: configuration.secret,
      trustedOrigins: [...configuration.trustedOrigins],
    });
  let retainedProvider: ReturnType<typeof makeProvider> | undefined;
  const getProvider = () => {
    retainedProvider ??= makeProvider();
    return retainedProvider;
  };
  /** Better Auth's own create path, which hashes the key and keeps the pending-binding marker until it is bound. */
  const createKey = (
    provider: () => ReturnType<typeof makeProvider>,
    input: {
      readonly expiresIn?: number;
      readonly issuerPrincipalId: string;
      readonly lifecycleOperationId: string;
      readonly name?: string;
      readonly prefix?: string;
      readonly requestHeaders: Headers;
      readonly tenantId: string;
    },
  ) =>
    Effect.try({ catch: mapProviderError, try: provider }).pipe(
      Effect.flatMap(({ api }) =>
        Effect.tryPromise({
          catch: mapProviderError,
          try: api.createApiKey.bind(api, {
            body: withOptionalProperty(
              withOptionalProperty(
                { expiresIn: input.expiresIn ?? null },
                input.name !== undefined,
                'name',
                input.name,
                {},
              ),
              input.prefix !== undefined,
              'prefix',
              input.prefix,
              { metadata: pendingBindingMarker(input), remaining: null },
            ),
            headers: input.requestHeaders,
          }),
        }),
      ),
      apiKeyExternalTimeout,
    );
  const metadata = (keyId: string) =>
    database
      .select({
        createdAt: apikey.createdAt,
        enabled: apikey.enabled,
        expiresAt: apikey.expiresAt,
        id: apikey.id,
        name: apikey.name,
        start: apikey.start,
      })
      .from(apikey)
      .where(eq(apikey.id, keyId))
      .limit(1)
      .pipe(
        Effect.mapError(unavailable),
        apiKeyExternalTimeout,
        Effect.flatMap(([record]) =>
          record === undefined ? Effect.fail(inconsistent()) : Effect.succeed(toSafe(record)),
        ),
      );
  const service: ApiKeyServiceContract = {
    clearPendingCleanup: (keyId) =>
      DateTime.nowAsDate.pipe(
        Effect.flatMap((updatedAt) =>
          database
            .update(apikey)
            .set({ metadata: null, updatedAt })
            .where(eq(apikey.id, keyId))
            .pipe(Effect.mapError(unavailable), apiKeyExternalTimeout),
        ),
        Effect.asVoid,
      ),
    issue: (requestHeaders, input) =>
      createKey(getProvider, { ...input, requestHeaders }).pipe(
        Effect.map((created) => ({ ...toSafe(created), secret: Redacted.make(created.key) })),
      ),
    // No headers and no request: Better Auth then takes the owner from `userId`, which it refuses on any client call.
    issueServerOwned: (input) =>
      Effect.try({ catch: mapProviderError, try: getProvider }).pipe(
        Effect.flatMap(({ api }) =>
          Effect.tryPromise({
            catch: mapProviderError,
            try: api.createApiKey.bind(api, {
              body: {
                expiresIn: input.expiresInSeconds,
                metadata: pendingBindingMarker(input),
                name: input.name,
                remaining: null,
                userId: input.ownerUserId,
              },
            }),
          }),
        ),
        apiKeyExternalTimeout,
        Effect.map((created) => ({
          ...toSafe(created),
          secret: Redacted.make(created.key),
        })),
      ),
    metadata,
    pendingCleanup: Effect.fn('ApiKeyService.pendingCleanup')(function* pendingCleanup(input) {
      const nowEpochMillis = input.nowEpochMillis ?? (yield* Clock.currentTimeMillis);
      const staleBefore = DateTime.makeUnsafe(nowEpochMillis).pipe(
        DateTime.subtractDuration(PENDING_BINDING_LEASE),
        DateTime.toDateUtc,
      );
      const encodedScope = yield* Schema.encodeEffect(PendingBindingScopeJson)(pendingBindingScope(input)).pipe(
        Effect.mapError(unavailable),
      );
      const records = yield* database
        .select({
          createdAt: apikey.createdAt,
          metadata: apikey.metadata,
          providerKeyId: apikey.id,
        })
        .from(apikey)
        .where(
          and(
            lte(apikey.createdAt, staleBefore),
            // Better Auth stores metadata as text, so Drizzle's typed predicates cannot
            // express this order-insensitive JSON containment check without a JSONB cast.
            sql`${apikey.metadata}::jsonb @> ${encodedScope}::jsonb`,
          ),
        )
        .orderBy(asc(apikey.createdAt), asc(apikey.id))
        .limit(PENDING_CLEANUP_BATCH_SIZE + 1)
        .pipe(Effect.mapError(unavailable), apiKeyExternalTimeout);
      const providerKeyIds = classifyPendingApiKeyCleanup(records.slice(0, PENDING_CLEANUP_BATCH_SIZE), {
        issuerPrincipalId: input.issuerPrincipalId,
        lifecycleOperationId: input.lifecycleOperationId,
        nowEpochMillis,
        tenantId: input.tenantId,
      });
      return {
        hasMore: records.length > PENDING_CLEANUP_BATCH_SIZE,
        providerKeyIds,
      };
    }),
    // A supplied value needs a provider of its own: the key generator is per provider, not per call.
    register: (requestHeaders, { secret, ...input }) =>
      createKey(() => makeProvider(secret), { ...input, requestHeaders }).pipe(Effect.map(toSafe)),
    registeredKeyId: (rawKey) =>
      apiKeyLookupHash(digest, Redacted.value(rawKey)).pipe(
        Effect.flatMap((keyHash) =>
          database
            .select({ id: apikey.id })
            .from(apikey)
            .where(eq(apikey.key, keyHash))
            .limit(1)
            .pipe(Effect.mapError(unavailable), apiKeyExternalTimeout),
        ),
        Effect.map(([row]) => Option.fromUndefinedOr(row?.id)),
      ),
    removeUnbound: (keyId) =>
      database
        .delete(apikey)
        .where(eq(apikey.id, keyId))
        .pipe(Effect.mapError(unavailable), apiKeyExternalTimeout, Effect.asVoid),
    setEnabled: (keyId, enabled) =>
      DateTime.nowAsDate.pipe(
        Effect.flatMap((updatedAt) =>
          database
            .update(apikey)
            .set({ enabled, updatedAt })
            .where(eq(apikey.id, keyId))
            .returning({
              createdAt: apikey.createdAt,
              enabled: apikey.enabled,
              expiresAt: apikey.expiresAt,
              id: apikey.id,
              name: apikey.name,
              start: apikey.start,
            })
            .pipe(Effect.mapError(unavailable), apiKeyExternalTimeout),
        ),
        Effect.flatMap(([updated]) =>
          updated === undefined
            ? Effect.fail(unavailable('The API key record is missing'))
            : Effect.succeed(toSafe(updated)),
        ),
      ),
    // Verification is one indexed read: the key is random, so Better Auth's SHA-256 lookup hash is the whole check.
    // Better Auth's own verifyApiKey also writes the row twice per call (last request, updated at) for quota and
    // rate-limit bookkeeping that Shell keys never carry, which serialized every caller of one key on its row.
    verify: Effect.fn('ApiKeyService.verify')(function* verifyApiKey(rawKey: string) {
      const keyHash = yield* apiKeyLookupHash(digest, rawKey);
      const [record] = yield* database
        .select({ enabled: apikey.enabled, expiresAt: apikey.expiresAt, id: apikey.id })
        .from(apikey)
        .where(eq(apikey.key, keyHash))
        .limit(1)
        .pipe(Effect.mapError(unavailable), apiKeyExternalTimeout);
      if (record === undefined || record.enabled === false) {
        const missing = rawKey.trim() === '' ? 'api_key_malformed' : 'api_key_unknown';
        (yield* RefusalObserver)(record === undefined ? missing : 'api_key_revoked');
        return yield* invalid();
      }
      const now = yield* Clock.currentTimeMillis;
      if (record.expiresAt !== null && record.expiresAt.getTime() <= now) {
        (yield* RefusalObserver)('api_key_expired');
        return yield* invalid();
      }
      return { expiresAt: record.expiresAt?.getTime() ?? null, providerKeyId: record.id };
    }),
  };
  return Object.freeze(service);
});

export const ApiKeyServiceLive = Layer.effect(ApiKeyService, makeApiKeyService());
