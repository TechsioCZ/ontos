import { Schema } from 'effect';

export class ConsentPortalRoleBackfillRejected extends Schema.TaggedError<ConsentPortalRoleBackfillRejected>()(
  'ConsentPortalRoleBackfillRejected',
  {
    /**
     * `CONSENT_ROLE_UNRELEASED`: no published release carries Privacy's capabilities. `PORTAL_ACCESS_REFUSED`: Core
     * refused an assignment. `PERSISTENCE_UNAVAILABLE`: nothing was written; the same page may be retried.
     */
    code: Schema.Literals(['CONSENT_ROLE_UNRELEASED', 'PORTAL_ACCESS_REFUSED', 'PERSISTENCE_UNAVAILABLE']),
    reason: Schema.String,
    retryable: Schema.Boolean,
  },
) {}
