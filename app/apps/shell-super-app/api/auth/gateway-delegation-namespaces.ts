import { makeAuthenticationNamespaceRegistryEffect } from '@app/core-runtime/auth/external-identity-admission';
import { staffAuthenticationNamespaceRegistration } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Effect } from 'effect';

import { delegationUnavailable } from './gateway-delegation-errors.ts';
import { loadGatewayModuleCredentialBindings } from './gateway-delegation-policy.ts';

/**
 * The namespaces the delegation endpoint accepts: staff only, for exactly the source apps the module credentials are
 * enrolled for. An external namespace is never registered here; customer delegation adds one for a single resolution.
 */
export const delegationNamespaceRegistryEffect = loadGatewayModuleCredentialBindings.pipe(
  Effect.flatMap((bindings) =>
    staffAuthenticationNamespaceRegistration([...new Set(bindings.map((binding) => binding.sourceAppId))]).pipe(
      Effect.flatMap((registration) => makeAuthenticationNamespaceRegistryEffect([registration])),
    ),
  ),
  Effect.mapError(delegationUnavailable),
);
