import { DatabaseConfig } from '@app/core-runtime';
import type { DatabaseConnectionPair } from '@app/core-runtime';
import { PLATFORM_TENANT, loadModuleCredentialEnrolment } from '@app/core-runtime/auth/module-credentials';
import { CoreDatabase, CoreDatabaseLive, CoreDatabasePool, DATABASE_POOLS } from '@app/core-runtime/db/client';
import { Context, Effect, Layer, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { ApiKeyServiceLive } from '../../api/auth/api-key-service.ts';
import { AuthConfig, parseAuthConfig } from '../../api/auth/config.ts';
import { AuthDatabase } from '../../api/auth/db/client.ts';
import { moduleCredentialReleaseOf } from '../../api/auth/module-credential-attestation.ts';
import { provisionModuleCredentials } from '../../api/auth/module-credential-provisioning.service.ts';

export class PlatformModuleCredentialFailure extends Schema.TaggedError<PlatformModuleCredentialFailure>()(
  'PlatformModuleCredentialFailure',
  { reason: Schema.String },
) {}

/** One module's credential as its owner process holds it, and the platform principal the key belongs to. */
export interface PlatformModuleCredential {
  readonly key: { readonly providerKeyId: string; readonly secret: string };
  readonly principalId: string;
  readonly tenantId: string;
}

/**
 * Each calling module's credential exactly as the platform provisions it on every boot: the platform's module principal,
 * a key it owns, its binding and its attestation for the release the Shell serves. No person issues it, and the Shell
 * derives the module's binding from this enrolment; there is no binding list to configure. The key reaches an owner
 * process only through the host handover (`moduleKey` of a started owner), never the environment.
 */
export const provisionPlatformModuleCredentials = Effect.fn('PlatformModuleCredentials.provision')(
  function* provisionPlatformModuleCredentials(input: {
    readonly appIds: readonly string[];
    /** The authentication store the case's keys live in, as the Shell's own key provider reaches it. */
    readonly authDatabase: typeof AuthDatabase.Service;
    /** The Shell's Better Auth secret and URL, which hash and verify every key of the case. */
    readonly authSecret: string;
    readonly authUrl: string;
    readonly databases: DatabaseConnectionPair;
    readonly hostId: string;
    /** The release the Shell serves; each key is attested for its revision and the module's build. */
    readonly snapshot: {
      readonly composition: {
        readonly modules: readonly { readonly deployment: { readonly appId: string; readonly buildMarker: string } }[];
        readonly revision: string;
      };
    };
  }) {
    const crypto = yield* SecureRandom.SecureRandom;
    const configuration = yield* parseAuthConfig({
      BETTER_AUTH_SECRET: input.authSecret,
      BETTER_AUTH_URL: input.authUrl,
      DATABASE_URL: input.databases.admin.connectionString,
    }).pipe(Effect.orDie);
    const services = yield* Layer.build(
      Layer.merge(
        CoreDatabaseLive.pipe(
          Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
          Layer.provide(Layer.succeed(DatabaseConfig, input.databases.admin)),
        ),
        ApiKeyServiceLive.pipe(
          Layer.provide(Layer.succeed(AuthConfig, configuration)),
          Layer.provideMerge(Layer.succeed(AuthDatabase, input.authDatabase)),
        ),
      ),
    );
    const core = Context.get(services, CoreDatabase);
    const provisioned = yield* provisionModuleCredentials({
      appIds: input.appIds,
      bootId: yield* crypto.uuidV4(),
      hostId: input.hostId,
      operationId: yield* crypto.uuidV4(),
      release: moduleCredentialReleaseOf({
        composition: input.snapshot.composition,
        contracts: input.snapshot.composition.modules,
      }),
    }).pipe(Effect.provideContext(services), Effect.orDie);
    const enrolment = yield* loadModuleCredentialEnrolment(core.executor).pipe(Effect.orDie);
    const credentials = new Map<string, PlatformModuleCredential>();
    for (const appId of input.appIds) {
      const secret = provisioned.credentials.get(appId);
      const enrolled = enrolment.find(
        (credential) => credential.appId === appId && provisioned.providerKeyIds.has(credential.providerKeyId),
      );
      if (secret === undefined || enrolled === undefined) {
        return yield* new PlatformModuleCredentialFailure({
          reason: `The platform issued no module credential for ${appId}`,
        });
      }
      credentials.set(appId, {
        key: { providerKeyId: enrolled.providerKeyId, secret: Redacted.value(secret) },
        principalId: enrolled.principalId,
        tenantId: PLATFORM_TENANT.tenantId,
      });
    }
    return credentials;
  },
);
