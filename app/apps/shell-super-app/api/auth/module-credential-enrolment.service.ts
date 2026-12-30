import {
  loadModuleCredentialEnrolment,
  loadModuleCredentialEnrolmentOf,
} from '@app/core-runtime/auth/module-credentials';
import type { ModuleCredentialEnrolment } from '@app/core-runtime/auth/module-credentials';
import { CoreDatabase } from '@app/core-runtime/db/client';
import { inArray } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import type { Option } from 'effect';

import { AuthDatabase } from './db/client.ts';
import { apikey } from './db/schema.ts';
import { GatewayDelegationPolicyUnavailable } from './gateway-delegation-policy-unavailable.ts';
import { attestationOf } from './module-credential-attestation.ts';
import type { ModuleCredentialAttestation } from './module-credential-attestation.ts';

/** An enrolled module credential and what its issuing host attested for it, if anything. */
export interface AttestedModuleCredential extends ModuleCredentialEnrolment {
  readonly attestation: Option.Option<ModuleCredentialAttestation>;
}

/** Which module each platform-issued module credential belongs to, read from the platform's own enrolment. */
export class ModuleCredentialEnrolmentSource extends Context.Service<
  ModuleCredentialEnrolmentSource,
  {
    /** Every active module credential with the build and release its issuing host attested, to derive bindings from. */
    readonly loadAttested: Effect.Effect<readonly AttestedModuleCredential[], GatewayDelegationPolicyUnavailable>;
    /** The one attested credential of a key, or none when the key is no active module credential. */
    readonly loadAttestedOf: (
      providerKeyId: string,
    ) => Effect.Effect<readonly AttestedModuleCredential[], GatewayDelegationPolicyUnavailable>;
    /**
     * The one active module credential of a key, attested or not, or none: enough to refuse a module key as an ordinary
     * key. It asks for that key alone; the whole enrolment also walks every binding kept from earlier releases.
     */
    readonly loadOf: (
      providerKeyId: string,
    ) => Effect.Effect<readonly ModuleCredentialEnrolment[], GatewayDelegationPolicyUnavailable>;
  }
>()('@app/shell-super-app/api/auth/module-credential-enrolment.service/ModuleCredentialEnrolmentSource') {}

const unavailable = (cause: unknown) => new GatewayDelegationPolicyUnavailable({ cause });

const attestedModuleCredentials = Effect.fn('ModuleCredentialEnrolment.attest')(function* attest(
  enrolment: readonly ModuleCredentialEnrolment[],
  auth: (typeof AuthDatabase.Service)['executor'],
) {
  if (enrolment.length === 0) {
    return [];
  }
  const records = yield* auth
    .select({ id: apikey.id, metadata: apikey.metadata })
    .from(apikey)
    .where(
      inArray(
        apikey.id,
        enrolment.map((credential) => credential.providerKeyId),
      ),
    )
    .pipe(Effect.mapError(unavailable));
  const metadata = new Map(records.map((record) => [record.id, record.metadata]));
  return enrolment.map((credential): AttestedModuleCredential => ({
    ...credential,
    attestation: attestationOf(metadata.get(credential.providerKeyId) ?? null),
  }));
});

/** Every active module credential with the attestation stored with its key, read from the Core and Auth stores. */
export const loadAttestedModuleCredentials = Effect.fn('ModuleCredentialEnrolment.loadAttested')(
  function* loadAttestedEnrolment(
    core: Parameters<typeof loadModuleCredentialEnrolment>[0],
    auth: (typeof AuthDatabase.Service)['executor'],
  ) {
    return yield* attestedModuleCredentials(
      yield* loadModuleCredentialEnrolment(core).pipe(Effect.mapError(unavailable)),
      auth,
    );
  },
);

/** The one active module credential of `providerKeyId` with its attestation, read from the Core and Auth stores. */
export const loadAttestedModuleCredentialOf = Effect.fn('ModuleCredentialEnrolment.loadAttestedOf')(
  function* loadAttestedOf(
    core: Parameters<typeof loadModuleCredentialEnrolment>[0],
    auth: (typeof AuthDatabase.Service)['executor'],
    providerKeyId: string,
  ) {
    return yield* attestedModuleCredentials(
      yield* loadModuleCredentialEnrolmentOf(core, providerKeyId).pipe(Effect.mapError(unavailable)),
      auth,
    );
  },
);

export const ModuleCredentialEnrolmentSourceLive = Layer.effect(
  ModuleCredentialEnrolmentSource,
  Effect.gen(function* makeModuleCredentialEnrolmentSource() {
    const database = yield* CoreDatabase;
    const { executor: auth } = yield* AuthDatabase;
    return {
      loadAttested: loadAttestedModuleCredentials(database.executor, auth),
      loadAttestedOf: (providerKeyId) => loadAttestedModuleCredentialOf(database.executor, auth, providerKeyId),
      loadOf: (providerKeyId) =>
        loadModuleCredentialEnrolmentOf(database.executor, providerKeyId).pipe(Effect.mapError(unavailable)),
    };
  }),
);
