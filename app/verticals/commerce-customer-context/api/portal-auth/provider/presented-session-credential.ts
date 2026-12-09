import { Context, Effect, Option } from 'effect';
import type { Redacted } from 'effect';

/**
 * The session credential of the one verification request being served. It travels beside the
 * verification request, never inside it, so it cannot reach the result, a comparison or a record.
 * The default presents nothing, and an unpresented credential attests no possession.
 */
export const CommercePortalAuthPresentedSessionCredential = Context.Reference<Option.Option<Redacted.Redacted>>(
  '@app/commerce-customer-context/api/portal-auth/provider/presented-session-credential/CommercePortalAuthPresentedSessionCredential',
  { defaultValue: () => Option.none() },
);

export const providePresentedSessionCredential =
  (credential: Redacted.Redacted | undefined) =>
  <Value, Failure, Requirements>(
    effect: Effect.Effect<Value, Failure, Requirements>,
  ): Effect.Effect<Value, Failure, Requirements> =>
    effect.pipe(
      Effect.provideContext(
        Context.make(CommercePortalAuthPresentedSessionCredential, Option.fromUndefinedOr(credential)),
      ),
    );
