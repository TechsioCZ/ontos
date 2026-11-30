import { Schema } from 'effect';

/**
 * Communications already holds a request under this idempotency key, whatever this delivery's body says (#1752): a
 * redelivery adds Privacy's references anew, so its body can differ from the committed one. It is NOT a refusal of the
 * message: the first committed request and its decision stand, so nothing is reported to Auth and the protected value of
 * the issuance is left to its own expiry.
 */
export class PortalAuthCommunicationRequestAlreadySubmitted extends Schema.TaggedError<PortalAuthCommunicationRequestAlreadySubmitted>()(
  'PortalAuthCommunicationRequestAlreadySubmitted',
  {},
) {}
