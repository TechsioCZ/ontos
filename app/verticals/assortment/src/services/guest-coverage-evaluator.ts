import {
  CounterpartyCoverageBuildRequestSchema,
  CounterpartyCoverageSliceSchema,
} from '@app/assortment-contracts/counterparty-discovery-coverage';
import type { CounterpartyCoverageBuildRequest } from '@app/assortment-contracts/counterparty-discovery-coverage';
import {
  GUEST_COVERAGE_PARSE_OPTIONS,
  GuestCoverageBuildRejectionSchema,
  GuestCoverageBuildRequestSchema,
  GuestCoverageBuildResponseSchema,
  GuestCoverageSealSchema,
  GuestCoverageSliceSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import type {
  GuestCoverageBuildRejection,
  GuestCoverageBuildRequest,
  GuestCoverageBuildResponse,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  DiscoveryClassificationInactiveSchema,
  discoveryClassificationsMatchRequest,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type { DiscoveryClassificationObservation } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { Context, DateTime, Effect, Match, Option, Schema } from 'effect';

import {
  AssortmentGuestPurchaseContextSchema,
  AssortmentOwnerResourceRefSchema,
  AssortmentTrustedCommerceContextSchema,
  CatalogProductRefSchema,
} from '../../shared/domain/decision-contracts.ts';
import type { CatalogProductRef } from '../../shared/domain/decision-contracts.ts';
import {
  CoverageCounterpartyRefSchema,
  CoverageApplicabilitySchema,
  GuestCoverageMemberSchema,
  coverageCounterpartyRef,
  guestCoverageProofId,
  isCoverageIntervalCurrent,
} from '../../shared/domain/guest-coverage-set.ts';
import { discoveryClassificationFromObservation } from '../adapters/discovery-category-classification.ts';
import { GuestBuildOwnerUnavailable, isGuestBuildCatalogBasis } from '../adapters/guest-build-owner-calls.ts';
import type { CoverageSliceBasis, GuestBuildOwnerCalls } from '../adapters/guest-build-owner-calls.ts';
import { audienceOfColumns, coverageSliceColumns, sameCoverageSlice } from './coverage-audience.ts';
import type { CoverageAudience, CoverageBuildRequest, CoverageSlice } from './coverage-audience.ts';
import type { DecisionSetReadTransaction } from './decision-set-reader.ts';
import {
  decideGuestVisibilityNow,
  evaluateCounterpartyBuildBatch,
  evaluateGuestBuildBatch,
  readCounterpartyPolicyValidity,
  readCounterpartyDecisionSetSnapshot,
  readGuestPolicyValidity,
} from './discovery-build-decisions.ts';
import type { CounterpartyPolicyContext, GuestBuildProduct, GuestPolicyContext } from './discovery-build-decisions.ts';
import { publishedGuestCoverageRejection } from './guest-coverage-basis.ts';
import type { GuestCoverageBuildBasis } from './guest-coverage-basis.ts';
import {
  GuestCoverageRepository,
  guestCoverageRepositoryForTransaction,
  readGuestCoverageSeal,
} from './guest-coverage-set.repository.ts';
import type { CoverageBuildRow, CoverageMemberRow, CoverageSealRow } from './guest-coverage-set.repository.ts';
import {
  beginGuestCoverage,
  patchGuestCoverage,
  sealGuestCoverage,
  stageGuestCoveragePage,
} from './guest-coverage-stage.ts';

class GuestBuildRejected extends Schema.TaggedError<GuestBuildRejected>()('GuestBuildRejected', {
  reason: GuestCoverageBuildRejectionSchema,
}) {}

const BASIS_CHANGED = 'BASIS_CHANGED';
const BUILD_INCONSISTENT = 'BUILD_INCONSISTENT';
const BUILD_UNKNOWN = 'BUILD_UNKNOWN';
const CLASSIFICATION_UNAVAILABLE = 'CLASSIFICATION_UNAVAILABLE';
const POLICY_UNAVAILABLE = 'POLICY_UNAVAILABLE';
const STAGED = 'STAGED';
const SEALED = 'SEALED';
const UNVERIFIABLE = { outcome: 'UNVERIFIABLE', step: 'STATUS' } as const;
const STALE = { outcome: 'STALE', step: 'STATUS' } as const;

const reject = (reason: GuestCoverageBuildRejection) => new GuestBuildRejected({ reason });

/** The policy context of a slice, tagged with the audience whose policy decides it. */
type SlicePolicy =
  | { readonly audience: 'COUNTERPARTY'; readonly context: CounterpartyPolicyContext }
  | { readonly audience: 'GUEST'; readonly context: GuestPolicyContext };

/** The decisions of one build page and the policy generation and window they were made under. */
interface CoverageBuildBatch {
  readonly decisions: readonly { readonly outcome: string; readonly productRef: CatalogProductRef }[];
  readonly policyEpoch: string;
  readonly validUntil: DateTime.Utc | undefined;
}

/** The decisions of one build page under the policy of the slice's own audience. */
const evaluateCoverageBuildBatch = (
  transaction: DecisionSetReadTransaction,
  policy: SlicePolicy,
  products: readonly GuestBuildProduct[],
): Effect.Effect<CoverageBuildBatch, Effect.Error<ReturnType<typeof evaluateGuestBuildBatch>>> =>
  policy.audience === 'COUNTERPARTY'
    ? evaluateCounterpartyBuildBatch(transaction, policy.context, products)
    : evaluateGuestBuildBatch(transaction, policy.context, products);

/** The policy generation and window of the slice's own audience, also for an empty Catalog cover. */
const readCoveragePolicyValidity = (
  transaction: DecisionSetReadTransaction,
  policy: SlicePolicy,
): Effect.Effect<Omit<CoverageBuildBatch, 'decisions'>, Effect.Error<ReturnType<typeof readGuestPolicyValidity>>> =>
  policy.audience === 'COUNTERPARTY'
    ? readCounterpartyPolicyValidity(transaction, policy.context)
    : readGuestPolicyValidity(transaction, policy.context);
const rejectWith = (reason: GuestCoverageBuildRejection) => () => reject(reason);

type Request<Step extends CoverageBuildRequest['step']> = Extract<CoverageBuildRequest, { step: Step }>;
type ProductRefs = Request<'PAGE'>['productRefs'];
type RepositoryFactory = typeof guestCoverageRepositoryForTransaction;
type StoreFailure = Effect.Error<ReturnType<RepositoryFactory>>;

/** Opens one seller-scoped local transaction; the build read binds it to `context.transaction`. */
export type GuestBuildTransact<Transaction = ScopedTransactionExecutor> = <A, E>(
  work: (transaction: Transaction) => Effect.Effect<A, E>,
) => Effect.Effect<A, E | GuestBuildOwnerUnavailable>;

/** The coverage repository of exactly one transaction. */
export type GuestBuildRepositoryFor<Transaction> = (
  transaction: Transaction,
) => Effect.Effect<Effect.Success<ReturnType<RepositoryFactory>>, StoreFailure>;

/**
 * Exclusive wire and storage cap when neither the policy snapshot nor Customer Context supplies an end.
 * Live verification still checks the owner stamps.
 */
const OPEN_END = DateTime.makeUnsafe('9999-12-31T23:59:59.999Z');

const earliest = (policyEnd: DateTime.Utc | undefined, sliceEnd: DateTime.Utc | undefined): DateTime.Utc => {
  if (policyEnd === undefined) {
    return sliceEnd ?? OPEN_END;
  }
  return sliceEnd === undefined || DateTime.isLessThan(policyEnd, sliceEnd) ? policyEnd : sliceEnd;
};

const sameEnd = (left: DateTime.Utc | undefined, right: DateTime.Utc | undefined): boolean =>
  left === undefined || right === undefined ? left === right : DateTime.Equivalence(left, right);

const ownerRef = (tenantId: string, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});

const customerContextModule = 'commerce.customer-context';

/**
 * The slice dimensions exactly as Customer Context attested them, never as a caller wrote them. The storefront is
 * the Storefront Registry application UUID of the owner material; the app slug only selects the slice.
 */
type GuestSliceIdentity = Pick<CoverageSliceBasis, 'basisKey' | 'storefrontApplicationId'> & {
  readonly tuple: Pick<CoverageSliceBasis['tuple'], 'channel' | 'marketId' | 'sellingLegalEntityId' | 'tenantId'>;
};

const sliceRefs = ({ storefrontApplicationId, tuple }: GuestSliceIdentity) => ({
  channelRef: ownerRef(tuple.tenantId, 'commerce.channel', 'commerce.channel.channel', tuple.channel),
  commerceMarketRef: ownerRef(
    tuple.tenantId,
    'commerce.market-catalog',
    'commerce.market-catalog.market',
    tuple.marketId,
  ),
  sellingLegalEntityRef: ownerRef(
    tuple.tenantId,
    'core.identity',
    'core.identity.legal-entity',
    tuple.sellingLegalEntityId,
  ),
  storefrontRef: ownerRef(
    tuple.tenantId,
    'commerce.storefront-registry',
    'commerce.storefront-registry.storefront-application',
    storefrontApplicationId,
  ),
});

const SliceTrustedContextSchema = Schema.Struct({
  ...AssortmentTrustedCommerceContextSchema.fields,
  commerceMarketRef: AssortmentOwnerResourceRefSchema,
  storefrontRef: AssortmentOwnerResourceRefSchema,
});
const GuestBuildPolicyContextSchema = Schema.toType(
  Schema.Struct({ subject: AssortmentGuestPurchaseContextSchema, trustedContext: SliceTrustedContextSchema }),
);
const decodePolicyContext = Schema.decodeUnknownEffect(GuestBuildPolicyContextSchema);
const CounterpartyBuildPolicyContextSchema = Schema.toType(
  Schema.Struct({
    subject: Schema.Struct({
      kind: Schema.Literal('IDENTIFIED'),
      subject: Schema.Struct({ counterpartyRef: CoverageCounterpartyRefSchema, kind: Schema.Literal('COUNTERPARTY') }),
    }),
    trustedContext: SliceTrustedContextSchema,
  }),
);
const decodeCounterpartyPolicyContext = Schema.decodeUnknownEffect(CounterpartyBuildPolicyContextSchema);
const decodeApplicability = Schema.decodeUnknownEffect(Schema.toType(CoverageApplicabilitySchema));
const decodeSliceBasisKey = Schema.decodeUnknownEffect(GuestCoverageSealSchema.fields.sliceBasisKey);
const decodeMember = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageMemberSchema));
const decodeProductRef = Schema.decodeUnknownEffect(CatalogProductRefSchema);
const decodeSeal = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageSealSchema));
const decodeGuestSlice = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageSliceSchema));
const decodeCounterpartySlice = Schema.decodeUnknownEffect(Schema.toType(CounterpartyCoverageSliceSchema));
const decodeGuestRequest = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageBuildRequestSchema));
const decodeCounterpartyRequest = Schema.decodeUnknownEffect(Schema.toType(CounterpartyCoverageBuildRequestSchema));
/** A request of one audience never decodes as the other's: each audience has its own exact wire. */
const decodeRequest = (
  audience: CoverageAudience,
  request: CoverageBuildRequest,
): Effect.Effect<CoverageBuildRequest, Schema.SchemaError> =>
  audience === 'GUEST'
    ? decodeGuestRequest(request, GUEST_COVERAGE_PARSE_OPTIONS)
    : decodeCounterpartyRequest(request, GUEST_COVERAGE_PARSE_OPTIONS);
const decodeResponse = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageBuildResponseSchema));
const isInactive = Schema.is(DiscoveryClassificationInactiveSchema);

/**
 * The Guest policy context of one slice at `operationAt`: the slice dimensions as the owner attested them, and the
 * Customer Context material basis as the Guest evidence (a build has no Guest admission, and no policy reads it).
 */
const guestPolicyContext = (slice: GuestSliceIdentity, operationAt: DateTime.Utc) => {
  const { tenantId } = slice.tuple;
  return decodePolicyContext({
    subject: {
      guestEvidence: {
        evidenceRef: ownerRef(
          tenantId,
          customerContextModule,
          'commerce.customer-context.guest-material-basis',
          slice.basisKey,
        ),
        ownerModuleId: customerContextModule,
      },
      kind: 'GUEST_PURCHASE_CONTEXT',
    },
    trustedContext: { ...sliceRefs(slice), operationTime: operationAt, tenantId },
  }).pipe(Effect.map((context): GuestPolicyContext => context));
};

/**
 * The policy context of one slice at `operationAt` for its own audience: the Guest of the slice, or the one identified
 * Counterparty of the slice, with the slice dimensions exactly as the owner attested them.
 */
const slicePolicyContext = (
  slice: GuestSliceIdentity,
  counterpartyId: string | null,
  operationAt: DateTime.Utc,
): Effect.Effect<SlicePolicy, Schema.SchemaError> => {
  if (counterpartyId === null) {
    return guestPolicyContext(slice, operationAt).pipe(
      Effect.map((context): SlicePolicy => ({ audience: 'GUEST', context })),
    );
  }
  const { tenantId } = slice.tuple;
  return decodeCounterpartyPolicyContext({
    subject: {
      kind: 'IDENTIFIED',
      subject: { counterpartyRef: coverageCounterpartyRef(tenantId, counterpartyId), kind: 'COUNTERPARTY' },
    },
    trustedContext: { ...sliceRefs(slice), operationTime: operationAt, tenantId },
  }).pipe(Effect.map((context): SlicePolicy => ({ audience: 'COUNTERPARTY', context })));
};

/** The applicability every proof of one slice is bound to: its audience and its attested dimensions. */
const sliceApplicability = (slice: GuestSliceIdentity, counterpartyId: string | null) => {
  const { tenantId } = slice.tuple;
  const dimensions = { ...sliceRefs(slice), decisionPurpose: 'VISIBILITY', tenantId };
  return decodeApplicability(
    counterpartyId === null
      ? { ...dimensions, subjectClass: 'GUEST' }
      : {
          ...dimensions,
          counterpartyRef: coverageCounterpartyRef(tenantId, counterpartyId),
          subjectClass: 'COUNTERPARTY',
        },
  );
};

/**
 * Everything the build derives from the Customer Context basis it obtained itself: the Guest policy context of
 * the slice, the applicability every proof is bound to, the slice key and the end of the material interval.
 */
const sliceBases = Effect.fn('GuestCoverageEvaluator.sliceBases')(function* sliceBases(
  basis: CoverageSliceBasis,
  counterpartyId: string | null,
  operationAt: DateTime.Utc,
) {
  const [policy, applicability, sliceBasisKey] = yield* Effect.all(
    [
      slicePolicyContext(basis, counterpartyId, operationAt),
      sliceApplicability(basis, counterpartyId),
      decodeSliceBasisKey(basis.basisKey),
    ],
    { concurrency: 1 },
  ).pipe(Effect.mapError(rejectWith(BUILD_INCONSISTENT)));
  return {
    applicability,
    policy,
    sliceBasisKey,
    sliceEnd: basis.interval.validUntil,
    storefrontApplicationId: basis.storefrontApplicationId,
  };
});
type SliceBases = Effect.Success<ReturnType<typeof sliceBases>>;

/**
 * Which of `productRefs` the Guest policy of the slice admits at `operationAt`, decided under the same Guest policy
 * context a build of that slice uses (`decideGuestVisibilityNow`). The slice is either the Customer Context basis a
 * verification obtained or the stored build of a seal, which carries the same dimensions and basis key.
 */
export const decideSliceVisibilityNow = Effect.fn('GuestCoverageEvaluator.decideSliceVisibilityNow')(
  function* decideSliceVisibilityNow(
    transaction: DecisionSetReadTransaction,
    slice: GuestSliceIdentity,
    operationAt: DateTime.Utc,
    productRefs: readonly CatalogProductRef[],
  ) {
    const context = yield* guestPolicyContext(slice, operationAt).pipe(Effect.mapError(rejectWith(BUILD_INCONSISTENT)));
    return yield* decideGuestVisibilityNow(transaction, context, productRefs);
  },
);

/** Every possible positive must be covered by an exact Product ALLOW in the immutable publication.
 * Boundaries can narrow this population, never add to it. Refuse open-ended or unclassified selectors. */
export const decideCompanyPublication = Effect.fn('GuestCoverageEvaluator.decideCompanyPublication')(
  function* decideCompanyPublication(
    transaction: DecisionSetReadTransaction,
    slice: CoverageSliceBasis,
    counterpartyId: string,
    operationAt: DateTime.Utc,
    productRefs: readonly CatalogProductRef[],
  ) {
    const policy = yield* slicePolicyContext(slice, counterpartyId, operationAt);
    if (policy.audience !== 'COUNTERPARTY') {
      return Option.none();
    }
    const { candidates, decideProduct, policyEpoch, validUntil } = yield* readCounterpartyDecisionSetSnapshot(
      transaction,
      policy.context,
    );
    const published = new Set<string>(productRefs.map(({ resourceId }) => resourceId));
    if (
      candidates.some(
        ({ effect, selector }) =>
          selector.kind !== 'PRODUCT' ||
          selector.productRef.tenantId !== slice.tuple.tenantId ||
          (effect === 'ALLOW' && !published.has(selector.productRef.resourceId)),
      )
    ) {
      return Option.none();
    }
    const decisions = yield* Effect.forEach(productRefs, (product) => decideProduct(product), { concurrency: 1 });
    if (decisions.some(({ outcome }) => outcome === 'UNESTABLISHED')) {
      return Option.none();
    }
    return Option.some({
      eligibleProductIds: decisions.flatMap(({ outcome, productRef }) =>
        outcome === 'ELIGIBLE' ? [productRef.resourceId] : [],
      ),
      policyEpoch,
      validUntil,
    });
  },
);

interface Environment {
  /** The one audience the entrypoint builds for; a build of the other audience is unknown to it. */
  readonly audience: CoverageAudience;
  readonly isCatalogBasis: (stamp: string) => boolean;
  readonly operationAt: DateTime.Utc;
  readonly owners: GuestBuildOwnerCalls;
  /** One local transaction whose coverage repository is the one of exactly that transaction. */
  readonly store: <A, E>(
    work: (transaction: DecisionSetReadTransaction) => Effect.Effect<A, E, GuestCoverageRepository>,
  ) => Effect.Effect<A, E | StoreFailure | GuestBuildOwnerUnavailable>;
  readonly transact: GuestBuildTransact<DecisionSetReadTransaction>;
}

const eligibleSlice = Effect.fn('GuestCoverageEvaluator.eligibleSlice')(function* eligibleSlice(
  env: Environment,
  slice: CoverageSlice,
) {
  const sliceAnswer = yield* env.owners.sliceBasis(slice);
  return yield* Match.valueTags(sliceAnswer, {
    ELIGIBLE: ({ basis }) => Effect.succeed(basis),
    NOT_APPLICABLE: () => Effect.fail(reject('SLICE_NOT_APPLICABLE')),
  });
});

const eligibleBases = (env: Environment, slice: CoverageSlice) =>
  eligibleSlice(env, slice).pipe(
    Effect.flatMap((basis) => sliceBases(basis, coverageSliceColumns(slice).counterpartyId, env.operationAt)),
  );

/** The stored slice of a build of the entrypoint's own audience; a build of the other audience is unknown here. */
const storedSlice = Effect.fn('GuestCoverageEvaluator.storedSlice')(function* storedSlice(
  env: Environment,
  build: CoverageBuildRow,
) {
  if (audienceOfColumns(build) !== env.audience) {
    return yield* reject(BUILD_UNKNOWN);
  }
  const columns = {
    channel: build.channel,
    languageTag: build.languageTag,
    marketId: build.marketId,
    storefrontAppId: build.storefrontAppId,
  };
  const decoded: Effect.Effect<CoverageSlice, Schema.SchemaError> =
    build.counterpartyId === null
      ? decodeGuestSlice(columns)
      : decodeCounterpartySlice({ ...columns, counterpartyId: build.counterpartyId });
  return yield* decoded.pipe(Effect.mapError(rejectWith(BUILD_INCONSISTENT)));
});

/** The stored build and the fresh owner material name the same Storefront Registry application. */
const sameApplication = (build: Pick<CoverageBuildRow, 'storefrontApplicationId'>, bases: SliceBases) =>
  build.storefrontApplicationId === bases.storefrontApplicationId;

/** Coverage of one application never continues under another application behind the same slug. */
const requireSameApplication = (build: Pick<CoverageBuildRow, 'storefrontApplicationId'>, bases: SliceBases) =>
  sameApplication(build, bases) ? Effect.void : Effect.fail(reject(BASIS_CHANGED));

interface ClassifiedPart {
  readonly classificationBasis: Option.Option<string>;
  readonly observations: readonly DiscoveryClassificationObservation[];
  readonly products: readonly GuestBuildProduct[];
}

const EMPTY_PART: ClassifiedPart = { classificationBasis: Option.none(), observations: [], products: [] };

/**
 * One OBSERVE for the part, at the build operation instant. Only Products Catalog answered with an observation
 * are classified and evaluated; an INACTIVE Product gets no proof. An answer that does not answer the request,
 * an unavailable one, or a batch on two classification revisions leaves the part unclassified.
 */
const classifyPart = Effect.fn('GuestCoverageEvaluator.classifyPart')(function* classifyPart(
  env: Environment,
  productRefs: ProductRefs,
) {
  if (productRefs.length === 0) {
    return EMPTY_PART;
  }
  const observed = yield* env.owners.observe(env.operationAt, productRefs);
  if (!discoveryClassificationsMatchRequest({ _tag: 'OBSERVE', effectiveAt: env.operationAt, productRefs }, observed)) {
    return yield* reject(CLASSIFICATION_UNAVAILABLE);
  }
  const answers = yield* Match.valueTags(observed, {
    OBSERVED: ({ observations }) => Effect.succeed(observations),
    UNAVAILABLE: () => Effect.fail(reject(CLASSIFICATION_UNAVAILABLE)),
  });
  const observations = answers.flatMap((item) => (isInactive(item) ? [] : [item]));
  const revisions = new Set(observations.map(({ completeness }) => completeness.ownerRevision));
  if (revisions.size > 1) {
    return yield* reject(CLASSIFICATION_UNAVAILABLE);
  }
  const products = yield* Effect.forEach(
    observations,
    Effect.fnUntraced(function* classified(observation) {
      const productRef = yield* decodeProductRef(observation.productRef);
      const categoryClassification = yield* discoveryClassificationFromObservation(
        observation,
        productRef,
        env.operationAt,
      );
      const product: GuestBuildProduct = { categoryClassification, productRef };
      return product;
    }),
    { concurrency: 1 },
  ).pipe(Effect.mapError(rejectWith(CLASSIFICATION_UNAVAILABLE)));
  const part: ClassifiedPart = {
    classificationBasis: Option.fromUndefinedOr([...revisions][0]),
    observations,
    products,
  };
  return part;
});

const readClassificationFence = Effect.fn('GuestCoverageEvaluator.readClassificationFence')(
  function* readClassificationFence(env: Environment) {
    const answer = yield* env.owners.observeFence();
    return yield* Match.valueTags(answer, {
      FENCE_OBSERVED: ({ classificationBasis }) => Effect.succeed(classificationBasis),
      UNAVAILABLE: () => Effect.fail(reject(CLASSIFICATION_UNAVAILABLE)),
    });
  },
);

/** A stored stamp constrains continuity but cannot attest a part without observations. */
const partClassificationBasis = Effect.fn('GuestCoverageEvaluator.partClassificationBasis')(
  function* partClassificationBasis(env: Environment, part: ClassifiedPart, previousBasis?: string) {
    if (Option.isSome(part.classificationBasis)) {
      return part.classificationBasis.value;
    }
    const classificationBasis = yield* readClassificationFence(env);
    if (previousBasis !== undefined && classificationBasis !== previousBasis) {
      return yield* reject(BASIS_CHANGED);
    }
    return classificationBasis;
  },
);

interface StagedPart {
  readonly buildId: GuestCoverageBuildBasis['buildId'];
  readonly catalogBasis: string;
  readonly classificationBasis: string;
  readonly ordinal: number;
  readonly part: ClassifiedPart;
  readonly slice: CoverageSlice;
}

interface Evaluation {
  readonly basis: GuestCoverageBuildBasis;
  readonly positives: readonly Effect.Success<ReturnType<typeof decodeMember>>[];
}

/** The second reading of the slice basis and of every classification observed for the part. */
const recheckOwnerStamps = Effect.fn('GuestCoverageEvaluator.recheckOwnerStamps')(function* recheckOwnerStamps(
  env: Environment,
  bases: SliceBases,
  input: StagedPart,
) {
  const again = yield* env.owners.sliceBasis(input.slice);
  const unchangedSlice = Match.valueTags(again, {
    ELIGIBLE: ({ basis }) =>
      basis.basisKey === bases.sliceBasisKey && basis.storefrontApplicationId === bases.storefrontApplicationId,
    NOT_APPLICABLE: () => false,
  });
  if (!unchangedSlice) {
    return yield* reject(BASIS_CHANGED);
  }
  if (input.part.observations.length === 0) {
    const classificationBasis = yield* readClassificationFence(env);
    if (classificationBasis !== input.classificationBasis) {
      return yield* reject(BASIS_CHANGED);
    }
    return yield* Effect.void;
  }
  const verdict = yield* env.owners.verify(input.part.observations);
  return yield* Match.valueTags(verdict, {
    CURRENT: () => Effect.void,
    STALE: () => Effect.fail(reject(BASIS_CHANGED)),
    UNAVAILABLE: () => Effect.fail(reject(CLASSIFICATION_UNAVAILABLE)),
  });
});

const positivesOf = (
  env: Environment,
  bases: SliceBases,
  input: StagedPart,
  batch: CoverageBuildBatch,
  validUntil: DateTime.Utc,
) =>
  Effect.forEach(
    batch.decisions.flatMap((decision) => (decision.outcome === 'ELIGIBLE' ? [decision.productRef] : [])),
    (productRef) =>
      decodeMember({
        buildId: input.buildId,
        classificationBasis: input.classificationBasis,
        coverageRef: ownerRef(
          productRef.tenantId,
          'commerce.assortment',
          'commerce.assortment.guest-coverage-proof',
          guestCoverageProofId(input.buildId, productRef.resourceId),
        ),
        pageOrdinal: input.ordinal,
        policyEpoch: batch.policyEpoch,
        productRef,
        sliceBasisKey: bases.sliceBasisKey,
        validFrom: env.operationAt,
        validUntil,
      }),
    { concurrency: 1 },
  ).pipe(Effect.mapError(rejectWith(BUILD_INCONSISTENT)));

/**
 * Policy work outside any owner call, then every stamp again, then staging under the decision-set fence.
 * (A) evaluates the observed Products under one policy epoch. Between the transactions the slice basis and the
 * observed classifications are read again. (B) takes the fence, requires the same epoch and boundary as (A)
 * and stages in the same transaction, so a page whose stamps moved during policy work is never staged.
 */
const evaluateAndStage = Effect.fn('GuestCoverageEvaluator.evaluateAndStage')(function* evaluateAndStage<A, E>(
  env: Environment,
  bases: SliceBases,
  input: StagedPart,
  stage: (evaluation: Evaluation) => Effect.Effect<A, E, GuestCoverageRepository>,
) {
  const [batch] = yield* Effect.all(
    [
      env.transact((transaction) =>
        evaluateCoverageBuildBatch(transaction, bases.policy, input.part.products).pipe(
          Effect.mapError(rejectWith(POLICY_UNAVAILABLE)),
        ),
      ),
      recheckOwnerStamps(env, bases, input),
    ],
    { concurrency: 1 },
  );
  const validUntil = earliest(batch.validUntil, bases.sliceEnd);
  if (!DateTime.isLessThan(env.operationAt, validUntil)) {
    return yield* reject(BASIS_CHANGED);
  }
  const basis: GuestCoverageBuildBasis = {
    applicability: bases.applicability,
    buildId: input.buildId,
    catalogBasis: input.catalogBasis,
    classificationBasis: input.classificationBasis,
    policyEpoch: batch.policyEpoch,
    sliceBasisKey: bases.sliceBasisKey,
    validFrom: env.operationAt,
    validUntil,
  };
  const positives = yield* positivesOf(env, bases, input, batch, validUntil);
  return yield* env.store(
    Effect.fn('GuestCoverageEvaluator.stageUnderFence')(function* stageUnderFence(
      transaction: DecisionSetReadTransaction,
    ) {
      const validity = yield* readCoveragePolicyValidity(transaction, bases.policy).pipe(
        Effect.mapError(rejectWith(POLICY_UNAVAILABLE)),
      );
      if (validity.policyEpoch !== batch.policyEpoch || !sameEnd(validity.validUntil, batch.validUntil)) {
        return yield* reject(BASIS_CHANGED);
      }
      return yield* stage({ basis, positives });
    }),
  );
});

/** The staged Products in the order the request named them. */
const includedRefs = (productRefs: ProductRefs, included: readonly CoverageMemberRow[]) => {
  const ids = new Set(included.map(({ productRef }) => productRef));
  return productRefs.filter(({ resourceId }) => ids.has(resourceId));
};

const publishedSeal = (row: CoverageSealRow) =>
  decodeSeal({
    catalogBasis: row.catalogBasis,
    classificationBasis: row.classificationBasis,
    digest: row.digest,
    policyEpoch: row.policyEpoch,
    setId: row.setId,
    sliceBasisKey: row.sliceBasisKey,
    validFrom: DateTime.fromDateUnsafe(row.validFrom),
    validUntil: DateTime.fromDateUnsafe(row.validUntil),
  });

const respond = (response: GuestCoverageBuildResponse) =>
  decodeResponse(response).pipe(Effect.mapError(rejectWith(BUILD_INCONSISTENT)));

const begin = Effect.fn('GuestCoverageEvaluator.begin')(function* begin(env: Environment, request: Request<'BEGIN'>) {
  const basis = yield* eligibleSlice(env, request.slice);
  const row = yield* env.store(() =>
    beginGuestCoverage(request, { basisKey: basis.basisKey, storefrontApplicationId: basis.storefrontApplicationId }),
  );
  const sliceBasisKey = yield* decodeSliceBasisKey(row.sliceBasisKey).pipe(
    Effect.mapError(rejectWith(BUILD_INCONSISTENT)),
  );
  return yield* respond({ buildId: request.buildId, outcome: 'STARTED', sliceBasisKey, step: request.step });
});

const readStoredBuild = Effect.fn('GuestCoverageEvaluator.readStoredBuild')(function* readStoredBuild(buildId: string) {
  const repo = yield* GuestCoverageRepository;
  const [build, latest] = yield* Effect.all([repo.build(buildId), repo.latestPage(buildId)], { concurrency: 1 });
  return { build, latest };
});

/** COVER runs first: nothing is read, classified, evaluated or staged for a page Catalog does not attest. */
const page = Effect.fn('GuestCoverageEvaluator.page')(function* page(env: Environment, request: Request<'PAGE'>) {
  const coverAnswer = yield* env.owners.coverPage(request.catalogBasis, request.interval, request.productRefs);
  const cover = yield* Match.valueTags(coverAnswer, {
    COVERED: ({ cover: attested }) => Effect.succeed(attested),
    INVALID_REQUEST: () => Effect.fail(reject(BUILD_INCONSISTENT)),
    INVALID_STAMP: () => Effect.fail(reject(BUILD_INCONSISTENT)),
    NOT_COVERED: () => Effect.fail(reject(BUILD_INCONSISTENT)),
    STALE: () => Effect.fail(reject(BASIS_CHANGED)),
  });
  const { build, latest } = yield* env.store(() => readStoredBuild(request.buildId));
  if (build?.buildKind !== 'COVER') {
    return yield* reject(BUILD_UNKNOWN);
  }
  const slice = yield* storedSlice(env, build);
  const [bases, part] = yield* Effect.all([eligibleBases(env, slice), classifyPart(env, request.productRefs)], {
    concurrency: 1,
  });
  yield* requireSameApplication(build, bases);
  const previousBasis = request.pageOrdinal === 0 ? undefined : latest?.classificationBasis;
  const included = yield* evaluateAndStage(
    env,
    bases,
    {
      buildId: request.buildId,
      catalogBasis: request.catalogBasis,
      classificationBasis: yield* partClassificationBasis(env, part, previousBasis),
      ordinal: request.pageOrdinal,
      part,
      slice,
    },
    (evaluation) => stageGuestCoveragePage(request, evaluation, cover),
  );
  return yield* respond({
    buildId: request.buildId,
    includedProductRefs: includedRefs(request.productRefs, included),
    outcome: STAGED,
    pageOrdinal: request.pageOrdinal,
    step: request.step,
  });
});

const impactedSet = Effect.fn('GuestCoverageEvaluator.impactedSet')(function* impactedSet(
  env: Environment,
  previousCatalogBasis: string,
  request: Request<'PATCH'>,
) {
  const impact = yield* env.owners.impacted(previousCatalogBasis, request.catalogBasis);
  const changed = yield* Match.valueTags(impact, {
    IMPACTED: ({ productRefs }) => Effect.succeed(productRefs),
    INVALID_STAMP: () => Effect.fail(reject(BUILD_INCONSISTENT)),
    REBUILD: () => Effect.fail(reject(BASIS_CHANGED)),
    STALE: () => Effect.fail(reject(BASIS_CHANGED)),
  });
  const changedIds = new Set(changed.map(({ resourceId }) => resourceId));
  return request.productRefs.every(({ resourceId }) => changedIds.has(resourceId))
    ? changed
    : yield* reject(BUILD_INCONSISTENT);
});

/** The stored build is exactly this slice of this audience. */
const sameSlice = (build: CoverageBuildRow, slice: CoverageSlice) =>
  sameCoverageSlice(build, coverageSliceColumns(slice));

type StoredSeal = NonNullable<Effect.Success<ReturnType<typeof readGuestCoverageSeal>>>;

const matchesSeal = (stored: StoredSeal, identity: Request<'STATUS'>['seal']) =>
  stored.build.buildId === stored.seal.buildId &&
  stored.seal.setId === identity.setId &&
  stored.seal.digest === identity.digest;

const patch = Effect.fn('GuestCoverageEvaluator.patch')(function* patch(env: Environment, request: Request<'PATCH'>) {
  const previous = yield* env.store(() => readGuestCoverageSeal(request.previous, []));
  if (previous === undefined) {
    return yield* reject(BUILD_UNKNOWN);
  }
  const previousCatalogBasis = previous.seal.catalogBasis;
  if (!matchesSeal(previous, request.previous) || !env.isCatalogBasis(previousCatalogBasis)) {
    return yield* reject(BUILD_INCONSISTENT);
  }
  if (!sameSlice(previous.build, request.slice)) {
    return yield* reject(BUILD_UNKNOWN);
  }
  const [bases, changed, part] = yield* Effect.all(
    [
      eligibleBases(env, request.slice),
      impactedSet(env, previousCatalogBasis, request),
      classifyPart(env, request.productRefs),
    ],
    { concurrency: 1 },
  );
  yield* requireSameApplication(previous.build, bases);
  const cover = { catalogBasis: request.catalogBasis, previousCatalogBasis, productRefs: changed };
  const { included, seal: sealed } = yield* evaluateAndStage(
    env,
    bases,
    {
      buildId: request.patchId,
      catalogBasis: request.catalogBasis,
      classificationBasis: yield* partClassificationBasis(env, part, previous.seal.classificationBasis),
      ordinal: request.partOrdinal,
      part,
      slice: request.slice,
    },
    (evaluation) => patchGuestCoverage(request, evaluation, cover, evaluation.basis),
  );
  const includedProductRefs = includedRefs(request.productRefs, included);
  if (sealed === null) {
    return yield* respond({
      includedProductRefs,
      outcome: STAGED,
      partOrdinal: request.partOrdinal,
      patchId: request.patchId,
      step: request.step,
    });
  }
  const published = yield* publishedSeal(sealed).pipe(Effect.mapError(rejectWith(BUILD_INCONSISTENT)));
  return yield* respond({ includedProductRefs, outcome: SEALED, seal: published, step: request.step });
});

/** The seal carries the classification basis every stored receipt of the build shares. */
const sealUnderFence = Effect.fn('GuestCoverageEvaluator.sealUnderFence')(function* sealUnderFence(
  env: Environment,
  bases: SliceBases,
  request: Request<'SEAL'>,
  transaction: DecisionSetReadTransaction,
) {
  const validity = yield* readCoveragePolicyValidity(transaction, bases.policy).pipe(
    Effect.mapError(rejectWith(POLICY_UNAVAILABLE)),
  );
  const repo = yield* GuestCoverageRepository;
  const latest = yield* repo.latestPage(request.buildId);
  if (latest === undefined) {
    return yield* reject('COVER_INCOMPLETE');
  }
  const validUntil = earliest(validity.validUntil, bases.sliceEnd);
  if (!DateTime.isLessThan(env.operationAt, validUntil)) {
    return yield* reject(BASIS_CHANGED);
  }
  return yield* sealGuestCoverage(request, {
    applicability: bases.applicability,
    buildId: request.buildId,
    catalogBasis: request.catalogBasis,
    classificationBasis: latest.classificationBasis,
    policyEpoch: validity.policyEpoch,
    sliceBasisKey: bases.sliceBasisKey,
    validFrom: env.operationAt,
    validUntil,
  });
});

const seal = Effect.fn('GuestCoverageEvaluator.seal')(function* seal(env: Environment, request: Request<'SEAL'>) {
  const { build } = yield* env.store(() => readStoredBuild(request.buildId));
  if (build?.buildKind !== 'COVER') {
    return yield* reject(BUILD_UNKNOWN);
  }
  const bases = yield* eligibleBases(env, yield* storedSlice(env, build));
  yield* requireSameApplication(build, bases);
  const row = yield* env.store((transaction) => sealUnderFence(env, bases, request, transaction));
  const published = yield* publishedSeal(row).pipe(Effect.mapError(rejectWith(BUILD_INCONSISTENT)));
  return yield* respond({ outcome: SEALED, seal: published, step: request.step });
});

const readStatus = Effect.fn('GuestCoverageEvaluator.readStatus')(function* readStatus(
  env: Environment,
  request: Request<'STATUS'>,
) {
  const stored = yield* readGuestCoverageSeal(request.seal, []);
  return stored !== undefined &&
    matchesSeal(stored, request.seal) &&
    sameSlice(stored.build, request.slice) &&
    env.isCatalogBasis(stored.seal.catalogBasis)
    ? stored
    : undefined;
});

const statusBases = (env: Environment, slice: CoverageSlice) =>
  env.owners.sliceBasis(slice).pipe(
    Effect.flatMap((sliceAnswer) =>
      Match.valueTags(sliceAnswer, {
        ELIGIBLE: ({ basis }) =>
          sliceBases(basis, coverageSliceColumns(slice).counterpartyId, env.operationAt).pipe(Effect.option),
        NOT_APPLICABLE: () => Effect.succeed(Option.none<SliceBases>()),
      }),
    ),
  );

/**
 * CURRENT only while the Storefront Registry application, the slice basis, the policy epoch and the interval of the
 * stored seal all still hold.
 */
const status = Effect.fn('GuestCoverageEvaluator.status')(function* status(
  env: Environment,
  request: Request<'STATUS'>,
) {
  const initial = yield* env.store(() => readStatus(env, request));
  if (initial === undefined) {
    return UNVERIFIABLE;
  }
  const bases = yield* statusBases(env, request.slice);
  const checked = yield* env.store(
    Effect.fnUntraced(function* checkStatus(transaction: DecisionSetReadTransaction) {
      const stored = yield* readStatus(env, request);
      if (stored === undefined || stored.seal.buildId !== initial.seal.buildId) {
        return Option.none();
      }
      const policy = Option.isSome(bases)
        ? yield* readCoveragePolicyValidity(transaction, bases.value.policy)
        : undefined;
      return Option.some({ build: stored.build, policy, record: stored.seal });
    }),
  );
  if (Option.isNone(checked)) {
    return UNVERIFIABLE;
  }
  const { build, policy, record } = checked.value;
  const current =
    Option.isSome(bases) &&
    policy !== undefined &&
    sameApplication(build, bases.value) &&
    record.sliceBasisKey === bases.value.sliceBasisKey &&
    record.policyEpoch === policy.policyEpoch &&
    isCoverageIntervalCurrent(
      { validFrom: DateTime.fromDateUnsafe(record.validFrom), validUntil: DateTime.fromDateUnsafe(record.validUntil) },
      env.operationAt,
    );
  if (!current) {
    return STALE;
  }
  const published = yield* publishedSeal(record).pipe(Effect.option);
  if (Option.isNone(published)) {
    return UNVERIFIABLE;
  }
  return yield* decodeResponse({ outcome: 'CURRENT', seal: published.value, step: request.step }).pipe(
    Effect.orElseSucceed(() => UNVERIFIABLE),
  );
});

const asOwnerUnavailable = <E>(failure: E) =>
  Schema.is(GuestBuildOwnerUnavailable)(failure)
    ? failure
    : new GuestBuildOwnerUnavailable({ cause: failure, reason: 'The coverage store could not answer the build' });

/**
 * One build operation of the projection workload for one audience. The request is decoded strictly again with that
 * audience's own wire, so a caller can never hand Assortment a Customer Context basis, a slice key or classification
 * material, nor continue a build of the other audience: Assortment obtains each of them itself, with a fresh delegated
 * assertion per owner call, and never inside a local transaction. Every non-retryable outcome is a typed answer; only
 * a retryable owner or store failure fails.
 */
const resolveCoverageBuild = Effect.fn('GuestCoverageEvaluator.resolve')(function* resolve<
  Transaction extends DecisionSetReadTransaction,
>(
  audience: CoverageAudience,
  request: CoverageBuildRequest,
  scope: OperationalScope,
  owners: GuestBuildOwnerCalls,
  transact: GuestBuildTransact<Transaction>,
  repositoryFor: GuestBuildRepositoryFor<Transaction>,
) {
  const env: Environment = {
    audience,
    isCatalogBasis: (stamp) => isGuestBuildCatalogBasis(scope, stamp),
    operationAt: yield* trustedNow.pipe(Effect.mapError(asOwnerUnavailable)),
    owners,
    store: (work) =>
      transact((transaction) =>
        repositoryFor(transaction).pipe(
          Effect.flatMap((repository) =>
            work(transaction).pipe(Effect.provideContext(Context.make(GuestCoverageRepository, repository))),
          ),
        ),
      ),
    transact: (work) => transact(work),
  };
  const decoded = yield* decodeRequest(audience, request).pipe(Effect.option);
  if (Option.isNone(decoded)) {
    const refused: GuestCoverageBuildResponse =
      request.step === 'STATUS'
        ? UNVERIFIABLE
        : { outcome: 'REJECTED', reason: BUILD_INCONSISTENT, step: request.step };
    return refused;
  }
  const input = decoded.value;
  if (input.step === 'STATUS') {
    const statusAnswer: GuestCoverageBuildResponse = yield* status(env, input).pipe(
      Effect.mapError(asOwnerUnavailable),
    );
    return statusAnswer;
  }
  const { step } = input;
  if (!env.isCatalogBasis(input.catalogBasis)) {
    const refused: GuestCoverageBuildResponse = { outcome: 'REJECTED', reason: BUILD_INCONSISTENT, step };
    return refused;
  }
  const rejected = (reason: GuestCoverageBuildRejection) =>
    Effect.succeed<GuestCoverageBuildResponse>({ outcome: 'REJECTED', reason, step });
  const built: GuestCoverageBuildResponse = yield* Effect.suspend(() =>
    Match.value(input).pipe(
      Match.discriminatorsExhaustive('step')({
        BEGIN: (value) => begin(env, value),
        PAGE: (value) => page(env, value),
        PATCH: (value) => patch(env, value),
        SEAL: (value) => seal(env, value),
      }),
    ),
  ).pipe(
    Effect.catchTags({
      GuestBuildRejected: ({ reason }) => rejected(reason),
      GuestCoverageSealRejected: ({ reason }) => rejected(publishedGuestCoverageRejection(reason)),
      GuestCoverageStageRejected: ({ reason }) => rejected(reason),
    }),
    Effect.mapError(asOwnerUnavailable),
  );
  return built;
});

/** One Guest build operation: the public Guest of a B2C slice. */
export const resolveGuestBuildCoverageWith = <Transaction extends DecisionSetReadTransaction>(
  request: GuestCoverageBuildRequest,
  scope: OperationalScope,
  owners: GuestBuildOwnerCalls,
  transact: GuestBuildTransact<Transaction>,
  repositoryFor: GuestBuildRepositoryFor<Transaction>,
) => resolveCoverageBuild('GUEST', request, scope, owners, transact, repositoryFor);

/**
 * One Counterparty build operation: the set of exactly one Counterparty on a B2B slice. A Counterparty build only ever
 * continues a Counterparty build of the same Counterparty, and its seal states that Counterparty's Products only.
 */
export const resolveCounterpartyBuildCoverageWith = <Transaction extends DecisionSetReadTransaction>(
  request: CounterpartyCoverageBuildRequest,
  scope: OperationalScope,
  owners: GuestBuildOwnerCalls,
  transact: GuestBuildTransact<Transaction>,
  repositoryFor: GuestBuildRepositoryFor<Transaction>,
) => resolveCoverageBuild('COUNTERPARTY', request, scope, owners, transact, repositoryFor);

/** The production binding: the seller-scoped coverage store of the build read's own transaction. */
export const resolveGuestBuildCoverage = (
  request: GuestCoverageBuildRequest,
  scope: OperationalScope,
  owners: GuestBuildOwnerCalls,
  transact: GuestBuildTransact,
) => resolveGuestBuildCoverageWith(request, scope, owners, transact, guestCoverageRepositoryForTransaction);

/** The production binding of a company build: the same seller-scoped coverage store, keyed by the company. */
export const resolveCounterpartyBuildCoverage = (
  request: CounterpartyCoverageBuildRequest,
  scope: OperationalScope,
  owners: GuestBuildOwnerCalls,
  transact: GuestBuildTransact,
) => resolveCounterpartyBuildCoverageWith(request, scope, owners, transact, guestCoverageRepositoryForTransaction);
