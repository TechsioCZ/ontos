import {
  GuestCoverageBuildRequestSchema,
  GuestCoverageBuildResponseSchema,
  GuestCoverageProductRefSchema,
  GuestCoverageSealSchema,
  GuestCoverageSliceSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import type {
  GuestCoverageBuildId,
  GuestCoverageBuildRequest,
  GuestCoverageBuildResponse,
  GuestCoverageSeal,
  GuestCoverageSlice,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnitSchema,
  isVerifiedOutboxWorkerHandlerContext,
  registerSystemWorkload,
  resolveCoreSearchStructuredProfile,
  trustedNow,
} from '@app/core-runtime';
import type {
  CoreSearchCoverageValidation,
  CoreSearchGenerationProgress,
  CoreSearchProjectionRegistration,
  CoreSearchProjectionUnavailable,
  CoreSearchProjectionUnit,
  OutboxWorkerHandlerContext,
} from '@app/core-runtime';
import { CoreSearchCoveredChangeSchema } from '@app/core-runtime/search/catch-up/contracts';
import { statusRequest } from '../slice/coverage.ts';
import type { DiscoveryCoverageSlice, DiscoveryCoverageStatusRequest } from '../slice/coverage.ts';
import type {
  CoreSearchCatchUpStoreService,
  CoreSearchCoveredChange,
} from '@app/core-runtime/search/catch-up/contracts';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Context, DateTime, Effect, Option, Predicate, Result, Schema } from 'effect';

import {
  DiscoveryChangeCoverageSchema,
  DiscoveryCoveredLaneCoverageSchema,
  DiscoveryLaneCoverageSchema,
  DiscoveryRetirementCoverageSchema,
  DiscoveryRevisionSchema,
  discoveryCoverageParseOptions,
} from './activation-proof.ts';
import type {
  DiscoveryCatalogTraversal,
  DiscoveryCoveredLaneCoverage,
  DiscoveryLaneCoverage,
} from './activation-proof.ts';

const projectionKey = 'commerce.search.discovery';
const writerModuleKey = 'commerce.search';
const source = { moduleId: 'commerce.catalog', resourceType: 'commerce.catalog.product' };
const workerKey = 'commerce.search.run-search-projection-work';
export const discoveryProjectionWorker = {
  producerModuleKey: writerModuleKey,
  topic: 'commerce.search.projection-work-requested.v1',
  workerKey,
} as const;

/**
 * The Tenant's system Principal the projection worker runs as: the Shell admits the worker's discovery build calls
 * only for the system Principal enrolled for this job and bound to its workloads.
 */
export const discoveryProjectionSystemWorkload = registerSystemWorkload({ jobKey: workerKey });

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

type Basis = typeof CatalogSearchBasisSchema.Type;
type TerminalPatch = Extract<GuestCoverageBuildRequest, { step: 'PATCH' }> & { readonly terminal: true };

/** A verified complete impact traversal and its correlated terminal owner PATCH exchange. */
export interface DiscoveryPatchEvidence {
  readonly fromBasis: Basis;
  readonly previousSeal: GuestCoverageSeal;
  readonly request: TerminalPatch;
  readonly response: Extract<GuestCoverageBuildResponse, { outcome: 'SEALED'; step: 'PATCH' }>;
  readonly toBasis: Basis;
}

export interface DiscoveryCoveredRunEvidence {
  readonly expectedActiveRevision: string;
  readonly expectedInvalidationRevision: string;
  /** Core-verified ledger interval, in revision order, joined to acknowledged staging patch receipts. */
  readonly interval: readonly (DiscoveryPatchEvidence & {
    readonly changeKey: string;
    readonly revision: string;
  })[];
  readonly patchedProgress: CoreSearchGenerationProgress;
}

export interface DiscoveryPreparedChangeEvidence extends DiscoveryPatchEvidence, RunIdentity {
  readonly activeDigest: string;
  readonly advanced: boolean;
  /** Derived from the verified owner work, not from either the command or its coverage. */
  readonly changeKey: string;
  readonly documentCount: number;
  /** Distinct Product IDs of the verified impact set, in the canonical order of the command's mutations. */
  readonly mutationKeys: readonly string[];
  readonly scope: BuildScope;
  readonly slice: GuestCoverageSlice;
}

/** The private snapshots of one covered store call; the worker context is retained by identity. */
interface CoveredChangeInvocation {
  readonly command: CoreSearchCoveredChange;
  readonly context: OutboxWorkerHandlerContext;
  readonly prepared: DiscoveryPreparedChangeEvidence;
}

const CurrentCoveredChange = Context.Reference<Option.Option<CoveredChangeInvocation>>(
  'CommerceSearch.CurrentCoveredChange',
  { defaultValue: () => Option.none() },
);

const invalidLaneIdentity = 'Invalid discovery lane identity';
const invalid = (reason: string, cause?: unknown) =>
  new CoreSearchProjectionInvalid({ cause, code: 'core_search_projection_invalid', reason });

type CallerData = typeof Schema.Unknown.Type;
const arrayIndex = /^(?:0|[1-9]\d*)$/u;

const utcPrototype: CallerData = Reflect.getPrototypeOf(DateTime.makeUnsafe(0));
const isSealInstant = (at: readonly string[]) => {
  const field = at.at(-1);
  return (
    (field === 'validFrom' || field === 'validUntil') &&
    ((at.length === 2 && at[0] === 'previousSeal') || (at.length === 3 && at[0] === 'response' && at[1] === 'seal'))
  );
};

const dataKeys = (keys: readonly PropertyKey[], array: boolean, prepared: boolean) =>
  keys.filter((key) => !array || (prepared ? Predicate.isString(key) && arrayIndex.test(key) : key !== 'length'));

const copyUtc = (value: CallerData) => {
  const epoch: CallerData =
    Predicate.isObjectKeyword(value) && Reflect.getPrototypeOf(value) === utcPrototype
      ? Reflect.getOwnPropertyDescriptor(value, 'epochMilliseconds')?.value
      : undefined;
  return Predicate.isNumber(epoch) && Number.isFinite(epoch) ? Option.some(DateTime.makeUnsafe(epoch)) : Option.none();
};

/** Copy only own data fields, retaining owner instants solely at the declared prepared seal paths. */
const copyPlainData = (
  value: CallerData,
  ancestors: ReadonlySet<object>,
  at?: readonly string[],
): Option.Option<CallerData> => {
  if (at !== undefined && isSealInstant(at)) {
    return copyUtc(value);
  }
  if (
    Predicate.isNullish(value) ||
    Predicate.isString(value) ||
    Predicate.isBoolean(value) ||
    Predicate.isNumber(value)
  ) {
    return Option.some(value);
  }
  if (!Predicate.isObjectKeyword(value) || Predicate.isFunction(value) || ancestors.has(value)) {
    return Option.none();
  }
  const array = Array.isArray(value);
  const prototype: CallerData = Reflect.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) {
    return Option.none();
  }
  const length: CallerData = array ? Reflect.getOwnPropertyDescriptor(value, 'length')?.value : undefined;
  const keys = dataKeys(Reflect.ownKeys(value), array, at !== undefined);
  if (array && keys.length !== length) {
    return Option.none();
  }
  const nested = new Set(ancestors).add(value);
  const members = Option.all(
    keys.map((key) => {
      const descriptor =
        Predicate.isString(key) && (!array || (arrayIndex.test(key) && Number(key) < keys.length))
          ? Reflect.getOwnPropertyDescriptor(value, key)
          : undefined;
      return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value')
        ? Option.map(
            copyPlainData(descriptor.value, nested, at === undefined ? undefined : [...at, String(key)]),
            (member) => [String(key), member] as const,
          )
        : Option.none();
    }),
  );
  // Each array member keeps its own numeric index: ownKeys order is not index order for every array.
  return members.pipe(
    Option.map((entries) => {
      const record = Object.fromEntries(entries);
      return Object.freeze(array ? Array.from({ length: entries.length }, (_, index) => record[index]) : record);
    }),
  );
};

const isCoveredChange = Schema.is(CoreSearchCoveredChangeSchema);
const commandDataRefused = 'Discovery covered change is not plain command data';

/** Snapshot the admitted command before Core sees it; refuse, never repair, data Core would refuse. */
const snapshotCoveredChange = (command: CoreSearchCoveredChange) =>
  Effect.try({
    catch: (cause) => invalid(commandDataRefused, cause),
    try: () => copyPlainData(command, new Set()),
  }).pipe(
    Effect.flatMap((copy) =>
      Option.isSome(copy) && isCoveredChange(copy.value)
        ? Effect.succeed(copy.value)
        : Effect.fail(invalid(commandDataRefused)),
    ),
  );

const preparedDataRefused = 'Discovery prepared change evidence is not plain data';

const isPreparedChange = Schema.is(
  Schema.Struct({
    activeDigest: Schema.String,
    advanced: Schema.Boolean,
    changeKey: CoreSearchCoveredChangeSchema.fields.changeKey,
    documentCount: Schema.Number,
    fromBasis: Schema.toType(CatalogSearchBasisSchema),
    generationKey: Schema.String.pipe(Schema.brand('DiscoveryGenerationKey')),
    mutationKeys: Schema.Array(GuestCoverageProductRefSchema.fields.resourceId),
    previousSeal: Schema.toType(GuestCoverageSealSchema),
    rebuildVersion: Schema.String,
    request: Schema.toType(GuestCoverageBuildRequestSchema),
    response: Schema.toType(GuestCoverageBuildResponseSchema),
    scope: Schema.Struct({
      sellingLegalEntityId: Schema.String.pipe(Schema.brand('DiscoverySellingLegalEntityId')),
      tenantId: CoreSearchProjectionUnitSchema.fields.tenantId,
    }),
    slice: Schema.toType(GuestCoverageSliceSchema),
    toBasis: Schema.toType(CatalogSearchBasisSchema),
    unit: Schema.toType(CoreSearchProjectionUnitSchema),
  }),
);
const isTerminal = Schema.is(Schema.Struct({ terminal: Schema.Literal(true) }));

/** Admission preserves the typed evidence shape but gives validation independently owned values. */
const snapshotPrepared = (prepared: DiscoveryPreparedChangeEvidence) =>
  Effect.try({
    catch: (cause) => invalid(preparedDataRefused, cause),
    try: () => copyPlainData(prepared, new Set(), []),
  }).pipe(
    Effect.flatMap((copy) => {
      if (Option.isNone(copy) || !isPreparedChange(copy.value)) {
        return Effect.fail(invalid(preparedDataRefused));
      }
      const { request, response } = copy.value;
      if (
        request.step !== 'PATCH' ||
        !isTerminal(request) ||
        response.step !== 'PATCH' ||
        response.outcome !== 'SEALED'
      ) {
        return Effect.fail(invalid(preparedDataRefused));
      }
      const admitted: DiscoveryPreparedChangeEvidence = Object.freeze({ ...copy.value, request, response });
      return Effect.succeed(admitted);
    }),
  );

/** Bind only the actual Core call, never a caller-provided validation Effect or a caller-owned object. */
export const applyDiscoveryCoveredChange = Effect.fn('CommerceSearch.applyDiscoveryCoveredChange')(function* apply(
  store: Pick<CoreSearchCatchUpStoreService, 'applyCoveredChange'>,
  command: CoreSearchCoveredChange,
  context: OutboxWorkerHandlerContext,
  prepared: DiscoveryPreparedChangeEvidence,
) {
  const invocation: CoveredChangeInvocation = Object.freeze({
    command: yield* snapshotCoveredChange(command),
    context,
    prepared: yield* snapshotPrepared(prepared),
  });
  return yield* Effect.suspend(() => store.applyCoveredChange(invocation.command, context)).pipe(
    Effect.updateContext((current: Context.Context<never>) =>
      Context.add(current, CurrentCoveredChange, Option.some(invocation)),
    ),
  );
});

export interface DiscoveryActivationRunEvidence {
  /** Persisted from this build's SEAL call, never reconstructed from STATUS or from a proof. */
  readonly build: {
    readonly buildId: GuestCoverageBuildId;
    readonly result: Extract<GuestCoverageBuildResponse, { outcome: 'SEALED'; step: 'SEAL' }>;
  };
  readonly catalogTraversal: DiscoveryCatalogTraversal;
  readonly covered?: DiscoveryCoveredRunEvidence;
  readonly scope: BuildScope;
  /** The Guest slice or the one company the run's seal was built for. */
  readonly slice: DiscoveryCoverageSlice;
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
    request: DiscoveryCoverageStatusRequest,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<GuestCoverageBuildResponse, EvidenceUnavailable>;
  /** Protected Catalog read under build authority; do not use the storefront release verifier. */
  readonly readCatalogBasis: (
    input: BuildScope & { readonly locale: string },
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<Option.Option<typeof CatalogSearchBasisSchema.Type>, EvidenceUnavailable>;
  /** Join the lane to its owning slice under the verified worker tenant and seller. */
  readonly readLaneSlice: (
    unit: CoreSearchProjectionUnit,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<
    Option.Option<{
      readonly laneId: string;
      readonly sliceId: string;
      readonly state: 'PLANNED' | 'BUILDING' | 'ACTIVE' | 'RETIRED';
    }>,
    EvidenceUnavailable
  >;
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

/** The delivery is the seller-scoped runner worker's own verified delivery in this tenant. */
export const isDiscoveryRunner = (context: OutboxWorkerHandlerContext, tenantId: string): boolean =>
  isVerifiedOutboxWorkerHandlerContext(context) &&
  context.consumerModuleKey === writerModuleKey &&
  context.producerModuleKey === discoveryProjectionWorker.producerModuleKey &&
  context.workerKey === discoveryProjectionWorker.workerKey &&
  context.topic === discoveryProjectionWorker.topic &&
  context.legalEntityScope === 'required' &&
  context.tenantId === tenantId;

const matchesUnit = (input: CoreSearchCoverageValidation, unit: CoreSearchProjectionUnit): boolean =>
  input.tenantId === unit.tenantId &&
  input.moduleId === unit.moduleId &&
  input.resourceType === unit.resourceType &&
  input.projection.projectionKey === unit.projection.projectionKey &&
  input.projection.sliceKey === unit.projection.sliceKey &&
  input.projection.writerModuleKey === unit.projection.writerModuleKey;

const matchesOrdinaryStage = (
  input: Extract<CoreSearchCoverageValidation, { kind: 'activate' }>,
  proof: DiscoveryLaneCoverage,
): boolean =>
  input.generationKey === proof.generationKey &&
  input.rebuildVersion === proof.rebuildVersion &&
  input.expectedInvalidationRevision === proof.coveredInvalidationRevision &&
  input.documentCount === proof.documentCount &&
  input.expectedDocumentCount === proof.documentCount &&
  input.expectedDigest === proof.digest &&
  proof.seal.catalogBasis === catalogSearchBasisStamp(proof.catalogReceipt.basis);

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
  { scope, slice }: { readonly scope: BuildScope; readonly slice: DiscoveryCoverageSlice },
  basis: Basis,
  seal: GuestCoverageSeal,
  context: OutboxWorkerHandlerContext,
  evidence: DiscoveryActivationEvidence,
) {
  const status = yield* evidence
    .readBuildStatus(scope, statusRequest(slice, { digest: seal.digest, setId: seal.setId }), context)
    .pipe(Effect.mapError((cause) => invalid('Discovery build status is unavailable', cause)));
  if (status.step !== 'STATUS' || status.outcome !== 'CURRENT' || !sameSeal(status.seal, seal)) {
    return yield* invalid('Discovery build seal is not current');
  }
  const currentBasis = yield* evidence
    .readCatalogBasis({ ...scope, locale: slice.languageTag }, context)
    .pipe(Effect.mapError((cause) => invalid('Discovery Catalog basis is unavailable', cause)));
  if (Option.isNone(currentBasis) || !sameCatalogSearchBasis(currentBasis.value, basis)) {
    return yield* invalid('Discovery Catalog basis is not current');
  }
  // Assortment stamped the seal on the database clock, so its interval is judged there.
  const now = yield* trustedNow.pipe(
    Effect.mapBoth({
      onFailure: (cause) => invalid('The activation time could not be established', cause),
      onSuccess: DateTime.toEpochMillis,
    }),
  );
  if (now < seal.validFrom.epochMilliseconds || now >= seal.validUntil.epochMilliseconds) {
    return yield* invalid('Discovery seal is outside its activation interval');
  }
  return yield* Effect.void;
});

const sameKeys = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((key, index) => key === right[index]);

/** Compare plain ref data without the omissions and coercions of digest serialization. */
const samePlainData = (left: CallerData, right: CallerData): boolean => {
  if (Object.is(left, right)) {
    return true;
  }
  if (
    !Predicate.isObjectKeyword(left) ||
    !Predicate.isObjectKeyword(right) ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false;
  }
  const keys = Reflect.ownKeys(left);
  return (
    keys.length === Reflect.ownKeys(right).length &&
    keys.every((key) => {
      const leftField = Reflect.getOwnPropertyDescriptor(left, key);
      const rightField = Reflect.getOwnPropertyDescriptor(right, key);
      return (
        leftField !== undefined &&
        rightField !== undefined &&
        Object.hasOwn(leftField, 'value') &&
        Object.hasOwn(rightField, 'value') &&
        samePlainData(leftField.value, rightField.value)
      );
    })
  );
};

const matchesPatch = (patch: DiscoveryPatchEvidence, slice: DiscoveryCoverageSlice): boolean => {
  const { fromBasis, previousSeal, request, response, toBasis } = patch;
  const requestedById = Map.groupBy(request.productRefs, (ref) => ref.resourceId);
  return (
    fromBasis.tenantId === toBasis.tenantId &&
    fromBasis.locale === slice.languageTag &&
    fromBasis.locale === toBasis.locale &&
    fromBasis.incarnation === toBasis.incarnation &&
    previousSeal.catalogBasis === catalogSearchBasisStamp(fromBasis) &&
    request.step === 'PATCH' &&
    request.terminal &&
    request.previous.setId === previousSeal.setId &&
    request.previous.digest === previousSeal.digest &&
    coreSearchStableJson(request.slice) === coreSearchStableJson(slice) &&
    request.catalogBasis === catalogSearchBasisStamp(toBasis) &&
    response.step === request.step &&
    response.outcome === 'SEALED' &&
    response.includedProductRefs.every(
      (ref) => requestedById.get(ref.resourceId)?.some((requested) => samePlainData(requested, ref)) === true,
    ) &&
    response.seal.catalogBasis === request.catalogBasis
  );
};

const matchesPatchChain = (
  interval: DiscoveryCoveredRunEvidence['interval'],
  initial: { readonly basis: Basis; readonly seal: GuestCoverageSeal },
  slice: DiscoveryCoverageSlice,
  start: bigint,
  proof: DiscoveryCoveredLaneCoverage,
): boolean => {
  let terminal = initial;
  for (const [index, patch] of interval.entries()) {
    if (
      patch.revision !== (start + BigInt(index) + 1n).toString() ||
      !sameCatalogSearchBasis(terminal.basis, patch.fromBasis) ||
      !sameSeal(terminal.seal, patch.previousSeal) ||
      !matchesPatch(patch, slice)
    ) {
      return false;
    }
    terminal = { basis: patch.toBasis, seal: patch.response.seal };
  }
  return (
    proof.coveredInvalidationRevision === (start + BigInt(interval.length)).toString() &&
    initial.seal.catalogBasis === catalogSearchBasisStamp(initial.basis) &&
    sameCatalogSearchBasis(terminal.basis, proof.toBasis) &&
    sameSeal(terminal.seal, proof.seal)
  );
};

const matchesCoveredStage = (
  input: Extract<CoreSearchCoverageValidation, { kind: 'activate' }>,
  proof: DiscoveryCoveredLaneCoverage,
  run: DiscoveryActivationRunEvidence,
): boolean => {
  const { covered, stage } = run;
  if (
    covered === undefined ||
    proof.expectedActiveRevision !== input.expectedActiveRevision ||
    proof.expectedActiveRevision !== covered.expectedActiveRevision ||
    proof.expectedInvalidationRevision !== input.expectedInvalidationRevision ||
    proof.expectedInvalidationRevision !== covered.expectedInvalidationRevision ||
    proof.coveredInvalidationRevision !== input.coveredInvalidationRevision ||
    !sameKeys(proof.coveredChangeKeys, input.coveredChangeKeys ?? []) ||
    !sameKeys(
      proof.coveredChangeKeys,
      covered.interval.map(({ changeKey }) => changeKey),
    ) ||
    !matchesAcknowledgedProgress(
      { ...input, documentCount: stage.progress.documentCount, expectedDigest: stage.progress.digest },
      stage,
    ) ||
    (covered.interval.length === 0
      ? !matchesAcknowledgedProgress(input, stage)
      : covered.patchedProgress.activeRevision !== covered.expectedActiveRevision ||
        !matchesAcknowledgedProgress(input, {
          ...stage,
          expectedDocumentCount: proof.documentCount,
          progress: covered.patchedProgress,
        })) ||
    proof.documentCount !== input.expectedDocumentCount ||
    proof.digest !== input.expectedDigest
  ) {
    return false;
  }
  const start = BigInt(proof.expectedInvalidationRevision);
  const initial = { basis: run.catalogTraversal.basis, seal: run.build.result.seal };
  return matchesPatchChain(covered.interval, initial, run.slice, start, proof);
};

const verifyProfile = (structured: LaneBinding, unit: CoreSearchProjectionUnit, basis: Basis, fingerprint: string) => {
  const binding = resolveCoreSearchStructuredProfile({ structured }, unit);
  if (Result.isFailure(binding)) {
    return Effect.fail(binding.failure);
  }
  if (
    basis.tenantId !== unit.tenantId ||
    binding.success?.lexicalScope.consumer !== 'commerce-search' ||
    binding.success.fingerprint !== fingerprint ||
    binding.success.profile.language !== basis.locale.split('-')[0]
  ) {
    return Effect.fail(invalid('Discovery coverage does not match the configured lane profile'));
  }
  return Effect.succeed(binding.success.lexicalScope);
};

type Checkpoint = Extract<CoreSearchCoverageValidation, { kind: 'checkpoint' }>;

const matchesCheckpointFences = (input: Checkpoint, command: CoreSearchCoveredChange, advanced: boolean): boolean => {
  const isRevision = Schema.is(DiscoveryRevisionSchema);
  return (
    isRevision(command.expectedActiveRevision) &&
    isRevision(command.expectedInvalidationRevision) &&
    isRevision(input.expectedActiveRevision) &&
    isRevision(input.expectedInvalidationRevision) &&
    input.expectedActiveRevision === (BigInt(command.expectedActiveRevision) + (advanced ? 1n : 0n)).toString() &&
    input.expectedInvalidationRevision === (BigInt(command.expectedInvalidationRevision) + 1n).toString()
  );
};

const matchesPreparedChange = (
  proof: typeof DiscoveryChangeCoverageSchema.Type,
  command: CoreSearchCoveredChange,
  prepared: DiscoveryPreparedChangeEvidence,
  targets: readonly string[],
): boolean =>
  proof.changeKey === command.changeKey &&
  proof.changeKey === prepared.changeKey &&
  sameKeys(targets, proof.mutationKeys) &&
  sameKeys(targets, prepared.mutationKeys) &&
  sameCatalogSearchBasis(prepared.fromBasis, proof.fromBasis) &&
  sameCatalogSearchBasis(prepared.toBasis, proof.toBasis) &&
  prepared.previousSeal.setId === proof.previous.setId &&
  prepared.previousSeal.digest === proof.previous.digest &&
  matchesPatch(prepared, prepared.slice) &&
  sameSeal(prepared.response.seal, proof.seal);

const validateCheckpoint = Effect.fn('CommerceSearch.validateDiscoveryCheckpoint')(function* validateCheckpoint(
  input: Extract<CoreSearchCoverageValidation, { kind: 'checkpoint' }>,
  context: OutboxWorkerHandlerContext,
  structured: LaneBinding,
  evidence: DiscoveryActivationEvidence,
) {
  const invocation = yield* CurrentCoveredChange;
  if (Option.isNone(invocation) || invocation.value.context !== context) {
    return yield* invalid('Discovery checkpoint requires its covered change invocation');
  }
  const { command, prepared } = invocation.value;
  const proof = yield* Schema.decodeUnknownEffect(
    DiscoveryChangeCoverageSchema,
    discoveryCoverageParseOptions,
  )(input.coverage).pipe(Effect.mapError((cause) => invalid('Invalid discovery change coverage', cause)));
  const unit = yield* discoveryProjectionUnit({ laneId: proof.laneId, tenantId: context.tenantId }).pipe(
    Effect.mapError((cause) => invalid(invalidLaneIdentity, cause)),
  );
  const targets = command.mutations.map((mutation) => {
    const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
    return matchesUnit(input, { ...ref, projection: mutation.projection }) ? ref.resourceId : '';
  });
  if (
    !matchesCheckpointFences(input, command, prepared.advanced) ||
    !matchesUnit(input, unit) ||
    !matchesUnit(input, prepared.unit) ||
    input.generationKey !== proof.generationKey ||
    input.generationKey !== prepared.generationKey ||
    input.rebuildVersion !== proof.rebuildVersion ||
    input.rebuildVersion !== prepared.rebuildVersion ||
    input.expectedDigest !== prepared.activeDigest ||
    input.documentCount !== prepared.documentCount ||
    coreSearchStableJson(input.coverage) !== coreSearchStableJson(command.coverage) ||
    !matchesPreparedChange(proof, command, prepared, targets)
  ) {
    return yield* invalid('Discovery checkpoint does not match the prepared covered change');
  }
  const scope = yield* verifyProfile(structured, unit, proof.toBasis, proof.profileFingerprint);
  if (prepared.scope.tenantId !== unit.tenantId || scope.storefrontId !== prepared.slice.storefrontAppId) {
    return yield* invalid('Discovery change does not match the configured seller scope');
  }
  return yield* verifyOwnerEvidence(prepared, proof.toBasis, proof.seal, context, evidence);
});

const stageMismatch = 'Discovery coverage does not match the sealed staged generation';
const receiptMismatch = 'Discovery receipt does not match the acknowledged run traversal';
const verifyActivationRun = Effect.fn('CommerceSearch.verifyDiscoveryActivationRun')(function* verifyActivationRun(
  input: Extract<CoreSearchCoverageValidation, { kind: 'activate' }>,
  proof: DiscoveryLaneCoverage | DiscoveryCoveredLaneCoverage,
  run: DiscoveryActivationRunEvidence,
  unit: CoreSearchProjectionUnit,
  storefrontId: string,
) {
  if (
    run.scope.tenantId !== unit.tenantId ||
    run.slice.languageTag !== proof.catalogReceipt.basis.locale ||
    coreSearchStableJson(run.catalogTraversal) !== coreSearchStableJson(proof.catalogReceipt)
  ) {
    return yield* invalid(receiptMismatch);
  }
  if (storefrontId !== run.slice.storefrontAppId) {
    return yield* invalid('Discovery run does not match the configured storefront');
  }
  if ('toBasis' in proof) {
    if (!matchesCoveredStage(input, proof, run)) {
      return yield* invalid('Discovery covered interval does not match the acknowledged patched generation');
    }
  } else {
    if (!matchesAcknowledgedProgress(input, run.stage)) {
      return yield* invalid('Discovery staged progress does not match the acknowledged positive pages');
    }
    if (!sameSeal(run.build.result.seal, proof.seal)) {
      return yield* invalid('Discovery seal does not match the run build');
    }
  }
  return yield* Effect.void;
});

const readActivationSlice = Effect.fn('CommerceSearch.readDiscoveryActivationSlice')(function* read(
  unit: CoreSearchProjectionUnit,
  context: OutboxWorkerHandlerContext,
  evidence: Pick<DiscoveryActivationEvidence, 'readLaneSlice'>,
) {
  const row = yield* evidence
    .readLaneSlice(unit, context)
    .pipe(Effect.mapError((cause) => invalid('Discovery lane slice evidence is unavailable', cause)));
  if (Option.isNone(row) || row.value.laneId !== unit.projection.sliceKey) {
    return yield* invalid('Discovery lane has no accessible owning slice');
  }
  return row.value;
});

const validateRetirement = (
  input: Extract<CoreSearchCoverageValidation, { kind: 'activate' }>,
  proof: typeof DiscoveryRetirementCoverageSchema.Type,
  slice: Effect.Success<ReturnType<typeof readActivationSlice>>,
  covered: boolean,
) =>
  !covered &&
  slice.state === 'RETIRED' &&
  slice.sliceId === proof.sliceId &&
  input.documentCount === 0 &&
  input.expectedDocumentCount === 0 &&
  input.expectedActiveRevision === proof.expectedActiveRevision &&
  input.expectedInvalidationRevision === proof.expectedInvalidationRevision
    ? Effect.void
    : Effect.fail(invalid('Discovery retirement does not match the empty staged generation and retired slice'));

export const validateDiscoveryCoverage = Effect.fn('CommerceSearch.validateDiscoveryCoverage')(function* validate(
  input: CoreSearchCoverageValidation,
  context: OutboxWorkerHandlerContext,
  structured: LaneBinding,
  evidence: DiscoveryActivationEvidence,
) {
  if (!isDiscoveryRunner(context, input.tenantId)) {
    return yield* invalid('Discovery activation requires a verified runner delivery');
  }
  if (input.kind === 'checkpoint') {
    return yield* validateCheckpoint(input, context, structured, evidence);
  }
  const covered = input.coveredChangeKeys !== undefined && input.coveredInvalidationRevision !== undefined;
  if (!covered && (input.coveredChangeKeys !== undefined || input.coveredInvalidationRevision !== undefined)) {
    return yield* invalid('Discovery activation has an incomplete covered interval');
  }
  const proof = yield* Schema.decodeUnknownEffect(
    Schema.Union([DiscoveryCoveredLaneCoverageSchema, DiscoveryLaneCoverageSchema, DiscoveryRetirementCoverageSchema]),
    discoveryCoverageParseOptions,
  )(input.coverage).pipe(Effect.mapError((cause) => invalid('Invalid discovery lane coverage', cause)));
  const unit = yield* discoveryProjectionUnit({ laneId: proof.laneId, tenantId: context.tenantId }).pipe(
    Effect.mapError((cause) => invalid(invalidLaneIdentity, cause)),
  );
  if (
    !matchesUnit(input, unit) ||
    input.generationKey !== proof.generationKey ||
    input.rebuildVersion !== proof.rebuildVersion
  ) {
    return yield* invalid(stageMismatch);
  }
  const owningSlice = yield* readActivationSlice(unit, context, evidence);
  if ('sliceId' in proof) {
    return yield* validateRetirement(input, proof, owningSlice, covered);
  }
  if (owningSlice.state === 'RETIRED') {
    return yield* invalid('Discovery builds cannot activate on a retired slice');
  }
  const terminalBasis = 'toBasis' in proof ? proof.toBasis : proof.catalogReceipt.basis;
  if (
    covered !== 'toBasis' in proof ||
    proof.catalogReceipt.basis.tenantId !== unit.tenantId ||
    !Schema.is(DiscoveryRevisionSchema)(input.expectedActiveRevision) ||
    (!('toBasis' in proof) && !matchesOrdinaryStage(input, proof))
  ) {
    return yield* invalid(stageMismatch);
  }
  const scope = yield* verifyProfile(structured, unit, terminalBasis, proof.profileFingerprint);
  const run = yield* evidence
    .readRun({ generationKey: input.generationKey, rebuildVersion: input.rebuildVersion, unit }, context)
    .pipe(Effect.mapError((cause) => invalid('Discovery run evidence is unavailable', cause)));
  if (Option.isNone(run)) {
    return yield* invalid(receiptMismatch);
  }
  yield* verifyActivationRun(input, proof, run.value, unit, scope.storefrontId);
  return yield* verifyOwnerEvidence(run.value, terminalBasis, proof.seal, context, evidence);
});

const laneRegistration = (
  structured: LaneBinding,
  validateCoverage: CoreSearchProjectionRegistration['validateCoverage'],
): CoreSearchProjectionRegistration => ({
  projectionKey,
  sources: [source],
  structured,
  validateCoverage,
  workers: [discoveryProjectionWorker],
  writerModuleKey,
});

/** The deployment supplies trusted lane bindings; never resolve them from the proof. */
export const discoveryProjectionRegistration = (
  structured: LaneBinding,
  evidence: DiscoveryActivationEvidence,
): CoreSearchProjectionRegistration =>
  laneRegistration(structured, (input, context) => validateDiscoveryCoverage(input, context, structured, evidence));

/**
 * The registration of a retired lane's reclamation (#1703): it activates only the empty generation of a retirement
 * proof for the lane's retired owning slice, never a build, and binds no structured profile, so the empty generation
 * needs no configuration and pins none. The same unit's generations are retired through it afterwards.
 */
export const discoveryRetirementRegistration = (
  evidence: Pick<DiscoveryActivationEvidence, 'readLaneSlice'>,
): CoreSearchProjectionRegistration => ({
  projectionKey,
  sources: [source],
  validateCoverage: Effect.fn('CommerceSearch.validateDiscoveryRetirement')(function* validate(
    input: CoreSearchCoverageValidation,
    context: OutboxWorkerHandlerContext,
  ) {
    if (!isDiscoveryRunner(context, input.tenantId) || input.kind !== 'activate') {
      return yield* invalid('Discovery retirement requires a verified runner activation');
    }
    const covered = input.coveredChangeKeys !== undefined || input.coveredInvalidationRevision !== undefined;
    const proof = yield* Schema.decodeUnknownEffect(
      DiscoveryRetirementCoverageSchema,
      discoveryCoverageParseOptions,
    )(input.coverage).pipe(Effect.mapError((cause) => invalid('Invalid discovery retirement coverage', cause)));
    const unit = yield* discoveryProjectionUnit({ laneId: proof.laneId, tenantId: context.tenantId }).pipe(
      Effect.mapError((cause) => invalid(invalidLaneIdentity, cause)),
    );
    if (
      !matchesUnit(input, unit) ||
      input.generationKey !== proof.generationKey ||
      input.rebuildVersion !== proof.rebuildVersion
    ) {
      return yield* invalid(stageMismatch);
    }
    return yield* validateRetirement(input, proof, yield* readActivationSlice(unit, context, evidence), covered);
  }),
  workers: [discoveryProjectionWorker],
  writerModuleKey,
});

/** The storefront read host's registration of one lane: it reads the lane's pages and never activates a lane. */
export const discoveryReadRegistration = (structured: LaneBinding): CoreSearchProjectionRegistration =>
  laneRegistration(structured, () => Effect.fail(invalid('A storefront read host never activates a discovery lane')));

/**
 * The storefront read host's registration of the discovery projection itself, without a lane: Core finds a unit's
 * registration by projection key, writer and source, so this one admits the generation read of every lane the read
 * checks before it pages that lane with `discoveryReadRegistration`.
 */
export const discoveryGenerationReadRegistration: CoreSearchProjectionRegistration = {
  projectionKey,
  sources: [source],
  validateCoverage: () => Effect.fail(invalid('A storefront read host never activates a discovery lane')),
  workers: [discoveryProjectionWorker],
  writerModuleKey,
};
