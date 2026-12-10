import { Schema } from 'effect';

/** Immutable for a Content: it fixes which blocks its revisions may hold. */
export const ContentKindSchema = Schema.Literals([
  'PAGE',
  'ARTICLE',
  'SERVICE_PAGE',
  'LEGAL_PAGE',
  'NAMED_BLOCK',
  'BANNER',
  'MARKETING_COPY',
  'COLLECTION',
]);

/** A Tenant's position in the change feed; 0 is before the first change. */
export const ChangePositionSchema = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
