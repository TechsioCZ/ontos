import { Context } from 'effect';
import type { Effect } from 'effect';

import type { StaffImpersonationBasis } from './staff-impersonation-service.ts';
import type { StaffImpersonationEndReason } from './staff-impersonation-tables.ts';
import type { StaffImpersonationUnavailable } from './staff-impersonation-unavailable.ts';

/** `STANDING`, or why the right a session rests on is gone; each of the others ends the session for good. */
export type StaffStandingAnswer = 'STANDING' | Exclude<StaffImpersonationEndReason, 'ENDED' | 'EXPIRED'>;

/**
 * Whether the staff member behind a code or a session may act as the customer now: the switch, the staff sign-in, the
 * membership in the company and the right for this shop, each asked anew and never remembered. What cannot be asked is a
 * failure, never an answer: the request is refused, and the session stays for when it can be.
 */
export interface StaffStandingCheck {
  readonly of: (basis: StaffImpersonationBasis) => Effect.Effect<StaffStandingAnswer, StaffImpersonationUnavailable>;
}

export class StaffStanding extends Context.Service<StaffStanding, StaffStandingCheck>()(
  '@app/commerce-customer-context/portal-auth/impersonation/staff-standing-service/StaffStanding',
) {}
