import { Schema } from 'effect';

import type { OwnerUnavailableRetryError } from '../d24/owner-unavailable-retry-error.ts';
import type { OwnerCapabilityMissingError } from './owner-capability-missing-error.ts';
import type { OwnerConfigurationError } from './owner-configuration-error.ts';
import { ownerEvidenceFields } from './owner-evidence.ts';
import type { OwnerIndeterminateError } from './owner-indeterminate-error.ts';
import type { OwnerRateLimitedError } from './owner-rate-limited-error.ts';
import type { OwnerResponseMismatchError } from './owner-response-mismatch-error.ts';
import type { OwnerUnavailableError } from './owner-unavailable-error.ts';

/**
 * Every way an owner says no. `NOT_DISCLOSED` covers absent and hidden alike, because a public reader is not told
 * which; the others are answered only where the owner itself discloses them. `NO_SELECTION`, `SELECTED_NOT_PUBLISHED`
 * and `SELECTED_WITHDRAWN` are Content's own selection states, and `CONTENT_NOT_PUBLISHED` is for a contract that does
 * not say which of them holds. `CONFIGURATION_CONFLICT` is an owner's own configuration that admits no single answer.
 */
export const OwnerRefusalOutcomeSchema = Schema.Literals([
  'CONFIGURATION_CONFLICT',
  'CONTENT_NOT_PUBLISHED',
  'FORBIDDEN',
  'INVALID_SELECTION',
  'LANGUAGE_MISSING',
  'NOT_DISCLOSED',
  'NO_SELECTION',
  'SELECTED_NOT_PUBLISHED',
  'SELECTED_WITHDRAWN',
  'SELECTION_REQUIRED',
]);

export const OwnerRefusalSchema = Schema.Struct({ ...ownerEvidenceFields, outcome: OwnerRefusalOutcomeSchema });
export type OwnerRefusal = typeof OwnerRefusalSchema.Type;

export type OwnerVerdict = OwnerRefusal | { readonly outcome: 'DISCLOSED' };

export type OwnerAnswer<Facts> = OwnerRefusal | { readonly facts: Facts; readonly outcome: 'DISCLOSED' };

/** The owner did not answer. None of these says anything about whether the thing asked about exists. */
export type OwnerFactsError =
  | OwnerCapabilityMissingError
  | OwnerConfigurationError
  | OwnerIndeterminateError
  | OwnerRateLimitedError
  | OwnerResponseMismatchError
  | OwnerUnavailableError
  | OwnerUnavailableRetryError;
