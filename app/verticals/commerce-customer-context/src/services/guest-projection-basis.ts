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
import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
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

export interface GuestProjectionBasisFacts {
  readonly evaluatedAt: DateTime.Utc;
  readonly market: GuestProjectionMarketFact;
  readonly registry: GuestProjectionRegistryFact;
  readonly tuple: GuestProjectionRequestedTuple;
}

const encodeKeyBasis = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Null]))),
);
const decodeTuple = Schema.decodeUnknownOption(GuestProjectionTupleSchema, GUEST_PROJECTION_BASIS_PARSE_OPTIONS);
const decodeRegistryUuid = Schema.decodeUnknownOption(Schema.String.check(Schema.isUUID()));
const decodeMaterialFacts = Schema.decodeUnknownEffect(GuestMaterialFactsSchema, GUEST_PROJECTION_BASIS_PARSE_OPTIONS);
const decodeOutcome = Schema.decodeUnknownEffect(
  GuestDiscoverySliceBasisOutcomeSchema,
  GUEST_PROJECTION_BASIS_PARSE_OPTIONS,
);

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
}: GuestMaterialFacts) {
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

const registryAnswersSlice = (registry: CurrentRegistryFact, slice: GuestProjectionTuple) =>
  registry.tenantId.toLowerCase() === slice.tenantId &&
  registry.storefrontAppId === slice.storefrontAppId &&
  registry.channel === slice.channel;

const marketAnswersSlice = (market: EligibleMarketFact, slice: GuestProjectionTuple) =>
  market.tenantId.toLowerCase() === slice.tenantId &&
  market.storefrontAppId === slice.storefrontAppId &&
  market.channel === slice.channel &&
  market.marketId === slice.marketId &&
  market.sellingLegalEntityId.toLowerCase() === slice.sellingLegalEntityId &&
  market.supportedLocales.includes(slice.languageTag);

const notApplicableOutcome: GuestDiscoverySliceBasisOutcome = { outcome: notApplicable };
const unavailableOutcome: GuestDiscoverySliceBasisOutcome = { outcome: unavailable, retryable: true };

/**
 * The material Guest tuple evaluator shared by live admission and the build read. It decides only
 * whether the exact tuple has a current owner basis; admitting a client stays with the caller's own
 * gate, so the outcome is never an admission.
 *
 * A request that can never be a Guest slice is not applicable. Both owners must answer for the exact
 * requested tuple at the evaluation instant, and the basis ends at the earlier owner boundary.
 */
export const assessGuestProjectionBasis = Effect.fn('GuestProjectionBasis.assess')(
  function* assessGuestProjectionBasis({ evaluatedAt, market, registry, tuple }: GuestProjectionBasisFacts) {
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

    const material = {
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
    // Owner data that cannot be keyed or does not satisfy the contract is unverifiable, never eligible.
    return yield* decodeMaterialFacts(material).pipe(
      Effect.flatMap(guestMaterialBasisKey),
      Effect.flatMap((basisKey) =>
        decodeOutcome({ basis: { ...material, basisKey }, outcome: 'ELIGIBLE_PROJECTION_BASIS' }),
      ),
      Effect.catchTags({
        PlatformError: () => Effect.succeed(unavailableOutcome),
        SchemaError: () => Effect.succeed(unavailableOutcome),
      }),
    );
  },
);
