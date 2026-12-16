import './server-only.ts';
import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';

/**
 * The token issuer refused this application's client. It is a fault of the deployment, never of the visitor: it is not a
 * reason to ask anyone to sign in, and nothing of the issuer's challenge is passed on.
 */
export class StorefrontCredentialRejectedError extends Schema.TaggedError<StorefrontCredentialRejectedError>()(
  'StorefrontCredentialRejectedError',
  {
    cause: Schema.optionalKey(RedactedCauseSchema),
    /** The RFC 6749 `error` the issuer stated, for the server's diagnostics only. */
    issuerError: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    reason: Schema.String,
  },
) {}
