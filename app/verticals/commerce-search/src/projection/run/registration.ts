import type {
  GuestCoverageBuildId,
  GuestCoverageBuildRequest,
  GuestCoverageBuildResponse,
  GuestCoverageSeal,
  GuestCoverageSlice,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { sameCatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnitSchema,
  isVerifiedOutboxWorkerHandlerContext,
  resolveCoreSearchStructuredProfile,
} from '@app/core-runtime';
import type {
  CoreSearchCoverageValidation,
  CoreSearchGenerationProgress,
  CoreSearchProjectionRegistration,
  CoreSearchProjectionUnavailable,
  CoreSearchProjectionUnit,
  OutboxWorkerHandlerContext,
} from '@app/core-runtime';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Clock, Effect, Option, Result, Schema } from 'effect';

import {
  DiscoveryLaneCoverageSchema,
  discoveryCatalogBasisKey,
  discoveryCoverageParseOptions,
} from './activation-proof.ts';
import type { DiscoveryCatalogTraversal, DiscoveryLaneCoverage } from './activation-proof.ts';

const projectionKey = 'commerce.search.discovery';
const writerModuleKey = 'commerce.search';
const source = { moduleId: 'commerce.catalog', resourceType: 'commerce.catalog.product' };
export const discoveryProjectionWorker = {
  producerModuleKey: writerModuleKey,
  topic: 'commerce.search.projection-work-requested.v1',
  workerKey: 'commerce.search.run-search-projection-work',
} as const;

const decodeUnit = Schema.decodeEffect(CoreSearchProjectionUnitSchema, discoveryCoverageParseOptions);
const projection = (laneId: string) => ({ projectionKey, sliceKey: laneId, writerModuleKey });
export const discoveryProjectionUnit = ({ laneId, tenantId }: { readonly laneId: string; readonly tenantId: string }) =>
  decodeUnit({ ...source, projection: projection(laneId), tenantId });

type EvidenceUnavailable = InstanceType<typeof CoreSearchProjectionUnavailable>;

type LaneBinding = NonNullable<CoreSearchProjectionRegistration['structured']>;

interface RunIdentity {
  readonly generationKey: string;
  readonly rebuildVersion: string;
  readonly unit: CoreSearchProjectionUnit;
}

interface BuildScope {
  readonly sellingLegalEntityId: string;
  readonly tenantId: string;
}

export interface DiscoveryActivationRunEvidence {
  /** Persisted from this build's SEAL call, never reconstructed from STATUS or from a proof. */
  readonly build: {
    readonly buildId: GuestCoverageBuildId;
    readonly result: Extract<GuestCoverageBuildResponse, { outcome: 'SEALED'; step: 'SEAL' }>;
  };
  readonly catalogTraversal: DiscoveryCatalogTraversal;
  readonly scope: BuildScope;
  readonly slice: GuestCoverageSlice;
  readonly stage: {
    /** Commitments to ordered nonempty page fingerprints, recorded independently of one another. */
    readonly acknowledgedFingerprint: string;
    readonly expectedDocumentCount: number;
    readonly expectedFingerprint: string;
    readonly expectedPageCount: number;
    /** Core's response to staging the acknowledged pages (or beginning an empty stage). */
    readonly progress: CoreSearchGenerationProgress;
  };
}

/** Deployment-owned ports. The run lookup must enforce the delivery's authenticated seller scope. */
export interface DiscoveryActivationEvidence {
  /** Invoke protected Assortment STATUS using the same authenticated build scope. */
  readonly readBuildStatus: (
    scope: BuildScope,
    request: Extract<GuestCoverageBuildRequest, { step: 'STATUS' }>,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<GuestCoverageBuildResponse, EvidenceUnavailable>;
  /** Protected Catalog read under build authority; do not use the storefront release verifier. */
  readonly readCatalogBasis: (
    input: BuildScope & { readonly locale: string },
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<Option.Option<typeof CatalogSearchBasisSchema.Type>, EvidenceUnavailable>;
  readonly readRun: (
    identity: RunIdentity,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<Option.Option<DiscoveryActivationRunEvidence>, EvidenceUnavailable>;
}

const sameSeal = (left: GuestCoverageSeal, right: GuestCoverageSeal): boolean =>
  left.catalogBasis === right.catalogBasis &&
  left.classificationBasis === right.classificationBasis &&
  left.digest === right.digest &&
  left.policyEpoch === right.policyEpoch &&
  left.setId === right.setId &&
  left.sliceBasisKey === right.sliceBasisKey &&
  left.validFrom.epochMilliseconds === right.validFrom.epochMilliseconds &&
  left.validUntil.epochMilliseconds === right.validUntil.epochMilliseconds;

const invalid = (reason: string, cause?: EvidenceUnavailable) =>
  new CoreSearchProjectionInvalid({ cause, code: 'core_search_projection_invalid', reason });

const isDiscoveryRunner = (context: OutboxWorkerHandlerContext, tenantId: string): boolean =>
  isVerifiedOutboxWorkerHandlerContext(context) &&
  context.consumerModuleKey === writerModuleKey &&
  context.producerModuleKey === discoveryProjectionWorker.producerModuleKey &&
  context.workerKey === discoveryProjectionWorker.workerKey &&
  context.topic === discoveryProjectionWorker.topic &&
  context.legalEntityScope === 'required' &&
  context.tenantId === tenantId;

const matchesUnit = (input: CoreSearchCoverageValidation, unit: CoreSearchProjectionUnit): boolean =>
  input.moduleId === unit.moduleId &&
  input.resourceType === unit.resourceType &&
  input.projection.projectionKey === unit.projection.projectionKey &&
  input.projection.sliceKey === unit.projection.sliceKey &&
  input.projection.writerModuleKey === unit.projection.writerModuleKey;

const matchesStage = (
  input: Extract<CoreSearchCoverageValidation, { kind: 'activate' }>,
  proof: DiscoveryLaneCoverage,
): boolean =>
  input.generationKey === proof.generationKey &&
  input.rebuildVersion === proof.rebuildVersion &&
  input.expectedInvalidationRevision === proof.coveredInvalidationRevision &&
  input.documentCount === proof.documentCount &&
  input.expectedDocumentCount === proof.documentCount &&
  input.expectedDigest === proof.digest &&
  proof.seal.catalogBasis === discoveryCatalogBasisKey(proof.catalogReceipt.basis);

const matchesAcknowledgedProgress = (
  input: Extract<CoreSearchCoverageValidation, { kind: 'activate' }>,
  {
    acknowledgedFingerprint,
    expectedDocumentCount,
    expectedFingerprint,
    expectedPageCount,
    progress,
  }: DiscoveryActivationRunEvidence['stage'],
): boolean =>
  expectedDocumentCount === input.documentCount &&
  expectedFingerprint === acknowledgedFingerprint &&
  progress.status === 'staging' &&
  progress.generationKey === input.generationKey &&
  progress.nextPage === expectedPageCount &&
  progress.documentCount === input.documentCount &&
  progress.digest === input.expectedDigest;

const verifyOwnerEvidence = Effect.fn('CommerceSearch.verifyDiscoveryOwnerEvidence')(function* verify(
  run: DiscoveryActivationRunEvidence,
  proof: DiscoveryLaneCoverage,
  context: OutboxWorkerHandlerContext,
  evidence: DiscoveryActivationEvidence,
) {
  const { seal } = run.build.result;
  if (!sameSeal(seal, proof.seal)) {
    return yield* invalid('Discovery seal does not match the run build');
  }
  const status = yield* evidence
    .readBuildStatus(
      run.scope,
      {
        seal: { digest: seal.digest, setId: seal.setId },
        slice: run.slice,
        step: 'STATUS',
      },
      context,
    )
    .pipe(Effect.mapError((cause) => invalid('Discovery build status is unavailable', cause)));
  if (status.step !== 'STATUS' || status.outcome !== 'CURRENT' || !sameSeal(status.seal, seal)) {
    return yield* invalid('Discovery build seal is not current');
  }
  const currentBasis = yield* evidence
    .readCatalogBasis({ ...run.scope, locale: run.slice.languageTag }, context)
    .pipe(Effect.mapError((cause) => invalid('Discovery Catalog basis is unavailable', cause)));
  if (Option.isNone(currentBasis) || !sameCatalogSearchBasis(currentBasis.value, proof.catalogReceipt.basis)) {
    return yield* invalid('Discovery Catalog basis is not current');
  }
  const now = yield* Clock.currentTimeMillis;
  if (now < seal.validFrom.epochMilliseconds || now >= seal.validUntil.epochMilliseconds) {
    return yield* invalid('Discovery seal is outside its activation interval');
  }
  return yield* Effect.void;
});

export const validateDiscoveryCoverage = Effect.fn('CommerceSearch.validateDiscoveryCoverage')(function* validate(
  input: CoreSearchCoverageValidation,
  context: OutboxWorkerHandlerContext,
  structured: LaneBinding,
  evidence: DiscoveryActivationEvidence,
) {
  if (!isDiscoveryRunner(context, input.tenantId)) {
    return yield* new CoreSearchProjectionInvalid({
      code: 'core_search_projection_invalid',
      reason: 'Discovery activation requires a verified runner delivery',
    });
  }
  if (input.kind !== 'activate') {
    return yield* new CoreSearchProjectionInvalid({
      code: 'core_search_projection_invalid',
      reason: 'Discovery lane coverage requires complete activation',
    });
  }
  const proof = yield* Schema.decodeUnknownEffect(
    DiscoveryLaneCoverageSchema,
    discoveryCoverageParseOptions,
  )(input.coverage).pipe(
    Effect.mapError(
      (cause) =>
        new CoreSearchProjectionInvalid({
          cause,
          code: 'core_search_projection_invalid',
          reason: 'Invalid discovery lane coverage',
        }),
    ),
  );
  const unit = yield* discoveryProjectionUnit({
    laneId: proof.laneId,
    tenantId: context.tenantId,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new CoreSearchProjectionInvalid({
          cause,
          code: 'core_search_projection_invalid',
          reason: 'Invalid discovery lane identity',
        }),
    ),
  );
  if (
    proof.catalogReceipt.basis.tenantId !== unit.tenantId ||
    !matchesUnit(input, unit) ||
    !matchesStage(input, proof)
  ) {
    return yield* new CoreSearchProjectionInvalid({
      code: 'core_search_projection_invalid',
      reason: 'Discovery coverage does not match the sealed staged generation',
    });
  }
  const binding = resolveCoreSearchStructuredProfile({ structured }, unit);
  if (Result.isFailure(binding)) {
    return yield* binding.failure;
  }
  if (
    binding.success?.lexicalScope.consumer !== 'commerce-search' ||
    binding.success.fingerprint !== proof.profileFingerprint ||
    binding.success.profile.language !== proof.catalogReceipt.basis.locale.split('-')[0]
  ) {
    return yield* new CoreSearchProjectionInvalid({
      code: 'core_search_projection_invalid',
      reason: 'Discovery coverage does not match the configured lane profile',
    });
  }
  const run = yield* evidence
    .readRun({ generationKey: input.generationKey, rebuildVersion: input.rebuildVersion, unit }, context)
    .pipe(Effect.mapError((cause) => invalid('Discovery run evidence is unavailable', cause)));
  if (
    Option.isNone(run) ||
    run.value.scope.tenantId !== unit.tenantId ||
    run.value.slice.languageTag !== proof.catalogReceipt.basis.locale ||
    coreSearchStableJson(run.value.catalogTraversal) !== coreSearchStableJson(proof.catalogReceipt)
  ) {
    return yield* invalid('Discovery receipt does not match the acknowledged run traversal');
  }
  if (binding.success.lexicalScope.storefrontId !== run.value.slice.storefrontAppId) {
    return yield* invalid('Discovery run does not match the configured storefront');
  }
  if (!matchesAcknowledgedProgress(input, run.value.stage)) {
    return yield* invalid('Discovery staged progress does not match the acknowledged positive pages');
  }
  return yield* verifyOwnerEvidence(run.value, proof, context, evidence);
});

/** The deployment supplies trusted lane bindings; never resolve them from the proof. */
export const discoveryProjectionRegistration = (
  structured: LaneBinding,
  evidence: DiscoveryActivationEvidence,
): CoreSearchProjectionRegistration => ({
  projectionKey,
  sources: [source],
  structured,
  validateCoverage: (input, context) => validateDiscoveryCoverage(input, context, structured, evidence),
  workers: [discoveryProjectionWorker],
  writerModuleKey,
});
