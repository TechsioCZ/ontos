import { makeAuthenticationNamespaceRegistryEffect } from '@app/core-runtime/auth/external-identity-admission';
import { staffAuthenticationNamespaceRegistration } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Effect } from 'effect';

import { bindingsUnavailable, delegationUnavailable } from './gateway-delegation-errors.ts';
import { loadGatewayModuleBindings } from './gateway-delegation-policy.ts';

/**
 * The namespaces the delegation endpoint accepts: staff only, for exactly the source apps the attested module
 * credentials are bound to. Without a bound module credential it registers none, and the issuer refuses the key as
 * unbound. An external namespace is never registered here; customer delegation adds one for a single resolution.
 */
export const delegationNamespaceRegistryEffect = loadGatewayModuleBindings.pipe(
  Effect.mapError(bindingsUnavailable),
  Effect.flatMap((bindings) =>
    (bindings.length === 0
      ? makeAuthenticationNamespaceRegistryEffect([])
      : staffAuthenticationNamespaceRegistration([...new Set(bindings.map((binding) => binding.sourceAppId))]).pipe(
          Effect.flatMap((registration) => makeAuthenticationNamespaceRegistryEffect([registration])),
        )
    ).pipe(Effect.mapError(delegationUnavailable('module_enrolment_unavailable'))),
  ),
);
