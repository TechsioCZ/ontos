import { Config, Effect } from 'effect';

/**
 * The operator's switch for staff acting as customers, off unless set. With it off nobody starts such a session, whatever
 * right they hold, no one-time code is redeemed and a staff session that already exists ends. An unusable value means
 * off as well. The value is the process's own, so each off period is one the realm booted into: it ends every open
 * session then (`staff-impersonation-off.ts`), and switching on again revives none.
 */
export const staffImpersonationEnabled = Config.Boolean('ONTOS_STAFF_IMPERSONATION_ENABLED').pipe(
  Config.withDefault(false),
  Effect.orElseSucceed(() => false),
);
