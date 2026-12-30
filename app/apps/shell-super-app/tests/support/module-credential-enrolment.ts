import { ModuleAppIdSchema } from '@app/core-runtime/auth/hosted-module-credentials';
import { Effect, Layer, Option } from 'effect';

import {
  GatewayDelegationPolicyUnavailable,
  ModuleCredentialEnrolmentSource,
} from '../../api/auth/gateway-delegation-policy.ts';
import {
  ModuleCredentialBootIdSchema,
  ModuleCredentialHostIdSchema,
} from '../../api/auth/module-credential-attestation.ts';
import { PlatformWorkloadKeyAdmission } from '../../api/auth/platform-workload-key-admission.ts';
import { delegationForbidden } from '../../api/auth/gateway-delegation-errors.ts';

/** What a test credential's issuing host attested: the module build and the release revision. */
export interface TestModuleCredentialRelease {
  readonly buildMarker: string;
  readonly compositionRevision: string;
}

/**
 * The platform's enrolment as these tests need it: each module's credential by provider key id, attested for the
 * given build and release when the test derives bindings from it.
 */
export const enrolledModuleCredentials = (
  credentials: readonly {
    readonly appId: string;
    readonly providerKeyId: string;
    readonly release?: TestModuleCredentialRelease;
  }[],
): Layer.Layer<ModuleCredentialEnrolmentSource> => {
  const enrolment = credentials.map(({ appId, providerKeyId }, index) => ({
    appId,
    authBindingId: `40000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    boundAt: new Date(0),
    principalId: `20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    providerKeyId,
  }));
  const attested = enrolment.map((credential, index) => {
    const release = credentials[index]?.release;
    return {
      ...credential,
      attestation:
        release === undefined
          ? Option.none()
          : Option.some({
              appId: ModuleAppIdSchema.make(credential.appId),
              bootId: ModuleCredentialBootIdSchema.make('00000000-0000-4000-8000-000000000001'),
              buildMarker: release.buildMarker,
              compositionRevision: release.compositionRevision,
              hostId: ModuleCredentialHostIdSchema.make('fixture-host'),
              ontosModuleCredential: 'attested_v2' as const,
            }),
    };
  });
  return Layer.succeed(ModuleCredentialEnrolmentSource, {
    loadAttested: Effect.succeed(attested),
    loadAttestedOf: (providerKeyId) =>
      Effect.succeed(attested.filter((credential) => credential.providerKeyId === providerKeyId)),
    loadOf: (providerKeyId) =>
      Effect.succeed(enrolment.filter((credential) => credential.providerKeyId === providerKeyId)),
  });
};

const unreadable = Effect.fail(
  new GatewayDelegationPolicyUnavailable({ cause: 'The enrolment is unreadable in this test' }),
);

/** An enrolment the Shell cannot read, which it answers as unavailable. */
export const unreadableModuleCredentialEnrolment: Layer.Layer<ModuleCredentialEnrolmentSource> = Layer.succeed(
  ModuleCredentialEnrolmentSource,
  { loadAttested: unreadable, loadAttestedOf: () => unreadable, loadOf: () => unreadable },
);

/** No principal these tests use is a module's internal workload: every key passes the platform workload check. */
export const noInternalWorkloadPrincipals = Layer.succeed(PlatformWorkloadKeyAdmission, { admit: () => Effect.void });

/** Every principal these tests use is a module's internal workload whose key the platform did not issue. */
export const refusingInternalWorkloadKeys = Layer.succeed(PlatformWorkloadKeyAdmission, {
  admit: () => Effect.fail(delegationForbidden('workload_key_not_platform_issued')()),
});
