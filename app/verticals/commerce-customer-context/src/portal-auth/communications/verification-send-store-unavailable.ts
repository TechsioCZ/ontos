import { Schema } from 'effect';

/** Expected failure: Auth's own account rows could not be read or written for a verification send. */
export class VerificationSendStoreUnavailable extends Schema.TaggedError<VerificationSendStoreUnavailable>()(
  'VerificationSendStoreUnavailable',
  { operation: Schema.Literals(['claim', 'read-account', 'release-claim']) },
) {}
