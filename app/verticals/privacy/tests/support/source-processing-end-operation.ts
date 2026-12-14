import { endSourceProcessingAuthorizationAction } from '../../src/actions/end-source-processing-authorization.action.ts';
import { privacyBackendRegistration } from '../../vertical.runtime-declaration.ts';

/**
 * TEST-ONLY: Privacy's own end operation of a standing source authorization, with the registration its deployment runs
 * it under, for a cross-owner conformance suite that composes a Core runtime over a database it owns.
 */
export const sourceProcessingEndOperationNative = Object.freeze({
  action: endSourceProcessingAuthorizationAction,
  registration: privacyBackendRegistration,
});
