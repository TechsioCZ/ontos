import { Schema } from 'effect';

import { LinkRefusalSchema } from '../eligibility/public-links.ts';

/*
 * Why one offer is not in a target's file (#1729 to #1733). A confirmed reason withholds this one offer and keeps its
 * identity (#1729 rule 9); it is never an outage. An unverifiable or refused answer is no exclusion: it stops the whole
 * output (`OutputStopped`), because an omission in a full file is a removal at the recipient.
 */

/** The owner facts an offer is read from, named so a report says which one was absent. */
export const OfferFactNameSchema = Schema.Literals([
  'CATEGORY',
  'MINIMUM_QUANTITY',
  'DISCLOSURE',
  'DESCRIPTION',
  'ADDRESS',
  'IMAGE',
  'PRICE',
  'AVAILABILITY',
  'DISPATCH',
]);
export type OfferFactName = typeof OfferFactNameSchema.Type;

/** The reasons an owner gives when it confirms that there is no usable thing. */
const OwnerAbsenceSchema = Schema.Literals(['NOT_FOUND', 'NOT_PUBLIC', 'NOT_ELIGIBLE', 'NOT_SELLABLE']);

/**
 * Why the recipient format cannot carry a confirmed offer. None of these is an outage and none is a guess: each names a
 * field or rule of the recipient's specification and what the offer's own facts say about it.
 */
export const FormatRefusalReasonSchema = Schema.Literals([
  'AVAILABILITY_NOT_REPRESENTABLE',
  'CONDITION_NOT_MAPPED',
  'FIELD_INVALID',
  'FIELD_LIMIT_EXCEEDED',
  'FIELD_NOT_XML_REPRESENTABLE',
  'GTIN_RESTRICTED_PREFIX',
  'MINIMUM_QUANTITY_ABOVE_ONE_PIECE',
  'MULTIPACK_OR_BUNDLE_NOT_MAPPED',
  'NAME_SHARED',
  'PRICE_NOT_POSITIVE',
  'PRICE_PRECISION_EXCEEDS_RECIPIENT',
  'REQUIRED_FIELD_MISSING',
]);
export type FormatRefusalReason = typeof FormatRefusalReasonSchema.Type;

export const OfferExclusionSchema = Schema.Union([
  Schema.TaggedStruct('OwnerAbsent', { fact: OfferFactNameSchema, ownerReason: OwnerAbsenceSchema }),
  /** The Catalog described the offer in another language than the target's: no usable text, and none is translated or borrowed. */
  Schema.TaggedStruct('DescriptionLanguageMismatch', {}),
  /** The Catalog lists one offer under several definition revisions and what would be exported for them differs. */
  Schema.TaggedStruct('CatalogEntriesDisagree', {}),
  Schema.TaggedStruct('TenantExcluded', {}),
  Schema.TaggedStruct('ExplicitConfigurationNotSelected', {}),
  Schema.TaggedStruct('FormatRefused', { detail: Schema.String, reason: FormatRefusalReasonSchema }),
  /** An owner's address that may never appear in a public output (`publicLinkVerdict`); the address is not repeated. */
  Schema.TaggedStruct('LinkRefused', { fact: Schema.Literals(['ADDRESS', 'IMAGE']), refusal: LinkRefusalSchema }),
]);
export type OfferExclusion = typeof OfferExclusionSchema.Type;
