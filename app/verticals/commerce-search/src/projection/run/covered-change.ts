import type {
  GuestCoverageBuildId,
  GuestCoverageBuildRequest,
  GuestCoverageBuildResponse,
  GuestCoverageSeal,
  GuestCoverageSlice,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { catalogSearchBasisStamp, sameCatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchBasis,
  CatalogSearchProductRef,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CatalogSearchSourceResponseSchema,
  catalogSearchSourceResponseMatchesRequest,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import type { CatalogSearchSourceRow } from '@app/catalog-selection-contracts/catalog-search-source-contract';
import {
  CoreSearchApplyChangeSchema,
  CoreSearchProjectionUnavailable,
  CoreSearchResourceRefSchema,
} from '@app/core-runtime';
import type {
  CoreSearchProjectionStoreService,
  CoreSearchProjectionUnit,
  OutboxWorkerHandlerContext,
} from '@app/core-runtime';
import type {
  CoreSearchCatchUpStoreService,
  CoreSearchCoveredChange,
} from '@app/core-runtime/search/catch-up/contracts';
import { coreSearchStableDigest, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Array as Arr, Data, DateTime, Effect, Option, Predicate, Result, Schema } from 'effect';

import { classifyProjectionObservation } from '../change/revisions.ts';
import type { ProjectionSourceBasis } from '../change/revisions.ts';
import { buildDiscoveryDocument } from '../document/build.ts';
import type { DiscoveryDocumentInput } from '../document/build.ts';
import { completeCatalogRows } from '../owner-sources/catalog-rows.ts';
import type { makeDiscoveryBuildSources } from '../owner-sources/clients.ts';
import { encodeDiscoveryChangeCoverage } from './activation-proof.ts';
import { applyDiscoveryCoveredChange } from './registration.ts';
import type { DiscoveryPatchEvidence } from './registration.ts';
import type { makeRunState } from './run-state.ts';

const partLimit = 30;
const setLimit = 1000;
/** Nonconvergent owner rounds tolerated in one wake before the work is deferred, never rebuilt. */
export const discoveryRoundLimit = 5;
const rebuild = { _tag: 'REBUILD' } as const;
export const discoveryDeferred = { _tag: 'DEFERRED' } as const;
export const isDiscoveryRebuild = Schema.is(Schema.TaggedStruct(rebuild._tag, {}));
const patch = 'PATCH';
export const discoveryCatchUpUnavailable = (reason: string) =>
  new CoreSearchProjectionUnavailable({ code: 'core_search_projection_unavailable', reason });

type Owners = Pick<ReturnType<typeof makeDiscoveryBuildSources>, 'catalog' | 'coverage'>;
type Mutation = CoreSearchCoveredChange['mutations'][number];
type LaneSeal = Parameters<ReturnType<typeof makeRunState>['sealLane']>[0];
type LaneSealWrite = ReturnType<ReturnType<typeof makeRunState>['sealLane']>;
type Unavailable = ReturnType<typeof discoveryCatchUpUnavailable>;

interface ImpactSet {
  readonly fromBasis: CatalogSearchBasis;
  readonly productRefs: readonly CatalogSearchProductRef[];
  readonly toBasis: CatalogSearchBasis;
}

/**
 * A pre-write read that must stop: a correlated Catalog RESTART (lost history, a rebuild) or a complete read
 * answered on another basis than the one full watermark of the traversal (a replan).
 */
class DiscoveryReadStopped extends Data.TaggedError('DiscoveryReadStopped')<{ readonly historyLost: boolean }> {}

const isSourceResponse = Schema.is(CatalogSearchSourceResponseSchema);

/** Shape and request correlation decide first; only then may a RESTART or an answer be dispatched. */
const readCorrelated = Effect.fn('CommerceSearch.readCorrelatedCatalog')(function* readCorrelated(
  catalog: Owners['catalog'],
  request: Parameters<Owners['catalog']>[0],
  reason: string,
) {
  const response = yield* catalog(request);
  if (!isSourceResponse(response) || !catalogSearchSourceResponseMatchesRequest(request, response)) {
    return yield* discoveryCatchUpUnavailable(`Uncorrelated ${reason}`);
  }
  if (Predicate.isTagged(response, 'RESTART')) {
    return yield* new DiscoveryReadStopped({ historyLost: true });
  }
  if (Predicate.isTagged(response, 'UNAVAILABLE')) {
    return yield* discoveryCatchUpUnavailable(`Unavailable ${reason}`);
  }
  return response;
});

type Impact = Extract<
  Schema.Schema.Type<typeof CatalogSearchSourceResponseSchema>,
  { _tag: 'IMPACTS' }
>['impacts'][number];
/** The Products an entry names: its own Product, or every Product under a keyed shared entity (possibly none). */
const namedRefs = (impact: Impact): readonly CatalogSearchProductRef[] => {
  if (Predicate.isTagged(impact, 'PRODUCT')) {
    return [impact.productRef];
  }
  return Predicate.isTagged(impact, 'SHARED_KEYED') ? impact.productRefs : [];
};

const collectImpactRefs = (impacts: readonly Impact[], refs: Map<string, CatalogSearchProductRef>) => {
  for (const ref of impacts.flatMap(namedRefs)) {
    refs.set(ref.resourceId, ref);
  }
};

export const readDiscoveryImpactSet = Effect.fn('CommerceSearch.readDiscoveryImpactSet')(function* readImpactSet(
  basis: CatalogSearchBasis,
  catalog: Owners['catalog'],
) {
  const refs = new Map<string, CatalogSearchProductRef>();
  const seen = { entries: 0 };
  const read = Effect.fn('CommerceSearch.readDiscoveryImpactPart')(function* readImpactPart(
    afterImpactSeq: string,
  ): Effect.fn.Return<ImpactSet | typeof rebuild, Unavailable | DiscoveryReadStopped> {
    const request = { _tag: 'IMPACT_SINCE', afterImpactSeq, basis, limit: partLimit } as const;
    const response = yield* readCorrelated(catalog, request, 'Catalog impact receipt');
    if (!Predicate.isTagged(response, 'IMPACTS')) {
      return yield* discoveryCatchUpUnavailable('Catalog impact ledger unavailable');
    }
    collectImpactRefs(response.impacts, refs);
    seen.entries += response.impacts.length;
    if (refs.size > setLimit || response.impacts.some((impact) => Predicate.isTagged(impact, 'SHARED_FAMILY'))) {
      return rebuild;
    }
    if (Predicate.isTagged(response.position, 'MORE')) {
      return yield* read(response.throughImpactSeq);
    }
    // A moved basis that no entry explains cannot be patched; a keyed entry naming no Product explains its own move.
    if (seen.entries === 0 && !sameCatalogSearchBasis(basis, response.basis)) {
      return rebuild;
    }
    const productRefs = [...refs.keys()].toSorted().flatMap((key) => {
      const ref = refs.get(key);
      return ref === undefined ? [] : [ref];
    });
    return { fromBasis: basis, productRefs, toBasis: response.basis };
  });
  return yield* read('0').pipe(Effect.catchTag('DiscoveryReadStopped', () => Effect.succeed(rebuild)));
});

export interface DiscoveryPatchIdentity {
  readonly patchId: GuestCoverageBuildId;
  readonly version: string;
}

export interface DiscoveryPatchInput {
  readonly document: Omit<DiscoveryDocumentInput, 'coverage' | 'languageTag' | 'projectionVersion' | 'row'>;
  readonly previousBuildVersion: string;
  readonly previousSeal: GuestCoverageSeal;
  readonly slice: GuestCoverageSlice;
  readonly unit: CoreSearchProjectionUnit;
}

/** The committed post-image of one canonical mutation target, recorded before Core can commit. */
export interface DiscoveryAffectedTarget {
  readonly live: boolean;
  readonly observation: ProjectionSourceBasis;
  readonly projectionVersion: string;
}

const decodeRef = Schema.decodeUnknownOption(CoreSearchResourceRefSchema);
const observation = (
  row: CatalogSearchSourceRow,
  basis: CatalogSearchBasis,
  ref: ProjectionSourceBasis['ref'],
): ProjectionSourceBasis => ({
  meaningFingerprint: coreSearchStableDigest(row),
  ref,
  revision: `${basis.incarnation}:${basis.sourceEpoch}`,
});

const matchesObservation = (
  row: CatalogSearchSourceRow,
  basis: CatalogSearchBasis,
  previous: ReadonlyMap<string, ProjectionSourceBasis>,
) => {
  const ref = decodeRef(row.productRef);
  if (Option.isNone(ref)) {
    return false;
  }
  const prior = previous.get(row.productRef.resourceId);
  const result = classifyProjectionObservation(prior, observation(row, basis, ref.value), (before) => {
    const [incarnation, epoch] = before.revision.split(':');
    if (incarnation !== basis.incarnation || epoch === undefined || !/^\d+$/u.test(epoch)) {
      return 'INCOMPARABLE';
    }
    return BigInt(epoch) < BigInt(basis.sourceEpoch) ? 'NEWER' : 'OLDER';
  });
  return result === 'APPLY' || result === 'DUPLICATE';
};

/** Pre-write reads only: every ordered batch on the one terminal basis, before any owner PATCH. */
const readPatchRows = Effect.fn('CommerceSearch.readDiscoveryPatchRows')(function* readRows(
  set: ImpactSet,
  catalog: Owners['catalog'],
  previous: ReadonlyMap<string, ProjectionSourceBasis>,
) {
  return yield* Effect.forEach(
    Arr.chunksOf(set.productRefs, partLimit),
    Effect.fn('CommerceSearch.readDiscoveryPatchRowPart')(function* readPart(productRefs) {
      const request = { _tag: 'BY_REFS', locale: set.toBasis.locale, productRefs } as const;
      const response = yield* readCorrelated(catalog, request, 'Catalog reference receipt');
      if (!Predicate.isTagged(response, 'REFS')) {
        return yield* discoveryCatchUpUnavailable('Uncorrelated Catalog reference receipt');
      }
      if (!sameCatalogSearchBasis(response.basis, set.toBasis)) {
        return yield* new DiscoveryReadStopped({ historyLost: false });
      }
      const rows = yield* completeCatalogRows(catalog, response);
      if (rows === null) {
        return yield* new DiscoveryReadStopped({ historyLost: true });
      }
      const valid = rows.every((row) => matchesObservation(row, response.basis, previous));
      if (!valid) {
        return yield* discoveryCatchUpUnavailable('Catalog observations do not cover the previous resource facts');
      }
      return { productRefs, rows };
    }),
    { concurrency: 1 },
  );
});

type PatchRequest = Extract<GuestCoverageBuildRequest, { step: typeof patch }>;
type PatchPart = Effect.Success<ReturnType<typeof readPatchRows>>[number];
export interface DiscoveryPatchSourcePart extends PatchPart {
  readonly response: Extract<GuestCoverageBuildResponse, { outcome: 'STAGED' | 'SEALED'; step: typeof patch }>;
}

const patchPart = Effect.fn('CommerceSearch.patchDiscoveryCoveragePart')(function* applyPart(
  input: DiscoveryPatchInput,
  receipt: Effect.Effect<GuestCoverageBuildResponse, Effect.Error<ReturnType<Owners['coverage']>>>,
  request: PatchRequest,
  part: PatchPart,
  set: ImpactSet,
  version: string,
) {
  const response = yield* receipt;
  if (
    response.step === patch &&
    response.outcome === 'REJECTED' &&
    response.reason !== 'POLICY_UNAVAILABLE' &&
    response.reason !== 'CLASSIFICATION_UNAVAILABLE'
  ) {
    return rebuild;
  }
  if (
    response.step !== patch ||
    (response.outcome !== 'STAGED' && response.outcome !== 'SEALED') ||
    (response.outcome === 'STAGED' &&
      (request.terminal || response.patchId !== request.patchId || response.partOrdinal !== request.partOrdinal)) ||
    (response.outcome === 'SEALED' && (!request.terminal || response.seal.catalogBasis !== request.catalogBasis))
  ) {
    return yield* discoveryCatchUpUnavailable('Uncorrelated Assortment patch receipt');
  }
  const requested = new Set(part.productRefs.map(({ resourceId }) => resourceId));
  const included = new Set(response.includedProductRefs.map(({ resourceId }) => resourceId));
  if (
    included.size !== response.includedProductRefs.length ||
    response.includedProductRefs.some(
      ({ resourceId, tenantId }) => tenantId !== input.unit.tenantId || !requested.has(resourceId),
    )
  ) {
    return yield* discoveryCatchUpUnavailable('Assortment patch positives do not match the requested products');
  }
  const targets = yield* Effect.forEach(
    part.rows,
    Effect.fn('CommerceSearch.prepareDiscoveryPatchMutation')(function* prepareMutation(row) {
      const ref = yield* Schema.decodeUnknownEffect(CoreSearchResourceRefSchema)(row.productRef);
      // An included OVERSIZE or unrepresentable positive fails here and withholds the whole change.
      const document =
        included.has(row.productRef.resourceId) && !Predicate.isTagged(row, 'NOT_FOUND')
          ? yield* buildDiscoveryDocument({
              ...input.document,
              coverage: {
                partOrdinal: request.partOrdinal,
                patchId: request.patchId,
                receipt: response,
                step: patch,
              },
              languageTag: input.slice.languageTag,
              projectionVersion: version,
              row,
            })
          : null;
      const affected: DiscoveryAffectedTarget = {
        live: document !== null,
        observation: observation(row, set.toBasis, ref),
        projectionVersion: version,
      };
      const mutation: Mutation =
        document === null
          ? { kind: 'delete', projection: input.unit.projection, projectionVersion: version, ref }
          : { document, kind: 'upsert', projection: input.unit.projection };
      return { affected, mutation };
    }),
    { concurrency: 1 },
  );
  return { response, targets };
});

const decimal = /^(?:0|[1-9]\d*)$/u;

/** Assortment build versions are exact positive safe integers that strictly advance; nothing is rounded. */
const newerBuildVersion = (identity: DiscoveryPatchIdentity, previousBuildVersion: string) => {
  const buildVersion = Number(identity.version);
  return Number.isSafeInteger(buildVersion) &&
    buildVersion >= 1 &&
    String(buildVersion) === identity.version &&
    decimal.test(previousBuildVersion) &&
    BigInt(buildVersion) > BigInt(previousBuildVersion)
    ? Effect.succeed(buildVersion)
    : Effect.fail(discoveryCatchUpUnavailable('Patch requires a newer exact Assortment build version'));
};

export const sealCommitment = (seal: GuestCoverageSeal) =>
  coreSearchStableJson({
    ...seal,
    validFrom: DateTime.formatIso(seal.validFrom),
    validUntil: DateTime.formatIso(seal.validUntil),
  });

/** The complete owner commitment of one terminal PATCH exchange: request, positives, both seals and both bases. */
export const sameDiscoveryPatchEvidence = (left: DiscoveryPatchEvidence, right: DiscoveryPatchEvidence) =>
  coreSearchStableJson(left.request) === coreSearchStableJson(right.request) &&
  coreSearchStableJson(left.response.includedProductRefs) ===
    coreSearchStableJson(right.response.includedProductRefs) &&
  sealCommitment(left.response.seal) === sealCommitment(right.response.seal) &&
  sealCommitment(left.previousSeal) === sealCommitment(right.previousSeal) &&
  sameCatalogSearchBasis(left.fromBasis, right.fromBasis) &&
  sameCatalogSearchBasis(left.toBasis, right.toBasis);

interface Progress {
  readonly affected: readonly DiscoveryAffectedTarget[];
  readonly evidence?: DiscoveryPatchEvidence;
  readonly mutations: readonly Mutation[];
  readonly sourceParts: readonly DiscoveryPatchSourcePart[];
}

/** Issue the owner PATCH chain for rows that were already read on the terminal basis. */
const patchDiscoveryRows = Effect.fn('CommerceSearch.patchDiscoveryRows')(function* patchRows(
  input: DiscoveryPatchInput,
  receive: (
    request: PatchRequest,
  ) => Effect.Effect<GuestCoverageBuildResponse, Effect.Error<ReturnType<Owners['coverage']>>>,
  set: ImpactSet,
  identity: DiscoveryPatchIdentity,
  parts: readonly PatchPart[],
  previous: ReadonlyMap<string, ProjectionSourceBasis>,
) {
  const buildVersion = yield* newerBuildVersion(identity, input.previousBuildVersion);
  const { previousSeal } = input;
  const progress = yield* Effect.reduce(
    parts,
    (): Progress | typeof rebuild => ({ affected: [], mutations: [], sourceParts: [] }),
    Effect.fn('CommerceSearch.prepareDiscoveryPatchPart')(function* preparePart(prior, part, partOrdinal) {
      if (isDiscoveryRebuild(prior)) {
        return prior;
      }
      const request = {
        buildVersion,
        catalogBasis: catalogSearchBasisStamp(set.toBasis),
        partOrdinal,
        patchId: identity.patchId,
        previous: { digest: previousSeal.digest, setId: previousSeal.setId },
        productRefs: part.productRefs,
        slice: input.slice,
        step: patch,
        terminal: partOrdinal === parts.length - 1,
      } as const;
      const next = yield* patchPart(input, receive(request), request, part, set, identity.version);
      if (isDiscoveryRebuild(next)) {
        return next;
      }
      const affected = [...prior.affected, ...next.targets.map((target) => target.affected)];
      const mutations = [...prior.mutations, ...next.targets.map((target) => target.mutation)];
      const sourceParts = [...prior.sourceParts, { ...part, response: next.response }];
      return request.terminal && next.response.outcome === 'SEALED'
        ? {
            affected,
            evidence: {
              fromBasis: set.fromBasis,
              previousSeal,
              request: { ...request, terminal: true },
              response: next.response,
              toBasis: set.toBasis,
            },
            mutations,
            sourceParts,
          }
        : { affected, mutations, sourceParts };
    }),
  );
  if (isDiscoveryRebuild(progress)) {
    return progress;
  }
  const [first, ...remaining] = progress.mutations;
  if (first === undefined || progress.evidence === undefined) {
    return yield* discoveryCatchUpUnavailable('No complete nonempty discovery patch');
  }
  const observations = new Map([
    ...previous,
    ...progress.affected.map((target) => [target.observation.ref.resourceId, target.observation] as const),
  ]);
  return {
    affected: progress.affected,
    evidence: progress.evidence,
    mutations: [first, ...remaining] as const,
    observations,
    sourceParts: progress.sourceParts,
  };
});

/** Read the complete set on its terminal basis, then patch it; a moved basis fails before any PATCH. */
export const prepareDiscoveryPatch = Effect.fn('CommerceSearch.prepareDiscoveryPatch')(function* preparePatch(
  input: DiscoveryPatchInput,
  owners: Owners,
  set: ImpactSet,
  identity: DiscoveryPatchIdentity,
  previous: ReadonlyMap<string, ProjectionSourceBasis>,
) {
  yield* newerBuildVersion(identity, input.previousBuildVersion);
  const parts = yield* readPatchRows(set, owners.catalog, previous).pipe(
    Effect.catchTag('DiscoveryReadStopped', (stop) => (stop.historyLost ? Effect.succeed(rebuild) : Effect.fail(stop))),
  );
  if (isDiscoveryRebuild(parts)) {
    return parts;
  }
  return yield* patchDiscoveryRows(input, owners.coverage, set, identity, parts, previous);
});

/** Rebuild the exact Core command from pinned owner facts; no historical owner call or stored index bytes. */
export const replayDiscoveryPatch = (
  input: DiscoveryPatchInput,
  set: ImpactSet,
  identity: DiscoveryPatchIdentity,
  sourceParts: readonly DiscoveryPatchSourcePart[],
  previous: ReadonlyMap<string, ProjectionSourceBasis>,
) =>
  patchDiscoveryRows(
    input,
    ({ partOrdinal }) => {
      const part = sourceParts[partOrdinal];
      return part === undefined
        ? Effect.fail(discoveryCatchUpUnavailable('Missing pinned owner PATCH part'))
        : Effect.succeed(part.response);
    },
    set,
    identity,
    sourceParts,
    previous,
  );

export interface DiscoveryServingChange extends DiscoveryPatchInput {
  readonly activeDigest: string;
  readonly context: OutboxWorkerHandlerContext;
  readonly expectedActiveRevision: string;
  readonly expectedInvalidationRevision: string;
  readonly fromBasis: CatalogSearchBasis;
  readonly generationKey: string;
  readonly laneId: string;
  readonly profileFingerprint: string;
  readonly rebuildVersion: string;
  /** Owner-acknowledged, non-Catalog time edges governing the patched indexed relation. */
  readonly releaseHorizons: readonly DateTime.Utc[];
  readonly scope: { readonly sellingLegalEntityId: string; readonly tenantId: string };
  readonly seal: Pick<LaneSeal, 'analyzerIdentity' | 'attributeRoleBindings' | 'expectedSealRevision' | 'runnerId'>;
}

/** Serving write-ahead facts: the exact command commitment and its affected-only post-image, no document bytes. */
interface ServingIntent {
  readonly advanced: boolean;
  /** One entry per canonical mutation target across all parts, in command order. */
  readonly affected: readonly DiscoveryAffectedTarget[];
  readonly changeKey: CoreSearchCoveredChange['changeKey'];
  /** Live document count after the change commits. */
  readonly documentCount: number;
  readonly evidence: DiscoveryPatchEvidence;
  readonly fingerprint: string;
  readonly releaseDeadline: string | null;
}

interface ServingReservation {
  readonly identity: DiscoveryPatchIdentity;
  readonly intent?: ServingIntent;
  readonly set: ImpactSet;
}

interface ServingPreImage {
  readonly documentCount: number;
  readonly live: ReadonlySet<string>;
  readonly observations: ReadonlyMap<string, ProjectionSourceBasis>;
  readonly versions: ReadonlyMap<string, string>;
}

export interface DiscoveryServingChangePorts {
  /** Authenticate the exact Core commitment, not just its predicted revision pair. */
  readonly confirmsCommit: (
    input: DiscoveryServingChange,
    intent: ServingIntent,
  ) => Effect.Effect<boolean, Unavailable>;
  readonly core: Pick<CoreSearchProjectionStoreService, 'readGenerationForWorker'> &
    Pick<CoreSearchCatchUpStoreService, 'applyCoveredChange'>;
  /** An exact publication at the successor of the expected predecessor, including both Core revisions. */
  readonly isLaneSealed: (input: LaneSeal) => Effect.Effect<boolean, Unavailable>;
  readonly owners: Owners;
  /** Compare or record the exact prepared command commitment before Core can commit. */
  readonly pin: (input: DiscoveryServingChange, intent: ServingIntent) => Effect.Effect<void, Unavailable>;
  /** Recover the scoped run receipt at the original predecessor, including an unfinished reservation. */
  readonly readPending: (
    input: DiscoveryServingChange,
  ) => Effect.Effect<Option.Option<ServingReservation>, Unavailable>;
  /** The last committed pre-image at the original serving fences; a pending or failed intent never updates it. */
  readonly readPrevious: (input: DiscoveryServingChange, set: ImpactSet) => Effect.Effect<ServingPreImage, Unavailable>;
  /** Reserve via next_slice_version, persisting the identity and original fences before PATCH. */
  readonly reserve: (
    input: DiscoveryServingChange,
    set: ImpactSet,
    changeKey: string,
  ) => Effect.Effect<DiscoveryPatchIdentity, Unavailable>;
  /** The run-state seal write; the lease transaction around it may also be unavailable. */
  readonly sealLane: (
    input: LaneSeal,
  ) => Effect.Effect<Effect.Success<LaneSealWrite>, Effect.Error<LaneSealWrite> | Unavailable>;
}

const releaseDeadlineOf = (horizons: readonly DateTime.Utc[]) =>
  Arr.reduce(horizons, null, (earliest: DateTime.Utc | null, edge) =>
    earliest === null || DateTime.isLessThan(edge, earliest) ? edge : earliest,
  );

const encodeReleaseDeadline = (horizons: readonly DateTime.Utc[]) => {
  const deadline = releaseDeadlineOf(horizons);
  return deadline === null ? null : DateTime.formatIso(deadline);
};

const mutationRef = (mutation: Mutation) => (mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref);
const mutationResourceId = (mutation: Mutation) => mutationRef(mutation).resourceId;

const coveredDocumentCount = (mutations: readonly Mutation[], live: ReadonlySet<string>, initial: number) =>
  Arr.reduce(
    mutations,
    initial,
    (count, mutation) => count + Number(mutation.kind === 'upsert') - Number(live.has(mutationResourceId(mutation))),
  );

const matchesCommittedChange = (
  committed: Effect.Success<ReturnType<DiscoveryServingChangePorts['core']['readGenerationForWorker']>>,
  input: DiscoveryServingChange,
  revision: string,
  advanced: boolean,
) =>
  !(
    !committed.coverageVerified ||
    committed.activeGenerationKey !== input.generationKey ||
    committed.rebuildVersion !== input.rebuildVersion ||
    committed.coveredInvalidationRevision !== revision ||
    committed.invalidationRevision !== revision ||
    committed.activeRevision !== (BigInt(input.expectedActiveRevision) + (advanced ? 1n : 0n)).toString()
  );

const decodeReleaseDeadline = Effect.fn('CommerceSearch.decodeReleaseDeadline')(function* decodeReleaseDeadline(
  pin: string | null,
) {
  const releaseDeadline =
    pin === null
      ? null
      : yield* Schema.decodeUnknownEffect(Schema.DateTimeUtcFromString)(pin).pipe(
          Effect.mapError((error) =>
            discoveryCatchUpUnavailable(`Invalid pinned serving release deadline: ${String(error)}`),
          ),
        );
  if (releaseDeadline !== null && DateTime.formatIso(releaseDeadline) !== pin) {
    return yield* discoveryCatchUpUnavailable('Pinned serving release deadline is not canonical ISO');
  }
  return releaseDeadline;
});

const publishServingChange = Effect.fn('CommerceSearch.publishServingChange')(function* publishServingChange(
  input: DiscoveryServingChange,
  ports: DiscoveryServingChangePorts,
  intent: ServingIntent,
  version: string,
  releaseDeadline: LaneSeal['releaseDeadline'],
) {
  const { advanced, changeKey, evidence } = intent;
  const { seal } = evidence.response;
  const committed = yield* ports.core.readGenerationForWorker(input.unit, input.context);
  const revision = (BigInt(input.expectedInvalidationRevision) + 1n).toString();
  if (!matchesCommittedChange(committed, input, revision, advanced)) {
    return yield* discoveryCatchUpUnavailable('Serving generation no longer matches the covered commit');
  }
  const laneSeal = {
    ...input.seal,
    catalogBasis: evidence.toBasis,
    classificationBasis: seal.classificationBasis,
    coreActiveRevision: committed.activeRevision,
    coreInvalidationRevision: committed.invalidationRevision,
    coverageDigest: seal.digest,
    coverageSetId: seal.setId,
    laneId: input.laneId,
    policyEpoch: seal.policyEpoch,
    releaseDeadline,
    sliceBasisKey: seal.sliceBasisKey,
    validFrom: DateTime.formatIso(seal.validFrom),
    validUntil: DateTime.formatIso(seal.validUntil),
  } satisfies LaneSeal;
  if (!(yield* ports.isLaneSealed(laneSeal))) {
    const published = yield* Effect.result(ports.sealLane(laneSeal));
    if ((!Result.isSuccess(published) || published.success.length !== 1) && !(yield* ports.isLaneSealed(laneSeal))) {
      if (Result.isFailure(published)) {
        return yield* published.failure;
      }
      return yield* discoveryCatchUpUnavailable('Serving lane seal lost its compare-and-set fence');
    }
  }
  return { _tag: 'APPLIED', changeKey, evidence, revision, version } as const;
});

const checkEmptyImpact = Effect.fn('CommerceSearch.checkEmptyImpact')(function* checkEmptyImpact(
  input: DiscoveryServingChange,
  ports: DiscoveryServingChangePorts,
) {
  const current = yield* ports.core.readGenerationForWorker(input.unit, input.context);
  return current.activeRevision === input.expectedActiveRevision &&
    current.invalidationRevision === input.expectedInvalidationRevision &&
    current.coveredInvalidationRevision === input.expectedInvalidationRevision &&
    current.activeGenerationKey === input.generationKey &&
    current.rebuildVersion === input.rebuildVersion &&
    current.coverageVerified
    ? ({ _tag: 'UNCHANGED' } as const)
    : rebuild;
});

interface ServingPlan {
  readonly parts: readonly PatchPart[];
  readonly previous: ServingPreImage;
  readonly set: ImpactSet;
}

type PlanOutcome =
  | ServingPlan
  | typeof rebuild
  | typeof discoveryDeferred
  | Effect.Success<ReturnType<typeof checkEmptyImpact>>;

/**
 * Pre-write planning: every round restarts IMPACT_SINCE from the ORIGINAL serving basis at cursor '0'
 * and discards the whole attempted read when a BY_REFS batch answers on another basis.
 */
const planServingChange = Effect.fn('CommerceSearch.planServingChange')(function* plan(
  input: DiscoveryServingChange,
  ports: DiscoveryServingChangePorts,
  round: number,
): Effect.fn.Return<PlanOutcome, Unavailable | Effect.Error<ReturnType<typeof checkEmptyImpact>>> {
  if (round === discoveryRoundLimit) {
    return discoveryDeferred;
  }
  const set = yield* readDiscoveryImpactSet(input.fromBasis, ports.owners.catalog);
  if (isDiscoveryRebuild(set)) {
    return set;
  }
  if (set.productRefs.length === 0) {
    return yield* checkEmptyImpact(input, ports);
  }
  const previous = yield* ports.readPrevious(input, set);
  const parts = yield* readPatchRows(set, ports.owners.catalog, previous.observations).pipe(
    Effect.map(Option.some),
    Effect.catchTag('DiscoveryReadStopped', (stop) => Effect.succeed(stop.historyLost ? rebuild : Option.none())),
  );
  if (isDiscoveryRebuild(parts)) {
    return parts;
  }
  return Option.isSome(parts) ? { parts: parts.value, previous, set } : yield* plan(input, ports, round + 1);
});

/**
 * An owner PATCH may already have run for a recorded reservation: reconcile its exact set and identity.
 * A basis that can no longer be read for that set is definitively unpatchable.
 */
const replayReservation = Effect.fn('CommerceSearch.replayServingReservation')(function* replay(
  input: DiscoveryServingChange,
  ports: DiscoveryServingChangePorts,
  { set }: ServingReservation,
) {
  const previous = yield* ports.readPrevious(input, set);
  const parts = yield* readPatchRows(set, ports.owners.catalog, previous.observations).pipe(
    Effect.catchTag('DiscoveryReadStopped', () => Effect.succeed(rebuild)),
  );
  return isDiscoveryRebuild(parts) ? parts : { parts, previous, set };
});

const changeKeyOf = (set: ImpactSet, unit: CoreSearchProjectionUnit) =>
  CoreSearchApplyChangeSchema.fields.changeKey.make(`commerce:${coreSearchStableDigest({ ...set, unit })}`);

const sameIntent = (pinned: ServingIntent, prepared: ServingIntent) =>
  pinned.fingerprint === prepared.fingerprint &&
  pinned.changeKey === prepared.changeKey &&
  pinned.advanced === prepared.advanced &&
  pinned.documentCount === prepared.documentCount &&
  pinned.releaseDeadline === prepared.releaseDeadline &&
  coreSearchStableDigest(pinned.affected) === coreSearchStableDigest(prepared.affected) &&
  sameDiscoveryPatchEvidence(pinned.evidence, prepared.evidence);

export const applyCoveredDiscoveryChange = Effect.fn('CommerceSearch.applyCoveredDiscoveryChange')(
  function* applyChange(input: DiscoveryServingChange, ports: DiscoveryServingChangePorts) {
    const {
      context,
      expectedActiveRevision,
      expectedInvalidationRevision,
      generationKey,
      laneId,
      rebuildVersion,
      unit,
    } = input;
    const pending = Option.getOrUndefined(yield* ports.readPending(input));
    const pinnedDeadline =
      pending?.intent === undefined ? undefined : yield* decodeReleaseDeadline(pending.intent.releaseDeadline);
    if (
      pending?.intent !== undefined &&
      pinnedDeadline !== undefined &&
      (yield* ports.confirmsCommit(input, pending.intent))
    ) {
      return yield* publishServingChange(input, ports, pending.intent, pending.identity.version, pinnedDeadline);
    }
    const planned =
      pending === undefined
        ? yield* planServingChange(input, ports, 0)
        : yield* replayReservation(input, ports, pending);
    if (!('set' in planned)) {
      return planned;
    }
    const { parts, previous, set } = planned;
    const changeKey = changeKeyOf(set, unit);
    // Allocate only after the reads converged; a recorded reservation keeps its identity and meaning.
    const identity = pending?.identity ?? (yield* ports.reserve(input, set, changeKey));
    const prepared = yield* patchDiscoveryRows(
      input,
      ports.owners.coverage,
      set,
      identity,
      parts,
      previous.observations,
    );
    if (isDiscoveryRebuild(prepared)) {
      return prepared;
    }
    const { affected, evidence, mutations } = prepared;
    const { seal } = evidence.response;
    const mutationKeys = [mutationResourceId(mutations[0]), ...mutations.slice(1).map(mutationResourceId)] as const;
    const coverage = yield* encodeDiscoveryChangeCoverage({
      _tag: 'commerce_search_discovery_change_v1',
      changeKey,
      fromBasis: set.fromBasis,
      generationKey,
      laneId,
      mutationKeys,
      previous: evidence.request.previous,
      profileFingerprint: input.profileFingerprint,
      rebuildVersion,
      seal,
      toBasis: set.toBasis,
    });
    const command = {
      changeKey,
      coverage,
      expectedActiveRevision,
      expectedInvalidationRevision,
      expectedProjectionVersion: identity.version,
      mutations,
    };
    const documentCount = coveredDocumentCount(mutations, previous.live, previous.documentCount);
    const advanced = mutations.some((mutation) => {
      const id = mutationResourceId(mutation);
      return previous.versions.get(id) !== identity.version || (mutation.kind === 'delete' && previous.live.has(id));
    });
    const intent: ServingIntent = {
      advanced,
      affected,
      changeKey,
      documentCount,
      evidence,
      fingerprint: coreSearchStableDigest(command),
      releaseDeadline:
        pending?.intent === undefined ? encodeReleaseDeadline(input.releaseHorizons) : pending.intent.releaseDeadline,
    };
    if (pending?.intent !== undefined && !sameIntent(pending.intent, intent)) {
      return yield* discoveryCatchUpUnavailable('Serving retry differs from the pinned covered command');
    }
    const releaseDeadline =
      pinnedDeadline === undefined ? yield* decodeReleaseDeadline(intent.releaseDeadline) : pinnedDeadline;
    yield* ports.pin(input, intent);
    yield* applyDiscoveryCoveredChange(ports.core, command, context, {
      ...evidence,
      activeDigest: input.activeDigest,
      advanced,
      changeKey,
      documentCount,
      generationKey,
      // Independent ordered evidence: the verified impact set, never the built mutations.
      mutationKeys: set.productRefs.map(({ resourceId }) => resourceId),
      rebuildVersion,
      scope: input.scope,
      slice: input.slice,
      unit,
    });
    return yield* publishServingChange(input, ports, intent, identity.version, releaseDeadline);
  },
);
