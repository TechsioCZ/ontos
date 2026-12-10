import { Schema } from 'effect';

/**
 * Expected failure of the relay: the reference could not be relayed now (`INVITATION_RELAY_NOT_CONFIGURED`,
 * `INVITATION_RELAY_UNAVAILABLE`), or never under this delivery: the relay Action or the Shell refused it
 * (`INVITATION_RELAY_REFUSED`) or Core's delivery evidence does not match (`WORKER_CONTEXT_INVALID`). It names a variable
 * at most, never a value or a key.
 */
export class InvitationCommunicationRelayUnavailable extends Schema.TaggedError<InvitationCommunicationRelayUnavailable>()(
  'InvitationCommunicationRelayUnavailable',
  {
    code: Schema.Literals([
      'INVITATION_RELAY_NOT_CONFIGURED',
      'INVITATION_RELAY_REFUSED',
      'INVITATION_RELAY_UNAVAILABLE',
      'WORKER_CONTEXT_INVALID',
    ]),
    reason: Schema.String,
  },
) {}
