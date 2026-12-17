import type {
  LexicalFailure,
  LexicalFieldsInput,
  LexicalPolicy,
  LexicalRequest,
  LexicalSlotEvidence,
} from '@app/core-runtime/search/lexical/contracts';
import { matchLexicalQuery } from '@app/core-runtime/search/lexical/match';
import { prepareLexicalQuery } from '@app/core-runtime/search/lexical/prepare';
import type { PreparedLexicalQuery } from '@app/core-runtime/search/lexical/prepare';
import { structuredTitleKey } from '@app/core-runtime/search/structured/build';
import {
  CORE_SEARCH_LEXICAL_TIER_MECHANISMS,
  compareCoreSearchText,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchTierMechanism, LexicalTierMechanism } from '@app/core-runtime/search/structured/contracts';
import { Effect, Option, Schema } from 'effect';

import { lexicalTierOrder } from '../configuration/policy/schema.ts';
import type { FieldOptions, SearchOptions } from '../configuration/policy/schema.ts';

/** The two optional groups Search matches owner rows for. */
export const MatchedGroupSchema = Schema.Literals(['CATEGORIES', 'CONTENT']);
export type MatchedGroup = typeof MatchedGroupSchema.Type;
/** The owner texts a group row carries: its title and its other public text. */
const GroupFieldSchema = Schema.Literals(['text', 'title']);
type GroupField = typeof GroupFieldSchema.Type;
/** Which configured field matches which text: Catalog's Category label, Content's title and public text. */
const groupFields = {
  CATEGORIES: { CATEGORY_TITLE: 'title' },
  CONTENT: { CONTENT_TEXT: 'text', CONTENT_TITLE: 'title' },
} as const satisfies Record<MatchedGroup, Partial<Record<FieldOptions['key']['kind'], GroupField>>>;

const isLexicalTier = Schema.is(Schema.Literals(CORE_SEARCH_LEXICAL_TIER_MECHANISMS));

interface MatchedField {
  readonly typo: boolean;
  readonly weight: number;
}

/**
 * One lexical level: the tier it ranks as and the query prepared with only the mechanisms up to that tier. Core's
 * matcher always admits direct and word-prefix evidence, so a level before the direct tier (`direct` false) counts only a
 * match without it.
 */
interface GroupLevel {
  readonly direct: boolean;
  readonly prepared: PreparedLexicalQuery;
  readonly tier: LexicalTierMechanism;
}

/**
 * How one group matches one query: the same Core lexical request the Product query runs (the active configuration's
 * switches, typo budgets and exceptions, Lexicon rules and Czech analyzer), the group's enabled fields with their weight
 * and typo eligibility, and the configured order of the ordinary tiers. Czech word forms are analyzed with the installed
 * dictionary of the environment (`MorphologyDictionary`), as Core's lexical matching always does.
 */
export interface GroupMatchPlan {
  readonly fields: Readonly<Partial<Record<GroupField, MatchedField>>>;
  readonly levels: readonly [GroupLevel, ...GroupLevel[]];
  readonly priorities: readonly CoreSearchTierMechanism[];
  readonly queryKey: string;
}

/** One public row an owner handed over: its identity, approved title, other public texts and their revision. */
export interface GroupCandidate<Row> {
  readonly identity: string;
  readonly revision: string;
  readonly row: Row;
  readonly texts: readonly string[];
  readonly title: string;
}

const DISABLED = { kind: 'disabled' } as const;

interface LevelPolicy {
  readonly direct: boolean;
  readonly policy: LexicalPolicy;
  readonly tier: LexicalTierMechanism;
}

/** The request's policy with only the mechanisms of the first `index + 1` lexical tiers. */
const levelPolicy = (
  policy: LexicalPolicy,
  lexical: readonly LexicalTierMechanism[],
  tier: LexicalTierMechanism,
  index: number,
): LevelPolicy => {
  const admitted = new Set(lexical.slice(0, index + 1));
  return {
    direct: admitted.has('direct'),
    policy: {
      morphology: admitted.has('morphology') ? policy.morphology : DISABLED,
      prefix: policy.prefix,
      synonyms: policy.synonyms && admitted.has('synonym'),
      typo: admitted.has('typo') ? policy.typo : DISABLED,
    },
    tier,
  };
};

const sameMechanisms = (left: LevelPolicy, right: LevelPolicy): boolean =>
  left.direct === right.direct &&
  left.policy.morphology.kind === right.policy.morphology.kind &&
  left.policy.synonyms === right.policy.synonyms &&
  left.policy.typo.kind === right.policy.typo.kind;

/** One level per lexical tier, without a level that admits nothing the level below it does not. */
const levelPolicies = (policy: LexicalPolicy, lexical: readonly LexicalTierMechanism[]): readonly LevelPolicy[] => {
  const kept: LevelPolicy[] = [];
  for (const [index, tier] of lexical.entries()) {
    const level = levelPolicy(policy, lexical, tier, index);
    const lower = kept.at(-1);
    if (lower === undefined || !sameMechanisms(lower, level)) {
      kept.push(level);
    }
  }
  return kept;
};

const enabledFields = (
  group: MatchedGroup,
  options: Pick<SearchOptions, 'classWeights' | 'fields'>,
): Partial<Record<GroupField, MatchedField>> => {
  const named: Partial<Record<string, GroupField>> = groupFields[group];
  return Object.fromEntries(
    options.fields.flatMap(({ enabled, key, typo, weightClass }) => {
      const field = named[key.kind];
      return enabled && field !== undefined ? [[field, { typo, weight: options.classWeights[weightClass] }]] : [];
    }),
  );
};

/**
 * The plan of `group` for a planned lexical request, or none when the effective configuration matches none of the
 * group's fields (nothing is read then). Level k admits the mechanisms of the first k + 1 ordinary lexical tiers, as
 * Core's structured query does, so the first level a row matches at is its tier. A tier whose mechanism the
 * configuration switched off adds nothing a lower level did not already match and gets no level.
 */
export const planGroupMatch = Effect.fn('CommerceSearch.planGroupMatch')(function* planGroupMatch(
  group: MatchedGroup,
  planned: { readonly query: string; readonly request: LexicalRequest },
  options: Pick<SearchOptions, 'classWeights' | 'fields' | 'tierOrder'>,
): Effect.fn.Return<Option.Option<GroupMatchPlan>, LexicalFailure> {
  const fields = enabledFields(group, options);
  const priorities = lexicalTierOrder(options.tierOrder).filter((tier) => tier !== 'historical_code');
  const lexical = priorities.filter(isLexicalTier);
  const policies = levelPolicies(planned.request.policy, lexical);
  const levels = yield* Effect.forEach(
    policies,
    ({ direct, policy, tier }) =>
      prepareLexicalQuery({ ...planned.request, policy }).pipe(
        Effect.map((prepared): GroupLevel => ({ direct, prepared, tier })),
      ),
    { concurrency: 1 },
  );
  const [first, ...rest] = levels;
  return first === undefined || Object.keys(fields).length === 0
    ? Option.none()
    : Option.some({ fields, levels: [first, ...rest], priorities, queryKey: structuredTitleKey(planned.query) });
});

const COHERENCE_KEY = 'page';

const fieldsOf = (
  { fields }: GroupMatchPlan,
  prepared: PreparedLexicalQuery,
  candidate: GroupCandidate<unknown>,
): LexicalFieldsInput => {
  const base = {
    coherenceKey: COHERENCE_KEY,
    eligible: true,
    kind: 'text',
    revision: candidate.revision,
    scope: prepared.request.scope,
  } as const;
  const { text, title } = fields;
  return [
    ...(title === undefined ? [] : [{ ...base, id: 'title', text: candidate.title, typo: title.typo }]),
    ...(text === undefined
      ? []
      : candidate.texts.flatMap((value) =>
          value.trim() === '' ? [] : [{ ...base, id: 'text', text: value, typo: text.typo }],
        )),
  ];
};

interface Ranked<Row> {
  readonly candidate: GroupCandidate<Row>;
  readonly score: number;
  readonly tier: number;
  readonly titleKey: string;
}

/** Sum of the weights of the fields each slot matched on, as Core scores the fields of a tier. */
const fieldScore = (plan: GroupMatchPlan, evidence: readonly LexicalSlotEvidence[]): number =>
  evidence.reduce(
    (total, { fieldId, slotIds }) =>
      total + (plan.fields[fieldId === 'title' ? 'title' : 'text']?.weight ?? 0) * slotIds.length,
    0,
  );

interface LevelMatch {
  readonly evidence: readonly LexicalSlotEvidence[];
  readonly tier: LexicalTierMechanism;
}

/** The match of one level, when the row matches there with only the level's mechanisms. */
const matchAtLevel = (plan: GroupMatchPlan, level: GroupLevel, candidate: GroupCandidate<unknown>) =>
  matchLexicalQuery(level.prepared, fieldsOf(plan, level.prepared, candidate)).pipe(
    Effect.map((outcome): Option.Option<LevelMatch> => {
      if (outcome.kind === 'no_match') {
        return Option.none();
      }
      const [{ evidence }] = outcome.paths;
      return level.direct || evidence.every(({ kind }) => kind !== 'direct' && kind !== 'prefix')
        ? Option.some({ evidence, tier: level.tier })
        : Option.none();
    }),
  );

const rankCandidate = Effect.fnUntraced(function* rankCandidate<Row>(
  plan: GroupMatchPlan,
  candidate: GroupCandidate<Row>,
): Effect.fn.Return<Option.Option<Ranked<Row>>, LexicalFailure> {
  const { levels } = plan;
  const full = levels.at(-1) ?? levels[0];
  const membership = yield* matchAtLevel(plan, full, candidate);
  if (Option.isNone(membership)) {
    return Option.none();
  }
  // The first lower level the row matches at decides its tier; the full level is the last resort.
  const matched = yield* Effect.reduce(
    levels.slice(0, -1),
    () => Option.none<LevelMatch>(),
    (found, level) => (Option.isSome(found) ? Effect.succeed(found) : matchAtLevel(plan, level, candidate)),
  ).pipe(Effect.map(Option.getOrElse(() => membership.value)));
  const titleKey = structuredTitleKey(candidate.title);
  const exactTitle = plan.fields.title !== undefined && titleKey === plan.queryKey;
  const tier = plan.priorities.findIndex((mechanism) =>
    mechanism === 'exact_title' ? exactTitle : mechanism === matched.tier,
  );
  return Option.some({ candidate, score: fieldScore(plan, matched.evidence), tier, titleKey });
});

/**
 * The rows an owner handed over that match the plan, best first, at most `limit`: by tier in the configured order
 * (exact title, direct, Czech word form, synonym, typo by default), then by the weight of the fields matched, then by
 * folded title and identity. The owner already decided which rows the shopper may see; nothing else is read.
 */
export const matchGroupCandidates = Effect.fn('CommerceSearch.matchGroupCandidates')(function* matchGroupCandidates<
  Row,
>(plan: GroupMatchPlan, candidates: readonly GroupCandidate<Row>[], limit: number) {
  const ranked = yield* Effect.forEach(candidates, (candidate) => rankCandidate(plan, candidate), {
    concurrency: 1,
  });
  return ranked
    .flatMap((entry) => (Option.isSome(entry) ? [entry.value] : []))
    .toSorted(
      (left, right) =>
        left.tier - right.tier ||
        right.score - left.score ||
        compareCoreSearchText(left.titleKey, right.titleKey) ||
        compareCoreSearchText(left.candidate.identity, right.candidate.identity),
    )
    .slice(0, limit)
    .map(({ candidate }) => candidate.row);
});
