import {
  AuthenticationNamespaceRegistry,
  makeAuthenticationNamespaceRegistryEffect,
} from '@app/core-runtime/auth/external-identity-admission';
import { staffAuthenticationNamespaceRegistration } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Context, Effect, Option } from 'effect';

import { bindingsUnavailable, delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import { loadGatewayModuleBindingOf } from './gateway-delegation-policy.ts';

/**
 * The calling module of one verified key and the namespaces its delegation accepts: staff only, for exactly the module
 * the key is bound to; a key without a bound module credential is refused. An external namespace is never registered
 * here; customer delegation adds one for a single resolution. The attestation is read once, so the namespace and the
 * actor always come from the very same binding.
 */
export const loadDelegationCaller = Effect.fn('GatewayDelegation.loadCaller')(function* loadCaller(
  providerKeyId: string,
  subject: 'caller' | 'privacy-originator',
) {
  const bound = yield* loadGatewayModuleBindingOf(providerKeyId).pipe(Effect.mapError(bindingsUnavailable));
  if (Option.isNone(bound)) {
    return yield* delegationForbidden('module_credential_unbound')();
  }
  // Only a finite Privacy dispatch rechecks the human at Privacy rather than at the calling module.
  const originator = subject === 'privacy-originator';
  const namespaces = yield* staffAuthenticationNamespaceRegistration([
    originator ? 'privacy' : bound.value.sourceAppId,
  ]).pipe(
    Effect.flatMap((registration) => makeAuthenticationNamespaceRegistryEffect([registration])),
    Effect.mapError(delegationUnavailable(originator ? 'scope_unavailable' : 'module_enrolment_unavailable')),
  );
  return { binding: bound.value, namespaceContext: Context.make(AuthenticationNamespaceRegistry, namespaces) };
});
