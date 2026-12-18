import '../d24/server-only.ts';
import { Schema } from 'effect';

/**
 * A request could not be given a context of this application. The reason is for the server; a visitor is told nothing
 * of which part was wrong, so the answer cannot be used to probe which hosts, applications or languages exist.
 */
export class RequestContextRefusedError extends Schema.TaggedError<RequestContextRefusedError>()(
  'RequestContextRefusedError',
  {
    reason: Schema.Literals(['HOST_NOT_APPROVED', 'APPLICATION_MISMATCH', 'LANGUAGE_NOT_CONFIGURED']),
  },
) {}
