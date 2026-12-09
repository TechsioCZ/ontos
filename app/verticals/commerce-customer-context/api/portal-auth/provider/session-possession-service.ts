import { Context } from 'effect';
import type { Effect, Option, Redacted } from 'effect';

import type { CommercePortalAuthSessionPossessionUnavailable } from './session-possession-unavailable.ts';

/** The session a credential proves possession of. Neither member is a secret. */
export interface CommercePortalAuthProvenSession {
  readonly providerSubjectId: string;
  readonly sessionId: string;
}

export interface CommercePortalAuthSessionPossession {
  /** `none` means the provider refused the credential; it proves no session. */
  readonly proveSession: (
    credential: Redacted.Redacted,
  ) => Effect.Effect<Option.Option<CommercePortalAuthProvenSession>, CommercePortalAuthSessionPossessionUnavailable>;
}

export class CommercePortalAuthSessionPossessionService extends Context.Service<
  CommercePortalAuthSessionPossessionService,
  CommercePortalAuthSessionPossession
>()(
  '@app/commerce-customer-context/api/portal-auth/provider/session-possession-service/CommercePortalAuthSessionPossessionService',
) {}
