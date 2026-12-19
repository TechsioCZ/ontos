import { Effect, HashMap, Match, Option, Result, Schema } from 'effect';
import {
  CURRENT_EXACT_CODE,
  CODE_PREFIX,
  HISTORICAL_CODE,
  RetrievalGroupPolicySchema,
  RetrievalMergeInputSchema,
  RetrievalRankedGroupSchema,
  RetrievalRerankOrderSchema,
  defaultOrdinaryPriority,
} from './contracts.ts';
import type {
  OrdinaryMatchReason,
  RetrievalAuthoritySnapshot,
  RetrievalCandidate,
  RetrievalCurrentRead,
  RetrievalEvidence,
  RetrievalGroupPolicy,
  RetrievalProofPath,
  RetrievalRequest,
  UnparsedRetrievalInput,
  RetrievalMergedHitSchema,
} from './contracts.ts';
import { consumeRetrievalAuthority, RetrievalSession, withinRetrievalScope } from './session-internal.ts';
import {
  coherentReadKey,
  compareRef,
  compareEvidence,
  resultIdentityKey,
  retrievalIdentityKey,
  sameEvidence,
  sameGroups,
  samePolicies,
  samePredicate,
  sameRead,
  sameRef,
} from './data.ts';
import { RetrievalBoundaryError } from './errors.ts';

export type MergedRetrievalHit = typeof RetrievalMergedHitSchema.Type;
export type RankedRetrievalGroup = typeof RetrievalRankedGroupSchema.Type;
export type RetrievalMergeOutcome =
  | {
      readonly coverage: 'limited-candidates';
      readonly groups: readonly RankedRetrievalGroup[];
      readonly kind: 'ready';
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: 'unverified-authority' | 'candidate-binding' | 'conflicting-current-read';
    };

const uniqueEvidence = (evidence: readonly RetrievalEvidence[]): readonly RetrievalEvidence[] =>
  evidence
    .filter((entry, index) => !evidence.slice(0, index).some((previous) => sameEvidence(previous, entry)))
    .toSorted(compareEvidence);

const enabledEvidence = (evidence: RetrievalEvidence, paths: ReadonlySet<RetrievalRequest['paths'][number]>): boolean =>
  Match.value(evidence).pipe(
    Match.discriminatorsExhaustive('kind')({
      [CODE_PREFIX]: () => paths.has('lexical'),
      [CURRENT_EXACT_CODE]: () => paths.has('lexical'),
      [HISTORICAL_CODE]: () => paths.has('lexical'),
      lexical: () => paths.has('lexical') || paths.has('document'),
      semantic: () => paths.has('semantic'),
      visual: () => paths.has('visual'),
    }),
  );

const attributionInTenant = (evidence: RetrievalEvidence, tenantId: RetrievalRequest['tenantId']): boolean =>
  Match.value(evidence).pipe(
    Match.discriminatorsExhaustive('kind')({
      [CODE_PREFIX]: (entry) => entry.attributedRef.tenantId === tenantId,
      [CURRENT_EXACT_CODE]: (entry) => entry.attributedRef.tenantId === tenantId,
      [HISTORICAL_CODE]: (entry) => entry.attributedRef.tenantId === tenantId,
      lexical: () => true,
      semantic: () => true,
      visual: () => true,
    }),
  );

const satisfiesAllPredicates = (
  candidate: RetrievalCandidate,
  read: RetrievalCurrentRead,
  request: RetrievalRequest,
): boolean =>
  request.hardPredicates.every((predicate) => {
    const proofs = read.predicateResults.filter(
      (proof) => proof.predicate.id === predicate.id && proof.predicate.ownerModuleId === predicate.ownerModuleId,
    );
    const [proof] = proofs;
    return (
      proofs.length === 1 &&
      proof !== undefined &&
      proof.status === 'satisfied' &&
      sameRef(proof.coherentSubject, candidate.coherentSubject) &&
      samePredicate(proof.predicate, predicate)
    );
  });

const safeEvidence = (
  candidate: RetrievalCandidate,
  read: RetrievalCurrentRead,
  request: RetrievalRequest,
  paths: ReadonlySet<RetrievalRequest['paths'][number]>,
): readonly RetrievalEvidence[] => {
  if (!satisfiesAllPredicates(candidate, read, request)) {
    return [];
  }
  return candidate.evidence.filter(
    (evidence) =>
      evidence.basis.ref.tenantId === request.tenantId &&
      attributionInTenant(evidence, request.tenantId) &&
      enabledEvidence(evidence, paths) &&
      read.evidenceGrants.some((grant) => sameEvidence(grant.evidence, evidence)),
  );
};

const membershipOf = (
  evidence: readonly RetrievalEvidence[],
  request: RetrievalRequest,
): RetrievalProofPath['membership'] | undefined => {
  if (evidence.some((entry) => entry.kind === CURRENT_EXACT_CODE)) {
    return CURRENT_EXACT_CODE;
  }
  const slots = new Set(evidence.flatMap((entry) => (entry.kind === 'lexical' ? entry.slots : [])));
  if (slots.size > 0 && request.requiredTextSlots.every((slot) => slots.has(slot))) {
    return 'lexical';
  }
  if (evidence.some((entry) => entry.kind === HISTORICAL_CODE)) {
    return HISTORICAL_CODE;
  }
  if (evidence.some((entry) => entry.kind === CODE_PREFIX)) {
    return CODE_PREFIX;
  }
  if (request.mode === 'EXPAND' && evidence.some((entry) => entry.kind === 'semantic')) {
    return 'semantic';
  }
  if (evidence.some((entry) => entry.kind === 'visual')) {
    return 'visual';
  }
  return undefined;
};

const membershipTier = (membership: RetrievalProofPath['membership']): number =>
  Match.value(membership).pipe(
    Match.when(CURRENT_EXACT_CODE, () => 0),
    Match.when('lexical', () => 1),
    Match.when(HISTORICAL_CODE, () => 2),
    Match.when(CODE_PREFIX, () => 3),
    Match.when('semantic', () => 4),
    Match.when('visual', () => 5),
    Match.exhaustive,
  );

const protectedExact = (hit: MergedRetrievalHit): boolean =>
  hit.paths.some((path) => path.membership === CURRENT_EXACT_CODE);
const reasonOf = (evidence: RetrievalEvidence): OrdinaryMatchReason | typeof CURRENT_EXACT_CODE =>
  Match.value(evidence).pipe(
    Match.withReturnType<OrdinaryMatchReason | typeof CURRENT_EXACT_CODE>(),
    Match.discriminatorsExhaustive('kind')({
      [CODE_PREFIX]: () => CODE_PREFIX,
      [CURRENT_EXACT_CODE]: () => CURRENT_EXACT_CODE,
      [HISTORICAL_CODE]: () => HISTORICAL_CODE,
      lexical: (entry) => entry.mechanism,
      semantic: () => 'semantic',
      visual: () => 'visual',
    }),
  );

const ordinaryTier = (hit: MergedRetrievalHit, priority: ReadonlyMap<OrdinaryMatchReason, number>): number =>
  Math.min(
    ...hit.paths.flatMap((path) =>
      path.evidence.map((evidence) => {
        if (evidence.kind === 'lexical' && path.membership !== 'lexical' && path.membership !== CURRENT_EXACT_CODE) {
          return priority.size;
        }
        const reason = reasonOf(evidence);
        return reason === CURRENT_EXACT_CODE ? -1 : (priority.get(reason) ?? priority.size);
      }),
    ),
  );

const compareHits =
  (priority: ReadonlyMap<OrdinaryMatchReason, number>) =>
  (left: MergedRetrievalHit, right: MergedRetrievalHit): number =>
    Number(protectedExact(right)) - Number(protectedExact(left)) ||
    ordinaryTier(left, priority) - ordinaryTier(right, priority) ||
    compareRef(left.ref, right.ref);

type CoherentKey = ReturnType<typeof coherentReadKey>;
type ResultKey = ReturnType<typeof resultIdentityKey>;
const indexCurrentReads = (
  authority: RetrievalAuthoritySnapshot,
  request: RetrievalRequest,
): Result.Result<HashMap.HashMap<CoherentKey, RetrievalCurrentRead>, 'conflicting-current-read'> => {
  const groups = new Set(request.groups);
  let reads = HashMap.empty<CoherentKey, RetrievalCurrentRead>();
  let revisions = HashMap.empty<ResultKey, RetrievalCandidate['revision']>();
  for (const read of authority.reads) {
    if (read.ref.tenantId === request.tenantId && groups.has(read.group) && read.evidenceGrants.length > 0) {
      const key = coherentReadKey(read);
      const previous = reads.pipe(HashMap.get(key), Option.getOrUndefined);
      const resultKey = resultIdentityKey(read);
      const previousRevision = revisions.pipe(HashMap.get(resultKey), Option.getOrUndefined);
      if (
        (previous !== undefined && !sameRead(previous, read)) ||
        (previousRevision !== undefined && previousRevision !== read.revision)
      ) {
        return Result.fail('conflicting-current-read' satisfies 'conflicting-current-read');
      }
      reads = HashMap.set(reads, key, read);
      revisions = HashMap.set(revisions, resultKey, read.revision);
    }
  }
  return Result.succeed(reads);
};

interface CoherentMatch {
  readonly candidate: RetrievalCandidate;
  readonly evidence: readonly RetrievalEvidence[];
}

const coherentMatches = (
  data: typeof RetrievalMergeInputSchema.Type,
  reads: HashMap.HashMap<CoherentKey, RetrievalCurrentRead>,
): readonly CoherentMatch[] => {
  let matches = HashMap.empty<CoherentKey, CoherentMatch>();
  const groups = new Set(data.request.groups);
  const paths = new Set(data.request.paths);
  for (const candidate of data.batches.flatMap((batch) => batch.candidates)) {
    const key = coherentReadKey(candidate);
    const read = reads.pipe(HashMap.get(key), Option.getOrUndefined);
    if (
      candidate.ref.tenantId === data.request.tenantId &&
      candidate.coherentSubject.tenantId === data.request.tenantId &&
      groups.has(candidate.group) &&
      read !== undefined
    ) {
      const evidence = safeEvidence(candidate, read, data.request, paths);
      const previous = matches.pipe(HashMap.get(key), Option.getOrUndefined);
      matches = HashMap.set(matches, key, {
        candidate,
        evidence: uniqueEvidence([...(previous?.evidence ?? []), ...evidence]),
      });
    }
  }
  return [...HashMap.values(matches)];
};

interface ResultPaths {
  readonly candidate: RetrievalCandidate;
  readonly paths: readonly RetrievalProofPath[];
}

const resultPaths = (matches: readonly CoherentMatch[], request: RetrievalRequest): readonly ResultPaths[] => {
  let results = HashMap.empty<ResultKey, ResultPaths>();
  for (const { candidate, evidence } of matches) {
    const [first, ...rest] = evidence;
    const membership = membershipOf(evidence, request);
    if (first !== undefined && membership !== undefined) {
      const path: RetrievalProofPath = {
        coherentSubject: candidate.coherentSubject,
        evidence: [first, ...rest],
        membership,
        satisfiedPredicates: request.hardPredicates,
      };
      const key = resultIdentityKey(candidate);
      const previous = results.pipe(HashMap.get(key), Option.getOrUndefined);
      results = HashMap.set(results, key, { candidate, paths: [...(previous?.paths ?? []), path] });
    }
  }
  return [...HashMap.values(results)];
};

const hitOf = ({ candidate, paths }: ResultPaths): readonly MergedRetrievalHit[] => {
  const ordered = paths.toSorted((left, right) => compareRef(left.coherentSubject, right.coherentSubject));
  const [firstPath, ...remainingPaths] = ordered;
  const [firstEvidence, ...remainingEvidence] = uniqueEvidence(ordered.flatMap((path) => path.evidence));
  if (firstPath === undefined || firstEvidence === undefined) {
    return [];
  }
  let { membership } = firstPath;
  for (const path of ordered) {
    const { membership: pathMembership } = path;
    if (membershipTier(pathMembership) < membershipTier(membership)) {
      membership = pathMembership;
    }
  }
  return [
    {
      evidence: [firstEvidence, ...remainingEvidence],
      membership,
      paths: [firstPath, ...remainingPaths],
      ref: candidate.ref,
      revision: candidate.revision,
    },
  ];
};

const priorityMap = (policy: RetrievalGroupPolicy | undefined): ReadonlyMap<OrdinaryMatchReason, number> =>
  new Map((policy?.ordinaryPriority ?? defaultOrdinaryPriority).map((reason, index) => [reason, index]));

const baseGroups = (
  data: typeof RetrievalMergeInputSchema.Type,
  paths: readonly ResultPaths[],
): readonly RankedRetrievalGroup[] => {
  const policies = new Map(data.policies.map((policy) => [policy.group, policy]));
  const hits = new Map<RetrievalCandidate['group'], MergedRetrievalHit[]>();
  for (const entry of paths) {
    const previous = hits.get(entry.candidate.group) ?? [];
    hits.set(entry.candidate.group, [...previous, ...hitOf(entry)]);
  }
  return data.request.groups.map(
    (group) =>
      ({
        group,
        hits: (hits.get(group) ?? []).toSorted(compareHits(priorityMap(policies.get(group)))),
        ranking: 'base',
      }) satisfies RankedRetrievalGroup,
  );
};

/** Validate each coherent subject first; only independently eligible paths participate in Product dedup. */
export const mergeRetrievalCandidates = Effect.fn('Retrieval.merge')(function* performCandidateMerge(
  input: UnparsedRetrievalInput,
) {
  const data = yield* Schema.decodeUnknownEffect(RetrievalMergeInputSchema, { onExcessProperty: 'error' })(input).pipe(
    Effect.mapError((cause) => new RetrievalBoundaryError({ cause, stage: 'input' })),
  );
  const authority = yield* consumeRetrievalAuthority(data.authority, { batches: data.batches, request: data.request });
  if (Option.isNone(authority)) {
    return { kind: 'unavailable', reason: 'unverified-authority' } satisfies RetrievalMergeOutcome;
  }
  if (data.batches.some((batch) => batch.requestBinding !== data.request.requestBinding)) {
    return { kind: 'unavailable', reason: 'candidate-binding' } satisfies RetrievalMergeOutcome;
  }
  const reads = indexCurrentReads(authority.value, data.request);
  if (Result.isFailure(reads)) {
    return { kind: 'unavailable', reason: reads.failure } satisfies RetrievalMergeOutcome;
  }
  const matches = coherentMatches(data, Result.getOrThrow(reads));
  const session = yield* RetrievalSession;
  const groups = yield* session.rememberRanking(baseGroups(data, resultPaths(matches, data.request)), data.policies);
  return { coverage: 'limited-candidates', groups, kind: 'ready' } satisfies RetrievalMergeOutcome;
}, withinRetrievalScope);

export type RetrievalRerankOutcome =
  | { readonly groups: readonly RankedRetrievalGroup[]; readonly kind: 'ready' }
  | {
      readonly kind: 'unavailable';
      readonly reason: 'unverified-ranking-input' | 'rerank-policy-mismatch' | 'invalid-rerank-permutation';
    };

const RerankInputSchema = Schema.Struct({
  groups: Schema.ObjectKeyword,
  orders: Schema.Array(RetrievalRerankOrderSchema),
  policies: Schema.Array(RetrievalGroupPolicySchema),
});
const INVALID_PERMUTATION = 'invalid-rerank-permutation';
type RetrievalPosition = readonly [ReturnType<typeof retrievalIdentityKey>, number];

const rerankGroup = (
  group: RankedRetrievalGroup,
  order: typeof RetrievalRerankOrderSchema.Type | undefined,
  priority: ReadonlyMap<OrdinaryMatchReason, number>,
): Result.Result<RankedRetrievalGroup, typeof INVALID_PERMUTATION> => {
  if (order === undefined) {
    return Result.succeed(group);
  }
  const positions = HashMap.fromIterable(
    order.orderedRefs.map((ref, index) => [retrievalIdentityKey(ref), index] satisfies RetrievalPosition),
  );
  if (
    order.orderedRefs.length !== group.hits.length ||
    HashMap.size(positions) !== group.hits.length ||
    group.hits.some((hit) => !HashMap.has(positions, retrievalIdentityKey(hit.ref)))
  ) {
    return Result.fail(INVALID_PERMUTATION);
  }
  const hits = group.hits.toSorted(
    (left, right) =>
      Number(protectedExact(right)) - Number(protectedExact(left)) ||
      ordinaryTier(left, priority) - ordinaryTier(right, priority) ||
      positions.pipe(
        HashMap.get(retrievalIdentityKey(left.ref)),
        Option.getOrElse(() => 0),
      ) -
        positions.pipe(
          HashMap.get(retrievalIdentityKey(right.ref)),
          Option.getOrElse(() => 0),
        ) ||
      compareRef(left.ref, right.ref),
  );
  return Result.succeed({ group: group.group, hits, ranking: 'reranked' });
};

/** The provider may use this governed input read before sending any ranking data to a model. */
export const readAuthorizedRetrievalGroups = Effect.fn('RetrievalRanking.read')(function* readSafeModelGroups(
  input: UnparsedRetrievalInput,
) {
  const groups = yield* Schema.decodeUnknownEffect(Schema.Array(RetrievalRankedGroupSchema), {
    onExcessProperty: 'error',
  })(input).pipe(Effect.mapError((cause) => new RetrievalBoundaryError({ cause, stage: 'input' })));
  const identity = yield* Schema.decodeUnknownEffect(Schema.ObjectKeyword)(input);
  const session = yield* RetrievalSession;
  const ranking = yield* session.readRanking(identity);
  return ranking.pipe(
    Option.filter((issued) => sameGroups(issued.groups, groups)),
    Option.map((issued) => issued.groups),
  );
}, withinRetrievalScope);

export const applyRetrievalRerank = Effect.fn('Retrieval.rerank')(function* performCandidateRerank(
  input: UnparsedRetrievalInput,
) {
  const data = yield* Schema.decodeUnknownEffect(RerankInputSchema, { onExcessProperty: 'error' })(input).pipe(
    Effect.mapError((cause) => new RetrievalBoundaryError({ cause, stage: 'input' })),
  );
  const checked = yield* readAuthorizedRetrievalGroups(data.groups);
  const session = yield* RetrievalSession;
  const ranking = yield* session.readRanking(data.groups);
  if (Option.isNone(checked) || Option.isNone(ranking)) {
    return { kind: 'unavailable', reason: 'unverified-ranking-input' } satisfies RetrievalRerankOutcome;
  }
  if (!samePolicies(data.policies, ranking.value.policies)) {
    return { kind: 'unavailable', reason: 'rerank-policy-mismatch' } satisfies RetrievalRerankOutcome;
  }
  const { groups } = ranking.value;
  const groupKeys = new Set(groups.map((group) => group.group));
  const orders = new Map(data.orders.map((order) => [order.group, order]));
  if (orders.size !== data.orders.length || data.orders.some((order) => !groupKeys.has(order.group))) {
    return { kind: 'unavailable', reason: INVALID_PERMUTATION } satisfies RetrievalRerankOutcome;
  }
  const policies = new Map(ranking.value.policies.map((policy) => [policy.group, policy]));
  const output: RankedRetrievalGroup[] = [];
  for (const group of groups) {
    const result = rerankGroup(group, orders.get(group.group), priorityMap(policies.get(group.group)));
    if (Result.isFailure(result)) {
      return { kind: 'unavailable', reason: result.failure } satisfies RetrievalRerankOutcome;
    }
    output.push(Result.getOrThrow(result));
  }
  return {
    groups: yield* session.rememberRanking(output, ranking.value.policies),
    kind: 'ready',
  } satisfies RetrievalRerankOutcome;
}, withinRetrievalScope);
