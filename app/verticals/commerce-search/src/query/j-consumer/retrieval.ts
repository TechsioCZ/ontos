import { readRetrievalAuthority } from '@app/core-runtime/search/retrieval/authority';
import {
  CODE_PREFIX,
  CURRENT_EXACT_CODE,
  defaultOrdinaryPriority,
  EXACT_PUBLIC_TITLE,
  HISTORICAL_CODE,
  RetrievalBatchSchema,
} from '@app/core-runtime/search/retrieval/contracts';
import type {
  RetrievalBatch,
  RetrievalEvidence,
  RetrievalGroupPolicy,
  RetrievalRequest,
} from '@app/core-runtime/search/retrieval/contracts';
import type { RetrievalMergeOutcome } from '@app/core-runtime/search/retrieval/merge';
import { mergeRetrievalCandidates } from '@app/core-runtime/search/retrieval/merge';
import { CoreHybridRetrievalRead, resolveRetrievalReadiness } from '@app/core-runtime/search/retrieval/ports';
import type { CoreSearchStructuredHit, CoreSearchStructuredOrder } from '@app/core-runtime/search/structured/contracts';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Effect, Option, Schema } from 'effect';

import { DiscoveryCatalogProductRefSchema } from '@app/commerce-search-contracts/domain/target-hint';
import type { CommerceSearchCapabilityStates } from '../../capabilities/registry.ts';
import type { EffectivePolicy } from '../../configuration/policy/effective.ts';
import { QUERY_PARSE_OPTIONS } from '../request.ts';
import { discoveryRefKey, structuredCodeTarget, structuredMatchEvidence } from './evidence.ts';
import type { DiscoveryEvidenceHit, StructuredSourceWitness, VerifiedCodeTarget } from './evidence.ts';

type RetrievalScope = Parameters<typeof readRetrievalAuthority>[0];
const products = 'PRODUCTS';
const relevance = 'relevance';
const lexical = 'lexical';
const semantic = 'semantic';
const rankOnly = 'RANK_ONLY';
const unavailable = { kind: 'unavailable' } as const;

export const resolveMembershipMode = (
  { options }: Pick<EffectivePolicy, 'options'>,
  capabilities: CommerceSearchCapabilityStates,
  adapterInstalled: boolean,
) => {
  if (!options.semanticEnabled) {
    return { kind: 'lexical-only', mode: rankOnly, paths: [lexical] } as const;
  }
  if (
    !adapterInstalled ||
    capabilities['semantic.text-embedding'].kind !== 'installed' ||
    (options.membershipMode === rankOnly && capabilities['semantic.rerank'].kind !== 'installed')
  ) {
    return { kind: 'unsupported' } as const;
  }
  return { kind: 'hybrid', mode: options.membershipMode, paths: [lexical, semantic] } as const;
};

class DiscoveryRetrievalInvalid extends Schema.TaggedError<DiscoveryRetrievalInvalid>()('DiscoveryRetrievalInvalid', {
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

export interface StructuredRetrievalRow {
  readonly hit: CoreSearchStructuredHit;
  readonly witnesses: readonly StructuredSourceWitness[];
}

const isProduct = Schema.is(DiscoveryCatalogProductRefSchema);

interface BoundWitness {
  readonly coherentSubject: StructuredSourceWitness['coherentSubject'];
  readonly evidence: RetrievalEvidence;
  readonly match: StructuredSourceWitness['match'];
}

interface StructuredRankRow {
  readonly codeTargets: readonly (VerifiedCodeTarget & Pick<BoundWitness, 'coherentSubject'>)[];
  readonly hit: CoreSearchStructuredHit;
  readonly membership: readonly Pick<BoundWitness, 'coherentSubject' | 'evidence'>[];
  readonly required: ReturnType<typeof rankWitnesses>;
  readonly revision: string;
}

interface StructuredRetrievalBatch extends RetrievalBatch {
  readonly structured: readonly StructuredRankRow[];
}

const rankCodeKind = ({ codePrefix, protected: protectedHit, tier }: CoreSearchStructuredHit) => {
  if (protectedHit) {
    return CURRENT_EXACT_CODE;
  }
  if (tier === 'historical_code') {
    return HISTORICAL_CODE;
  }
  return codePrefix === true ? CODE_PREFIX : undefined;
};

/** The code matches a hit's rank rests on: the protected current or the historical codes, or its one prefix code. */
const rankCodes = (hit: CoreSearchStructuredHit, codeKind: ReturnType<typeof rankCodeKind>) => {
  if (codeKind === undefined) {
    return [];
  }
  return codeKind === CODE_PREFIX
    ? hit.codeMatches
    : hit.codeMatches.filter(({ state }) => state === (hit.protected ? 'current' : 'historical'));
};

const rankWitnesses = (hit: CoreSearchStructuredHit, witnesses: readonly BoundWitness[]) => {
  const codeKind = rankCodeKind(hit);
  const codes = rankCodes(hit, codeKind);
  const slots =
    hit.slots?.flatMap(({ roles }, slot) =>
      roles.map((role) =>
        witnesses.filter(({ match }) => match.kind === lexical && match.role === role && match.slot === slot),
      ),
    ) ?? [];
  const exactTitle =
    hit.tier === 'exact_title' && !hit.protected
      ? [witnesses.filter(({ evidence }) => evidence.kind === lexical && evidence.mechanism === EXACT_PUBLIC_TITLE)]
      : [];
  const codeWitnesses = codes.map((code) =>
    witnesses.filter(
      ({ evidence, match }) =>
        evidence.kind === codeKind &&
        match.kind === 'code' &&
        coreSearchStableJson(match.code) === coreSearchStableJson(code),
    ),
  );
  if (hit.protected || (codeKind !== undefined && codes.length === 0)) {
    return { codes: [codeWitnesses.flat()], text: [...slots, ...exactTitle] };
  }
  return { codes: codeWitnesses, text: [...slots, ...exactTitle] };
};

const provesMembership = (evidence: readonly RetrievalEvidence[], requiredSlots: readonly string[]) => {
  const slots = new Set(evidence.flatMap((entry) => (entry.kind === lexical ? entry.slots : [])));
  return (
    evidence.some(({ kind }) => kind === CURRENT_EXACT_CODE || kind === HISTORICAL_CODE || kind === CODE_PREFIX) ||
    (slots.size > 0 && requiredSlots.every((slot) => slots.has(slot)))
  );
};

/** Candidate envelopes are not authority receipts. The exact batches must still go through Core's Current read. */
export const toRetrievalBatch = Effect.fn('CommerceSearch.toRetrievalBatch')(function* buildBatch({
  group,
  request,
  rows,
}: {
  readonly group: RetrievalRequest['groups'][number];
  readonly request: RetrievalRequest;
  readonly rows: readonly StructuredRetrievalRow[];
}) {
  if (group !== products || !request.groups.includes(group)) {
    return yield* new DiscoveryRetrievalInvalid();
  }
  const perRow = rows.flatMap(({ hit, witnesses }) => {
    const { archived, ref, sourceRevision } = hit.document;
    if (archived || !isProduct(ref) || ref.tenantId !== request.tenantId || sourceRevision === undefined) {
      return [];
    }
    const subjects = new Map<
      string,
      {
        coherentSubject: StructuredSourceWitness['coherentSubject'];
        evidence: RetrievalEvidence[];
      }
    >();
    const bound: BoundWitness[] = [];
    for (const witness of witnesses) {
      const evidence = structuredMatchEvidence(hit, witness, request.requiredTextSlots);
      if (evidence !== undefined) {
        const key = discoveryRefKey(witness.coherentSubject);
        const subject = subjects.get(key) ?? { coherentSubject: witness.coherentSubject, evidence: [] };
        subject.evidence.push(evidence);
        bound.push({ coherentSubject: witness.coherentSubject, evidence, match: witness.match });
        subjects.set(key, subject);
      }
    }
    if (![...subjects.values()].some(({ evidence }) => provesMembership(evidence, request.requiredTextSlots))) {
      return [];
    }
    const required = rankWitnesses(hit, bound);
    const codeTargets = bound.flatMap(({ coherentSubject, evidence, match }) => {
      const target = match.kind === 'code' ? structuredCodeTarget(match.code, ref) : undefined;
      return target === undefined
        ? []
        : [{ coherentSubject, display: target.display, evidence, target: target.target }];
    });
    return [
      {
        candidates: [...subjects.values()].map(({ coherentSubject, evidence }) => ({
          coherentSubject,
          evidence,
          group,
          ref,
          revision: sourceRevision,
        })),
        rank: { codeTargets, hit, membership: bound, required, revision: sourceRevision },
      },
    ];
  });
  if (perRow.length !== rows.length) {
    return yield* new DiscoveryRetrievalInvalid();
  }
  const batch = yield* Schema.decodeUnknownEffect(
    RetrievalBatchSchema,
    QUERY_PARSE_OPTIONS,
  )({
    candidates: perRow.flatMap(({ candidates }) => candidates),
    coverage: { kind: 'limited-candidates' },
    requestBinding: request.requestBinding,
  }).pipe(Effect.mapError((cause) => new DiscoveryRetrievalInvalid({ cause })));
  return { ...batch, structured: perRow.map(({ rank }) => rank) } satisfies StructuredRetrievalBatch;
});

/** No adapter is registered here. Check capability and corpus binding before asking an installed port to select candidates. */
export const retrieveSemanticDiscovery = Effect.fn('CommerceSearch.retrieveSemanticDiscovery')(function* retrieve(
  scope: RetrievalScope,
  request: RetrievalRequest,
  limit: number,
) {
  const port = yield* Effect.serviceOption(CoreHybridRetrievalRead);
  if (
    Option.isNone(port) ||
    scope.tenantId !== request.tenantId ||
    !request.paths.includes(semantic) ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  ) {
    return yield* Effect.fail(unavailable);
  }
  const adapter = port.value;
  const capabilities = yield* adapter.capabilities(scope, request);
  const readiness = yield* resolveRetrievalReadiness({ capabilities, fallback: 'forbid', paths: [semantic] });
  if (readiness.kind !== 'ready') {
    return yield* Effect.fail(unavailable);
  }
  const authorization = yield* adapter.authorizeCorpus(scope, request);
  if (
    authorization.handle.length === 0 ||
    authorization.tenantId !== request.tenantId ||
    authorization.consumer !== request.consumer ||
    authorization.requestBinding !== request.requestBinding ||
    coreSearchStableJson(authorization.enforcedPredicates) !== coreSearchStableJson(request.hardPredicates)
  ) {
    return yield* Effect.fail(unavailable);
  }
  const batch = yield* adapter.retrieve(scope, { authorization, limit, path: semantic, request });
  if (batch.candidates.length > limit) {
    return yield* Effect.fail(unavailable);
  }
  return batch;
});

interface DiscoveryMergeInput {
  readonly lexicalBatch: StructuredRetrievalBatch;
  readonly order:
    | Pick<Extract<CoreSearchStructuredOrder, { kind: typeof relevance }>, 'adjustments' | 'kind'>
    | Pick<Exclude<CoreSearchStructuredOrder, { kind: typeof relevance }>, 'kind'>;
  readonly policies: readonly RetrievalGroupPolicy[];
  readonly request: RetrievalRequest;
  readonly semanticBatch?: RetrievalBatch;
}

type MergeEffect = ReturnType<typeof mergeRetrievalCandidates>;

type DiscoveryOutcome =
  | (Omit<Extract<RetrievalMergeOutcome, { kind: 'ready' }>, 'groups'> & {
      readonly groups: readonly (Omit<Extract<RetrievalMergeOutcome, { kind: 'ready' }>['groups'][number], 'hits'> & {
        readonly hits: readonly DiscoveryEvidenceHit[];
      })[];
    })
  | typeof unavailable;

const pathVerifiesWitness = (
  path: DiscoveryEvidenceHit['paths'][number],
  { coherentSubject, evidence }: Pick<BoundWitness, 'coherentSubject' | 'evidence'>,
) =>
  path.membership !== semantic &&
  discoveryRefKey(path.coherentSubject) === discoveryRefKey(coherentSubject) &&
  path.evidence.some((item) => coreSearchStableJson(item) === coreSearchStableJson(evidence));

const verifiedWitness = (hit: DiscoveryEvidenceHit, witness: Pick<BoundWitness, 'coherentSubject' | 'evidence'>) =>
  hit.paths.some((path) => pathVerifiesWitness(path, witness));

const ordinaryReason = ({ codePrefix, tier }: CoreSearchStructuredHit) => {
  if (tier === 'exact_title') {
    return EXACT_PUBLIC_TITLE;
  }
  if (tier === 'historical_code') {
    return HISTORICAL_CODE;
  }
  // A hit found only by a code prefix has no tier; its reason is the prefix.
  return tier === undefined && codePrefix === true ? CODE_PREFIX : tier;
};

type DiscoveryGroup = Extract<DiscoveryOutcome, { kind: 'ready' }>['groups'][number];
interface OrderedRow {
  readonly hit: DiscoveryEvidenceHit;
  readonly rank: StructuredRankRow;
}

const insertSemantic = (
  rows: readonly OrderedRow[],
  additions: readonly DiscoveryEvidenceHit[],
  { order, policies, request }: DiscoveryMergeInput,
): readonly DiscoveryEvidenceHit[] | undefined => {
  const hits = rows.map(({ hit }) => hit);
  if (additions.length === 0) {
    return hits;
  }
  // A pin has an explicit position; boost/bury can cross ordinary tiers and the hit tier alone
  // cannot place a new member relative to that adjusted order.
  if (order.kind !== relevance || request.mode === rankOnly) {
    return undefined;
  }
  const addedIds = new Set(additions.map(({ ref }) => ref.resourceId));
  const participants = new Set([...addedIds, ...hits.map(({ ref }) => ref.resourceId)]);
  if (
    order.adjustments.some((adjustment) => {
      // A pin targeting an addition has no structured position to preserve.
      if (adjustment.kind === 'pin') {
        return addedIds.has(adjustment.resourceId);
      }
      const { selector } = adjustment;
      return selector.kind !== 'resources' || selector.resourceIds.some((id) => participants.has(id));
    })
  ) {
    return undefined;
  }
  const priority = policies.find(({ group }) => group === products)?.ordinaryPriority ?? defaultOrdinaryPriority;
  const semanticIndex = priority.indexOf(semantic);
  const before = rows.map(({ rank }) => {
    if (rank.hit.protected || rank.hit.pinned) {
      return true;
    }
    const reason = ordinaryReason(rank.hit);
    const index = reason === undefined ? -1 : priority.indexOf(reason);
    return index < 0 ? undefined : index < semanticIndex;
  });
  const split = before.indexOf(false);
  if (semanticIndex === -1 || before.includes(undefined) || (split !== -1 && before.slice(split).includes(true))) {
    return undefined;
  }
  const insertion = split === -1 ? hits.length : split;
  return [...hits.slice(0, insertion), ...additions, ...hits.slice(insertion)];
};

const restoreOrder = (
  group: Extract<RetrievalMergeOutcome, { kind: 'ready' }>['groups'][number],
  input: DiscoveryMergeInput,
): DiscoveryGroup | undefined => {
  if (group.group !== products) {
    return group.hits.length === 0 ? { ...group, hits: [] } : undefined;
  }
  const { candidates, structured } = input.lexicalBatch;
  const byRef = new Map(
    group.hits.map(
      (hit) => [discoveryRefKey(hit.ref), { ...hit, codeTargets: [] } satisfies DiscoveryEvidenceHit] as const,
    ),
  );
  const ordered = new Map<string, OrderedRow>();
  for (const rank of structured) {
    const key = discoveryRefKey(rank.hit.document.ref);
    const hit = byRef.get(key);
    if (
      hit === undefined ||
      hit.membership === semantic ||
      hit.revision !== rank.revision ||
      !hit.paths.some((path) =>
        provesMembership(
          rank.membership.flatMap((witness) => (pathVerifiesWitness(path, witness) ? [witness.evidence] : [])),
          input.request.requiredTextSlots,
        ),
      ) ||
      (input.order.kind === relevance &&
        (!rank.required.codes.every((alternatives) => alternatives.some((witness) => verifiedWitness(hit, witness))) ||
          !hit.paths.some((path) =>
            rank.required.text.every((alternatives) =>
              alternatives.some((witness) => pathVerifiesWitness(path, witness)),
            ),
          )))
    ) {
      return undefined;
    }
    const previous = ordered.get(key);
    ordered.set(key, {
      hit: {
        ...hit,
        codeTargets: [
          ...(previous?.hit.codeTargets ?? []),
          ...rank.codeTargets.filter((entry) => verifiedWitness(hit, entry)),
        ],
      },
      rank: previous?.rank ?? rank,
    });
  }
  if (candidates.some(({ ref }) => !ordered.has(discoveryRefKey(ref)))) {
    return undefined;
  }
  const additions = [...byRef.entries()].flatMap(([key, hit]) =>
    !ordered.has(key) && hit.membership === semantic ? [hit] : [],
  );
  const hits = insertSemantic([...ordered.values()], additions, input);
  return hits === undefined ? undefined : { ...group, hits };
};

/** Structured batch order is authoritative: this step cannot redo merchandising, a metric sort or pagination. */

export const mergeDiscoveryCandidates: (
  scope: RetrievalScope,
  input: DiscoveryMergeInput,
) => Effect.Effect<
  DiscoveryOutcome,
  Effect.Error<MergeEffect> | Effect.Error<ReturnType<typeof readRetrievalAuthority>>,
  Effect.Services<MergeEffect> | Effect.Services<ReturnType<typeof readRetrievalAuthority>>
> = Effect.fn('CommerceSearch.mergeDiscoveryCandidates')(function* merge(
  scope: RetrievalScope,
  input: DiscoveryMergeInput,
) {
  const { lexicalBatch, order, policies, request, semanticBatch } = input;
  const wantsSemantic = request.paths.includes(semantic);
  if (
    !request.paths.includes(lexical) ||
    request.paths.some((path) => path !== lexical && path !== semantic) ||
    wantsSemantic !== (semanticBatch !== undefined) ||
    lexicalBatch.candidates.some(({ evidence }) =>
      evidence.some(({ kind }) => kind === semantic || kind === 'visual'),
    ) ||
    semanticBatch?.candidates.some(({ evidence }) => evidence.some(({ kind }) => kind !== semantic)) === true ||
    (order.kind !== relevance && wantsSemantic && request.mode !== rankOnly)
  ) {
    return unavailable;
  }
  const baseline = {
    candidates: lexicalBatch.candidates,
    coverage: lexicalBatch.coverage,
    requestBinding: lexicalBatch.requestBinding,
  };
  const batches = semanticBatch === undefined ? [baseline] : [baseline, semanticBatch];
  const requestedGroups = new Set(request.groups);
  if (
    batches.some(({ candidates }) =>
      candidates.some(
        ({ group, ref }) =>
          group !== products || !requestedGroups.has(group) || !isProduct(ref) || ref.tenantId !== request.tenantId,
      ),
    )
  ) {
    return unavailable;
  }
  const authority = yield* readRetrievalAuthority(scope, { batches, request });
  const merged = yield* mergeRetrievalCandidates({ authority, batches, policies, request });
  if (merged.kind !== 'ready') {
    return unavailable;
  }
  const groups = merged.groups.map((group) => restoreOrder(group, input));
  const checked = groups.flatMap((group) => (group === undefined ? [] : [group]));
  if (checked.length !== groups.length) {
    return unavailable;
  }
  return { ...merged, groups: checked };
});
