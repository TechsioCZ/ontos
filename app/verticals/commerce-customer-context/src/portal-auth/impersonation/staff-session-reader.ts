import { Effect, Layer, Option } from 'effect';

import { CommercePortalAuthSessionReadUnavailable } from '../../../api/portal-auth/provider/session-read-unavailable.ts';
import { StaffSessionReader } from '../../../api/portal-auth/provider/staff-session-reader-service.ts';
import { CommercePortalAuthDatabase } from '../persistence/portal-auth-database-service.ts';
import { readPortalSessionRow } from '../persistence/portal-auth-session-reader.ts';
import { StaffImpersonations } from './staff-impersonation-service.ts';
import { StaffStanding } from './staff-standing-service.ts';

const unproven = (cause: unknown) =>
  Object.defineProperty(
    new CommercePortalAuthSessionReadUnavailable({ reason: 'The staff session could not be proven' }),
    'cause',
    { configurable: true, value: cause },
  );

/**
 * A staff session as Core's verifier may see it. It is told only the Tenant, so the company and the shop are the
 * transport's to compare (`staff-impersonation.ts`); a session of another Tenant, or without its record, is none here.
 */
export const StaffSessionReaderLive = Layer.effect(
  StaffSessionReader,
  Effect.gen(function* makeStaffSessionReader() {
    const { executor } = yield* CommercePortalAuthDatabase;
    const impersonations = yield* StaffImpersonations;
    const standing = yield* StaffStanding;
    return StaffSessionReader.of({
      readStanding: Effect.fn('StaffSessionReader.readStanding')(function* readStanding(sessionId, tenantId) {
        const held = yield* impersonations.heldInTenant(sessionId, tenantId).pipe(Effect.mapError(unproven));
        if (Option.isNone(held)) {
          return Option.none();
        }
        const answer = yield* standing.of(held.value.basis).pipe(Effect.mapError(unproven));
        if (answer !== 'STANDING') {
          yield* impersonations.end(sessionId, answer).pipe(Effect.mapError(unproven));
          return Option.none();
        }
        return yield* readPortalSessionRow(executor, sessionId);
      }),
    });
  }),
);
