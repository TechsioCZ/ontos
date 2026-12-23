import {
  externalIdentityFailure,
  TrustedAuthenticationAdmissionService,
  TrustedExternalSubjectAdmissionService,
} from '@app/core-runtime/auth/external-identity-admission';
import type { SessionSubjectVerifier } from '@app/core-runtime';
import { Context, Effect, Layer } from 'effect';

import { ExternalIdentityHttpConfigurationService } from './external-identity/configuration.ts';

import type { ExternalIdentityProviderNamespaceRegistryLive } from './external-identity/provider-admission.ts';
import type { GatewayIssuer } from './gateway-issuer.ts';
import type { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import type { ExternalIdentityWorkloadAuthorization } from './external-identity/workload-authorization.ts';

export class SessionSubjectInstallation extends Context.Service<
  SessionSubjectInstallation,
  {
    readonly layer:
      | Layer.Layer<
          SessionSubjectVerifier,
          Layer.Error<typeof ExternalIdentityProviderNamespaceRegistryLive>,
          GatewayIssuer | ShellInstalledModuleCatalog | ExternalIdentityWorkloadAuthorization
        >
      | typeof Layer.empty;
  }
>()('@app/shell-super-app/api/auth/external-identity-runtime/SessionSubjectInstallation') {}

/** An installation without an external provider grants no external identity operations. */
export const ExternalIdentityNotInstalledLive = Layer.mergeAll(
  Layer.succeed(SessionSubjectInstallation, { layer: Layer.empty }),
  Layer.succeed(ExternalIdentityHttpConfigurationService, {
    grants: [],
    providerEndpointAudience: 'shell-super-app',
  }),
  Layer.succeed(TrustedAuthenticationAdmissionService, {
    verify: () =>
      Effect.fail(externalIdentityFailure('identity_unavailable', 'External authentication is not installed')),
  }),
  Layer.succeed(TrustedExternalSubjectAdmissionService, {
    admit: () =>
      Effect.fail(externalIdentityFailure('identity_unavailable', 'External subject admission is not installed')),
  }),
);

export type ExternalIdentityDeploymentLayer = Layer.Layer<
  | SessionSubjectInstallation
  | ExternalIdentityHttpConfigurationService
  | TrustedAuthenticationAdmissionService
  | TrustedExternalSubjectAdmissionService
>;
