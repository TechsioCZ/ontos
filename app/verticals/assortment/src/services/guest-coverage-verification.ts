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
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { Context, DateTime, Effect, Option, Schema } from 'effect';
import {
  checkCoverageEquivalence,
  GuestCoverageLiveContextSchema,
  GuestCoverageMemberSchema,
  GuestCoveragePresentedSealSchema,
  GuestCoverageProductRefSchema,
  GuestCoverageSetSchema,
} from '../../shared/domain/guest-coverage-set.ts';
import type { GuestCoverageEquivalence } from '../../shared/domain/guest-coverage-set.ts';
import { readDecisionSetFenceToken } from './decision-set-proof.ts';
import {
  GuestCoverageRepository,
  guestCoverageRepositoryForTransaction,
  readGuestCoverageSeal,
} from './guest-coverage-set.repository.ts';
import type { CoverageBuildRow, CoverageSealRow } from './guest-coverage-set.repository.ts';

export class GuestCoverageAdmissionUnavailable extends Schema.TaggedError<GuestCoverageAdmissionUnavailable>()(
  'GuestCoverageAdmissionUnavailable',
  {},
) {}

const UNVERIFIABLE: GuestCoverageEquivalence = { status: 'UNVERIFIABLE' };
const guestApplicability = { decisionPurpose: 'VISIBILITY', subjectClass: 'GUEST' } as const;
const ref = (tenantId: string, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const marketRef = (tenantId: string, marketId: string) =>
  ref(tenantId, 'commerce.market-catalog', 'commerce.market-catalog.market', marketId);

interface ActorScope {
  readonly legalEntityId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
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

const validity = (row: Pick<CoverageSealRow, 'validFrom' | 'validUntil'>) => ({
  validFrom: DateTime.fromDateUnsafe(row.validFrom),
  validUntil: DateTime.fromDateUnsafe(row.validUntil),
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
  build: Pick<
    CoverageBuildRow,
    'channel' | 'languageTag' | 'legalEntityId' | 'marketId' | 'storefrontAppId' | 'tenantId'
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

/** Read the policy fence and the bounded indexed join in the same seller-scoped transaction. */
export const readGuestCoverageVerificationSnapshot = Effect.fn('GuestCoverageVerification.snapshot')(function* snapshot(
  tx: ScopedTransactionExecutor,
  seal: GuestCoverageVerifyRequest['seal'],
  productIds: readonly string[],
) {
  const { tenantId } = tx.scope;
  const [repo, policyEpoch] = yield* Effect.all(
    [guestCoverageRepositoryForTransaction(tx), readDecisionSetFenceToken(tx)],
    { concurrency: 1 },
  );
  const joined = yield* readGuestCoverageSeal(seal, productIds).pipe(
    Effect.provideContext(Context.make(GuestCoverageRepository, repo)),
  );
  const operationTime = yield* DateTime.now;
  return { joined, operationTime, policyEpoch, tenantId };
});

type Snapshot = Effect.Success<ReturnType<typeof readGuestCoverageVerificationSnapshot>>;

/** Trusted bindings of the protected read, never fields on Search's request. */
interface VerificationOwnerReads<E> {
  readonly admit: (
    request: GuestStorefrontDiscoveryContextRequest,
  ) => Effect.Effect<GuestStorefrontDiscoveryContextResponse, E>;
  /** Fresh whole-tenant Catalog classification fence, using the same stamp as the coverage builder. */
  readonly classificationBasis: () => Effect.Effect<string, E>;
  readonly snapshot: (
    seal: GuestCoverageVerifyRequest['seal'],
    productIds: readonly string[],
  ) => Effect.Effect<Snapshot, E>;
}

const decodeSet = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageSetSchema));
const decodeMember = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageMemberSchema));
const decodeLive = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageLiveContextSchema));
const decodePresented = Schema.decodeUnknownEffect(Schema.toType(GuestCoveragePresentedSealSchema));
const decodeRequest = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageVerifyRequestSchema));
const decodeAdmissionRequest = Schema.decodeUnknownEffect(Schema.toType(GuestStorefrontDiscoveryContextRequestSchema));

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
  // Observe Catalog after admission and before the policy snapshot. An unchanged monotone
  // policy fence at the later snapshot establishes overlap at the Catalog observation.
  const [classificationBasis, snapshot] = yield* Effect.all(
    [
      owners.classificationBasis(),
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
    ...validity(seal),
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
            ...validity(row),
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
      Schema.decodeUnknownEffect(Schema.Array(Schema.toType(GuestCoverageProductRefSchema)))(input.productRefs),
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
    classificationBasis,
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
  return checkCoverageEquivalence({ live, members, presented, productRefs, set: Option.some(set) });
});
