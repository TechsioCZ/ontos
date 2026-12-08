import { Schema } from 'effect';

/** Expected failure: Auth's own account row could not be read for a verification send. */
export class VerificationSendStoreUnavailable extends Schema.TaggedError<VerificationSendStoreUnavailable>()(
  'VerificationSendStoreUnavailable',
  { operation: Schema.Literals(['read-account']) },
) {}
