import { makeAuthenticationNamespaceRegistryEffect } from '@app/core-runtime/auth/external-identity-admission';
import { staffAuthenticationNamespaceRegistration } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Effect, Option } from 'effect';

import { bindingsUnavailable, delegationUnavailable } from './gateway-delegation-errors.ts';
import { loadGatewayModuleBindingOf, loadGatewayModuleBindings } from './gateway-delegation-policy.ts';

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

/**
 * The namespaces one delegated mint accepts: staff only, for exactly the source app of the verified key's own module
 * credential, the only audience the mint resolves its subject for. Without a binding for that key it registers none,
 * and the issuer refuses the key as unbound.
 */
export const delegationNamespaceRegistryOf = (providerKeyId: string) =>
  loadGatewayModuleBindingOf(providerKeyId).pipe(
    Effect.mapError(bindingsUnavailable),
    Effect.flatMap((binding) =>
      Option.match(binding, {
        onNone: () => makeAuthenticationNamespaceRegistryEffect([]),
        onSome: ({ sourceAppId }) =>
          staffAuthenticationNamespaceRegistration([sourceAppId]).pipe(
            Effect.flatMap((registration) => makeAuthenticationNamespaceRegistryEffect([registration])),
          ),
      }).pipe(Effect.mapError(delegationUnavailable('module_enrolment_unavailable'))),
    ),
  );

/** Only for rechecking the human who dispatched the proven Privacy event, never the calling module. */
export const privacyDispatchOriginatorNamespaces = staffAuthenticationNamespaceRegistration(['privacy']).pipe(
  Effect.flatMap((registration) => makeAuthenticationNamespaceRegistryEffect([registration])),
  Effect.mapError(delegationUnavailable('scope_unavailable')),
);
