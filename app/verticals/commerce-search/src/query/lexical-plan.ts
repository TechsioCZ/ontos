import { LexicalRequestSchema } from '@app/core-runtime/search/lexical/contracts';
import type {
  LexicalPolicy,
  LexicalRequest,
  LexicalRequestInput,
  MorphologyIdentity,
} from '@app/core-runtime/search/lexical/contracts';
import { typoBudget } from '@app/core-runtime/search/lexical/match';
import { boundedLexicalEditDistance, tokenizeLexicalText } from '@app/core-runtime/search/lexical/text';
import type { LexicalToken } from '@app/core-runtime/search/lexical/text';
import {
  isTypoProbeToken,
  isTypoVocabularyToken,
  TYPO_MAX_PROBE_TOKENS,
} from '@app/core-runtime/search/structured/typo';
import { Effect, Result, Schema } from 'effect';

import type { DataCapabilityState } from '../capabilities/registry.ts';
import type { LexiconRule } from '../configuration/lexicon/rules.ts';
import type { EffectivePolicy } from '../configuration/policy/effective.ts';
import { QUERY_PARSE_OPTIONS, QueryInvalid } from './request.ts';

const DISABLED = { kind: 'disabled' } as const;
const ENABLED = 'enabled';
const TYPO_EXCEPTION = 'TYPO_EXCEPTION';
const TYPO_EXCEPTIONS = 'typo-exceptions';

export class QueryUnsupported extends Schema.TaggedError<QueryUnsupported>()('QueryUnsupported', {
  code: Schema.Literals(['language', 'morphology', TYPO_EXCEPTIONS]),
}) {}

export interface LexicalConfiguration extends Pick<EffectivePolicy, 'options' | 'scope'> {
  readonly lexicon: readonly LexiconRule[];
  readonly protectedIdentityTerms: readonly string[];
}

export interface LexicalAnalyzer {
  readonly capability: DataCapabilityState;
  readonly identity?: MorphologyIdentity;
}

/** What a query is planned with beyond the configuration: the scope's analyzer and its protected identity terms. */
export interface LexicalTerms {
  readonly analyzer: LexicalAnalyzer;
  readonly protectedIdentityTerms: readonly string[];
}

/**
 * `unrepresentable`: the input has a token Core cannot prepare (a normalized token longer than Core's token
 * bound). It is never cut and never browse: only a whole-input exact code probe may still answer it.
 */
export type LexicalPlan =
  | { readonly kind: 'no-terms' }
  | { readonly kind: 'unrepresentable' }
  | { readonly kind: 'lexical'; readonly query: string; readonly request: LexicalRequest };

const invalid = () => new QueryInvalid({ code: 'commerce_search_invalid' });

const exceptionToken = (term: string, wholeTerm: boolean): LexicalToken | undefined => {
  const [token, ...rest] = tokenizeLexicalText(term);
  return token !== undefined &&
    token.expandable &&
    rest.length === 0 &&
    (!wholeTerm || (token.start === 0 && token.end === term.length))
    ? token
    : undefined;
};

// Core applies both the request's term limit and the prepared token's normalized code-point limit.
const fitsCore = (term: string, token: LexicalToken): boolean =>
  term.length <= 300 && (token.normalized.match(/./gsu)?.length ?? 0) <= 128;

/** Whether Core can prepare every token of the trimmed input; the bound is Core's, never a cut. */
export const lexicalTokensFitCore = (tokens: readonly LexicalToken[]): boolean =>
  tokens.every((token) => fitsCore(token.surface, token));

const boundedExceptionSpelling = (
  term: string,
  token: LexicalToken,
  queryTokens: readonly LexicalToken[],
): string | undefined => {
  if (fitsCore(term, token)) {
    return term;
  }
  const candidates = [
    ...queryTokens.flatMap((query) => (query.normalized === token.normalized ? [query.surface] : [])),
    token.normalized,
    token.surface.replaceAll(/\p{M}+/gu, ''),
  ];
  return candidates.find(
    (spelling) => fitsCore(spelling, token) && exceptionToken(spelling, true)?.normalized === token.normalized,
  );
};

const selectProbeSources = (originals: ReadonlyMap<string, 1 | 2>, protectedTerms: ReadonlySet<string>) => {
  const suppressed = new Set<string>();
  const probes = new Map<string, 1 | 2>();
  for (const [source, budget] of originals) {
    if (probes.size === TYPO_MAX_PROBE_TOKENS) {
      break;
    }
    if (isTypoProbeToken(source, budget)) {
      if (protectedTerms.has(source)) {
        suppressed.add(source);
      } else {
        probes.set(source, budget);
      }
    }
  }
  return { probes: [...probes], suppressed };
};

const typoExceptions = (
  rules: readonly LexiconRule[],
  protectedTerms: readonly string[],
  queryTokens: readonly LexicalToken[],
  policy: LexicalPolicy,
): Result.Result<readonly string[], QueryUnsupported> => {
  const terms = new Map<string, LexicalToken>();
  for (const rule of rules) {
    if (rule.kind === TYPO_EXCEPTION) {
      const token = exceptionToken(rule.term, false);
      if (token === undefined) {
        return Result.fail(new QueryUnsupported({ code: TYPO_EXCEPTIONS }));
      }
      terms.set(rule.term, token);
    }
  }
  for (const identity of protectedTerms) {
    const term = identity.trim();
    const token = exceptionToken(term, true);
    if (token !== undefined) {
      terms.set(term, token);
    }
  }
  if (terms.size <= 128 && [...terms].every(([term, token]) => fitsCore(term, token))) {
    return Result.succeed([...terms.keys()]);
  }

  const normalized = new Set([...terms.values()].map((token) => token.normalized));
  const noExceptions = new Set<string>();
  const originals = new Map<string, 1 | 2>();
  for (const token of queryTokens) {
    const budget = typoBudget(token, policy, noExceptions);
    if (budget !== 0) {
      originals.set(token.normalized, budget);
    }
  }
  const { probes, suppressed } = selectProbeSources(originals, normalized);
  const reaches = (source: string, target: string, budget: 1 | 2): boolean =>
    !(policy.prefix && target.startsWith(source)) && boundedLexicalEditDistance(source, target, budget) !== undefined;
  const necessary = new Map<string, string | undefined>();
  for (const [term, target] of terms) {
    const identity = target.normalized;
    if (necessary.get(identity) !== undefined) {
      continue;
    }
    const spelling = boundedExceptionSpelling(term, target, queryTokens);
    if (
      suppressed.has(identity) ||
      (isTypoVocabularyToken(target) && probes.some(([source, budget]) => reaches(source, identity, budget))) ||
      // Preserve refusal for unrepresentable spellings independently of the probe cutoff.
      (spelling === undefined &&
        [...originals].some(
          ([source, budget]) => source === identity || (!normalized.has(source) && reaches(source, identity, budget)),
        )) ||
      necessary.has(identity)
    ) {
      necessary.set(identity, spelling);
    }
  }
  const representable = [...necessary.values()].filter((term) => term !== undefined);
  return necessary.size > 128 || representable.length !== necessary.size
    ? Result.fail(new QueryUnsupported({ code: TYPO_EXCEPTIONS }))
    : Result.succeed(representable);
};

const slot = (text: string, index: number): LexicalRequestInput['slots'][number] => ({
  alternatives: [{ kind: 'token', text }],
  id: `slot-${index}`,
});

/** Preserve surface spelling; Core owns expansion, matching, and compilation. */
export const planLexical = Effect.fn('CommerceSearch.planLexical')(function* planLexical(
  text: string,
  cfg: LexicalConfiguration,
  analyzer: LexicalAnalyzer,
): Effect.fn.Return<LexicalPlan, QueryInvalid | QueryUnsupported> {
  if (text.length > 200 || !text.isWellFormed() || text.includes('\u0000')) {
    return yield* invalid();
  }
  const query = text.trim();
  const tokens = tokenizeLexicalText(query);
  const [first, ...rest] = tokens;
  if (first === undefined) {
    return { kind: 'no-terms' };
  }
  if (!lexicalTokensFitCore(tokens)) {
    return { kind: 'unrepresentable' };
  }
  const {
    options,
    scope: { languageTag, storefrontAppId, tenantId },
  } = cfg;
  const [actualLanguage] = languageTag.split('-');
  if (actualLanguage !== 'cs' && actualLanguage !== 'en') {
    return yield* new QueryUnsupported({ code: 'language' });
  }
  const useMorphology = actualLanguage === 'cs' && options.morphologyEnabled;
  const identity = useMorphology ? analyzer.identity : undefined;
  if (useMorphology && (analyzer.capability.kind !== 'installed' || identity === undefined)) {
    return yield* new QueryUnsupported({ code: 'morphology' });
  }
  const scope = { actualLanguage, consumer: 'commerce-search', storefrontId: storefrontAppId, tenantId } as const;
  const rules = cfg.lexicon.filter((rule) => rule.languageTag === languageTag);
  const policy: LexicalPolicy = {
    morphology: identity === undefined ? DISABLED : { identity, kind: ENABLED },
    prefix: options.wordPrefixEnabled,
    synonyms: options.synonymsEnabled,
    typo: options.typoEnabled ? { exceptions: [], kind: ENABLED, ...options.typoBudgets } : DISABLED,
  };
  const exceptions =
    policy.typo.kind === ENABLED
      ? yield* Effect.fromResult(typoExceptions(rules, cfg.protectedIdentityTerms, tokens, policy))
      : [];
  const request: LexicalRequestInput = {
    policy: { ...policy, typo: policy.typo.kind === ENABLED ? { ...policy.typo, exceptions } : DISABLED },
    rules: options.synonymsEnabled
      ? rules.flatMap((rule): LexicalRequestInput['rules'] => {
          if (rule.kind === TYPO_EXCEPTION) {
            return [];
          }
          const base = { active: true, ref: rule.ruleId, revision: rule.revision, scope };
          return rule.kind === 'ONE_WAY'
            ? [{ ...base, from: rule.from, kind: 'directed', to: rule.to }]
            : [{ ...base, kind: 'equivalent', terms: rule.terms }];
        })
      : [],
    scope,
    slots: [slot(first.surface, 0), ...rest.map((token, index) => slot(token.surface, index + 1))],
  };
  const decoded = yield* Schema.decodeUnknownEffect(
    LexicalRequestSchema,
    QUERY_PARSE_OPTIONS,
  )(request).pipe(Effect.catchTag('SchemaError', () => Effect.fail(invalid())));
  return { kind: 'lexical', query, request: decoded };
});
