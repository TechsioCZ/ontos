import { Context, Effect, Schema } from 'effect';

import type { GatewayDelegationError } from './gateway-delegation-errors.ts';

/** A closed step only. Never report a credential, customer, message or user-controlled tag. */
export const SessionDiagnosticSchema = Schema.Literals([
  'storefront',
  'customer_binding',
  'verifier',
  'provider',
  'provider_resolution',
  'verification_request',
  'verification_assertion',
  'verification_result',
  'verification_registration',
  'verification_grant',
  'verification_issuer',
  'verification_transport',
]);
type SessionDiagnostic = typeof SessionDiagnosticSchema.Type;

export const SessionRefusalObserver = Context.Reference<(step: SessionDiagnostic) => Effect.Effect<void>>(
  '@app/shell-super-app/api/auth/gateway-session-diagnostic/SessionRefusalObserver',
  { defaultValue: () => () => Effect.void },
);

export const reportSessionFailure = (step: SessionDiagnostic) =>
  SessionRefusalObserver.pipe(
    Effect.flatMap((observe) => observe(step)),
    Effect.exit,
    Effect.asVoid,
  );

export const observeSessionFailure =
  (step: SessionDiagnostic) =>
  <A, R>(operation: Effect.Effect<A, GatewayDelegationError, R>) =>
    Effect.tapError(operation, (failure) =>
      failure.code === 'unavailable' ? reportSessionFailure(step) : Effect.void,
    );
