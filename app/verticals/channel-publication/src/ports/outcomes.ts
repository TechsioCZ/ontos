import { Schema } from 'effect';

import { OwnerKeySchema } from '../domain/context.ts';

/*
 * How an owner answers Channel Publication (#1722). An owner input is never a bare value: the answer says whether it
 * is usable, confirmed absent or ineligible, unverifiable, or a refusal that stops the whole context. A traversal
 * carries its completeness separately, because having read every page is not the owner's statement that the set is
 * complete. A port that has no owner behind it answers `Unverifiable` and never an invented value.
 */

/** The owner's own reference for what it answered, so a report can name its evidence. */
export const OwnerEvidenceSchema = Schema.Struct({
  contractVersion: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(100)),
  observedAt: Schema.DateTimeUtc,
  owner: OwnerKeySchema,
  reference: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500)),
  /** The bound the owner gives for how long the answer holds. Absent means the owner gave none; no TTL is invented. */
  validUntil: Schema.optionalKey(Schema.DateTimeUtc),
});
export type OwnerEvidence = typeof OwnerEvidenceSchema.Type;

/**
 * Why Channel Publication cannot tell. None of these is a statement about the business fact itself. `OWNER_CONFLICT` is
 * the owner contradicting itself or the request (two statements that disagree, or an answer for another request than the
 * one asked); it proves nothing and stops the output. It is not `SCOPE_MISMATCH`, which is an owner's own refusal.
 */
const UnverifiableReasonSchema = Schema.Literals([
  'CAPABILITY_MISSING',
  'NOT_ADMITTED',
  'OWNER_UNAVAILABLE',
  'INDETERMINATE',
  'OWNER_CONFLICT',
]);

/** The owner confirmed that there is no such usable thing. */
const AbsenceReasonSchema = Schema.Literals(['NOT_FOUND', 'NOT_PUBLIC', 'NOT_ELIGIBLE', 'NOT_SELLABLE']);

/**
 * The owner refused the whole context, so nothing is built for it however many items are fine. `SCOPE_MISMATCH` is the
 * owner stating that the declared scope is not what it knows (a statement), where `OWNER_CONFLICT` is Channel
 * Publication finding the owner's answers inconsistent (a finding).
 */
const OwnerRefusalReasonSchema = Schema.Literals([
  'NOT_PERMITTED',
  'CONTEXT_NOT_ELIGIBLE',
  'APPLICATION_RETIRED',
  'SCOPE_MISMATCH',
]);

export const UnverifiableSchema = Schema.TaggedStruct('Unverifiable', {
  detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  reason: UnverifiableReasonSchema,
});
export type Unverifiable = typeof UnverifiableSchema.Type;

export const OwnerRefusedSchema = Schema.TaggedStruct('OwnerRefused', {
  evidence: OwnerEvidenceSchema,
  reason: OwnerRefusalReasonSchema,
});

const AbsentSchema = Schema.TaggedStruct('Absent', {
  evidence: OwnerEvidenceSchema,
  reason: AbsenceReasonSchema,
});

/** An answer about one thing. */
export const ownerOutcome = <A extends Schema.Top>(value: A) =>
  Schema.Union([
    Schema.TaggedStruct('Usable', { evidence: OwnerEvidenceSchema, value }),
    AbsentSchema,
    UnverifiableSchema,
    OwnerRefusedSchema,
  ]);

/** The owner's statement that a traversal is the whole set. Reading the last page is not this statement. */
export const CompletenessEvidenceSchema = Schema.Union([
  Schema.TaggedStruct('SetComplete', { evidence: OwnerEvidenceSchema }),
  Schema.TaggedStruct('SetNotEstablished', {}),
]);

/** Why a traversal could not be finished. The items read before it are not a usable set. */
const IncompleteTraversalReasonSchema = Schema.Literals([
  'CURSOR_EXPIRED',
  'CURSOR_FOREIGN',
  'PAGE_LIMIT',
  'COVERAGE_GAP',
]);

export const OpaqueCursorSchema = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2000)).pipe(
  Schema.brand('PublicationOwnerCursor'),
);
export type OpaqueCursor = typeof OpaqueCursorSchema.Type;

/**
 * One page of an enumeration, either with more pages to read or the final one. Only the final page carries the owner's
 * completeness statement; a page with a next cursor cannot, so "more pages and complete" does not decode.
 */
export const pageOutcome = <A extends Schema.Top>(item: A) =>
  Schema.Union([
    Schema.TaggedStruct('MorePages', {
      evidence: OwnerEvidenceSchema,
      items: Schema.Array(item),
      next: OpaqueCursorSchema,
    }),
    Schema.TaggedStruct('FinalPage', {
      completeness: CompletenessEvidenceSchema,
      evidence: OwnerEvidenceSchema,
      items: Schema.Array(item),
    }),
    Schema.TaggedStruct('IncompleteTraversal', {
      evidence: OwnerEvidenceSchema,
      reason: IncompleteTraversalReasonSchema,
    }),
    UnverifiableSchema,
    OwnerRefusedSchema,
  ]);

/** What a port without an owner behind it answers. */
export const capabilityMissing = (port: string): Unverifiable => ({
  _tag: 'Unverifiable',
  detail: `${port} has no owner contract admitted for Channel Publication`,
  reason: 'CAPABILITY_MISSING',
});
