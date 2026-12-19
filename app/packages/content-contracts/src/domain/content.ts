import { Schema } from 'effect';

import { boundedText } from './text.ts';

const specializedPageKinds = ['SERVICE_PAGE', 'LEGAL_PAGE'] as const;
export const PAGE_KINDS = ['PAGE', ...specializedPageKinds] as const;
export const EDITORIAL_KINDS = ['PAGE', 'ARTICLE', ...specializedPageKinds] as const;
export type EditorialKind = (typeof EDITORIAL_KINDS)[number];
export const isEditorialKind = Schema.is(Schema.Literals(EDITORIAL_KINDS));

/** Immutable for a Content: it fixes which blocks its revisions may hold. */
export const ContentKindSchema = Schema.Literals([
  ...EDITORIAL_KINDS,
  'NAMED_BLOCK',
  'BANNER',
  'MARKETING_COPY',
  'COLLECTION',
]);
export type ContentKind = typeof ContentKindSchema.Type;

/**
 * The most variants one Content holds, one per language and scope it is written for. Variants are never deleted and any
 * canonical language tag names one, so their number is bounded here.
 */
export const CONTENT_VARIANT_LIMIT = 500;

/** The editors' name of a Content. It is no identity and never public. */
export const ContentInternalNameSchema = boundedText(300);

/** Private editorial text stored beside a document. It is in no public projection, signal, log or audit. */
export const EditorialNoteSchema = boundedText(10_000);

/** The version a caller expects; 0 names a selection or host row that does not exist yet. */
export const ExpectedVersionSchema = Schema.Finite.check(
  Schema.isInt(),
  Schema.isBetween({ maximum: 2_147_483_647, minimum: 0 }),
);

export const PublicationStateSchema = Schema.Literals(['NEVER_PUBLISHED', 'PUBLISHED', 'WITHDRAWN']);
export type PublicationState = typeof PublicationStateSchema.Type;

/** A Tenant's position in the change feed; 0 is before the first change. */
export const ChangePositionSchema = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
