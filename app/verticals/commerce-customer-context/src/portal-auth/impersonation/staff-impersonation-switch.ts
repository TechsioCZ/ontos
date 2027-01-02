import { Config, Effect } from 'effect';

import { staffImpersonationSessionIdOf } from '../../../shared/domain/customer-impersonation.ts';

/**
 * The operator's switch for staff acting as customers, off unless set. With it off nobody starts such a session, the
 * tenant owner included, no one-time code is redeemed and no staff session that already exists is honoured. It stays off
 * until a code and a session are bound to their tenant, company and shop. An unusable value means off as well.
 */
export const staffImpersonationEnabled = Config.Boolean('ONTOS_STAFF_IMPERSONATION_ENABLED').pipe(
  Config.withDefault(false),
  Effect.orElseSucceed(() => false),
);

/** Whether the session is a staff member's while the switch is off; a customer's own session never is. */
export const isSwitchedOffStaffSession = (sessionId: string) =>
  staffImpersonationSessionIdOf(sessionId) === undefined
    ? Effect.succeed(false)
    : staffImpersonationEnabled.pipe(Effect.map((enabled) => !enabled));
