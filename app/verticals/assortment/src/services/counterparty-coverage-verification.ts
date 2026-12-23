import { CounterpartyCoverageVerifyRequestSchema } from '@app/assortment-contracts/counterparty-discovery-coverage';
import type { CounterpartyCoverageVerifyRequest } from '@app/assortment-contracts/counterparty-discovery-coverage';
import {
  CoveragePageProductRefsSchema,
  GUEST_COVERAGE_PARSE_OPTIONS,
} from '@app/assortment-contracts/guest-discovery-coverage';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CounterpartyStorefrontDiscoveryContextSchema,
  SignedInStorefrontDiscoveryContextRequestSchema,
} from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type {
  SignedInStorefrontDiscoveryContextRequest,
  SignedInStorefrontDiscoveryContextResponse,
} from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { DateTime, Effect, Option, Schema } from 'effect';

import {
  GuestCoverageLiveContextSchema,
  GuestCoverageMemberSchema,
  GuestCoveragePresentedSealSchema,
  GuestCoverageProductRefSchema,
  GuestCoverageSetSchema,
  checkCoverageEquivalence,
  coverageCounterpartyRef,
} from '../../shared/domain/guest-coverage-set.ts';
import type { GuestCoverageEquivalence } from '../../shared/domain/guest-coverage-set.ts';
import type { CoverageSliceBasis } from '../adapters/guest-build-owner-calls.ts';
import {
  GuestCoverageAdmissionUnavailable,
  presentedCatalogBasis,
  servingWhileCatchingUp,
} from './guest-coverage-verification.ts';
import type { ActorScope, CatalogFenceObservation, Snapshot } from './guest-coverage-verification.ts';

const UNVERIFIABLE: GuestCoverageEquivalence = { status: 'UNVERIFIABLE' };
const ref = (tenantId: string, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});

/** The exact dimensions of one Counterparty set, and of one live admission of a buyer acting for a Counterparty. */
interface CounterpartyIdentity {
  readonly counterpartyId: string;
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly storefrontApplicationId: string;
  readonly tenantId: string;
}

const applicability = (identity: CounterpartyIdentity) => ({
  channelRef: ref(identity.tenantId, 'commerce.channel', 'commerce.channel.channel', 'B2B'),
  commerceMarketRef: ref(
    identity.tenantId,
    'commerce.market-catalog',
    'commerce.market-catalog.market',
    identity.marketId,
  ),
  counterpartyRef: coverageCounterpartyRef(identity.tenantId, identity.counterpartyId),
  decisionPurpose: 'VISIBILITY',
  sellingLegalEntityRef: ref(identity.tenantId, 'core.identity', 'core.identity.legal-entity', identity.legalEntityId),
  storefrontRef: ref(
    identity.tenantId,
    'commerce.storefront-registry',
    'commerce.storefront-registry.storefront-application',
    identity.storefrontApplicationId,
  ),
  subjectClass: 'COUNTERPARTY',
  tenantId: identity.tenantId,
});

/**
 * Trusted bindings of the protected read, never fields on Search's request. `admit` is Customer Context's admission
 * of the buyer behind `discoveryProof`; it carries the B2B material basis of the storefront tuple, the same owner
 * answer a Counterparty build is sealed on.
 */
export interface CounterpartyVerificationOwnerReads<E> {
  readonly admit: (
    request: SignedInStorefrontDiscoveryContextRequest,
  ) => Effect.Effect<SignedInStorefrontDiscoveryContextResponse, E>;
  readonly classificationFence: (
    expectedBasis: CatalogSearchBasis,
    productIds: readonly CounterpartyCoverageVerifyRequest['productRefs'][number]['resourceId'][],
  ) => Effect.Effect<CatalogFenceObservation, E>;
  readonly decide: (
    basis: CoverageSliceBasis,
    company: string,
    at: DateTime.Utc,
    refs: readonly (typeof GuestCoverageProductRefSchema.Type)[],
  ) => Effect.Effect<
    Option.Option<{
      readonly eligibleProductIds: readonly string[];
      readonly policyEpoch: string;
      readonly validUntil: DateTime.Utc | undefined;
    }>,
    E
  >;
  readonly snapshot: (
    seal: CounterpartyCoverageVerifyRequest['seal'],
    productIds: readonly string[],
  ) => Effect.Effect<Snapshot & { readonly complete: boolean }, E>;
}

const decodeRequest = Schema.decodeUnknownEffect(Schema.toType(CounterpartyCoverageVerifyRequestSchema));
const decodeAdmissionRequest = Schema.decodeUnknownEffect(
  Schema.toType(SignedInStorefrontDiscoveryContextRequestSchema),
);
const decodeSet = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageSetSchema));
const decodeMember = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageMemberSchema));
const decodeLive = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageLiveContextSchema));
const decodePresented = Schema.decodeUnknownEffect(Schema.toType(GuestCoveragePresentedSealSchema));
const decodeProductRefs = Schema.decodeUnknownEffect(Schema.Array(Schema.toType(GuestCoverageProductRefSchema)));
const isCounterpartyAdmission = Schema.is(CounterpartyStorefrontDiscoveryContextSchema);

const earlier = (left: DateTime.Utc, right: DateTime.Utc | undefined) =>
  right === undefined ? left : DateTime.min(left, right);

type VerifyInput = Effect.Success<ReturnType<typeof decodeRequest>>;
type CounterpartyAdmission = typeof CounterpartyStorefrontDiscoveryContextSchema.Type;

/** The fresh admission names exactly this buyer's Counterparty on the relayed tenant, seller and storefront. */
const admitsRequest = (admitted: CounterpartyAdmission, input: VerifyInput, scope: ActorScope): boolean => {
  const counterpartyId: string = admitted.subject.counterpartyId;
  const requested: string = input.counterpartyId;
  return (
    admitted.tenantId === scope.tenantId &&
    admitted.sellingLegalEntityId === scope.legalEntityId &&
    admitted.storefrontAppId === scope.storefrontAppId &&
    admitted.languageTag === input.languageTag &&
    admitted.marketId === input.marketId &&
    counterpartyId === requested &&
    (scope.trustedStorefrontResourceId === undefined ||
      admitted.storefrontApplicationId === scope.trustedStorefrontResourceId)
  );
};

/** The B2B basis attests exactly the admitted storefront tuple and Storefront Registry application. */
const attestsAdmission = (
  material: CoverageSliceBasis,
  admitted: CounterpartyAdmission,
  input: VerifyInput,
  scope: ActorScope,
): boolean =>
  material.storefrontApplicationId === admitted.storefrontApplicationId &&
  material.tuple.channel === 'B2B' &&
  material.tuple.tenantId === scope.tenantId &&
  material.tuple.sellingLegalEntityId === scope.legalEntityId &&
  material.tuple.storefrontAppId === scope.storefrontAppId &&
  material.tuple.languageTag === input.languageTag &&
  material.tuple.marketId === input.marketId;

type SnapshotBuild = NonNullable<Snapshot['joined']>['build'];

/** The stored build is the set of exactly the requested Counterparty on the relayed seller, storefront and slice. */
const sealedForRequest = (build: SnapshotBuild, input: VerifyInput, scope: ActorScope): boolean =>
  build.channel === 'B2B' &&
  Option.exists(build.counterpartyId, (sealed) => String(sealed) === String(input.counterpartyId)) &&
  build.tenantId === scope.tenantId &&
  build.legalEntityId === scope.legalEntityId &&
  build.storefrontAppId === scope.storefrontAppId &&
  build.languageTag === input.languageTag &&
  build.marketId === input.marketId;

/** The buyer Customer Context admits now for this request, or none; an outage of Customer Context fails. */
const admitBuyer = Effect.fn('CounterpartyCoverageVerification.admit')(function* admitBuyer<E>(
  input: VerifyInput,
  scope: ActorScope,
  owners: CounterpartyVerificationOwnerReads<E>,
) {
  const admissionRequest = yield* decodeAdmissionRequest(
    {
      channel: input.channel,
      discoveryProof: input.discoveryProof,
      languageTag: input.languageTag,
      marketId: input.marketId,
      storefrontAppId: scope.storefrontAppId,
      tenantId: scope.tenantId,
    },
    GUEST_COVERAGE_PARSE_OPTIONS,
  );
  const answer = yield* owners.admit(admissionRequest);
  if (answer.outcome === 'UNAVAILABLE') {
    return yield* new GuestCoverageAdmissionUnavailable({});
  }
  return answer.outcome === 'ADMITTED' &&
    isCounterpartyAdmission(answer.context) &&
    admitsRequest(answer.context, input, scope)
    ? Option.some(answer.context)
    : Option.none<CounterpartyAdmission>();
});

/**
 * The B2B basis Customer Context observed with this admission, when it attests exactly the admitted storefront tuple:
 * the same material basis the set was sealed on, or none.
 */
const attestedBasis = (admitted: CounterpartyAdmission, input: VerifyInput, scope: ActorScope) =>
  attestsAdmission(admitted.materialBasis, admitted, input, scope)
    ? Option.some<CoverageSliceBasis>(admitted.materialBasis)
    : Option.none<CoverageSliceBasis>();

/**
 * Verify one answer page of a Counterparty set for the buyer Customer Context admits now. The only Counterparty
 * accepted is the one that fresh admission names: it must equal the requested Counterparty and the one the set was
 * sealed for, on the same tenant, seller, storefront application, B2B Channel, Market and language. Anything else
 * (a revoked or foreign buyer, another company, another tenant or seller, a guessed or altered seal) is UNVERIFIABLE;
 * a moved policy requires a complete current subset proof. A Customer
 * Context or Catalog outage fails the read, never answers an empty set.
 */
export const verifyCounterpartyCoverage = Effect.fn('CounterpartyCoverageVerification.verify')(function* verify<E>(
  request: CounterpartyCoverageVerifyRequest,
  scope: ActorScope,
  owners: CounterpartyVerificationOwnerReads<E>,
) {
  const input = yield* decodeRequest(request, GUEST_COVERAGE_PARSE_OPTIONS);
  if (input.productRefs.some(({ tenantId }) => tenantId !== scope.tenantId)) {
    return UNVERIFIABLE;
  }
  const admission = yield* admitBuyer(input, scope, owners);
  if (Option.isNone(admission)) {
    return UNVERIFIABLE;
  }
  const admitted = admission.value;
  const basis = attestedBasis(admitted, input, scope);
  const expectedBasis = presentedCatalogBasis(input.seal.catalogBasis, scope, input.languageTag);
  if (Option.isNone(basis) || Option.isNone(expectedBasis)) {
    return UNVERIFIABLE;
  }
  const material = basis.value;
  const productIds = input.productRefs.map(({ resourceId }) => resourceId);
  // Observe Catalog after admission and before the policy snapshot, exactly as a Guest verification does.
  const [fence, snapshot] = yield* Effect.all(
    [owners.classificationFence(expectedBasis.value, productIds), owners.snapshot(input.seal, productIds)],
    { concurrency: 1 },
  );
  const { joined, operationTime, policyEpoch } = snapshot;
  if (snapshot.tenantId !== scope.tenantId || joined === undefined || !sealedForRequest(joined.build, input, scope)) {
    return UNVERIFIABLE;
  }
  const { build, members: rows, seal } = joined;
  // The set applies to the application and Counterparty its immutable build persisted; the live side names the
  // application and Counterparty of the fresh admission. Neither is taken from the caller's scope or request.
  const [set, members, productRefs, presented] = yield* Effect.all(
    [
      decodeSet({
        ...seal,
        applicability: applicability({
          counterpartyId: input.counterpartyId,
          legalEntityId: build.legalEntityId,
          marketId: build.marketId,
          storefrontApplicationId: build.storefrontApplicationId,
          tenantId: build.tenantId,
        }),
        state: 'SEALED',
      }),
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
      decodeProductRefs(input.productRefs),
      decodePresented(input.seal, GUEST_COVERAGE_PARSE_OPTIONS),
    ],
    { concurrency: 1 },
  );
  const live = yield* decodeLive({
    ...applicability({
      counterpartyId: admitted.subject.counterpartyId,
      legalEntityId: admitted.sellingLegalEntityId,
      marketId: admitted.marketId,
      storefrontApplicationId: admitted.storefrontApplicationId,
      tenantId: admitted.tenantId,
    }),
    admittedAt: admitted.evaluatedAt,
    catalogSearchBasis: { stamp: input.seal.catalogBasis, verdict: fence.searchBasis },
    classificationBasis: fence.classificationBasis,
    nextApplicabilityBoundary: earlier(admitted.nextApplicabilityBoundary, material.interval.validUntil),
    operationTime,
    policyEpoch,
    sliceBasisKey: material.basisKey,
  });
  const equivalence = checkCoverageEquivalence({ live, members, presented, productRefs, set: Option.some(set) });
  if (equivalence.status === 'STALE' && policyEpoch !== set.policyEpoch) {
    if (!snapshot.complete || members.length === 0) {
      return equivalence;
    }
    const published = yield* Schema.decodeUnknownEffect(Schema.toType(CoveragePageProductRefsSchema))(
      members
        .map(({ productRef }) => productRef)
        .toSorted((left, right) => left.resourceId.localeCompare(right.resourceId)),
    );
    const checked = checkCoverageEquivalence({
      live: { ...live, policyEpoch: set.policyEpoch },
      members,
      presented,
      productRefs: [...productRefs, ...members.map(({ productRef }) => productRef)],
      set: Option.some(set),
    });
    if (checked.status !== 'CURRENT') {
      return checked;
    }
    const result = yield* owners.decide(
      material,
      input.counterpartyId,
      operationTime,
      members.map(({ productRef }) => productRef),
    );
    if (Option.isNone(result) || result.value.policyEpoch !== policyEpoch) {
      return equivalence;
    }
    const decision = result.value;
    const validUntil = earlier(checked.validUntil, decision.validUntil);
    const approved = new Set<string>(decision.eligibleProductIds);
    const eligible = published.filter(({ resourceId }) => approved.has(resourceId));
    if (eligible.length !== decision.eligibleProductIds.length || !DateTime.isLessThan(operationTime, validUntil)) {
      return equivalence;
    }
    return { eligible, policyEpoch, published, status: 'RESTRICTED', validFrom: operationTime, validUntil } as const;
  }
  return equivalence.status === 'STALE'
    ? yield* servingWhileCatchingUp<never>({
        fence,
        live,
        members,
        presented,
        productRefs,
        requested: input.productRefs,
        set,
      })
    : equivalence;
});
