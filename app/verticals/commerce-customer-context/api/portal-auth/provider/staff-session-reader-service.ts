import { Context } from 'effect';
import type { Effect, Option } from 'effect';

import type { CommercePortalAuthSessionReadUnavailable } from './session-read-unavailable.ts';
import type { CommercePortalAuthAuthoritativeSession } from './verification.ts';

/** The one reader of a staff member's session for the Core verifier: it answers only a session proven anew. */
export class StaffSessionReader extends Context.Service<
  StaffSessionReader,
  {
    /** The session while its staff member may still act, in exactly this Tenant; none otherwise. */
    readonly readStanding: (
      sessionId: string,
      tenantId: string,
    ) => Effect.Effect<Option.Option<CommercePortalAuthAuthoritativeSession>, CommercePortalAuthSessionReadUnavailable>;
  }
>()('@app/commerce-customer-context/api/portal-auth/provider/staff-session-reader-service/StaffSessionReader') {}
