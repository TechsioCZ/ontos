import { ContentLanguageSchema } from '@app/content-contracts/language';
import { Schema } from 'effect';

import { NormalizedHostSchema } from './host.ts';
import { StorefrontApplicationIdentitySchema } from './identity.ts';
import { NormalizedPathSchema } from './path.ts';
import { ownedTargetCheck, StorefrontRouteTargetSchema } from './target.ts';

/**
 * The revision of one `(application, target, language)` head; the base a change states it expects. Every change of the
 * head, a retirement included, makes a new revision.
 */
export const AddressRevisionSchema = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand('StorefrontAddressRevision'),
);
export type AddressRevision = typeof AddressRevisionSchema.Type;

/** The position of one change in an application's ordered change log. The first change is at position 1. */
export const AddressChangePositionSchema = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand('StorefrontAddressChangePosition'),
);
export type AddressChangePosition = typeof AddressChangePositionSchema.Type;

/**
 * Where a reader stands in the change log: at a change, or at zero before the first one. Zero is only ever a place to
 * read after; no change is at it.
 */
export const AddressChangeLogPositionSchema = Schema.Union([Schema.Literal(0), AddressChangePositionSchema]);
export type AddressChangeLogPosition = typeof AddressChangeLogPositionSchema.Type;

export const AddressProfileVersionSchema = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand('StorefrontAddressProfileVersion'),
);
export type AddressProfileVersion = typeof AddressProfileVersionSchema.Type;

/** Where an address is: one host and one path on it. */
export const AddressLocationSchema = Schema.Struct({ host: NormalizedHostSchema, path: NormalizedPathSchema });
export type AddressLocation = typeof AddressLocationSchema.Type;

export const isSameLocation = (left: AddressLocation, right: AddressLocation): boolean =>
  left.host === right.host && left.path === right.path;

/**
 * Why a target has no address any more. Only a retirement that attests both that there is no replacement and that
 * saying so discloses nothing may be answered as gone.
 */
export const AddressRetirementSchema = Schema.Struct({
  authority: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(200)),
  disclosureSafeAttestation: Schema.Boolean,
  noReplacementAttestation: Schema.Boolean,
  retiredAt: Schema.DateTimeUtcFromString,
});
export type AddressRetirement = typeof AddressRetirementSchema.Type;

export const retirementEquivalence = Schema.toEquivalence(AddressRetirementSchema);

/**
 * One owned `(host, path)`. It points at a target, never at another path, so a redirect is one hop by construction.
 * `createdRevision` is the head revision at which the row last became the target's current address.
 */
const addressFields = {
  application: StorefrontApplicationIdentitySchema,
  createdRevision: AddressRevisionSchema,
  host: NormalizedHostSchema,
  language: ContentLanguageSchema,
  path: NormalizedPathSchema,
  profileVersion: AddressProfileVersionSchema,
  target: StorefrontRouteTargetSchema,
} as const;

export const CanonicalAddressSchema = Schema.Struct({ ...addressFields, state: Schema.Literal('CANONICAL') }).check(
  ownedTargetCheck,
);
export type CanonicalAddress = typeof CanonicalAddressSchema.Type;

export const canonicalAddressEquivalence = Schema.toEquivalence(CanonicalAddressSchema);
