/**
 * Pure mappings from Commerce Search's answers to public codes. A refused read states its status and problem type only,
 * never a reason, so the edge decides by status. A result Search did not answer or could not verify is discarded whole
 * by Search, so nothing it did not answer is ever an empty result.
 */
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontFullSearchResponse } from '@app/commerce-search-contracts/domain/storefront-search';
import { Schema } from 'effect';

import { retryAfterSecondsOf } from './owner-outcome-mapping.ts';
import type { OwnerCause } from './owner-outcome-mapping.ts';

const isStatusProblem = Schema.is(Schema.Struct({ status: Schema.Number }));

const unavailable: StorefrontProblemCause = { code: 'SEARCH_UNAVAILABLE' };

/**
 * 400 refuses the question itself, 403 means the storefront may not search, 429 is Search's own limit. Anything else,
 * a transport failure and an answer this build cannot decode included, is the retryable unavailability of Search.
 */
const statusCauses = new Map<number, StorefrontProblemCause>([
  [400, { code: 'REQUEST_INVALID' }],
  [403, { code: 'STOREFRONT_NOT_PERMITTED' }],
  [429, { code: 'REQUEST_LIMIT_EXCEEDED' }],
]);

/** A Search read that did not answer; an outage keeps the delay Search stated for it. */
export const mapSearchReadFailure = <Failure>(failure: Failure): OwnerCause => {
  const definite = isStatusProblem(failure) ? statusCauses.get(failure.status) : undefined;
  if (definite !== undefined) {
    return definite;
  }
  const delay = retryAfterSecondsOf(failure);
  return delay === undefined ? unavailable : { ...unavailable, retryAfterSeconds: delay };
};

/** A Product search and a Full Search answer the same states. */
type RefusedSearchState = Exclude<StorefrontFullSearchResponse['state'], 'empty_query' | 'results'>;

/**
 * The answer states of Search that answer no result and are not a 200 of this edge: a continuation that no longer
 * belongs to the serving result is the declared refusal, and the storefront starts again from the first page.
 */
export const searchStateRefusals = {
  restart_required: { code: 'SEARCH_RESTART_REQUIRED' },
} as const satisfies Record<RefusedSearchState, StorefrontProblemCause>;
