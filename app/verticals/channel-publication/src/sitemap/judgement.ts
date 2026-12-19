import { Schema } from 'effect';

import { LanguageTagSchema, PublicHttpsUrlSchema } from '../domain/identifiers.ts';
import { RouteTargetSchema } from '../domain/items.ts';
import { OwnerEvidenceSchema } from '../ports/outcomes.ts';

/*
 * What can be said about one sitemap candidate (#1726). The three outcomes are kept apart and never turned into one
 * another: resolved (the owner's current, safe address), confirmed ineligible (a fact: there is nothing to list) and
 * missing evidence (nobody could say, which is neither a removal nor an empty set). They are schemas because a stop of
 * the build carries them as diagnostics.
 */

const IneligibleReasonSchema = Schema.Literals([
  'ADDRESS_NOT_ELIGIBLE',
  'ADDRESS_NOT_FOUND',
  'ADDRESS_NOT_PUBLIC',
  'ADDRESS_NOT_SELLABLE',
  /** The owner states an address that may never appear in a public output (`publicLinkVerdict`, #1725). */
  'ADDRESS_REFUSED',
  'CONTENT_NOT_PUBLISHED',
  'CONTENT_SCOPE_MISMATCH',
  'LANGUAGE_NOT_APPROVED',
  'NOT_DISCLOSED',
  'OUTSIDE_SITE_SCOPE',
]);

const MissingReasonSchema = Schema.Literals([
  'ADDRESS_CONFLICT',
  'CAPABILITY_MISSING',
  'CONTENT_SET_NOT_ESTABLISHED',
  'INDETERMINATE',
  'INVENTORY_DOES_NOT_COVER',
  'NOT_ADMITTED',
  'OWNER_CONFLICT',
  'OWNER_UNAVAILABLE',
  'RESOLUTION_OLDER_THAN_INVENTORY',
]);

const CandidateFields = { key: Schema.String, language: LanguageTagSchema, route: RouteTargetSchema };
const EvidenceField = Schema.Array(OwnerEvidenceSchema);

const ResolvedSchema = Schema.TaggedStruct('Resolved', {
  ...CandidateFields,
  addressRevision: Schema.Int,
  evidence: EvidenceField,
  url: PublicHttpsUrlSchema,
});
export type ResolvedCandidate = typeof ResolvedSchema.Type;

const IneligibleSchema = Schema.TaggedStruct('ConfirmedIneligible', {
  ...CandidateFields,
  /** What was refused about an address; the address itself is never repeated. */
  detail: Schema.optionalKey(Schema.String),
  evidence: EvidenceField,
  reason: IneligibleReasonSchema,
});
export type IneligibleCandidate = typeof IneligibleSchema.Type;

const MissingSchema = Schema.TaggedStruct('MissingEvidence', {
  ...CandidateFields,
  detail: Schema.String,
  reason: MissingReasonSchema,
});
export type MissingCandidate = typeof MissingSchema.Type;

/** What an operator is told when a build stops after the candidates were judged. Never part of a public document. */
export const StopDiagnosticsSchema = Schema.Struct({
  ineligible: Schema.Array(IneligibleSchema),
  languages: Schema.Array(LanguageTagSchema),
  missing: Schema.Array(MissingSchema),
  shortfalls: Schema.Array(Schema.String),
});
export type StopDiagnostics = typeof StopDiagnosticsSchema.Type;
