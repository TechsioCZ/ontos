import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { DateTime, Effect, Option, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import {
  applicabilityCounterpartyRef,
  coverageRefKey,
  coverageRefParts,
  encodeCoverageParts,
  intersectCoverageIntervals,
  isCoveragePageChainComplete,
  isCoverageProductRef,
  isGuestCoverageProofOf,
  isInsideCoveragePage,
} from '../../shared/domain/guest-coverage-set.ts';
import type {
  CoverageApplicability,
  GuestCoverageBuildId,
  GuestCoverageMember,
  GuestCoveragePageReceipt,
  GuestCoverageSet,
  GuestCoverageSetId,
} from '../../shared/domain/guest-coverage-set.ts';

/** Why a staged build cannot become a sealed set. The reason never names a Product. */
export const GuestCoverageSealRejectionSchema = Schema.Literals([
  'BASIS_MISMATCH',
  'COVER_INCOMPLETE',
  'DUPLICATE_PRODUCT',
  'FOREIGN_BUILD',
  'FOREIGN_PRODUCT',
  'NO_COMMON_INTERVAL',
  'PAGE_POSITIVES_CHANGED',
  'UNBOUND_PROOF',
  'UNSTAGED_PAGE',
]);
export type GuestCoverageSealRejection = typeof GuestCoverageSealRejectionSchema.Type;

const BUILD_INCONSISTENT = 'BUILD_INCONSISTENT';
const COVER_INCOMPLETE = 'COVER_INCOMPLETE';
const NO_COMMON_INTERVAL = 'NO_COMMON_INTERVAL';

/**
 * The published `seal-guest-discovery-coverage` rejection for every seal rejection. The worker needs three
 * answers only: a basis moved (rebuild now), a policy boundary cuts the build (rebuild after it), the cover is
 * not complete (stage the missing pages). Everything else means the staged evidence is not one set of exact
 * proofs and the build is abandoned; which invariant broke is never published.
 */
const publishedRejections = {
  BASIS_MISMATCH: 'BASIS_CHANGED',
  COVER_INCOMPLETE,
  DUPLICATE_PRODUCT: BUILD_INCONSISTENT,
  FOREIGN_BUILD: BUILD_INCONSISTENT,
  FOREIGN_PRODUCT: BUILD_INCONSISTENT,
  NO_COMMON_INTERVAL,
  PAGE_POSITIVES_CHANGED: BUILD_INCONSISTENT,
  UNBOUND_PROOF: BUILD_INCONSISTENT,
  UNSTAGED_PAGE: BUILD_INCONSISTENT,
} as const satisfies Record<GuestCoverageSealRejection, string>;
export const publishedGuestCoverageRejection = (
  reason: GuestCoverageSealRejection,
): (typeof publishedRejections)[GuestCoverageSealRejection] => publishedRejections[reason];

const SealRejectedFields = { reason: GuestCoverageSealRejectionSchema };
const SealRejectedSchema = Schema.TaggedStruct('GuestCoverageSealRejected', SealRejectedFields);
export const GuestCoverageSealRejected = Schema.TaggedError<typeof SealRejectedSchema.Type>()(
  'GuestCoverageSealRejected',
  SealRejectedFields,
);

/** The bases every proof of one set was proven on, and the interval the build itself may claim. */
export interface GuestCoverageBuildBasis {
  readonly applicability: CoverageApplicability;
  readonly buildId: GuestCoverageBuildId;
  readonly catalogBasis: GuestCoverageSet['catalogBasis'];
  readonly classificationBasis: GuestCoverageSet['classificationBasis'];
  readonly policyEpoch: GuestCoverageSet['policyEpoch'];
  readonly sliceBasisKey: GuestCoverageSet['sliceBasisKey'];
  readonly validFrom: DateTime.Utc;
  readonly validUntil: DateTime.Utc;
}

const orderedMembers = (members: readonly GuestCoverageMember[]): readonly GuestCoverageMember[] =>
  members.toSorted((left, right) =>
    coverageRefKey(left.productRef).localeCompare(coverageRefKey(right.productRef), 'en'),
  );

const digestOf = (parts: readonly string[]): string =>
  `v1-${Hex.encode(sha256(utf8ToBytes(encodeCoverageParts(parts))))}`;

/** One exact (Product, proof) pair with the complete owner-qualified identity of both and its interval. */
const memberParts = (members: readonly GuestCoverageMember[]): readonly string[] =>
  orderedMembers(members).flatMap((member) => [
    ...coverageRefParts(member.productRef),
    ...coverageRefParts(member.coverageRef),
    DateTime.formatIso(member.validFrom),
    DateTime.formatIso(member.validUntil),
  ]);

/**
 * What the owner binds into a page receipt when it stages the page: the build, the page and the exact
 * (Product, proof) pairs the page proved positive. A page that proved nothing has the digest of no pair.
 */
export const guestCoveragePagePositivesDigest = (input: {
  readonly buildId: GuestCoverageBuildId;
  readonly pageOrdinal: number;
  readonly positives: readonly GuestCoverageMember[];
}): string => digestOf(['page', input.buildId, String(input.pageOrdinal), ...memberParts(input.positives)]);

/**
 * The identity of a sealed set: its build, its exact applicability, its bases, its interval and every exact
 * (Product, proof) pair with the complete owner-qualified identity of both. Members are ordered as a set, so
 * staging order cannot alter the digest; each part is length-prefixed, so no value can be read as two. A Counterparty
 * set also binds its Counterparty right after its subject class; a Guest set has no such part.
 */
export const guestCoverageSetDigest = (input: {
  readonly basis: GuestCoverageBuildBasis;
  readonly members: readonly GuestCoverageMember[];
}): string => {
  const { applicability } = input.basis;
  const counterpartyRef = applicabilityCounterpartyRef(applicability);
  const parts = [
    input.basis.buildId,
    applicability.tenantId,
    applicability.subjectClass,
    ...(counterpartyRef === undefined ? [] : coverageRefParts(counterpartyRef)),
    applicability.decisionPurpose,
    ...coverageRefParts(applicability.sellingLegalEntityRef),
    ...coverageRefParts(applicability.storefrontRef),
    ...coverageRefParts(applicability.channelRef),
    ...coverageRefParts(applicability.commerceMarketRef),
    input.basis.catalogBasis,
    input.basis.classificationBasis,
    input.basis.policyEpoch,
    input.basis.sliceBasisKey,
    DateTime.formatIso(input.basis.validFrom),
    DateTime.formatIso(input.basis.validUntil),
    ...memberParts(input.members),
  ];
  return digestOf(parts);
};

const reject = (reason: GuestCoverageSealRejection) => Effect.fail(new GuestCoverageSealRejected({ reason }));

type Staged = GuestCoverageMember | GuestCoveragePageReceipt;
const sharesBasis = (basis: GuestCoverageBuildBasis, staged: Staged): boolean =>
  staged.policyEpoch === basis.policyEpoch &&
  staged.classificationBasis === basis.classificationBasis &&
  staged.sliceBasisKey === basis.sliceBasisKey;

/** The cover the worker asked to seal: how many pages, and the last Product of the terminal page if it had one. */
export interface GuestCoverageExpectedCover {
  readonly pageCount: number;
  readonly throughProductId?: string;
}

const coversExpected = (receipts: readonly GuestCoveragePageReceipt[], expected: GuestCoverageExpectedCover): boolean =>
  isCoveragePageChainComplete(receipts) &&
  receipts.length === expected.pageCount &&
  receipts.find(({ terminal }) => terminal)?.throughProductId === expected.throughProductId;

/** Every proof was staged on a receipted page and its Product lies inside the interval that page covers. */
const stagedOnPages = (
  members: readonly GuestCoverageMember[],
  receipts: readonly GuestCoveragePageReceipt[],
): boolean => {
  const pages = new Map(receipts.map((receipt) => [receipt.pageOrdinal, receipt]));
  return members.every(({ pageOrdinal, productRef }) => {
    const receipt = pages.get(pageOrdinal);
    return receipt !== undefined && isInsideCoveragePage(receipt, productRef.resourceId);
  });
};

/**
 * The staged members of every page are exactly the positives that page's receipt was issued for: none lost,
 * none added, none altered. Only a receipt issued for no positive seals with no member.
 */
const positivesUnchanged = (
  members: readonly GuestCoverageMember[],
  receipts: readonly GuestCoveragePageReceipt[],
): boolean => {
  const positivesByPage = new Map<number, GuestCoverageMember[]>();
  for (const member of members) {
    const positives = positivesByPage.get(member.pageOrdinal);
    if (positives === undefined) {
      positivesByPage.set(member.pageOrdinal, [member]);
    } else {
      positives.push(member);
    }
  }
  return receipts.every(
    ({ buildId, pageOrdinal, positivesDigest }) =>
      positivesDigest ===
      guestCoveragePagePositivesDigest({
        buildId,
        pageOrdinal,
        positives: positivesByPage.get(pageOrdinal) ?? [],
      }),
  );
};

const distinct = (keys: readonly string[]): boolean => new Set(keys).size === keys.length;

/**
 * Turn a staged build into the sealed owner record. A set is sealed only when every receipt and proof belongs
 * to this build, the page chain is the whole Catalog cover the worker named, every proof was staged inside a
 * receipted page, is an exact Catalog Product of the set tenant, is the only proof of its Product and is the
 * Assortment proof bound to that Product in this build, every page (also one that proved nothing) and every
 * proof was decided on the build's Catalog, policy, classification and slice basis, the members of every page
 * are exactly the positives its receipt was issued for, and all pages and proofs hold on one common interval.
 * That interval, never a later one, is the validity of the seal.
 */
export const sealGuestCoverageSet = Effect.fn('GuestCoverageBasis.sealGuestCoverageSet')(
  function* sealGuestCoverageSet(input: {
    readonly basis: GuestCoverageBuildBasis;
    readonly expected: GuestCoverageExpectedCover;
    readonly members: readonly GuestCoverageMember[];
    readonly receipts: readonly GuestCoveragePageReceipt[];
    readonly setId: GuestCoverageSetId;
  }) {
    const { basis, members, receipts } = input;
    const { tenantId } = basis.applicability;
    const requirements: readonly (readonly [boolean, GuestCoverageSealRejection])[] = [
      [[...receipts, ...members].every(({ buildId }) => buildId === basis.buildId), 'FOREIGN_BUILD'],
      [coversExpected(receipts, input.expected), COVER_INCOMPLETE],
      [stagedOnPages(members, receipts), 'UNSTAGED_PAGE'],
      [
        members.every(({ productRef }) => isCoverageProductRef(productRef) && productRef.tenantId === tenantId),
        'FOREIGN_PRODUCT',
      ],
      [distinct(members.map(({ productRef }) => coverageRefKey(productRef))), 'DUPLICATE_PRODUCT'],
      [members.every((member) => isGuestCoverageProofOf(member)), 'UNBOUND_PROOF'],
      [
        receipts.every((receipt) => receipt.catalogBasis === basis.catalogBasis && sharesBasis(basis, receipt)) &&
          members.every((member) => sharesBasis(basis, member)),
        'BASIS_MISMATCH',
      ],
      [positivesUnchanged(members, receipts), 'PAGE_POSITIVES_CHANGED'],
    ];
    const broken = requirements.find(([holds]) => !holds);
    if (broken !== undefined) {
      return yield* reject(broken[1]);
    }
    const interval = intersectCoverageIntervals([basis, ...receipts, ...members]);
    if (Option.isNone(interval)) {
      return yield* reject(NO_COMMON_INTERVAL);
    }
    const sealedBasis = { ...basis, ...interval.value };
    const digest = guestCoverageSetDigest({ basis: sealedBasis, members });
    const set: GuestCoverageSet = {
      applicability: basis.applicability,
      buildId: basis.buildId,
      catalogBasis: basis.catalogBasis,
      classificationBasis: basis.classificationBasis,
      digest,
      policyEpoch: basis.policyEpoch,
      setId: input.setId,
      sliceBasisKey: basis.sliceBasisKey,
      state: 'SEALED',
      validFrom: interval.value.validFrom,
      validUntil: interval.value.validUntil,
    };
    return set;
  },
);
