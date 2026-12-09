import { Schema } from 'effect';

/**
 * Why a use, link or placement yields no published text. A refused caller gets no such reason: authorization is
 * decided before anything is looked up.
 */
export const UnresolvedReasonSchema = Schema.Literals([
  'NOT_FOUND',
  'LANGUAGE_MISSING',
  'NO_SELECTION',
  'CONFIGURATION_CONFLICT',
  'SELECTED_NOT_PUBLISHED',
  'SELECTED_WITHDRAWN',
  'OWNER_UNAVAILABLE',
]);
export type UnresolvedReason = typeof UnresolvedReasonSchema.Type;
