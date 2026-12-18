/**
 * Pure mappings from Content's answers to public codes. A refused read states its status and problem type only, never
 * a reason, so the edge decides by status. Nothing Content did not answer is ever an empty selection.
 */
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontContentScope } from '@app/commerce-storefront-api-contracts/contents';
import type { PublishedContentResponse } from '@app/content-contracts/published-content';
import { Schema } from 'effect';

import { retryAfterSecondsOf } from './owner-outcome-mapping.ts';
import type { OwnerCause } from './owner-outcome-mapping.ts';

const isStatusProblem = Schema.is(Schema.Struct({ status: Schema.Number }));

const unavailable: StorefrontProblemCause = { code: 'CONTENT_UNAVAILABLE' };
const notFound: StorefrontProblemCause = { code: 'CONTENT_NOT_FOUND' };

const causes = (
  entries: readonly (readonly [number, StorefrontProblemCause])[],
): ReadonlyMap<number, StorefrontProblemCause> => new Map(entries);

/**
 * 403 means the storefront may not read the context: stop serving it. A published read's 422 can mean the text stands
 * and is too large to answer, so nothing is served for the use; a discovery page's 422 refuses its cursor, so a new
 * traversal starts. The feed's 409 states a position ahead of every change. Anything else is an outage. The key is the read that failed:
 * a published read, a discovery page (`set`) or the change feed.
 */
const statusCauses = {
  changes: causes([
    [400, { code: 'REQUEST_INVALID' }],
    [403, { code: 'STOREFRONT_NOT_PERMITTED' }],
    [409, { code: 'CONTENT_CHANGES_RESTART_REQUIRED' }],
    [429, { code: 'REQUEST_LIMIT_EXCEEDED' }],
  ]),
  published: causes([
    [400, { code: 'REQUEST_INVALID' }],
    [403, { code: 'STOREFRONT_NOT_PERMITTED' }],
    [404, notFound],
    [422, notFound],
    [429, { code: 'REQUEST_LIMIT_EXCEEDED' }],
  ]),
  set: causes([
    [400, { code: 'REQUEST_INVALID' }],
    [403, { code: 'STOREFRONT_NOT_PERMITTED' }],
    [422, { code: 'REQUEST_INVALID' }],
    [429, { code: 'REQUEST_LIMIT_EXCEEDED' }],
  ]),
};

/**
 * A Channel or Storefront context is answered only while Storefront Registry's owner confirms the application for the
 * Channel, which Content asks on every page. On a discovery page and on the change feed its 404 says it no longer does,
 * and nothing else tells the storefront to stop serving the scope, so it is the public `STOREFRONT_NOT_CURRENT`. The
 * Tenant context has no such answer, and a published read's 404 stays `CONTENT_NOT_FOUND`.
 */
const scopedNotCurrent = { code: 'STOREFRONT_NOT_CURRENT' } as const satisfies StorefrontProblemCause;
const scopedStatusCauses = {
  ...statusCauses,
  changes: causes([...statusCauses.changes, [404, scopedNotCurrent]]),
  set: causes([...statusCauses.set, [404, scopedNotCurrent]]),
};

export const mapContentReadFailure =
  (read: keyof typeof statusCauses, scope: StorefrontContentScope = 'TENANT') =>
  <Failure>(failure: Failure): OwnerCause => {
    const byStatus = scope === 'TENANT' ? statusCauses : scopedStatusCauses;
    const definite = isStatusProblem(failure) ? byStatus[read].get(failure.status) : undefined;
    if (definite !== undefined) {
      return definite;
    }
    const delay = retryAfterSecondsOf(failure);
    return delay === undefined ? unavailable : { ...unavailable, retryAfterSeconds: delay };
  };

type RefusedOutcome = Exclude<PublishedContentResponse['outcome'], 'PUBLISHED'>;

/**
 * Every published read that has no text is one public answer, except a language that is missing although the
 * expected Content is determined: no fallback answers instead of either.
 */
export const contentOutcomeRefusals = {
  CONFIGURATION_CONFLICT: notFound,
  LANGUAGE_MISSING: { code: 'CONTENT_LANGUAGE_MISSING' },
  NO_SELECTION: notFound,
  NOT_FOUND: notFound,
  SELECTED_NOT_PUBLISHED: notFound,
  SELECTED_WITHDRAWN: notFound,
} as const satisfies Record<RefusedOutcome, StorefrontProblemCause>;
