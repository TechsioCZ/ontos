import { sameCatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchBasis,
  CatalogSearchProductRef,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { coreSearchGenerationDigest } from '@app/core-runtime';
import type {
  CoreSearchGenerationProgress,
  CoreSearchProjectionStoreService,
  OutboxWorkerHandlerContext,
} from '@app/core-runtime';
import type {
  CoreSearchCatchUpStoreService,
  CoreSearchCoveredActivation,
} from '@app/core-runtime/search/catch-up/contracts';
import { coreSearchStableDigest } from '@app/core-runtime/search/structured/contracts';
import { STRUCTURED_MAX_PAGE_CODES, STRUCTURED_MAX_PAGE_MEMBERS } from '@app/core-runtime/search/structured/model';
import { Effect, Option, Predicate, Result, Schema } from 'effect';

import type { ProjectionSourceBasis } from '../change/revisions.ts';
import { DiscoveryRevisionSchema, encodeDiscoveryCoveredLaneCoverage } from './activation-proof.ts';
import {
  discoveryDeferred as deferred,
  discoveryRoundLimit as maxRounds,
  isDiscoveryRebuild,
  prepareDiscoveryPatch,
  readDiscoveryImpactSet,
  replayDiscoveryPatch,
  sameDiscoveryPatchEvidence,
  sealCommitment,
} from './covered-change.ts';
import type {
  DiscoveryPatchIdentity,
  DiscoveryPatchInput,
  DiscoveryPatchSourcePart,
  DiscoveryServingChangePorts,
  discoveryCatchUpUnavailable,
} from './covered-change.ts';
import type { DiscoveryActivationRunEvidence, DiscoveryCoveredRunEvidence } from './registration.ts';

const rebuild = { _tag: 'REBUILD' } as const;
/** Intervening Core keys one covered activation can name; equality is allowed, more needs a rebuild. */
export const discoveryCoveredKeyLimit = 1000;
interface BudgetedDocument {
  readonly structured?: { readonly codes: readonly unknown[]; readonly members: readonly unknown[] };
}

/** Core's structured budget of one patch: member rows (a document without members is one virtual row) and codes. */
export const fitsDiscoveryPatchBudget = (documents: readonly BudgetedDocument[]) =>
  documents.reduce((count, { structured }) => count + Math.max(structured?.members.length ?? 0, 1), 0) <=
    STRUCTURED_MAX_PAGE_MEMBERS &&
  documents.reduce((count, { structured }) => count + (structured?.codes.length ?? 0), 0) <= STRUCTURED_MAX_PAGE_CODES;
const isSequentialInterval = (sets: readonly Pick<CommittedSet, 'revision'>[], after: string, through: string) =>
  BigInt(sets.length) === BigInt(through) - BigInt(after) &&
  sets.every(({ revision }, index) => BigInt(revision) === BigInt(after) + BigInt(index + 1));
type Unavailable = ReturnType<typeof discoveryCatchUpUnavailable>;
type Interval = DiscoveryCoveredRunEvidence['interval'];
type Activation = ReturnType<CoreSearchCatchUpStoreService['activateCovered']>;

interface CommittedSet {
  readonly changeKey: CoreSearchCoveredActivation['coveredChangeKeys'][number];
  readonly fromBasis: CatalogSearchBasis;
  readonly productRefs: readonly CatalogSearchProductRef[];
  readonly revision: string;
  readonly toBasis: CatalogSearchBasis;
}

interface StagingProgress {
  readonly coveredChangeKeys: CoreSearchCoveredActivation['coveredChangeKeys'];
  readonly interval: Interval;
  readonly observations: ReadonlyMap<string, ProjectionSourceBasis>;
  readonly patchedProgress: CoreSearchGenerationProgress;
}

export interface DiscoveryStagingCatchUp extends Omit<DiscoveryPatchInput, 'previousBuildVersion' | 'previousSeal'> {
  readonly context: OutboxWorkerHandlerContext;
  readonly evidence: DiscoveryActivationRunEvidence;
  readonly expectedActiveRevision: string;
  readonly expectedInvalidationRevision: string;
  readonly generationKey: CoreSearchCoveredActivation['generationKey'];
  readonly laneId: string;
  readonly observations: ReadonlyMap<string, ProjectionSourceBasis>;
  readonly profileFingerprint: string;
  readonly rebuildVersion: string;
  readonly resume?: StagingProgress;
  readonly runId: string;
  readonly runnerId: string;
  readonly sealRevision: string;
}

interface PromotionIntent {
  readonly command: CoreSearchCoveredActivation;
  readonly expectedSealRevision: string;
  readonly progress: StagingProgress;
}

interface PatchPin {
  readonly commandDigest: string;
  readonly entry: Interval[number];
  readonly resultDigest: string;
  readonly sourceParts: readonly DiscoveryPatchSourcePart[];
}

interface PatchReceipt extends PatchPin {
  readonly acknowledgment?: Pick<StagingProgress, 'observations' | 'patchedProgress'> & {
    readonly commandDigest: string;
  };
}

export interface DiscoveryCatchUpPorts {
  readonly acknowledgePatch: (
    input: DiscoveryStagingCatchUp,
    progress: StagingProgress,
    commandDigest: string,
  ) => Effect.Effect<void, Unavailable>;
  readonly core: Pick<CoreSearchProjectionStoreService, 'readGenerationForWorker'> &
    Pick<CoreSearchCatchUpStoreService, 'activateCovered' | 'patchStaging'>;
  readonly owners: DiscoveryServingChangePorts['owners'];
  /** Pin owner evidence and the exact staging command digest before the patch; no index bytes are stored. */
  readonly pinPatch: (input: DiscoveryStagingCatchUp, pin: PatchPin) => Effect.Effect<void, Unavailable>;
  /** Prove publication predecessors through any intervening serving reseals; persist the promotion intent before activation. */
  readonly pinPromotion: (
    input: DiscoveryStagingCatchUp,
    command: CoreSearchCoveredActivation,
    progress: StagingProgress,
  ) => Effect.Effect<string, Unavailable>;
  /** Join the scoped serving receipts to the requested ledger interval; Core checks the exact key membership at activation. */
  readonly readInterval: (
    input: DiscoveryStagingCatchUp,
    after: string,
    through: string,
  ) => Effect.Effect<readonly CommittedSet[], Unavailable>;
  /** Read ordered pin/ack pairs under the exact seller, run, unit, generation/version, begin fences and base manifest. */
  readonly readPatchReceipts: (input: DiscoveryStagingCatchUp) => Effect.Effect<readonly PatchReceipt[], Unavailable>;
  /** Recover the exact activation command and publication predecessor from the run receipt. */
  readonly readPromotion: (
    input: DiscoveryStagingCatchUp,
  ) => Effect.Effect<Option.Option<PromotionIntent>, Unavailable>;
  /** Persist or recover the identity allocated by next_slice_version for this staging patch. */
  readonly reservePatch: (
    input: DiscoveryStagingCatchUp,
    set: CommittedSet,
  ) => Effect.Effect<DiscoveryPatchIdentity, Unavailable>;
  readonly withActivationEvidence: (
    input: DiscoveryStagingCatchUp,
    evidence: DiscoveryActivationRunEvidence,
    activate: Activation,
  ) => Activation;
}

const sameEntry = (left: Interval[number], right: Interval[number]) =>
  left.changeKey === right.changeKey && left.revision === right.revision && sameDiscoveryPatchEvidence(left, right);

// The worker read reports the *current* serving active revision, not the staging begin fence.
const sameManifest = (left: CoreSearchGenerationProgress, right: CoreSearchGenerationProgress) =>
  left.status === right.status &&
  left.generationKey === right.generationKey &&
  left.nextPage === right.nextPage &&
  left.digest === right.digest &&
  left.documentCount === right.documentCount;

const matchesPatchProgress = (
  progress: CoreSearchGenerationProgress,
  predecessor: CoreSearchGenerationProgress,
  resultDigest: string,
  beginActiveRevision: string,
  readBack?: CoreSearchGenerationProgress,
) =>
  progress.activeRevision === beginActiveRevision &&
  sameManifest(progress, {
    ...predecessor,
    digest: resultDigest,
    documentCount: readBack?.digest === resultDigest ? readBack.documentCount : progress.documentCount,
  });

const patchInterval = Effect.fn('CommerceSearch.patchDiscoveryInterval')(function* patchInterval(
  input: DiscoveryStagingCatchUp,
  ports: DiscoveryCatchUpPorts,
  initial: StagingProgress,
  sets: readonly CommittedSet[],
  replay?: { readonly pin: PatchPin; readonly stage: CoreSearchGenerationProgress },
) {
  return yield* Effect.reduce(
    sets,
    (): StagingProgress | typeof rebuild => initial,
    Effect.fn('CommerceSearch.patchDiscoveryIntervalSet')(function* patchSet(state, set) {
      if (isDiscoveryRebuild(state)) {
        return state;
      }
      const last = state.interval.at(-1);
      const patchedSeal = last?.response.seal ?? input.evidence.build.result.seal;
      const basis = last?.toBasis ?? input.evidence.catalogTraversal.basis;
      if (!sameCatalogSearchBasis(set.fromBasis, basis) || state.coveredChangeKeys.includes(set.changeKey)) {
        return rebuild;
      }
      const identity =
        replay === undefined
          ? yield* ports.reservePatch(input, set)
          : { patchId: replay.pin.entry.request.patchId, version: String(replay.pin.entry.request.buildVersion) };
      const patchInput = {
        ...input,
        previousBuildVersion: last === undefined ? input.rebuildVersion : String(last.request.buildVersion),
        previousSeal: patchedSeal,
      };
      const prepared = yield* (
        replay === undefined
          ? prepareDiscoveryPatch(patchInput, ports.owners, set, identity, state.observations)
          : replayDiscoveryPatch(patchInput, set, identity, replay.pin.sourceParts, state.observations)
      ).pipe(Effect.catchTag('DiscoveryReadStopped', () => Effect.succeed(rebuild)));
      if (isDiscoveryRebuild(prepared)) {
        return prepared;
      }
      const entry = { ...prepared.evidence, changeKey: set.changeKey, revision: set.revision };
      const command = {
        ...input.unit,
        changeKey: set.changeKey,
        deletes: prepared.mutations.flatMap((mutation) => (mutation.kind === 'delete' ? [mutation.ref] : [])),
        documents: prepared.mutations.flatMap((mutation) => (mutation.kind === 'upsert' ? [mutation.document] : [])),
        generationKey: input.generationKey,
        kind: 'patch',
      } as const;
      // One key is never split or truncated: a key over Core's patch budget cannot be covered.
      if (!fitsDiscoveryPatchBudget(command.documents)) {
        return rebuild;
      }
      const pin = {
        commandDigest: coreSearchStableDigest(command),
        entry,
        resultDigest: coreSearchGenerationDigest(
          state.patchedProgress.digest,
          coreSearchStableDigest({ deletes: command.deletes, documents: command.documents }),
        ),
        sourceParts: prepared.sourceParts,
      };
      if (replay === undefined) {
        yield* ports.pinPatch(input, pin);
      } else if (
        !sameEntry(replay.pin.entry, pin.entry) ||
        replay.pin.commandDigest !== pin.commandDigest ||
        replay.pin.resultDigest !== pin.resultDigest
      ) {
        return rebuild;
      }
      const patchedProgress = yield* ports.core.patchStaging(command, input.context);
      if (
        !matchesPatchProgress(
          patchedProgress,
          state.patchedProgress,
          pin.resultDigest,
          input.expectedActiveRevision,
          replay?.stage,
        )
      ) {
        return rebuild;
      }
      const next = {
        coveredChangeKeys: [...state.coveredChangeKeys, set.changeKey],
        interval: [...state.interval, entry],
        observations: prepared.observations,
        patchedProgress,
      };
      yield* ports.acknowledgePatch(input, next, pin.commandDigest);
      return next;
    }),
  );
});

const observationDigest = (observations: StagingProgress['observations']) =>
  coreSearchStableDigest([...observations].toSorted(([left], [right]) => left.localeCompare(right)));

const isOwnProgress = (progress: StagingProgress, base: StagingProgress, receipts: readonly PatchReceipt[]) => {
  const { length } = progress.interval;
  const endpoint = length === 0 ? base : receipts[length - 1]?.acknowledgment;
  if (endpoint === undefined || progress.coveredChangeKeys.length !== length) {
    return false;
  }
  for (const [index, entry] of progress.interval.entries()) {
    const receipt = receipts[index];
    if (
      receipt === undefined ||
      entry.changeKey !== progress.coveredChangeKeys[index] ||
      !sameEntry(entry, receipt.entry)
    ) {
      return false;
    }
  }
  return (
    sameManifest(progress.patchedProgress, endpoint.patchedProgress) &&
    progress.patchedProgress.activeRevision === base.patchedProgress.activeRevision &&
    observationDigest(progress.observations) === observationDigest(endpoint.observations)
  );
};

const acknowledgedPrefix = (
  input: DiscoveryStagingCatchUp,
  candidates: readonly StagingProgress[],
  base: StagingProgress,
  receipts: readonly PatchReceipt[],
) => {
  const last = receipts.at(-1);
  const pin = last?.acknowledgment === undefined ? last : undefined;
  const acknowledgedCount = receipts.length - Number(pin !== undefined);
  const keys = new Set(receipts.map(({ entry }) => entry.changeKey));
  const valid =
    keys.size === receipts.length &&
    receipts.every(({ acknowledgment, commandDigest, entry, resultDigest }, index) => {
      const previous = receipts[index - 1]?.entry;
      return (
        commandDigest.length > 0 &&
        resultDigest.length > 0 &&
        sameCatalogSearchBasis(entry.fromBasis, previous?.toBasis ?? input.evidence.catalogTraversal.basis) &&
        sealCommitment(entry.previousSeal) ===
          sealCommitment(previous?.response.seal ?? input.evidence.build.result.seal) &&
        String(entry.request.previous.setId) === entry.previousSeal.setId &&
        entry.request.previous.digest === entry.previousSeal.digest &&
        (acknowledgment === undefined
          ? index === acknowledgedCount
          : acknowledgment.commandDigest === commandDigest &&
            acknowledgment.patchedProgress.activeRevision === input.expectedActiveRevision &&
            sameManifest(acknowledgment.patchedProgress, {
              ...base.patchedProgress,
              digest: resultDigest,
              documentCount: acknowledgment.patchedProgress.documentCount,
            }))
      );
    });
  if (!valid || !candidates.every((candidate) => isOwnProgress(candidate, base, receipts))) {
    return Option.none();
  }
  const tip = candidates.toSorted((left, right) => right.interval.length - left.interval.length)[0] ?? base;
  return tip.interval.length === acknowledgedCount ? Option.some({ pin, tip }) : Option.none();
};

type GenerationRead = Effect.Success<ReturnType<DiscoveryCatchUpPorts['core']['readGenerationForWorker']>>;
export const invalidatedSince = (current: GenerationRead, revision: string) =>
  Schema.is(DiscoveryRevisionSchema)(revision) && BigInt(current.invalidationRevision) > BigInt(revision);

const movedDuringRound = (current: GenerationRead, rechecked: GenerationRead) =>
  current.activeRevision !== rechecked.activeRevision ||
  current.invalidationRevision !== rechecked.invalidationRevision;

const reconcilePromotion = (
  activation: Activation,
  ports: DiscoveryCatchUpPorts,
  { context, unit }: DiscoveryStagingCatchUp,
  expectedSealRevision: string,
) =>
  activation.pipe(
    Effect.result,
    Effect.flatMap((progress) =>
      ports.core
        .readGenerationForWorker(unit, context)
        .pipe(Effect.map((committed) => ({ committed, expectedSealRevision, progress }))),
    ),
  );

const matchesPromotion = (
  committed: Effect.Success<ReturnType<DiscoveryCatchUpPorts['core']['readGenerationForWorker']>>,
  generationKey: string,
  rebuildVersion: string,
  activeRevision: string,
  through: string,
) =>
  !(
    committed.activeGenerationKey !== generationKey ||
    committed.rebuildVersion !== rebuildVersion ||
    !committed.coverageVerified ||
    committed.activeRevision !== activeRevision ||
    committed.invalidationRevision !== through ||
    committed.coveredInvalidationRevision !== through
  );

const activated = (
  catalogBasis: CatalogSearchBasis,
  coveredInvalidationRevision: string,
  expectedSealRevision: string,
  progress: CoreSearchGenerationProgress,
  seal: DiscoveryActivationRunEvidence['build']['result']['seal'],
) => ({
  _tag: 'ACTIVATED' as const,
  catalogBasis,
  coveredInvalidationRevision,
  expectedSealRevision,
  progress,
  seal,
});

const runPromotion = (
  input: DiscoveryStagingCatchUp,
  ports: DiscoveryCatchUpPorts,
  { command, expectedSealRevision, progress }: PromotionIntent,
) =>
  reconcilePromotion(
    ports.withActivationEvidence(
      input,
      {
        ...input.evidence,
        covered: {
          expectedActiveRevision: input.expectedActiveRevision,
          expectedInvalidationRevision: input.expectedInvalidationRevision,
          interval: progress.interval,
          patchedProgress: progress.patchedProgress,
        },
      },
      ports.core.activateCovered(command, input.context),
    ),
    ports,
    input,
    expectedSealRevision,
  );

const attemptPromotion = Effect.fn('CommerceSearch.attemptDiscoveryPromotion')(function* attemptPromotion(
  input: DiscoveryStagingCatchUp,
  ports: DiscoveryCatchUpPorts,
  next: StagingProgress,
  toBasis: CatalogSearchBasis,
  through: string,
) {
  const { expectedActiveRevision, expectedInvalidationRevision, generationKey, laneId, rebuildVersion, unit } = input;
  const seal = next.interval.at(-1)?.response.seal ?? input.evidence.build.result.seal;
  const { digest, documentCount } = next.patchedProgress;
  const traversal = input.evidence.catalogTraversal;
  if (!Predicate.isTagged(traversal.position, 'SUFFIX_EXHAUSTED')) {
    return rebuild;
  }
  const coverage = yield* encodeDiscoveryCoveredLaneCoverage({
    _tag: 'commerce_search_discovery_covered_lane_v1',
    catalogReceipt: { ...traversal, position: traversal.position },
    coveredChangeKeys: next.coveredChangeKeys,
    coveredInvalidationRevision: through,
    digest,
    documentCount,
    expectedActiveRevision,
    expectedInvalidationRevision,
    generationKey,
    laneId,
    profileFingerprint: input.profileFingerprint,
    rebuildVersion,
    seal,
    toBasis,
  });
  const command = {
    ...unit,
    coverage,
    coveredChangeKeys: next.coveredChangeKeys,
    coveredInvalidationRevision: through,
    expectedActiveRevision,
    expectedDigest: digest,
    expectedDocumentCount: documentCount,
    expectedInvalidationRevision,
    generationKey,
    kind: 'activate',
  } as const;
  const predecessor = yield* ports.pinPromotion(input, command, next);
  const intent = { command, expectedSealRevision: predecessor, progress: next };
  const attempted = yield* runPromotion(input, ports, intent);
  const promotion =
    Result.isFailure(attempted.progress) && attempted.committed.activeGenerationKey === generationKey
      ? yield* runPromotion(input, ports, intent)
      : attempted;
  return { promotion, seal };
});

const replayPendingPatch = Effect.fn('CommerceSearch.replayPendingDiscoveryPatch')(function* replayPendingPatch(
  input: DiscoveryStagingCatchUp,
  ports: DiscoveryCatchUpPorts,
  tip: StagingProgress,
  pin: PatchPin,
  stage: CoreSearchGenerationProgress,
  through: string,
) {
  const after = tip.interval.at(-1)?.revision ?? input.expectedInvalidationRevision;
  const { entry } = pin;
  if (BigInt(entry.revision) > BigInt(through)) {
    return rebuild;
  }
  const sets = yield* ports.readInterval(input, after, entry.revision);
  const [set] = sets;
  if (
    sets.length !== 1 ||
    set === undefined ||
    set.changeKey !== entry.changeKey ||
    set.revision !== entry.revision ||
    !sameCatalogSearchBasis(set.fromBasis, entry.fromBasis) ||
    !sameCatalogSearchBasis(set.toBasis, entry.toBasis)
  ) {
    return rebuild;
  }
  return yield* patchInterval(input, ports, tip, sets, { pin, stage });
});

const resumeStaging = Effect.fn('CommerceSearch.resumeDiscoveryStaging')(function* resumeStaging(
  input: DiscoveryStagingCatchUp,
  ports: DiscoveryCatchUpPorts,
  current: GenerationRead,
  pending: PromotionIntent | undefined,
) {
  const { expectedInvalidationRevision, generationKey } = input;
  const base = {
    coveredChangeKeys: [],
    interval: [],
    observations: input.observations,
    patchedProgress: input.evidence.stage.progress,
  };
  const { stage } = current;
  if (
    stage === undefined ||
    stage.status !== 'staging' ||
    stage.generationKey !== generationKey ||
    base.patchedProgress.status !== 'staging' ||
    base.patchedProgress.generationKey !== generationKey ||
    base.patchedProgress.activeRevision !== input.expectedActiveRevision
  ) {
    return rebuild;
  }
  const receipts = yield* ports.readPatchReceipts(input);
  const entries = receipts.map(({ entry }) => entry);
  if (
    entries.length > discoveryCoveredKeyLimit ||
    !entries.every(({ revision }) => Schema.is(DiscoveryRevisionSchema)(revision)) ||
    !isSequentialInterval(
      entries,
      expectedInvalidationRevision,
      entries.at(-1)?.revision ?? expectedInvalidationRevision,
    )
  ) {
    return rebuild;
  }
  const resumed = acknowledgedPrefix(
    input,
    [pending?.progress, input.resume].filter(Predicate.isNotUndefined),
    base,
    receipts,
  );
  if (Option.isNone(resumed)) {
    return rebuild;
  }
  const { pin, tip } = resumed.value;
  const manifest = tip.patchedProgress;
  if (
    !sameManifest(stage, manifest) &&
    (pin === undefined ||
      !sameManifest(stage, {
        ...manifest,
        digest: pin.resultDigest,
        documentCount: stage.documentCount,
      }))
  ) {
    return rebuild;
  }
  return pin === undefined
    ? tip
    : yield* replayPendingPatch(input, ports, tip, pin, stage, current.invalidationRevision);
});

export const catchUpDiscoveryLane = Effect.fn('CommerceSearch.catchUpDiscoveryLane')(function* catchUpDiscoveryLane(
  input: DiscoveryStagingCatchUp,
  ports: DiscoveryCatchUpPorts,
) {
  const { context, expectedInvalidationRevision, generationKey, rebuildVersion, unit } = input;
  const pending = Option.getOrUndefined(yield* ports.readPromotion(input));
  const initialRead = yield* ports.core.readGenerationForWorker(unit, context);
  if (pending !== undefined && initialRead.activeGenerationKey === generationKey) {
    // An active generation is no longer patchable, and its exact replay cannot cover later keys.
    const through = pending.command.coveredInvalidationRevision;
    if (invalidatedSince(initialRead, through)) {
      return rebuild;
    }
    const { committed, expectedSealRevision, progress } = yield* runPromotion(input, ports, pending);
    const verified = yield* Effect.fromResult(progress);
    if (!matchesPromotion(committed, generationKey, rebuildVersion, verified.activeRevision, through)) {
      return deferred;
    }
    const last = pending.progress.interval.at(-1);
    return activated(
      last?.toBasis ?? input.evidence.catalogTraversal.basis,
      through,
      expectedSealRevision,
      verified,
      last?.response.seal ?? input.evidence.build.result.seal,
    );
  }
  const initial = yield* resumeStaging(input, ports, initialRead, pending);
  if (isDiscoveryRebuild(initial)) {
    return initial;
  }
  type Failure =
    | Effect.Error<Activation>
    | Unavailable
    | Effect.Error<ReturnType<typeof patchInterval>>
    | Effect.Error<ReturnType<typeof encodeDiscoveryCoveredLaneCoverage>>;
  const round = Effect.fn('CommerceSearch.convergeDiscoveryCatchUp')(function* converge(
    count: number,
    before: StagingProgress,
  ): Effect.fn.Return<typeof deferred | typeof rebuild | ReturnType<typeof activated>, Failure> {
    if (count === maxRounds) {
      return deferred;
    }
    const current = yield* ports.core.readGenerationForWorker(unit, context);
    const after = before.interval.at(-1)?.revision ?? expectedInvalidationRevision;
    const through = current.invalidationRevision;
    if (
      BigInt(through) < BigInt(after) ||
      BigInt(through) - BigInt(expectedInvalidationRevision) > BigInt(discoveryCoveredKeyLimit)
    ) {
      return rebuild;
    }
    const sets = yield* ports.readInterval(input, after, through);
    if (!isSequentialInterval(sets, after, through)) {
      return rebuild;
    }
    const next = yield* patchInterval(input, ports, before, sets);
    if (isDiscoveryRebuild(next)) {
      return next;
    }
    const last = next.interval.at(-1);
    const toBasis = last?.toBasis ?? input.evidence.catalogTraversal.basis;
    const impacts = yield* readDiscoveryImpactSet(toBasis, ports.owners.catalog);
    if (isDiscoveryRebuild(impacts)) {
      return impacts;
    }
    const rechecked = yield* ports.core.readGenerationForWorker(unit, context);
    if (impacts.productRefs.length > 0 || movedDuringRound(current, rechecked)) {
      return yield* round(count + 1, next);
    }
    const attempted = yield* attemptPromotion(input, ports, next, toBasis, through);
    if (isDiscoveryRebuild(attempted)) {
      return attempted;
    }
    const { promotion, seal } = attempted;
    const { committed, expectedSealRevision, progress } = promotion;
    if (Result.isFailure(progress)) {
      if (committed.activeGenerationKey === generationKey) {
        return yield* progress.failure;
      }
      const latest = yield* readDiscoveryImpactSet(toBasis, ports.owners.catalog);
      if (isDiscoveryRebuild(latest)) {
        return latest;
      }
      if (latest.productRefs.length > 0 || movedDuringRound(rechecked, committed)) {
        return yield* round(count + 1, next);
      }
      return yield* progress.failure;
    }
    if (!matchesPromotion(committed, generationKey, rebuildVersion, progress.success.activeRevision, through)) {
      return deferred;
    }
    return activated(toBasis, through, expectedSealRevision, progress.success, seal);
  });
  return yield* round(0, initial);
});
