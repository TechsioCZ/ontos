import { Schema } from 'effect';

/** Communications could not be asked or did not answer: it says nothing about the request, so nothing is recorded. */
export class InvitationCommunicationOutcomeUnavailable extends Schema.TaggedError<InvitationCommunicationOutcomeUnavailable>()(
  'InvitationCommunicationOutcomeUnavailable',
  { reason: Schema.Literals(['NOT_CONFIGURED', 'OUTCOME_UNAVAILABLE']) },
) {}
