import type { OperationalScope } from '@app/core-runtime';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { ModuleKeySchema, RecordKeySchema } from '@app/core-runtime/access/ids';
import { loadAssignmentPreflightSnapshot } from '@app/core-runtime/auth/assignable-principals';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { sql } from 'drizzle-orm';
import { DateTime, Effect, Layer, Match, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { actAsCustomerAccessTarget, staffSignInIdOf } from '../../../shared/domain/customer-impersonation.ts';
import { startCustomerImpersonationAction } from '../../actions/start-customer-impersonation.action.ts';
import { CommercePortalAuthDatabase } from '../persistence/portal-auth-database-service.ts';
import type { StaffImpersonationBasis } from './staff-impersonation-service.ts';
import { staffImpersonationEnabled } from './staff-impersonation-switch.ts';
import { StaffImpersonationUnavailable } from './staff-impersonation-unavailable.ts';
import { StaffStanding } from './staff-standing-service.ts';

const unavailable = (cause: unknown) =>
  Object.defineProperty(new StaffImpersonationUnavailable({ operation: 'standing' }), 'cause', {
    configurable: true,
    value: cause,
  });

const StandingRowsSchema = Schema.Tuple([
  Schema.Struct({ standing: Schema.Literals(['CREDENTIAL_CHANGED', 'SESSION_ENDED', 'STANDING']) }),
]);

const makeStaffStanding = Effect.gen(function* makeStaffStanding() {
  const gate = yield* AccessDecisionGate;
  const { executor: realm } = yield* CommercePortalAuthDatabase;
  const random = yield* SecureRandom.SecureRandom;
  // Core's membership read takes its database from the context; a composition without one cannot be asked, so refuses.
  const composition = yield* Effect.context();
  const { descriptor } = startCustomerImpersonationAction;

  /** The staff sign-in of the record: gone, or standing with a password unchanged since the start. */
  const staffSignIn = Effect.fnUntraced(function* staffSignIn({ staffSessionRef, startedAt }: StaffImpersonationBasis) {
    const sessionId = staffSignInIdOf(staffSessionRef);
    if (sessionId === undefined) {
      return 'SESSION_ENDED' as const;
    }
    const rows = yield* realm.execute(
      sql`select auth.staff_session_standing(${sessionId}, ${DateTime.formatIso(DateTime.makeUnsafe(startedAt))}::timestamptz) as standing`,
      'objects',
    );
    const [{ standing }] = yield* Schema.decodeUnknownEffect(StandingRowsSchema)(rows);
    return standing;
  });

  const isMember = (scope: OperationalScope & { readonly legalEntityId: string }) =>
    loadAssignmentPreflightSnapshot(scope, () => Effect.void).pipe(
      Effect.map(({ directory }) =>
        directory.members.some(
          ({ membershipStatus, principalRef, principalStatus }) =>
            principalRef.principalId === scope.principalId &&
            membershipStatus === 'active' &&
            principalStatus === 'active',
        ),
      ),
      Effect.provideContext(composition),
    );

  /** The very question the start answers, for the recorded staff member and the recorded shop. */
  const mayAct = Effect.fnUntraced(function* mayAct(scope: OperationalScope, storefrontAppId: string) {
    const target = actAsCustomerAccessTarget(storefrontAppId);
    const { outcome } = yield* gate.decide({
      carrier: descriptor,
      legalEntityScope: descriptor.legalEntityScope,
      now: yield* DateTime.nowAsDate,
      scope,
      target: { moduleKey: ModuleKeySchema.make(target.moduleKey), recordKey: RecordKeySchema.make(target.recordKey) },
    });
    return yield* Match.value(outcome).pipe(
      Match.when('ALLOWED', () => Effect.succeed(true)),
      Match.when('DENIED', () => Effect.succeed(false)),
      Match.orElse((other) => Effect.fail(unavailable(other))),
    );
  });

  return StaffStanding.of({
    of: Effect.fn('StaffStanding.of')(
      function* of(basis) {
        if (!(yield* staffImpersonationEnabled)) {
          return 'SWITCHED_OFF' as const;
        }
        const signIn = yield* staffSignIn(basis);
        if (signIn !== 'STANDING') {
          return signIn === 'CREDENTIAL_CHANGED' ? 'STAFF_CREDENTIAL_CHANGED' : 'STAFF_SESSION_ENDED';
        }
        const scope = {
          authContextRef: basis.staffSessionRef,
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          correlationId: `staff-standing:${yield* random.uuidV4()}`,
          legalEntityId: basis.legalEntityId,
          principalId: basis.staffPrincipalId,
          tenantId: basis.tenantId,
        } as const;
        if (!(yield* isMember(scope))) {
          return 'STAFF_DISABLED' as const;
        }
        return (yield* mayAct(scope, basis.storefrontAppId)) ? ('STANDING' as const) : ('REVOKED' as const);
      },
      Effect.timeout('5 seconds'),
      Effect.mapError(unavailable),
    ),
  });
});

export const StaffStandingLive = Layer.effect(StaffStanding, makeStaffStanding);
