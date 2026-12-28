import {
  GUEST_COVERAGE_PARSE_OPTIONS,
  GuestCoverageVerifyRequestSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import type { GuestCoverageVerifyRequest } from '@app/assortment-contracts/guest-discovery-coverage';
import { GuestStorefrontDiscoveryContextRequestSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type {
  GuestStorefrontDiscoveryContext,
  GuestStorefrontDiscoveryContextRequest,
  GuestStorefrontDiscoveryContextResponse,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { parseCatalogSearchBasisStamp } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { DateTime, Effect, Option, Result, Schema } from 'effect';
import {
  checkCoverageEquivalence,
  GuestCoverageLiveContextSchema,
  GuestCoverageMemberSchema,
  GuestCoveragePresentedSealSchema,
  GuestCoverageProductRefSchema,
  GuestCoverageSetSchema,
} from '../../shared/domain/guest-coverage-set.ts';
import type {
  GuestCoverageEquivalence,
  GuestCoverageLiveContext,
  GuestCoverageMember,
  GuestCoveragePresentedSeal,
  GuestCoverageSet,
} from '../../shared/domain/guest-coverage-set.ts';
import type { readGuestCoverageVerificationSnapshot } from './guest-coverage-verification-snapshot.ts';

export class GuestCoverageAdmissionUnavailable extends Schema.TaggedError<GuestCoverageAdmissionUnavailable>()(
  'GuestCoverageAdmissionUnavailable',
  {},
) {}

const UNVERIFIABLE: GuestCoverageEquivalence = { status: 'UNVERIFIABLE' };
const STALE: GuestCoverageEquivalence = { status: 'STALE' };
const guestApplicability = { decisionPurpose: 'VISIBILITY', subjectClass: 'GUEST' } as const;
const ref = (tenantId: string, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const marketRef = (tenantId: string, marketId: string) =>
  ref(tenantId, 'commerce.market-catalog', 'commerce.market-catalog.market', marketId);

export interface ActorScope {
  readonly legalEntityId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
  readonly trustedStorefrontResourceId?: string | undefined;
}

/** The storefront dimension is the Registry application UUID; its slug is checked separately. */
interface ApplicabilityIdentity {
  readonly channel: string;
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly storefrontApplicationId: string;
  readonly tenantId: string;
}

const applicability = (identity: ApplicabilityIdentity) => ({
  ...guestApplicability,
  channelRef: ref(identity.tenantId, 'commerce.channel', 'commerce.channel.channel', identity.channel),
  commerceMarketRef: marketRef(identity.tenantId, identity.marketId),
  sellingLegalEntityRef: ref(identity.tenantId, 'core.identity', 'core.identity.legal-entity', identity.legalEntityId),
  storefrontRef: ref(
    identity.tenantId,
    'commerce.storefront-registry',
    'commerce.storefront-registry.storefront-application',
    identity.storefrontApplicationId,
  ),
  tenantId: identity.tenantId,
});

const matchesAdmission = (
  admitted: GuestStorefrontDiscoveryContext,
  scope: ActorScope,
  input: GuestCoverageVerifyRequest,
) =>
  admitted.tenantId === scope.tenantId &&
  admitted.guestEvidence.evidenceRef.tenantId === scope.tenantId &&
  admitted.sellingLegalEntityId === scope.legalEntityId &&
  admitted.storefrontAppId === scope.storefrontAppId &&
  admitted.channel === input.channel &&
  admitted.languageTag === input.languageTag &&
  admitted.marketId === input.marketId;

const matchesBuild = (
  build: Readonly<
    Record<'channel' | 'languageTag' | 'legalEntityId' | 'marketId' | 'storefrontAppId' | 'tenantId', string>
  >,
  scope: ActorScope,
  input: GuestCoverageVerifyRequest,
) =>
  build.tenantId === scope.tenantId &&
  build.legalEntityId === scope.legalEntityId &&
  build.storefrontAppId === scope.storefrontAppId &&
  build.channel === input.channel &&
  build.languageTag === input.languageTag &&
  build.marketId === input.marketId;

const earlierBoundary = (left: DateTime.Utc | undefined, right: DateTime.Utc | undefined) => {
  if (left === undefined) {
    return right;
  }
  return right === undefined ? left : DateTime.min(left, right);
};

export type Snapshot = Effect.Success<ReturnType<typeof readGuestCoverageVerificationSnapshot>>;

/** How long after the oldest unapplied Catalog change a lane may still serve while the runner catches up. */
const CATCH_UP_BOUND = { minutes: 5 } as const;

/** Catalog's fence and its verdict on the presented basis. */
export interface CatalogFenceObservation {
  /**
   * Present only for a STALE basis whose unapplied impact suffix is complete and keyed: every impact names a Product
   * or a shared Category, Brand or Attribute Definition (or the classification counters that move beside them).
   * `productIds` are the presented Products any of them affects.
   */
  readonly catchUp?: {
    readonly oldestImpactAt: DateTime.Utc;
    readonly productIds: readonly GuestCoverageVerifyRequest['productRefs'][number]['resourceId'][];
  };
  readonly classificationBasis: string;
  readonly searchBasis: 'CURRENT' | 'STALE';
}

/** The presented stamp as Catalog's own basis, bound to the verified Tenant and the requested language. */
export const presentedCatalogBasis = (stamp: string, scope: ActorScope, languageTag: string) =>
  Result.getSuccess(parseCatalogSearchBasisStamp(stamp)).pipe(
    Option.filter((basis) => basis.tenantId === scope.tenantId && basis.locale === languageTag),
  );

/** Trusted bindings of the protected read, never fields on Search's request. */
interface VerificationOwnerReads<E> {
  readonly admit: (
    request: GuestStorefrontDiscoveryContextRequest,
  ) => Effect.Effect<GuestStorefrontDiscoveryContextResponse, E>;
  /**
   * Fresh whole-tenant Catalog classification fence, using the same stamp as the coverage builder, and Catalog's
   * verdict on the exact presented search basis, observed by Catalog at one owner instant.
   */
  readonly classificationFence: (
    expectedBasis: CatalogSearchBasis,
    productIds: readonly GuestCoverageVerifyRequest['productRefs'][number]['resourceId'][],
  ) => Effect.Effect<CatalogFenceObservation, E>;
  /**
   * Which of `productRefs` the live Guest policy of the slice `basis` names admits at `operationTime`, and the
   * committed policy generation that decided it (with the earliest later policy boundary, when one is scheduled).
   */
  readonly guestPolicy: (
    basis: NonNullable<GuestStorefrontDiscoveryContext['materialBasis']>,
    operationTime: DateTime.Utc,
    productRefs: readonly ProductRef[],
  ) => Effect.Effect<LiveGuestPolicy, E>;
  readonly snapshot: (
    seal: GuestCoverageVerifyRequest['seal'],
    productIds: readonly string[],
  ) => Effect.Effect<Snapshot, E>;
}

/** Assortment's own live Guest policy decision for presented Products. */
export interface LiveGuestPolicy {
  readonly eligibleProductIds: readonly string[];
  readonly policyEpoch: string;
  readonly validUntil: DateTime.Utc | undefined;
}

const decodeSet = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageSetSchema));
const decodeMember = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageMemberSchema));
const decodeLive = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageLiveContextSchema));
const decodePresented = Schema.decodeUnknownEffect(Schema.toType(GuestCoveragePresentedSealSchema));
const decodeRequest = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageVerifyRequestSchema));
const decodeAdmissionRequest = Schema.decodeUnknownEffect(Schema.toType(GuestStorefrontDiscoveryContextRequestSchema));

type ProductRef = typeof GuestCoverageProductRefSchema.Type;

/** What the live verification observed, beside the sealed set it is compared with. */
export interface CatchUpObservation {
  readonly fence: CatalogFenceObservation;
  readonly live: GuestCoverageLiveContext;
  readonly members: readonly GuestCoverageMember[];
  readonly presented: GuestCoveragePresentedSeal;
  readonly productRefs: readonly ProductRef[];
  /** The presented Products exactly as the request named them. */
  readonly requested: GuestCoverageVerifyRequest['productRefs'];
  readonly set: GuestCoverageSet;
}

/**
 * Whether a STALE seal can still be served while the runner catches up: a lagging Catalog only with a keyed impact
 * suffix, a moved policy only where the audience is decided live.
 */
const catchUpApplies = (
  fence: CatalogFenceObservation,
  catalogCatchingUp: boolean,
  policyMoved: boolean,
  decidesLive: boolean,
): boolean => (fence.searchBasis === 'STALE' ? catalogCatchingUp : policyMoved) && (!policyMoved || decidesLive);

/**
 * The answer for a seal that is STALE only because owners moved after it while the runner catches up. Two owners may
 * lag, each with its own way to tell which presented Products the unapplied change can touch. Those are dropped;
 * everything else about every served Product (admission, the sealed member proof, the slice basis) is still checked.
 *
 * Without `decideNow` the audience has no live policy decision: a set whose policy moved is STALE until it is sealed
 * again, and only a Catalog that alone lags is caught up.
 */
export const servingWhileCatchingUp = Effect.fnUntraced(function* servingWhileCatchingUp<E>(
  { fence, live, members, presented, productRefs, requested, set }: CatchUpObservation,
  decideNow?: (productRefs: readonly ProductRef[]) => Effect.Effect<LiveGuestPolicy, E>,
) {
  const catalogCatchingUp = fence.searchBasis === 'STALE' && fence.catchUp !== undefined;
  const policyMoved = live.policyEpoch !== set.policyEpoch;
  if (!catchUpApplies(fence, catalogCatchingUp, policyMoved, decideNow !== undefined)) {
    return STALE;
  }
  // Catalog: its search basis and, through the keyed suffix, its classification counters. Every classification move
  // since the seal is a ledger impact of that suffix, so the Products it touches are dropped and the others keep the
  // sealed classification.
  const rejected = new Set(fence.catchUp?.productIds);
  // Assortment: any policy write moves the tenant's decision-set generation, for example the rule and Binding that
  // publish a new Product. Each presented Product is decided again under the live policy; one it does not admit now
  // is dropped, so no hit outlives a revocation, and a newly admitted Product appears once the runner indexes it.
  const decided =
    policyMoved && decideNow !== undefined
      ? yield* decideNow(productRefs.filter(({ resourceId }) => !rejected.has(resourceId)))
      : undefined;
  if (decided !== undefined) {
    if (decided.policyEpoch !== live.policyEpoch) {
      return STALE;
    }
    const eligible = new Set(decided.eligibleProductIds);
    for (const { resourceId } of productRefs) {
      if (!eligible.has(resourceId)) {
        rejected.add(resourceId);
      }
    }
  }
  const sealedCatalog = {
    catalogSearchBasis: { ...live.catalogSearchBasis, verdict: 'CURRENT' as const },
    classificationBasis: set.classificationBasis,
  };
  const checked = checkCoverageEquivalence({
    live: catalogCatchingUp
      ? { ...live, ...sealedCatalog, policyEpoch: set.policyEpoch }
      : { ...live, policyEpoch: set.policyEpoch },
    members,
    presented,
    productRefs: productRefs.filter(({ resourceId }) => !rejected.has(resourceId)),
    set: Option.some(set),
  });
  if (checked.status !== 'CURRENT') {
    return checked;
  }
  // The Catalog window runs from the change Search has not applied yet, never from the (long-lived) seal. A Product
  // served under a moved policy was decided live, so the policy adds only its own next boundary.
  const catchUpEnd =
    fence.catchUp === undefined ? undefined : DateTime.add(fence.catchUp.oldestImpactAt, CATCH_UP_BOUND);
  if (catchUpEnd !== undefined && !DateTime.isLessThan(live.operationTime, catchUpEnd)) {
    return STALE;
  }
  const validUntil = earlierBoundary(earlierBoundary(checked.validUntil, catchUpEnd), decided?.validUntil);
  if (validUntil === undefined || !DateTime.isLessThan(checked.validFrom, validUntil)) {
    return STALE;
  }
  return {
    ...checked,
    rejectedProductRefs: requested.filter(({ resourceId }) => rejected.has(resourceId)),
    status: 'CATCHING_UP',
    validUntil,
  } as const;
});

/** Verify for the actual relayed actor; the only context accepted is a fresh Customer Context owner answer. */
export const verifyGuestCoverage = Effect.fn('GuestCoverageVerification.verify')(function* verify<E>(
  request: GuestCoverageVerifyRequest,
  scope: ActorScope,
  owners: VerificationOwnerReads<E>,
) {
  const input = yield* decodeRequest(request, GUEST_COVERAGE_PARSE_OPTIONS);
  if (input.productRefs.some(({ tenantId }) => tenantId !== scope.tenantId)) {
    return UNVERIFIABLE;
  }
  const selection = {
    channel: input.channel,
    languageTag: input.languageTag,
    storefrontAppId: scope.storefrontAppId,
    tenantId: scope.tenantId,
  };
  const admissionRequest = yield* decodeAdmissionRequest(
    input.requestedMarketId === undefined
      ? selection
      : {
          ...selection,
          marketId: input.requestedMarketId,
        },
    GUEST_COVERAGE_PARSE_OPTIONS,
  );
  const answer = yield* owners.admit(admissionRequest);
  if (answer.outcome === 'UNAVAILABLE') {
    return yield* new GuestCoverageAdmissionUnavailable({});
  }
  if (answer.outcome !== 'ADMITTED' || !matchesAdmission(answer.context, scope, input)) {
    return UNVERIFIABLE;
  }
  const admitted = answer.context;
  const material = admitted.materialBasis;
  if (
    material === undefined ||
    (scope.trustedStorefrontResourceId !== undefined &&
      material.storefrontApplicationId !== scope.trustedStorefrontResourceId) ||
    !matchesBuild(
      {
        channel: material.tuple.channel,
        languageTag: material.tuple.languageTag,
        legalEntityId: material.tuple.sellingLegalEntityId,
        marketId: material.tuple.marketId,
        storefrontAppId: material.tuple.storefrontAppId,
        tenantId: material.tuple.tenantId,
      },
      scope,
      input,
    )
  ) {
    return UNVERIFIABLE;
  }
  const expectedBasis = presentedCatalogBasis(input.seal.catalogBasis, scope, input.languageTag);
  if (Option.isNone(expectedBasis)) {
    return UNVERIFIABLE;
  }
  // Observe Catalog after admission and before the policy snapshot. An unchanged monotone
  // policy fence at the later snapshot establishes overlap at the Catalog observation.
  const [fence, snapshot] = yield* Effect.all(
    [
      owners.classificationFence(
        expectedBasis.value,
        input.productRefs.map(({ resourceId }) => resourceId),
      ),
      owners.snapshot(
        input.seal,
        input.productRefs.map(({ resourceId }) => resourceId),
      ),
    ],
    { concurrency: 1 },
  );
  if (
    snapshot.tenantId !== scope.tenantId ||
    snapshot.joined === undefined ||
    Option.isSome(snapshot.joined.build.counterpartyId) ||
    !matchesBuild(snapshot.joined.build, scope, input)
  ) {
    return UNVERIFIABLE;
  }
  const { joined, operationTime, policyEpoch } = snapshot;
  const { build, members: rows, seal } = joined;
  // The seal applies to the storefront application its immutable build persisted; the live side names the
  // application of the renewed Customer Context material. Neither is derived from the caller's scope.
  const record = {
    ...seal,
    applicability: applicability({
      channel: build.channel,
      legalEntityId: build.legalEntityId,
      marketId: build.marketId,
      storefrontApplicationId: build.storefrontApplicationId,
      tenantId: build.tenantId,
    }),
    state: 'SEALED',
  };
  const [set, members, productRefs, presented] = yield* Effect.all(
    [
      decodeSet(record),
      Effect.forEach(
        rows,
        (row) =>
          decodeMember({
            ...row,
            coverageRef: ref(
              row.tenantId,
              'commerce.assortment',
              'commerce.assortment.guest-coverage-proof',
              row.coverageRef,
            ),
            productRef: ref(row.tenantId, 'commerce.catalog', 'commerce.catalog.product', row.productRef),
          }),
        { concurrency: 1 },
      ),
      Schema.decodeUnknownEffect(GuestCoverageProductRefSchema.pipe(Schema.toType, Schema.Array))(input.productRefs),
      decodePresented(input.seal, GUEST_COVERAGE_PARSE_OPTIONS),
    ],
    { concurrency: 1 },
  );
  const nextApplicabilityBoundary = earlierBoundary(admitted.nextApplicabilityBoundary, material.interval.validUntil);
  const observed = {
    ...applicability({
      channel: admitted.channel,
      legalEntityId: admitted.sellingLegalEntityId,
      marketId: admitted.marketId,
      storefrontApplicationId: material.storefrontApplicationId,
      tenantId: admitted.tenantId,
    }),
    admittedAt: admitted.evaluatedAt,
    catalogSearchBasis: { stamp: input.seal.catalogBasis, verdict: fence.searchBasis },
    classificationBasis: fence.classificationBasis,
    operationTime,
    policyEpoch,
    sliceBasisKey: material.basisKey,
  };
  const bounded = nextApplicabilityBoundary === undefined ? observed : { ...observed, nextApplicabilityBoundary };
  const live = yield* decodeLive(
    input.requestedMarketId === undefined
      ? bounded
      : {
          ...bounded,
          requestedCommerceMarketRef: marketRef(scope.tenantId, input.requestedMarketId),
        },
  );
  const equivalence = checkCoverageEquivalence({ live, members, presented, productRefs, set: Option.some(set) });
  return equivalence.status === 'STALE'
    ? yield* servingWhileCatchingUp(
        { fence, live, members, presented, productRefs, requested: input.productRefs, set },
        (refs) => owners.guestPolicy(material, operationTime, refs),
      )
    : equivalence;
});
