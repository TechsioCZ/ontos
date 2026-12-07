import { Schema } from 'effect';

/**
 * The first evaluation of an intent could not be asked for. The delivery is redelivered under Core's budget and then
 * stays `dead`, redrivable; nothing was evaluated and nothing was sent. `HANDOFF_RELAY_NOT_CONFIGURED` names a missing
 * or unreadable variable, or a Tenant without exactly one credential; it never carries a value.
 */
export class MessageHandoffRelayUnavailable extends Schema.TaggedError<MessageHandoffRelayUnavailable>()(
  'MessageHandoffRelayUnavailable',
  {
    code: Schema.Literals(['HANDOFF_RELAY_NOT_CONFIGURED', 'HANDOFF_RELAY_UNAVAILABLE']),
    reason: Schema.String,
  },
) {}
