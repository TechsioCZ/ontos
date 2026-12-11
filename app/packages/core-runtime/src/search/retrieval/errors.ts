import { Schema } from 'effect';

/** Internal cause stays intact for diagnostics; consumers map it to their safe public outcome. */
export class RetrievalBoundaryError extends Schema.TaggedError<RetrievalBoundaryError>()('RetrievalBoundaryError', {
  cause: Schema.Unknown,
  stage: Schema.Literals(['input', 'current-authority', 'scope', 'binding']),
}) {}
