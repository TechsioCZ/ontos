import { Effect, Match, Option, Order, Result, Schema } from 'effect';

import { LexicalFieldsSchema, MorphologyAnalysisSchema, MorphologyDictionary } from './contracts.ts';
import { LexicalAnalyzerUnavailable } from './analyzer-unavailable.ts';
import { LexicalInvalid } from './invalid.ts';
import { LexicalTooComplex } from './too-complex.ts';
import type {
  LexicalFailure,
  LexicalField,
  LexicalFieldsInput,
  LexicalMatchOutcome,
  LexicalPolicy,
  LexicalScope,
  LexicalSlotEvidence,
  LexicalTokenEvidence,
  MorphologyAnalysis,
} from './contracts.ts';
import { requireLexicalDictionary, sameLexicalScope } from './prepare.ts';
import type { LexicalEdge, PreparedLexicalQuery } from './prepare.ts';
import { boundedLexicalEditDistance, tokenizeLexicalText } from './text.ts';
import type { LexicalToken } from './text.ts';

type TextField = Extract<LexicalField, { readonly kind: 'text' }>;
interface SearchableField {
  readonly field: TextField;
  readonly tokens: readonly LexicalToken[];
}
interface MatchWork {
  readonly analyses: Map<string, MorphologyAnalysis>;
  remaining: number;
}
interface EvidencePath {
  readonly cost: number;
  readonly evidence: readonly LexicalSlotEvidence[];
}
type CoherentFields = Map<LexicalField['coherenceKey'], SearchableField[]>;
type EvidenceTiers = Map<number, Map<number, EvidencePath>>;

const spend = (work: MatchWork, amount = 1): Effect.Effect<void, LexicalTooComplex> => {
  work.remaining -= amount;
  return work.remaining < 0 ? Effect.fail(new LexicalTooComplex({ code: 'work' })) : Effect.void;
};

const analyze = Effect.fn('CoreSearch.lexical.analyze')(function* analyze(token: LexicalToken, work: MatchWork) {
  const cached = work.analyses.get(token.surface);
  if (cached !== undefined) {
    return cached;
  }
  const dictionary = Option.getOrUndefined(yield* Effect.serviceOption(MorphologyDictionary));
  if (dictionary === undefined) {
    return yield* new LexicalAnalyzerUnavailable({ code: 'missing-dictionary' });
  }
  yield* spend(work, 32);
  const analysis = yield* dictionary
    .analyze({ actualLanguage: 'cs', normalizedSurface: token.normalized, surface: token.surface })
    .pipe(
      Effect.flatMap((untrustedAnalysis) =>
        Schema.decodeUnknownEffect(MorphologyAnalysisSchema)(untrustedAnalysis).pipe(
          Effect.mapError((cause) => new LexicalAnalyzerUnavailable({ cause, code: 'analysis' })),
        ),
      ),
    );
  work.analyses.set(token.surface, analysis);
  return analysis;
});

export const typoBudget = (token: LexicalToken, policy: LexicalPolicy, exceptions: ReadonlySet<string>): 0 | 1 | 2 => {
  if (!token.expandable || policy.typo.kind === 'disabled' || exceptions.has(token.normalized)) {
    return 0;
  }
  const length = token.normalized.match(/./gsu)?.length ?? 0;
  if (length < 5) {
    return 0;
  }
  return length < 9 ? policy.typo.medium : policy.typo.long;
};

/** The typo evidence of an original query token against an expandable candidate, within the token's budget. */
const typoEvidence = Effect.fn('CoreSearch.lexical.typoEvidence')(function* typoEvidence(
  prepared: PreparedLexicalQuery,
  query: LexicalToken,
  candidate: LexicalToken,
  work: MatchWork,
): Effect.fn.Return<LexicalTokenEvidence | undefined, LexicalTooComplex> {
  const budget = typoBudget(query, prepared.request.policy, prepared.typoExceptions);
  if (budget === 0 || prepared.typoExceptions.has(candidate.normalized)) {
    return undefined;
  }
  yield* spend(work, (query.normalized.match(/./gsu)?.length ?? 0) * (2 * budget + 1));
  const edits = boundedLexicalEditDistance(query.normalized, candidate.normalized, budget);
  return edits === 1 || edits === 2
    ? { edits, kind: 'typo', matched: candidate.surface, query: query.surface }
    : undefined;
});

const matchToken = Effect.fn('CoreSearch.lexical.matchToken')(function* matchToken(
  prepared: PreparedLexicalQuery,
  query: LexicalToken,
  candidate: LexicalToken,
  via: LexicalEdge['via'],
  field: TextField,
  work: MatchWork,
): Effect.fn.Return<LexicalTokenEvidence | undefined, LexicalTooComplex | LexicalAnalyzerUnavailable> {
  yield* spend(work);
  const basis = { matched: candidate.surface, query: query.surface };
  if (query.normalized === candidate.normalized) {
    return { kind: 'direct', ...basis };
  }
  const { policy } = prepared.request;
  // A word prefix (`kvx`) starts words and codes (`KVX2025`); a code-like prefix (`kvx20`) only codes.
  if (
    via.kind === 'original' &&
    policy.prefix &&
    (query.expandable || !candidate.expandable) &&
    candidate.normalized.startsWith(query.normalized)
  ) {
    return { kind: 'prefix', ...basis };
  }
  if (!query.expandable || !candidate.expandable) {
    return undefined;
  }
  if (policy.morphology.kind === 'enabled') {
    const queryAnalysis = yield* analyze(query, work);
    if (queryAnalysis.kind === 'attested') {
      const candidateAnalysis = yield* analyze(candidate, work);
      if (candidateAnalysis.kind === 'attested') {
        const candidateLexemes = new Set(candidateAnalysis.lexemeIds);
        const [lexemeId] = queryAnalysis.lexemeIds
          .filter((lexeme) => candidateLexemes.has(lexeme))
          .toSorted(Order.String);
        if (lexemeId !== undefined) {
          return { kind: 'morphology', ...basis, dictionary: policy.morphology.identity, lexemeId };
        }
      }
    }
  }
  // Only original tokens receive typo comparison, and only on a field that admits it. A synonym target is exact or
  // attested morphology.
  return via.kind === 'synonym' || field.typo === false
    ? undefined
    : yield* typoEvidence(prepared, query, candidate, work);
});

const mechanismRank = (kind: LexicalSlotEvidence['kind']): number =>
  Match.value(kind).pipe(
    Match.when('direct', () => 0),
    Match.when('prefix', () => 1),
    Match.when('morphology', () => 2),
    Match.when('synonym', () => 3),
    Match.when('typo', () => 4),
    Match.exhaustive,
  );

const originalEvidenceKind = (
  tokens: readonly LexicalTokenEvidence[],
): Exclude<LexicalSlotEvidence['kind'], 'synonym'> => {
  if (tokens.some(({ kind }) => kind === 'typo')) {
    return 'typo';
  }
  if (tokens.some(({ kind }) => kind === 'morphology')) {
    return 'morphology';
  }
  return tokens.some(({ kind }) => kind === 'prefix') ? 'prefix' : 'direct';
};

const windowEvidence = (
  prepared: PreparedLexicalQuery,
  edge: LexicalEdge,
  source: SearchableField,
  offset: number,
  tokens: readonly LexicalTokenEvidence[],
): LexicalSlotEvidence | undefined => {
  const [firstToken, ...restTokens] = tokens;
  const firstSlot = prepared.request.slots[edge.start];
  const start = source.tokens[offset]?.start;
  const end = source.tokens[offset + edge.tokens.length - 1]?.end;
  if (firstToken === undefined || firstSlot === undefined || start === undefined || end === undefined) {
    return undefined;
  }
  const slotIds: LexicalSlotEvidence['slotIds'] = [
    firstSlot.id,
    ...prepared.request.slots.slice(edge.start + 1, edge.end).map(({ id }) => id),
  ];
  const basis = {
    coherenceKey: source.field.coherenceKey,
    end,
    fieldId: source.field.id,
    slotIds,
    sourceRevision: source.field.revision,
    start,
  };
  if (edge.via.kind === 'original') {
    return { ...basis, kind: originalEvidenceKind(tokens), tokens: [firstToken, ...restTokens] };
  }
  const admitted = tokens.filter((token) => token.kind === 'direct' || token.kind === 'morphology');
  const [firstAdmitted, ...restAdmitted] = admitted;
  if (firstAdmitted === undefined || admitted.length !== tokens.length) {
    return undefined;
  }
  return {
    ...basis,
    kind: 'synonym',
    ruleRef: edge.via.ruleRef,
    ruleRevision: edge.via.ruleRevision,
    tokens: [firstAdmitted, ...restAdmitted],
  };
};

const matchWindow = (
  prepared: PreparedLexicalQuery,
  edge: LexicalEdge,
  source: SearchableField,
  offset: number,
  work: MatchWork,
) =>
  Effect.reduce(
    edge.tokens,
    (): Option.Option<readonly LexicalTokenEvidence[]> => Option.some([]),
    (tokens, query, index) => {
      if (Option.isNone(tokens)) {
        return Effect.succeed(tokens);
      }
      const candidate = source.tokens[offset + index];
      if (candidate === undefined) {
        return Effect.succeed(Option.none<readonly LexicalTokenEvidence[]>());
      }
      const matched = tokens.value;
      return matchToken(prepared, query, candidate, edge.via, source.field, work).pipe(
        Effect.map((evidence) => Option.map(Option.fromNullishOr(evidence), (value) => [...matched, value])),
      );
    },
  ).pipe(
    Effect.map((tokens) =>
      windowEvidence(
        prepared,
        edge,
        source,
        offset,
        Option.getOrElse(tokens, () => []),
      ),
    ),
  );

const bestEdgeEvidence = (
  prepared: PreparedLexicalQuery,
  edge: LexicalEdge,
  fields: readonly SearchableField[],
  work: MatchWork,
) =>
  Effect.reduce(
    fields,
    (): LexicalSlotEvidence | undefined => undefined,
    (best, source) =>
      Effect.reduce(
        Array.from({ length: Math.max(0, source.tokens.length - edge.tokens.length + 1) }, (_, index) => index),
        (): LexicalSlotEvidence | undefined => best,
        (current, offset) => {
          if (current?.kind === 'direct' || current?.kind === 'synonym') {
            return Effect.succeed(current);
          }
          return matchWindow(prepared, edge, source, offset, work).pipe(
            Effect.map((evidence) =>
              evidence !== undefined &&
              (current === undefined || mechanismRank(evidence.kind) < mechanismRank(current.kind))
                ? evidence
                : current,
            ),
          );
        },
      ),
  );

const matchCoherentPath = (prepared: PreparedLexicalQuery, fields: readonly SearchableField[], work: MatchWork) =>
  Effect.reduce(
    prepared.request.slots,
    (): EvidenceTiers => new Map([[0, new Map([[0, { cost: 0, evidence: [] }]])]]),
    (paths, _slot, start) => {
      const prefixes = paths.get(start);
      if (prefixes === undefined) {
        return Effect.succeed(paths);
      }
      return Effect.reduce(
        prepared.edges.filter((candidate) => candidate.start === start),
        () => paths,
        (state, edge) =>
          bestEdgeEvidence(prepared, edge, fields, work).pipe(
            Effect.map((evidence) => {
              if (evidence === undefined) {
                return state;
              }
              const rank = mechanismRank(evidence.kind);
              const target = state.get(edge.end) ?? new Map<number, EvidencePath>();
              for (const [tier, prefix] of prefixes) {
                const nextTier = Math.max(tier, rank);
                const cost = prefix.cost + rank * (edge.end - edge.start);
                const existing = target.get(nextTier);
                if (existing === undefined || cost < existing.cost) {
                  target.set(nextTier, { cost, evidence: [...prefix.evidence, evidence] });
                }
              }
              state.set(edge.end, target);
              return state;
            }),
          ),
      );
    },
  ).pipe(
    Effect.map((paths) => {
      const completed = paths.get(prepared.request.slots.length);
      if (completed === undefined) {
        return Option.none<readonly LexicalSlotEvidence[]>();
      }
      const [best] = [...completed].toSorted(([left], [right]) => Order.Number(left, right));
      return best === undefined ? Option.none<readonly LexicalSlotEvidence[]>() : Option.some(best[1].evidence);
    }),
  );

const prepareFields = (
  fields: readonly LexicalField[],
  scope: LexicalScope,
): Result.Result<CoherentFields, LexicalTooComplex> => {
  const coherent: CoherentFields = new Map();
  let tokenCount = 0;
  for (const field of fields) {
    if (field.kind !== 'text' || !field.eligible || !sameLexicalScope(field.scope, scope)) {
      continue;
    }
    const tokens = tokenizeLexicalText(field.text);
    tokenCount += tokens.length;
    if (
      tokenCount > 4096 ||
      tokens.some((token) => token.surface.length > 300 || (token.normalized.match(/./gsu)?.length ?? 0) > 128)
    ) {
      return Result.fail(new LexicalTooComplex({ code: 'tokens' }));
    }
    const group = coherent.get(field.coherenceKey) ?? [];
    group.push({ field, tokens });
    coherent.set(field.coherenceKey, group);
  }
  return Result.succeed(coherent);
};

export const matchLexicalQuery = Effect.fn('CoreSearch.matchLexicalQuery')(function* matchLexicalQuery(
  prepared: PreparedLexicalQuery,
  input: LexicalFieldsInput,
): Effect.fn.Return<LexicalMatchOutcome, LexicalFailure> {
  yield* requireLexicalDictionary(prepared);
  const fields = yield* Schema.decodeUnknownEffect(LexicalFieldsSchema)(input).pipe(
    Effect.mapError((cause) => new LexicalInvalid({ cause, code: 'fields' })),
  );
  const coherent = yield* Effect.fromResult(prepareFields(fields, prepared.request.scope));
  const work: MatchWork = { analyses: new Map(), remaining: 1_000_000 };
  const results = yield* Effect.forEach(
    [...coherent].toSorted(([left], [right]) => Order.String(left, right)),
    ([coherenceKey, candidates]) =>
      matchCoherentPath(prepared, candidates, work).pipe(Effect.map((evidence) => ({ coherenceKey, evidence }))),
    { concurrency: 1 },
  );
  const paths: Extract<LexicalMatchOutcome, { kind: 'matched' }>['paths'][number][] = [];
  for (const { coherenceKey, evidence } of results) {
    if (Option.isSome(evidence)) {
      const [first, ...rest] = evidence.value;
      if (first !== undefined) {
        paths.push({ coherenceKey, evidence: [first, ...rest] });
      }
    }
  }
  const [first, ...rest] = paths;
  return first === undefined ? { kind: 'no_match' } : { kind: 'matched', paths: [first, ...rest] };
});
