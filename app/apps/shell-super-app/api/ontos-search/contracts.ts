import type { ReadHandlerResult } from '@app/core-runtime';
import { Schema } from 'effect';

import type {
  OntosSearchResponse,
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponse,
  OntosSearchUnitReportSchema,
} from '../../shared/browser-api.ts';

/*
 * The module-side contracts of OntOS Search: the refusals it gives and the evidence fieldset its
 * governed read records. Its request, read input and answer are the one browser-safe wire contract
 * of `shared/browser-api.ts` (`OntosSearchReadInputSchema`, `OntosSearchResponseSchema`), carried
 * unchanged by POST `/shell/search` (and its typeahead form by POST `/shell/search-suggestions`). A discovery answer never carries an owner document: a hit is a
 * typed reference and, when the caller's field grants show it, its owner-authorized title. Opening
 * a hit, a complete owner read and a relationship traversal are separate governed owner operations.
 */

/** One report as the module builds it, before the answer is decoded. */
export type OntosSearchUnitReportInput = typeof OntosSearchUnitReportSchema.Encoded;
/** The answer as the module builds it, before it is decoded. */
export type OntosSearchResponseInput = typeof OntosSearchResponseSchema.Encoded;

/**
 * The request cannot be answered as asked: a filter or mandatory predicate the unified corpus does
 * not evaluate (`filter`), mandatory predicates that contradict each other (`conflict`), text
 * PostgreSQL cannot store (`text`), more terms than one lexical request holds (`terms`), or a
 * continuation that is not this caller's continuation of this request under its current access
 * (`cursor`: restart from the first page). Never retried as is.
 */
export class OntosSearchRequestRejected extends Schema.TaggedError<OntosSearchRequestRejected>()(
  'OntosSearchRequestRejected',
  { code: Schema.Literals(['conflict', 'cursor', 'filter', 'terms', 'text']) },
) {}

/** The evidence policy of the discovery read: metadata only, never the query, its hash or a hit. */
export const ONTOS_SEARCH_EVIDENCE_POLICY = Object.freeze({
  captureMode: 'metadata_only',
  policyKey: 'core.shell.search.evidence.v1',
} as const);

/** The evidence fieldset of one discovery: the number of released hits, settled in the read's one evidence write. */
export const ontosSearchReadResult = (response: OntosSearchResponse): ReadHandlerResult<OntosSearchResponse> => ({
  evidence: { resultCount: response.results.length },
  result: response,
});

/** The evidence fieldset of one typeahead answer: the number of released suggestions. */
export const ontosSearchSuggestionsReadResult = (
  response: OntosSearchSuggestionsResponse,
): ReadHandlerResult<OntosSearchSuggestionsResponse> => ({
  evidence: { resultCount: response.suggestions.length },
  result: response,
});
