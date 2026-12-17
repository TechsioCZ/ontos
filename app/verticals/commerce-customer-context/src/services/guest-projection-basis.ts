import {
  GUEST_PROJECTION_BASIS_PARSE_OPTIONS,
  GuestDiscoverySliceBasisOutcomeSchema,
  GuestMaterialFactsSchema,
  GuestProjectionTupleSchema,
} from '@app/commerce-customer-context-contracts/guest-projection-basis';
import type {
  GuestDiscoverySliceBasisOutcome,
  GuestMaterialFacts,
  GuestProjectionTuple,
} from '@app/commerce-customer-context-contracts/guest-projection-basis';
import {
  B2bDiscoverySliceBasisOutcomeSchema,
  B2bDiscoveryTupleSchema,
  B2bMaterialFactsSchema,
} from '@app/commerce-customer-context-contracts/b2b-discovery-basis';
import type {
  B2bDiscoverySliceBasisOutcome,
  B2bMaterialFacts,
} from '@app/commerce-customer-context-contracts/b2b-discovery-basis';
import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import type { CurrentStorefrontApplicationResponse } from '@app/storefront-registry-contracts/current-storefront-application';
import { DateTime, Effect, Option, Schema } from 'effect';
import { Hex } from 'effect/encoding';

const materialBasisKind = 'commerce.customer-context.guest-material-basis';
const notApplicable = 'NOT_APPLICABLE';
const unavailable = 'UNAVAILABLE';

/** The requested slice. Tenant and seller come from the verified caller, never from a payload. */
export interface GuestProjectionRequestedTuple {
  readonly channel: string;
  readonly languageTag: string;
  readonly marketId: string;
  readonly sellingLegalEntityId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

type OwnerFactAbsent = { readonly kind: typeof notApplicable } | { readonly kind: typeof unavailable };

/**
 * Storefront Registry: the active application itself, never a client binding. Identity and
 * `effectiveAt` are the values the owner returned, not the ones the caller asked for.
 * `storefrontApplicationId` is the application UUID the owner returned; a caller never supplies it.
 * `unchangedUntil` is the exclusive owner boundary after which `ownerRevision` may no longer be
 * current. The owner does not attest when the revision started, so no start is taken.
 */
export type GuestProjectionRegistryFact =
  | OwnerFactAbsent
  | {
      readonly channel: string;
      readonly effectiveAt: DateTime.Utc;
      readonly kind: 'CURRENT';
      readonly ownerRevision: string;
      readonly storefrontAppId: string;
      readonly storefrontApplicationId: string;
      readonly tenantId: string;
      readonly unchangedUntil?: DateTime.Utc;
    };

/**
 * Market Catalog: the exact eligible association of the requested Market at the requested
 * storefront, never a default choice. Identity and `effectiveAt` are the values the owner returned.
 * The association and definition revisions are the material version of the exact tuple;
 * `unchangedUntil` is the exclusive owner boundary of their eligibility. The owner returns its read
 * instant and that boundary only, never the start of the revisions. A stamp over a wider selection (all sellers, completeness of a
 * snapshot, default selection) is not part of this fact: it differs between the live read and the
 * build read of one unchanged tuple.
 */
export type GuestProjectionMarketFact =
  | OwnerFactAbsent
  | {
      readonly associationId: string;
      readonly associationRevision: number;
      readonly channel: string;
      readonly effectiveAt: DateTime.Utc;
      readonly kind: 'ELIGIBLE';
      readonly marketDefinitionRevisionId: string;
      readonly marketId: string;
      readonly sellingLegalEntityId: string;
      readonly storefrontAppId: string;
      readonly supportedLocales: readonly string[];
      readonly tenantId: string;
      readonly unchangedUntil?: DateTime.Utc;
    };

/**
 * The material Registry fact of a CURRENT application, the one mapping the live admission and the build read share,
 * so the two can never key one unchanged slice differently. Its end is the application's registered interval end.
 * The Registry's next applicability boundary decides how long an answer may be relied on, so it fences admission and
 * the build read; it is not a material fact of the slice.
 */
export const currentRegistryFact = (
  current: Extract<CurrentStorefrontApplicationResponse, { readonly outcome: 'CURRENT' }>,
  storefrontApplicationId: string,
): Extract<GuestProjectionRegistryFact, { readonly kind: 'CURRENT' }> => {
  const fact = {
    channel: current.requestedChannel,
    effectiveAt: DateTime.makeUnsafe(current.effectiveAt),
    kind: 'CURRENT',
    ownerRevision: current.ownerRevision,
    storefrontAppId: current.storefrontAppId,
    storefrontApplicationId,
    tenantId: current.tenantId,
  } as const;
  const { effectiveTo } = current.effectiveInterval;
  return effectiveTo === undefined ? fact : { ...fact, unchangedUntil: DateTime.makeUnsafe(effectiveTo) };
};

export interface GuestProjectionBasisFacts {
  readonly evaluatedAt: DateTime.Utc;
  readonly market: GuestProjectionMarketFact;
  readonly registry: GuestProjectionRegistryFact;
  readonly tuple: GuestProjectionRequestedTuple;
}

const encodeKeyBasis = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Null]))),
);
const strict = GUEST_PROJECTION_BASIS_PARSE_OPTIONS;
const decodeRegistryUuid = Schema.decodeUnknownOption(Schema.String.check(Schema.isUUID()));

/** How one Channel's slice is decoded and answered. Both share the evaluator and the material key. */
const guestSlice = {
  decodeMaterialFacts: Schema.decodeUnknownEffect(GuestMaterialFactsSchema, strict),
  decodeOutcome: Schema.decodeUnknownEffect(GuestDiscoverySliceBasisOutcomeSchema, strict),
  decodeTuple: Schema.decodeUnknownOption(GuestProjectionTupleSchema, strict),
};
const b2bSlice = {
  decodeMaterialFacts: Schema.decodeUnknownEffect(B2bMaterialFactsSchema, strict),
  decodeOutcome: Schema.decodeUnknownEffect(B2bDiscoverySliceBasisOutcomeSchema, strict),
  decodeTuple: Schema.decodeUnknownOption(B2bDiscoveryTupleSchema, strict),
};

/**
 * The stable key of a material basis: business dimensions, the Registry application UUID, exact-tuple
 * owner versions and the common exclusive end. No instant of a read enters it, so two differently timed
 * owner answers for one unchanged tuple give the same key.
 */
export const guestMaterialBasisKey = Effect.fn('GuestProjectionBasis.key')(function* guestMaterialBasisKey({
  interval,
  revisions,
  storefrontApplicationId,
  tuple,
}: GuestMaterialFacts | B2bMaterialFacts) {
  const encoded = yield* encodeKeyBasis([
    materialBasisKind,
    tuple.tenantId.toLowerCase(),
    tuple.sellingLegalEntityId.toLowerCase(),
    tuple.storefrontAppId,
    storefrontApplicationId.toLowerCase(),
    tuple.channel,
    tuple.marketId,
    tuple.languageTag,
    revisions.registryOwnerRevision,
    revisions.marketAssociationId,
    revisions.marketAssociationRevision,
    revisions.marketDefinitionRevisionId,
    interval.validUntil === undefined ? null : DateTime.formatIso(interval.validUntil),
  ]);
  const digest = yield* sha256Bytes(globalThis.crypto, new TextEncoder().encode(encoded), '5 seconds');
  return `v1:${Hex.encode(digest)}`;
});

const canonicalLanguageTag = (value: string) => {
  try {
    return Option.fromUndefinedOr(Intl.getCanonicalLocales(value).at(0));
  } catch {
    return Option.none<string>();
  }
};

const earlier = (left: DateTime.Utc | undefined, right: DateTime.Utc | undefined) => {
  if (left === undefined) {
    return right;
  }
  return right === undefined || DateTime.Order(left, right) <= 0 ? left : right;
};

/** An owner that calls the tuple current at or after its own exclusive end contradicts itself. */
const endsBefore = (unchangedUntil: DateTime.Utc | undefined, evaluatedAt: DateTime.Utc) =>
  unchangedUntil !== undefined && DateTime.Order(evaluatedAt, unchangedUntil) >= 0;

type CurrentRegistryFact = Extract<GuestProjectionRegistryFact, { readonly kind: 'CURRENT' }>;
type EligibleMarketFact = Extract<GuestProjectionMarketFact, { readonly kind: 'ELIGIBLE' }>;
type SliceTuple = Omit<GuestProjectionTuple, 'channel'> & { readonly channel: 'B2B' | 'B2C' };

const registryAnswersSlice = (registry: CurrentRegistryFact, slice: SliceTuple) =>
  registry.tenantId.toLowerCase() === slice.tenantId &&
  registry.storefrontAppId === slice.storefrontAppId &&
  registry.channel === slice.channel;

const marketAnswersSlice = (market: EligibleMarketFact, slice: SliceTuple) =>
  market.tenantId.toLowerCase() === slice.tenantId &&
  market.storefrontAppId === slice.storefrontAppId &&
  market.channel === slice.channel &&
  market.marketId === slice.marketId &&
  market.sellingLegalEntityId.toLowerCase() === slice.sellingLegalEntityId &&
  market.supportedLocales.includes(slice.languageTag);

const notApplicableOutcome = { outcome: notApplicable } as const;
const unavailableOutcome = { outcome: unavailable, retryable: true } as const;

/** The owner facts of an exact slice, in their wire spelling, before they are decoded for a Channel and keyed. */
type SliceMaterial = Omit<(typeof GuestMaterialFactsSchema)['Encoded'], 'tuple'> & { readonly tuple: SliceTuple };

type SliceAssessment =
  | typeof notApplicableOutcome
  | typeof unavailableOutcome
  | { readonly material: SliceMaterial; readonly outcome: 'MATERIAL' };

/**
 * The material slice evaluator shared by live admission and the build read, for the Guest B2C slice and the B2B slice
 * alike. It decides only whether the exact tuple has a current owner basis; admitting a client or a buyer stays with
 * the caller's own gate, so the outcome is never an admission.
 *
 * A request that can never be a slice of the Channel is not applicable. Both owners must answer for the exact
 * requested tuple at the evaluation instant, and the basis ends at the earlier owner boundary.
 */
const assessSliceBasis = (
  { evaluatedAt, market, registry, tuple }: GuestProjectionBasisFacts,
  decodeTuple: (input: GuestProjectionRequestedTuple) => Option.Option<SliceTuple>,
): SliceAssessment => {
  const requested = Option.flatMap(canonicalLanguageTag(tuple.languageTag), (languageTag) =>
    decodeTuple({ ...tuple, languageTag }),
  );
  if (Option.isNone(requested)) {
    return notApplicableOutcome;
  }
  const slice = {
    ...requested.value,
    sellingLegalEntityId: requested.value.sellingLegalEntityId.toLowerCase(),
    tenantId: requested.value.tenantId.toLowerCase(),
  };
  if (registry.kind === unavailable || (registry.kind === 'CURRENT' && market.kind === unavailable)) {
    return unavailableOutcome;
  }
  if (registry.kind !== 'CURRENT') {
    return notApplicableOutcome;
  }
  // A current application without its own readable UUID is unverifiable, never an owner negative.
  const storefrontApplicationId = decodeRegistryUuid(registry.storefrontApplicationId);
  if (Option.isNone(storefrontApplicationId)) {
    return unavailableOutcome;
  }
  if (market.kind !== 'ELIGIBLE') {
    return notApplicableOutcome;
  }
  // Owner answers for another instant prove nothing about this one, not even an absence.
  if (
    !DateTime.Equivalence(registry.effectiveAt, evaluatedAt) ||
    !DateTime.Equivalence(market.effectiveAt, evaluatedAt)
  ) {
    return unavailableOutcome;
  }
  // A positive answer outside the owner's own interval is unverifiable, never an owner negative.
  if (endsBefore(registry.unchangedUntil, evaluatedAt) || endsBefore(market.unchangedUntil, evaluatedAt)) {
    return unavailableOutcome;
  }
  if (!(registryAnswersSlice(registry, slice) && marketAnswersSlice(market, slice))) {
    return notApplicableOutcome;
  }
  const validUntil = earlier(registry.unchangedUntil, market.unchangedUntil);
  const material: SliceMaterial = {
    interval: validUntil === undefined ? {} : { validUntil: DateTime.formatIso(validUntil) },
    revisions: {
      marketAssociationId: market.associationId,
      marketAssociationRevision: market.associationRevision,
      marketDefinitionRevisionId: market.marketDefinitionRevisionId,
      registryOwnerRevision: registry.ownerRevision,
    },
    storefrontApplicationId: storefrontApplicationId.value.toLowerCase(),
    tuple: slice,
  };
  return { material, outcome: 'MATERIAL' };
};

/** The Guest B2C slice: only the public Guest class has a projection basis on B2C. */
export const assessGuestProjectionBasis = Effect.fn('GuestProjectionBasis.assess')(function* assessGuestProjectionBasis(
  facts: GuestProjectionBasisFacts,
) {
  const assessed = assessSliceBasis(facts, guestSlice.decodeTuple);
  if (assessed.outcome !== 'MATERIAL') {
    return assessed satisfies GuestDiscoverySliceBasisOutcome;
  }
  const { material } = assessed;
  // Owner data that cannot be keyed or does not satisfy the contract is unverifiable, never eligible.
  return yield* guestSlice.decodeMaterialFacts(material).pipe(
    Effect.flatMap(guestMaterialBasisKey),
    Effect.flatMap((basisKey) =>
      guestSlice.decodeOutcome({ basis: { ...material, basisKey }, outcome: 'ELIGIBLE_PROJECTION_BASIS' }),
    ),
    Effect.catchTags({
      PlatformError: () => Effect.succeed<GuestDiscoverySliceBasisOutcome>(unavailableOutcome),
      SchemaError: () => Effect.succeed<GuestDiscoverySliceBasisOutcome>(unavailableOutcome),
    }),
  );
});

/**
 * The B2B slice of a storefront, Market, seller and language. It names no Counterparty: which companies have a lane on
 * it is the enrolment, and whether a person may search for one is decided per request.
 */
export const assessB2bDiscoveryBasis = Effect.fn('GuestProjectionBasis.assessB2b')(function* assessB2bDiscoveryBasis(
  facts: GuestProjectionBasisFacts,
) {
  const assessed = assessSliceBasis(facts, b2bSlice.decodeTuple);
  if (assessed.outcome !== 'MATERIAL') {
    return assessed satisfies B2bDiscoverySliceBasisOutcome;
  }
  const { material } = assessed;
  return yield* b2bSlice.decodeMaterialFacts(material).pipe(
    Effect.flatMap(guestMaterialBasisKey),
    Effect.flatMap((basisKey) =>
      b2bSlice.decodeOutcome({ basis: { ...material, basisKey }, outcome: 'ELIGIBLE_PROJECTION_BASIS' }),
    ),
    Effect.catchTags({
      PlatformError: () => Effect.succeed<B2bDiscoverySliceBasisOutcome>(unavailableOutcome),
      SchemaError: () => Effect.succeed<B2bDiscoverySliceBasisOutcome>(unavailableOutcome),
    }),
  );
});
