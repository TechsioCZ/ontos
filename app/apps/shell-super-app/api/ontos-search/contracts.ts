import type { ReadHandlerResult } from '@app/core-runtime';
import { Schema } from 'effect';

import { ModuleIdSchema, ResourceRefSchema } from '../../shared/browser-api.ts';

/*
 * The contracts of the OntOS Search module: what one discovery request asks, what it answers, the
 * refusals it gives and the evidence fieldset its governed read records. A discovery answer never
 * carries an owner document: a hit is a typed reference and, when the caller's field grants show
 * it, its owner-authorized title. Opening a hit, a complete owner read and a relationship traversal
 * are separate governed owner operations.
 */

/** The longest client-held continuation the module opens; anything longer is refused unread. */
export const ONTOS_SEARCH_MAX_CURSOR_LENGTH = 8192;
const MAX_QUERY_LENGTH = 200;
/** Titles and reasons: at most the 300 characters a Core resource id holds. */
const MAX_TEXT_LENGTH = 300;

const boundedText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TEXT_LENGTH));
const continuation = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(ONTOS_SEARCH_MAX_CURSOR_LENGTH),
  Schema.isPattern(/^[\w-]+$/u),
);

/**
 * One discovery request: the staff query text, the Party filters the Shell request may carry
 * (refused: the unified corpus evaluates no such predicate) and the opaque continuation of a
 * previous page of the same request.
 */
export const OntosSearchRequestSchema = Schema.Struct({
  cursor: Schema.optionalKey(continuation),
  includeArchived: Schema.optionalKey(Schema.Boolean),
  query: Schema.String.check(Schema.isMaxLength(MAX_QUERY_LENGTH)),
  role: Schema.optionalKey(Schema.Literals(['CUSTOMER', 'SUPPLIER'])),
});
export type OntosSearchRequest = typeof OntosSearchRequestSchema.Type;

/** The input of the governed discovery read: the request and the composition revision the Shell checks. */
export const OntosSearchReadInputSchema = Schema.Struct({
  ...OntosSearchRequestSchema.fields,
  compositionRevision: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
});

export type OntosSearchHitRef = typeof ResourceRefSchema.Type;

/**
 * Why a unit is not searched for this caller:
 * - the module's adoption: `blocked` (with the reason), `exact-lookup-only`, `nothing-to-search`;
 * - this caller's answer: `caller-unsupported` (the caller's list access or company coverage
 *   cannot be evaluated over the unit's entries), `selection-required` (the unit lists its records
 *   per company and no company is selected), `not-ready` (the authorized unit has no serving
 *   corpus generation yet).
 */
export const ONTOS_SEARCH_REPORT_STATES = [
  'blocked',
  'caller-unsupported',
  'exact-lookup-only',
  'not-ready',
  'nothing-to-search',
  'selection-required',
] as const;
export const OntosSearchReportStateSchema = Schema.Literals(ONTOS_SEARCH_REPORT_STATES);
export type OntosSearchReportState = typeof OntosSearchReportStateSchema.Type;

/** One unit (or whole module) the answer does not cover, with the reason; part of every response. */
export const OntosSearchUnitReportSchema = Schema.Struct({
  moduleId: ModuleIdSchema,
  reason: Schema.optionalKey(boundedText),
  /** Absent when the whole module is reported. */
  resourceType: Schema.optionalKey(boundedText),
  state: OntosSearchReportStateSchema,
});
export type OntosSearchUnitReport = typeof OntosSearchUnitReportSchema.Type;
export type OntosSearchUnitReportInput = typeof OntosSearchUnitReportSchema.Encoded;

/** One result row: a resource reference, with its title only when the caller's field grants show it. */
const OntosSearchResultSchema = Schema.Struct({
  kind: Schema.Literal('resource'),
  ref: ResourceRefSchema,
  title: Schema.optionalKey(boundedText),
});

/**
 * The answer of the governed discovery read. `total` is the exact number of hits over the whole
 * caller-visible population, equal on every page; `next` is the sealed continuation after the last
 * hit (absent on the last page); `partial` is true exactly when a report names something the caller
 * could have searched (`nothing-to-search` alone never makes it partial).
 */
export const OntosSearchResponseSchema = Schema.Struct({
  next: Schema.optionalKey(continuation),
  partial: Schema.Boolean,
  reports: Schema.Array(OntosSearchUnitReportSchema),
  results: Schema.Array(OntosSearchResultSchema),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type OntosSearchResponse = typeof OntosSearchResponseSchema.Type;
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
