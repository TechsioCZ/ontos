import { Match, Schema } from 'effect';

/*
 * What a reader may learn when a document is not served (#1725 rule 7). The internal reason stays with the authorized
 * operator; the public gets one of two answers. A count is never published beside a document, and a disclosure is never
 * reused: every build asks its owner again for the exact Publication Context.
 */

/** Every cause the engine can have for not serving a document. The public sees at most two answers. */
export const InternalProblemCauseSchema = Schema.Literals([
  'UNKNOWN_KEY',
  'MALFORMED_KEY',
  'WITHDRAWN',
  'OTHER_TENANT',
  'OTHER_APPLICATION',
  'NOT_PERMITTED',
  'PRODUCT_NOT_DISCLOSED',
  'ITEM_EXCLUDED',
  'OWNER_UNAVAILABLE',
  'OWNER_REFUSED_CONTEXT',
  'COVERAGE_GAP',
  'MANDATORY_FACT_UNVERIFIABLE',
  'HELD_COPY_NOT_CONFIRMED',
  'VALIDITY_BOUND_PASSED',
  'DATABASE_UNAVAILABLE',
  // The reasons the serving decision of the database gives for a published revision it does not serve.
  'EVIDENCE_EXPIRED',
  'INVALIDATED',
  'NOT_ACTIVE',
  'NOT_ISSUED',
]);
export type InternalProblemCause = typeof InternalProblemCauseSchema.Type;
export const isInternalProblemCause = Schema.is(InternalProblemCauseSchema);

const PublicProblemSchema = Schema.Literals(['NotFound', 'TemporarilyNotIssued']);
export type PublicProblem = typeof PublicProblemSchema.Type;

/**
 * What a reader is told. Whatever is not there for this reader is `NotFound`, whether it is unknown, withdrawn or
 * another tenant's; whatever may be there again is `TemporarilyNotIssued`. A reason that tells the two apart for a
 * protected cause is never given, and neither answer carries a text that names a cause, a count or an identity. The
 * public path (`src/serving/answer.ts`) reads this one mapping for the reason its database decision gives.
 */
export const publicProblemOf = (cause: InternalProblemCause): PublicProblem =>
  Match.value(cause).pipe(
    Match.withReturnType<PublicProblem>(),
    Match.whenOr(
      'UNKNOWN_KEY',
      'MALFORMED_KEY',
      'WITHDRAWN',
      'OTHER_TENANT',
      'OTHER_APPLICATION',
      'NOT_PERMITTED',
      'PRODUCT_NOT_DISCLOSED',
      'ITEM_EXCLUDED',
      () => 'NotFound',
    ),
    Match.orElse(() => 'TemporarilyNotIssued'),
  );
