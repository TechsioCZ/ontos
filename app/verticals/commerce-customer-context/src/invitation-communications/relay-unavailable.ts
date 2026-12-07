import { Schema } from 'effect';

/** Expected failure: the reference could not be relayed now. It names a variable at most, never a value or a key. */
export class InvitationCommunicationRelayUnavailable extends Schema.TaggedError<InvitationCommunicationRelayUnavailable>()(
  'InvitationCommunicationRelayUnavailable',
  {
    code: Schema.Literals([
      'INVITATION_RELAY_NOT_CONFIGURED',
      'INVITATION_RELAY_UNAVAILABLE',
      'WORKER_CONTEXT_INVALID',
    ]),
    reason: Schema.String,
  },
) {}
