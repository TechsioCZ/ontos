import { GuestCoverageSealSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { DateTime, Option, Schema } from 'effect';

import {
  AssortmentDecisionPurposeSchema,
  AssortmentOwnerResourceRefSchema,
  AssortmentTenantIdSchema,
  CatalogProductRefSchema,
} from './decision-contracts.ts';
import type { AssortmentOwnerResourceRef, CatalogProductRef } from './decision-contracts.ts';

const InstantSchema = Schema.DateTimeUtcFromString;
const postgresText = Schema.makeFilter(
  (value: string) =>
    (!value.includes('\u0000') && value.isWellFormed()) || 'Coverage text must be well-formed Unicode without NUL',
);
const StampSchema = GuestCoverageSealSchema.fields.catalogBasis;
const SliceBasisKeySchema = GuestCoverageSealSchema.fields.sliceBasisKey;
const CoverageMarketRefSchema = Schema.Struct({
  ...AssortmentOwnerResourceRefSchema.fields,
  resourceId: AssortmentOwnerResourceRefSchema.fields.resourceId.check(postgresText),
});
const guest = Schema.Literal('GUEST');
const visibility = Schema.Literal('VISIBILITY');

/** Each part is length-prefixed, so no value can be read as two. */
export const encodeCoverageParts = (parts: readonly string[]): string =>
  parts.map((part) => `${part.length}:${part}`).join('');

/** The complete owner-qualified identity of a reference: owner module, type, resource and tenant. */
export const coverageRefParts = (ref: AssortmentOwnerResourceRef): readonly string[] => [
  ref.moduleId,
  ref.resourceType,
  ref.resourceId,
  ref.tenantId,
];
export const coverageRefKey = (ref: AssortmentOwnerResourceRef): string => encodeCoverageParts(coverageRefParts(ref));

/** Only the canonical Catalog Product reference is a Product: the same id under another owner or type is not. */
const isCatalogProductRef: (ref: AssortmentOwnerResourceRef) => boolean = Schema.is(ProductRefSchema);

/**
 * PostgreSQL and Catalog discovery treat both hex cases as one uuid. Coverage compares, orders and digests
 * identities as text, so only the lowercase spelling PostgreSQL itself emits is an identity here.
 */
const isCanonicalIdentity = (value: string): boolean => value === value.toLowerCase();
const canonicalIdentity = Schema.makeFilter(
  (value: string) => isCanonicalIdentity(value) || 'An identity must use the lowercase uuid spelling',
);

/**
 * A coverage member or served ref: the Assortment Catalog Product ref pinned to the Catalog Product identity
 * in canonical spelling, so one Product has exactly one reference.
 */
export const isCoverageProductRef = (ref: AssortmentOwnerResourceRef): boolean =>
  isCatalogProductRef(ref) && isCanonicalIdentity(ref.resourceId) && isCanonicalIdentity(ref.tenantId);
export const GuestCoverageProductRefSchema = CatalogProductRefSchema.check(
  Schema.makeFilter(
    (productRef) =>
      isCoverageProductRef(productRef) || 'A coverage Product must be an exact canonical Catalog Product reference',
  ),
);

const sameRef = (left: AssortmentOwnerResourceRef, right: AssortmentOwnerResourceRef): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

const validity = { validFrom: InstantSchema, validUntil: InstantSchema };
interface Validity {
  readonly validFrom: DateTime.Utc;
  readonly validUntil: DateTime.Utc;
}
const orderedValidity = Schema.makeFilter(
  (interval: Validity) =>
    DateTime.isLessThan(interval.validFrom, interval.validUntil) ||
    'A validity interval must start before its exclusive end',
);

/** A half-open owner interval: `validFrom` is the first valid instant, `validUntil` the first invalid one. */
export const GuestCoverageIntervalSchema = Schema.Struct(validity).check(orderedValidity);
export type GuestCoverageInterval = typeof GuestCoverageIntervalSchema.Type;

/** The end is exclusive: a set whose `validUntil` equals the instant is already expired. */
export const isCoverageIntervalCurrent = (interval: Validity, at: DateTime.Utc): boolean =>
  DateTime.isLessThanOrEqualTo(interval.validFrom, at) && DateTime.isLessThan(at, interval.validUntil);

/**
 * The interval on which every given interval holds. None when they share no instant: such proofs cannot be
 * sealed into one set.
 */
export const intersectCoverageIntervals = (intervals: readonly Validity[]): Option.Option<GuestCoverageInterval> => {
  const [latestStart] = intervals.toSorted(
    (left, right) => right.validFrom.epochMilliseconds - left.validFrom.epochMilliseconds,
  );
  const [earliestEnd] = intervals.toSorted(
    (left, right) => left.validUntil.epochMilliseconds - right.validUntil.epochMilliseconds,
  );
  if (latestStart === undefined || earliestEnd === undefined) {
    return Option.none();
  }
  const { validFrom } = latestStart;
  const { validUntil } = earliestEnd;
  return DateTime.isLessThan(validFrom, validUntil) ? Option.some({ validFrom, validUntil }) : Option.none();
};

const COUNTERPARTY_OWNER = 'party.registry';
const COUNTERPARTY_TYPE = 'party.registry.counterparty';

/** The one Party Registry Counterparty a set is sealed for, in the canonical spelling its Bindings are compared in. */
export const CoverageCounterpartyRefSchema = AssortmentOwnerResourceRefSchema.check(
  Schema.makeFilter(
    (ref) =>
      (ref.moduleId === COUNTERPARTY_OWNER &&
        ref.resourceType === COUNTERPARTY_TYPE &&
        isCanonicalIdentity(ref.resourceId) &&
        isCanonicalIdentity(ref.tenantId)) ||
      'A coverage Counterparty must be an exact canonical Party Registry Counterparty reference',
  ),
);
export type CoverageCounterpartyRef = typeof CoverageCounterpartyRefSchema.Type;

/** The Party Registry reference of one Counterparty id of a tenant. */
export const coverageCounterpartyRef = (tenantId: string, counterpartyId: string) => ({
  moduleId: COUNTERPARTY_OWNER,
  resourceId: counterpartyId,
  resourceType: COUNTERPARTY_TYPE,
  tenantId,
});

const applicabilityDimensions = {
  channelRef: AssortmentOwnerResourceRefSchema,
  commerceMarketRef: CoverageMarketRefSchema,
  decisionPurpose: visibility,
  sellingLegalEntityRef: AssortmentOwnerResourceRefSchema,
  storefrontRef: AssortmentOwnerResourceRefSchema,
  tenantId: AssortmentTenantIdSchema,
};

const applicabilityRefs = (applicability: {
  readonly channelRef: AssortmentOwnerResourceRef;
  readonly commerceMarketRef: AssortmentOwnerResourceRef;
  readonly counterpartyRef?: AssortmentOwnerResourceRef;
  readonly sellingLegalEntityRef: AssortmentOwnerResourceRef;
  readonly storefrontRef: AssortmentOwnerResourceRef;
}) => [
  applicability.channelRef,
  applicability.commerceMarketRef,
  applicability.sellingLegalEntityRef,
  applicability.storefrontRef,
  ...(applicability.counterpartyRef === undefined ? [] : [applicability.counterpartyRef]),
];

const oneTenant = Schema.makeFilter(
  (applicability: Parameters<typeof applicabilityRefs>[0] & { readonly tenantId: string }) =>
    applicabilityRefs(applicability).every(({ tenantId }) => tenantId === applicability.tenantId) ||
    'Coverage applicability references must share one tenant',
);

/**
 * The exact dimensions a Guest set applies to. The subject class and purpose are fixed: a Guest set is never
 * equivalent for an identified subject, a purchase or a checkout.
 */
export const GuestCoverageApplicabilitySchema = Schema.Struct({
  ...applicabilityDimensions,
  subjectClass: guest,
}).check(oneTenant);
export type GuestCoverageApplicability = typeof GuestCoverageApplicabilitySchema.Type;

/**
 * The exact dimensions a Counterparty set applies to: the same commercial dimensions as a Guest set, for exactly one
 * Counterparty. It is never equivalent for a Guest, a Retail subject, another Counterparty, a purchase or a checkout.
 */
export const CounterpartyCoverageApplicabilitySchema = Schema.Struct({
  ...applicabilityDimensions,
  counterpartyRef: CoverageCounterpartyRefSchema,
  subjectClass: Schema.Literal('COUNTERPARTY'),
}).check(oneTenant);

/** The applicability of a sealed set of either audience. */
export const CoverageApplicabilitySchema = Schema.Union([
  GuestCoverageApplicabilitySchema,
  CounterpartyCoverageApplicabilitySchema,
]);
export type CoverageApplicability = typeof CoverageApplicabilitySchema.Type;

/** The Counterparty a set applies to, absent for a Guest set. */
export const applicabilityCounterpartyRef = (
  applicability: CoverageApplicability,
): CoverageCounterpartyRef | undefined =>
  applicability.subjectClass === 'COUNTERPARTY' ? applicability.counterpartyRef : undefined;

const bases = {
  classificationBasis: StampSchema,
  policyEpoch: StampSchema,
  sliceBasisKey: SliceBasisKeySchema,
};

/** Same brand as the published contract identifier. A PATCH is a build of its own under its patch id. */
export const GuestCoverageBuildIdSchema = Schema.String.check(Schema.isUUID(), canonicalIdentity).pipe(
  Schema.brand('GuestCoverageBuildId'),
);
export type GuestCoverageBuildId = typeof GuestCoverageBuildIdSchema.Type;

const PROOF_OWNER = 'commerce.assortment';
const PROOF_TYPE = 'commerce.assortment.guest-coverage-proof';

/**
 * The identity Assortment gives the positive proof of one Product in one build. It is derived from both, so
 * the proof reference itself carries the owner-established Product binding and cannot be moved to another
 * Product or another build.
 */
export const guestCoverageProofId = (buildId: string, productId: string): string => `${buildId}:${productId}`;

/**
 * The reference is the Assortment-issued proof of exactly this Product in exactly this build. A reference of
 * another owner or type (also the Product's own Catalog reference) is no proof at all.
 */
export const isGuestCoverageProofOf = (proof: {
  readonly buildId: string;
  readonly coverageRef: AssortmentOwnerResourceRef;
  readonly productRef: AssortmentOwnerResourceRef;
}): boolean =>
  proof.coverageRef.moduleId === PROOF_OWNER &&
  proof.coverageRef.resourceType === PROOF_TYPE &&
  proof.coverageRef.tenantId === proof.productRef.tenantId &&
  proof.coverageRef.resourceId === guestCoverageProofId(proof.buildId, proof.productRef.resourceId);

/**
 * One exact positive Product proof. The proof is Assortment's own, belongs to this Product only and is never
 * reused for another, and it belongs to the one build it was staged in: a proof of another build or set
 * proves nothing here.
 */
export const GuestCoverageMemberSchema = Schema.Struct({
  ...bases,
  buildId: GuestCoverageBuildIdSchema,
  coverageRef: AssortmentOwnerResourceRefSchema,
  pageOrdinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  productRef: GuestCoverageProductRefSchema,
  ...validity,
}).check(
  orderedValidity,
  Schema.makeFilter(
    (member) =>
      isGuestCoverageProofOf(member) || 'A coverage proof must be the Assortment proof of its Product in its build',
  ),
);
export type GuestCoverageMember = typeof GuestCoverageMemberSchema.Type;

const ProductIdSchema = ProductRefSchema.fields.resourceId.check(canonicalIdentity);
/** Catalog orders its inventory by Product identity; canonical UUID text sorts the same way. */
const precedes = (left: string, right: string): boolean => left < right;

/** A versioned SHA-256 digest issued by the owner. */
export const GuestCoverageDigestSchema = Schema.String.check(Schema.isPattern(/^v1-[0-9a-f]{64}$/u));
interface PageInterval {
  readonly afterProductId?: string;
  readonly terminal: boolean;
  readonly throughProductId?: string;
}
/**
 * Only the exhausted end of the Catalog cover may have no last Product: an empty root or an empty AFTER suffix.
 * An interval with both ends moves forward.
 */
const isForwardInterval = (interval: PageInterval): boolean =>
  interval.throughProductId === undefined
    ? interval.terminal
    : interval.afterProductId === undefined || precedes(interval.afterProductId, interval.throughProductId);

/**
 * The receipt of one ordered Catalog page, as Catalog attested the interval: from the root (no `afterProductId`)
 * or after a Product, through a last Product. A page with no positive Product still has a receipt, and every
 * receipt records the owner bases and the validity interval its decisions were made under, so a page that
 * proved nothing is still bound to the policy that proved nothing.
 *
 * `positivesDigest` is the owner digest of the exact (Product, proof) pairs the page proved positive. A set is
 * sealed only from exactly those pairs, so a positive lost during assembly is never read as a page that proved
 * nothing.
 */
export const GuestCoveragePageReceiptSchema = Schema.Struct({
  ...bases,
  afterProductId: Schema.optionalKey(ProductIdSchema),
  buildId: GuestCoverageBuildIdSchema,
  catalogBasis: StampSchema,
  pageOrdinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  positivesDigest: GuestCoverageDigestSchema,
  terminal: Schema.Boolean,
  throughProductId: Schema.optionalKey(ProductIdSchema),
  ...validity,
}).check(
  orderedValidity,
  Schema.makeFilter((receipt) => isForwardInterval(receipt) || 'A page interval must move forward'),
  Schema.makeFilter(
    ({ afterProductId, pageOrdinal }) =>
      (pageOrdinal === 0) === (afterProductId === undefined) || 'Only page zero is the root',
  ),
);
export type GuestCoveragePageReceipt = typeof GuestCoveragePageReceiptSchema.Type;

/** The Product lies inside the interval the receipt covers: after its start and not after its last Product. */
export const isInsideCoveragePage = (receipt: PageInterval, productId: string): boolean =>
  receipt.throughProductId !== undefined &&
  !precedes(receipt.throughProductId, productId) &&
  (receipt.afterProductId === undefined || precedes(receipt.afterProductId, productId));

/**
 * A staged chain covers the Catalog cover only when it starts at the root, every page moves forward and
 * continues exactly where the previous one ended, and exactly the last page is terminal.
 */
export const isCoveragePageChainComplete = (receipts: readonly GuestCoveragePageReceipt[]): boolean => {
  const ordered = receipts.toSorted((left, right) => left.pageOrdinal - right.pageOrdinal);
  return (
    ordered.length > 0 &&
    ordered.every((receipt, index) => {
      const previous = ordered[index - 1];
      return (
        receipt.pageOrdinal === index &&
        receipt.afterProductId === previous?.throughProductId &&
        receipt.terminal === (index === ordered.length - 1) &&
        isForwardInterval(receipt)
      );
    })
  );
};

/** Same brand as the published contract identifier, so both sides exchange one identity. */
export const GuestCoverageSetIdSchema = Schema.String.check(Schema.isUUID(), canonicalIdentity).pipe(
  Schema.brand('GuestCoverageSetId'),
);
export type GuestCoverageSetId = typeof GuestCoverageSetIdSchema.Type;

const sealStamps = {
  ...bases,
  catalogBasis: StampSchema,
  digest: GuestCoverageDigestSchema,
  setId: GuestCoverageSetIdSchema,
  ...validity,
};

/** The stamps a caller presents. They are compared with the owner record and never trusted on their own. */
export const GuestCoveragePresentedSealSchema = Schema.Struct(sealStamps).check(orderedValidity);
export type GuestCoveragePresentedSeal = typeof GuestCoveragePresentedSealSchema.Type;

/** The owner record of one set. Only a SEALED set can ever be equivalent to a live request. */
export const GuestCoverageSetSchema = Schema.Struct({
  ...sealStamps,
  applicability: CoverageApplicabilitySchema,
  buildId: GuestCoverageBuildIdSchema,
  state: Schema.Literals(['STAGING', 'SEALED']),
}).check(orderedValidity);
export type GuestCoverageSet = typeof GuestCoverageSetSchema.Type;

/**
 * What the owner established about the live request: the admitted context and the owner stamps that are
 * current now. The material basis is absent when Customer Context did not issue one.
 *
 * `commerceMarketRef` is the market Customer Context resolved when the Guest was admitted again with the
 * Guest's own selection; `requestedCommerceMarketRef` is that selection, absent when the Guest took the
 * storefront default. A default that moved is therefore a different live market, never the sealed one.
 *
 * `admittedAt` is the instant Customer Context evaluated that fresh admission and `nextApplicabilityBoundary`
 * the first instant it no longer speaks for (absent when it named none). The admission holds on that half-open
 * interval only, whatever the seal says.
 */
export const GuestCoverageLiveContextSchema = Schema.Struct({
  admittedAt: InstantSchema,
  /** Catalog's verdict on one exact search basis stamp, observed with the classification fence. */
  catalogSearchBasis: Schema.Struct({ stamp: StampSchema, verdict: Schema.Literals(['CURRENT', 'STALE']) }),
  channelRef: AssortmentOwnerResourceRefSchema,
  classificationBasis: StampSchema,
  commerceMarketRef: CoverageMarketRefSchema,
  /** The Counterparty Customer Context admitted the buyer for; absent for any other subject class. */
  counterpartyRef: Schema.optionalKey(CoverageCounterpartyRefSchema),
  decisionPurpose: AssortmentDecisionPurposeSchema,
  nextApplicabilityBoundary: Schema.optionalKey(InstantSchema),
  operationTime: InstantSchema,
  policyEpoch: StampSchema,
  requestedCommerceMarketRef: Schema.optionalKey(CoverageMarketRefSchema),
  sellingLegalEntityRef: AssortmentOwnerResourceRefSchema,
  sliceBasisKey: Schema.optionalKey(SliceBasisKeySchema),
  storefrontRef: AssortmentOwnerResourceRefSchema,
  subjectClass: Schema.Literals(['GUEST', 'RETAIL_CUSTOMER_PROFILE', 'COUNTERPARTY']),
  tenantId: AssortmentTenantIdSchema,
});
export type GuestCoverageLiveContext = typeof GuestCoverageLiveContextSchema.Type;

/**
 * The owner answer. It is about the whole set: it carries no count, no Product and no hint of which check
 * failed.
 */
export const GuestCoverageEquivalenceSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal('CURRENT'), ...validity }).check(orderedValidity),
  Schema.Struct({ status: Schema.Literal('STALE') }),
  Schema.Struct({ status: Schema.Literal('UNVERIFIABLE') }),
]);
export type GuestCoverageEquivalence = typeof GuestCoverageEquivalenceSchema.Type;

const STALE: GuestCoverageEquivalence = { status: 'STALE' };
const UNVERIFIABLE: GuestCoverageEquivalence = { status: 'UNVERIFIABLE' };

const sameInstant = (left: DateTime.Utc, right: DateTime.Utc): boolean =>
  left.epochMilliseconds === right.epochMilliseconds;

/** The presented stamps name exactly the owner record: a guessed or altered seal names nothing. */
const presentedMatchesRecord = (presented: GuestCoveragePresentedSeal, set: GuestCoverageSet): boolean =>
  presented.setId === set.setId &&
  presented.digest === set.digest &&
  presented.catalogBasis === set.catalogBasis &&
  presented.classificationBasis === set.classificationBasis &&
  presented.policyEpoch === set.policyEpoch &&
  presented.sliceBasisKey === set.sliceBasisKey &&
  sameInstant(presented.validFrom, set.validFrom) &&
  sameInstant(presented.validUntil, set.validUntil);

/** A Counterparty set speaks for exactly its Counterparty; a Guest set for no Counterparty at all. */
const sameAudience = (applicability: CoverageApplicability, live: GuestCoverageLiveContext): boolean => {
  const sealed = applicabilityCounterpartyRef(applicability);
  if (sealed === undefined || live.counterpartyRef === undefined) {
    return sealed === live.counterpartyRef;
  }
  return sameRef(sealed, live.counterpartyRef);
};

/**
 * The set was issued for exactly this subject class, Counterparty, purpose, tenant, seller, storefront, channel and
 * market.
 */
const appliesToLiveContext = (applicability: CoverageApplicability, live: GuestCoverageLiveContext): boolean =>
  live.subjectClass === applicability.subjectClass &&
  sameAudience(applicability, live) &&
  live.decisionPurpose === applicability.decisionPurpose &&
  live.tenantId === applicability.tenantId &&
  sameRef(live.sellingLegalEntityRef, applicability.sellingLegalEntityRef) &&
  sameRef(live.storefrontRef, applicability.storefrontRef) &&
  sameRef(live.channelRef, applicability.channelRef) &&
  sameRef(live.commerceMarketRef, applicability.commerceMarketRef) &&
  (live.requestedCommerceMarketRef === undefined || sameRef(live.requestedCommerceMarketRef, live.commerceMarketRef));

/** The fresh admission speaks for the instant: not before it was evaluated and not at or after its boundary. */
const admissionCovers = (live: GuestCoverageLiveContext): boolean =>
  DateTime.isLessThanOrEqualTo(live.admittedAt, live.operationTime) &&
  (live.nextApplicabilityBoundary === undefined ||
    DateTime.isLessThan(live.operationTime, live.nextApplicabilityBoundary));

/**
 * The proof is Assortment's own proof of its Product, staged in the build this set was sealed from, on the set
 * bases, and holds at the instant.
 */
const provesInSet = (set: GuestCoverageSet, proof: GuestCoverageMember, at: DateTime.Utc): boolean =>
  proof.buildId === set.buildId &&
  proof.productRef.tenantId === set.applicability.tenantId &&
  isGuestCoverageProofOf(proof) &&
  proof.policyEpoch === set.policyEpoch &&
  proof.classificationBasis === set.classificationBasis &&
  proof.sliceBasisKey === set.sliceBasisKey &&
  isCoverageIntervalCurrent(proof, at);

/**
 * Every served Product is an exact Catalog Product with its own Assortment proof in this set. A proof of
 * another build, a ref of another owner or type with the same id, and a proof bound to another Product prove
 * nothing.
 */
const membersAreProven = (
  set: GuestCoverageSet,
  members: readonly GuestCoverageMember[],
  productRefs: readonly CatalogProductRef[],
  at: DateTime.Utc,
): boolean => {
  const proofs = new Set(
    members.flatMap((member) =>
      isCoverageProductRef(member.productRef) && provesInSet(set, member, at)
        ? [coverageRefKey(member.productRef)]
        : [],
    ),
  );
  return productRefs.every((productRef) => isCoverageProductRef(productRef) && proofs.has(coverageRefKey(productRef)));
};

/**
 * Temporal equivalence of a sealed set for one live Guest request.
 *
 * UNVERIFIABLE: nothing the owner sealed speaks for this request (guessed or altered seal, a Catalog verdict
 * about another search basis than the sealed one, unsealed build,
 * another subject class, purpose, tenant, seller, storefront, channel or market, a default market selection
 * that now resolves elsewhere, an absent or different material basis, an instant before the set starts, or an instant the
 * fresh admission does not speak for). A rebuild of the same slice cannot change that.
 *
 * STALE: the set was issued for this request but no longer holds (the interval ended,
 * the policy epoch, the Catalog search basis or the classification basis moved, or a served Product has no current
 * proof of its own in this set). The slice must be re-sealed.
 *
 * CURRENT: the set holds on the overlap of its interval and the fresh admission, and only that overlap is
 * answered: an admission that ends before the seal ends the answer. The sealed set, not the served page, is
 * the scope of the answer, so zero served Products is a legal question.
 */
export const checkCoverageEquivalence = (input: {
  readonly live: GuestCoverageLiveContext;
  readonly members: readonly GuestCoverageMember[];
  readonly presented: GuestCoveragePresentedSeal;
  readonly productRefs: readonly CatalogProductRef[];
  readonly set: Option.Option<GuestCoverageSet>;
}): GuestCoverageEquivalence => {
  if (Option.isNone(input.set)) {
    return UNVERIFIABLE;
  }
  const set = input.set.value;
  const { live } = input;
  if (
    set.state !== 'SEALED' ||
    !presentedMatchesRecord(input.presented, set) ||
    !appliesToLiveContext(set.applicability, live) ||
    live.sliceBasisKey !== set.sliceBasisKey ||
    live.catalogSearchBasis.stamp !== set.catalogBasis ||
    !admissionCovers(live) ||
    DateTime.isLessThan(live.operationTime, set.validFrom)
  ) {
    return UNVERIFIABLE;
  }
  if (
    !isCoverageIntervalCurrent(set, live.operationTime) ||
    live.policyEpoch !== set.policyEpoch ||
    live.catalogSearchBasis.verdict !== 'CURRENT' ||
    live.classificationBasis !== set.classificationBasis ||
    !membersAreProven(set, input.members, input.productRefs, live.operationTime)
  ) {
    return STALE;
  }
  return {
    status: 'CURRENT',
    validFrom: DateTime.max(set.validFrom, live.admittedAt),
    validUntil:
      live.nextApplicabilityBoundary === undefined
        ? set.validUntil
        : DateTime.min(set.validUntil, live.nextApplicabilityBoundary),
  };
};
