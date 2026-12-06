import { Schema } from 'effect';

/** The provider could not be asked. This is never the answer for a credential it refused. */
export class CommercePortalAuthSessionPossessionUnavailable extends Schema.TaggedError<CommercePortalAuthSessionPossessionUnavailable>()(
  'CommercePortalAuthSessionPossessionUnavailable',
  {
    reason: Schema.String,
  },
) {}
