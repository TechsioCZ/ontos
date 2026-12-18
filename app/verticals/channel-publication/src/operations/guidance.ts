import { Schema } from 'effect';

import { OwnerKeySchema } from '../domain/context.ts';
import { NO_CATALOG_CATEGORY } from '../feeds/category-notes.ts';

/*
 * What a recorded reason means to the operator (#1742): whose matter it is, how sure D27 is and what may be done next.
 * It reads only the fixed reason codes of the builders and the lifecycle. A code it does not know is reported as not
 * verified and not explained, never given an invented owner. No step is a permission to take it and none is taken here.
 */

export const OwnerDomainSchema = Schema.Union([
  OwnerKeySchema,
  Schema.Literals([
    'CHANNEL_PUBLICATION',
    /** The rules of the recipient's file format refuse the value. */
    'RECIPIENT_FORMAT',
    /** An owner of source data D27 cannot name from the reason alone. */
    'SOURCE_OWNER',
    /** A code D27 has no meaning for, so nobody is named. */
    'NOT_ESTABLISHED',
  ]),
]);
type OwnerDomain = typeof OwnerDomainSchema.Type;

export const GuidanceSchema = Schema.Struct({
  certainty: Schema.Literals(['CONFIRMED', 'CONFLICT', 'TECHNICAL', 'TENANT_CHOICE', 'UNVERIFIED']),
  nextStep: Schema.Literals([
    'CHANGE_PUBLICATION_SETTINGS',
    'CORRECT_AT_SOURCE_OWNER',
    'INSPECT_TARGET',
    'OWNER_CONTRACT_REQUIRED',
    'REQUEST_REFRESH',
    'WAIT_FOR_OWNER',
  ]),
  ownerDomain: OwnerDomainSchema,
});
export type Guidance = typeof GuidanceSchema.Type;

const atOwner = (ownerDomain: OwnerDomain): Guidance => ({
  certainty: 'CONFIRMED',
  nextStep: 'CORRECT_AT_SOURCE_OWNER',
  ownerDomain,
});
const unverified = (ownerDomain: OwnerDomain, nextStep: Guidance['nextStep'] = 'WAIT_FOR_OWNER'): Guidance => ({
  certainty: 'UNVERIFIED',
  nextStep,
  ownerDomain,
});
const conflict = (ownerDomain: OwnerDomain): Guidance => ({
  certainty: 'CONFLICT',
  nextStep: 'CORRECT_AT_SOURCE_OWNER',
  ownerDomain,
});
const tenantChoice: Guidance = {
  certainty: 'TENANT_CHOICE',
  nextStep: 'CHANGE_PUBLICATION_SETTINGS',
  ownerDomain: 'CHANNEL_PUBLICATION',
};
const technical = (nextStep: Guidance['nextStep']): Guidance => ({
  certainty: 'TECHNICAL',
  nextStep,
  ownerDomain: 'CHANNEL_PUBLICATION',
});

/** The owner of one fact of an offer, as the builders name the fact. */
const OWNER_OF_FACT: ReadonlyMap<string, OwnerDomain> = new Map([
  ['ADDRESS', 'STOREFRONT_ADDRESSES'],
  ['AVAILABILITY', 'AVAILABILITY'],
  ['CATEGORY', 'CATALOG'],
  ['DESCRIPTION', 'CATALOG'],
  ['DISCLOSURE', 'SOURCE_OWNER'],
  ['DISPATCH', 'DISPATCH'],
  ['IMAGE', 'CORE_MEDIA'],
  ['MINIMUM_QUANTITY', 'SOURCE_OWNER'],
  ['PRICE', 'PRICING'],
]);

const GUIDANCE: ReadonlyMap<string, Guidance> = new Map<string, Guidance>([
  ['ADDRESS_CONFLICT', conflict('STOREFRONT_ADDRESSES')],
  ['ADDRESS_NOT_ELIGIBLE', atOwner('STOREFRONT_ADDRESSES')],
  ['ADDRESS_NOT_FOUND', atOwner('STOREFRONT_ADDRESSES')],
  ['ADDRESS_NOT_PUBLIC', atOwner('STOREFRONT_ADDRESSES')],
  ['ADDRESS_NOT_SELLABLE', atOwner('STOREFRONT_ADDRESSES')],
  ['ADDRESS_REFUSED', atOwner('STOREFRONT_ADDRESSES')],
  ['LINK_REFUSED', atOwner('STOREFRONT_ADDRESSES')],
  ['LANGUAGE_NOT_APPROVED', atOwner('STOREFRONT_ADDRESSES')],
  ['OUTSIDE_SITE_SCOPE', atOwner('STOREFRONT_ADDRESSES')],
  ['INVENTORY_DOES_NOT_COVER', unverified('STOREFRONT_ADDRESSES')],
  ['RESOLUTION_OLDER_THAN_INVENTORY', unverified('STOREFRONT_ADDRESSES')],
  ['CONTENT_NOT_PUBLISHED', atOwner('CONTENT')],
  ['CONTENT_SCOPE_MISMATCH', atOwner('CONTENT')],
  ['CONTENT_SET_NOT_ESTABLISHED', unverified('CONTENT')],
  ['NOT_DISCLOSED', atOwner('SOURCE_OWNER')],
  ['DESCRIPTION_LANGUAGE_MISMATCH', atOwner('CATALOG')],
  ['CATALOG_ENTRIES_DISAGREE', conflict('CATALOG')],
  ['CATALOG_NOT_ESTABLISHED', unverified('CATALOG')],
  ['CONFIGURATION_NOT_SELECTED', tenantChoice],
  ['TENANT_EXCLUDED', tenantChoice],
  ['AVAILABILITY_NOT_REPRESENTABLE', atOwner('AVAILABILITY')],
  ['FIELD_INVALID', atOwner('RECIPIENT_FORMAT')],
  ['FIELD_LIMIT_EXCEEDED', atOwner('RECIPIENT_FORMAT')],
  ['FIELD_NOT_XML_REPRESENTABLE', atOwner('RECIPIENT_FORMAT')],
  ['REQUIRED_FIELD_MISSING', atOwner('RECIPIENT_FORMAT')],
  ['GTIN_RESTRICTED_PREFIX', atOwner('CATALOG')],
  ['MULTIPACK_OR_BUNDLE_NOT_MAPPED', atOwner('CATALOG')],
  ['CONDITION_NOT_MAPPED', atOwner('RECIPIENT_FORMAT')],
  ['NAME_SHARED', conflict('CATALOG')],
  ['MINIMUM_QUANTITY_ABOVE_ONE_PIECE', atOwner('RECIPIENT_FORMAT')],
  ['PRICE_NOT_POSITIVE', atOwner('PRICING')],
  ['PRICE_PRECISION_EXCEEDS_RECIPIENT', atOwner('PRICING')],
  ['CAPABILITY_MISSING', unverified('SOURCE_OWNER', 'OWNER_CONTRACT_REQUIRED')],
  ['NOT_ADMITTED', unverified('SOURCE_OWNER', 'OWNER_CONTRACT_REQUIRED')],
  ['OWNER_UNAVAILABLE', unverified('SOURCE_OWNER')],
  ['INDETERMINATE', unverified('SOURCE_OWNER')],
  ['OWNER_CONFLICT', conflict('SOURCE_OWNER')],
  // Why a listed address has no modification date; the address stays listed.
  ['DATE_AFTER_EVIDENCE', unverified('SOURCE_OWNER')],
  ['NOT_A_DOCUMENTED_CHANGE', unverified('SOURCE_OWNER')],
  ['NO_VERIFIED_CHANGE', unverified('SOURCE_OWNER')],
  ['STATEMENT_FOR_OTHER_REPRESENTATION', unverified('SOURCE_OWNER')],
  ['OTHER_ITEM_OF_THIS_TARGET', technical('INSPECT_TARGET')],
  ['OTHER_TARGET', technical('INSPECT_TARGET')],
  ['SAME_BUILD', technical('INSPECT_TARGET')],
  // Reasons of a whole attempt.
  ['ALL_OFFERS_WITHHELD', technical('INSPECT_TARGET')],
  ['ARTIFACT_LIMIT_EXCEEDED', technical('INSPECT_TARGET')],
  ['ARTIFACT_NAME_REUSED', technical('REQUEST_REFRESH')],
  ['ATTEMPT_SUPERSEDED', technical('INSPECT_TARGET')],
  ['BUILDER_NOT_AVAILABLE', unverified('CHANNEL_PUBLICATION', 'OWNER_CONTRACT_REQUIRED')],
  ['COMPLETENESS_NOT_ESTABLISHED', unverified('SOURCE_OWNER')],
  ['CONTEXT_NOT_SERVED', technical('INSPECT_TARGET')],
  ['CONTEXT_NOT_VERIFIED', unverified('SOURCE_OWNER')],
  ['ELIGIBLE_SET_NOT_ESTABLISHED', unverified('SOURCE_OWNER')],
  ['MANDATORY_FACT_UNVERIFIABLE', unverified('SOURCE_OWNER')],
  ['NO_ELIGIBLE_ITEMS', atOwner('SOURCE_OWNER')],
  ['OWNER_REFUSED_CONTEXT', atOwner('SOURCE_OWNER')],
  ['PUBLIC_DOCUMENT_NOT_ALLOWED', technical('INSPECT_TARGET')],
  ['RECIPIENT_KEY_COLLISION', technical('INSPECT_TARGET')],
  ['ARTIFACT_EMPTY', technical('INSPECT_TARGET')],
  ['ARTIFACT_NAME_INVALID', technical('INSPECT_TARGET')],
  ['ARTIFACT_NAMES_NOT_UNIQUE', technical('INSPECT_TARGET')],
  ['DIGEST_DOES_NOT_MATCH_BYTES', technical('INSPECT_TARGET')],
  ['INDEX_DOES_NOT_LIST_THE_PARTS', technical('INSPECT_TARGET')],
  ['PRIMARY_ARTIFACT_NOT_ONE', technical('INSPECT_TARGET')],
  ['LEASE_EXPIRED', technical('REQUEST_REFRESH')],
  ['UNBOUNDED_EVIDENCE', unverified('SOURCE_OWNER')],
]);

const NOT_EXPLAINED: Guidance = {
  certainty: 'UNVERIFIED',
  nextStep: 'INSPECT_TARGET',
  ownerDomain: 'NOT_ESTABLISHED',
};

/** A rule of the Tenant that names no offer of the build: only the Tenant can say whether it is still wanted. */
export const unmatchedRuleGuidance = tenantChoice;

/**
 * A field left out of an item that stays in the file: the builder established it. A missing Catalog category is the
 * Catalog's matter, every other category note is the Tenant's mapping, and any other field broke the recipient's format.
 */
export const fieldNoteGuidance = (field: string, note: string | undefined): Guidance => {
  if (field !== 'category') {
    return atOwner('RECIPIENT_FORMAT');
  }
  return note === NO_CATALOG_CATEGORY ? atOwner('CATALOG') : tenantChoice;
};

/** `fact` names which fact of the offer an owner found absent; it decides whose matter it is. */
export const guidanceOf = (reason: string, fact?: string): Guidance => {
  if (fact === undefined) {
    return GUIDANCE.get(reason) ?? NOT_EXPLAINED;
  }
  const owner = OWNER_OF_FACT.get(fact);
  return owner === undefined ? (GUIDANCE.get(reason) ?? NOT_EXPLAINED) : atOwner(owner);
};

/**
 * The guidance for a stop of a whole build. A stop states the fact no owner could confirm at the start of its detail, so
 * the handoff names that fact's owner and stays as unconfirmed as the reason says.
 */
export const stopGuidanceOf = (reason: string, detail: string | undefined): Guidance => {
  const guidance = guidanceOf(reason);
  const fact = /^(?<fact>[A-Z_]+) is unverifiable /u.exec(detail ?? '')?.groups?.['fact'] ?? '';
  const ownerDomain = OWNER_OF_FACT.get(fact);
  return ownerDomain === undefined ? guidance : { ...guidance, ownerDomain };
};
