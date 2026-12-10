import { normalizeLexicalText, tokenizeLexicalText } from '@app/core-runtime/search/lexical/text';
import { Effect, Match, Schema } from 'effect';

import type { LexiconRule } from '../../../shared/configuration/lexicon.ts';
import { LexiconRuleSchema } from '../../../shared/configuration/lexicon.ts';
import { LEXICON_PARSE_OPTIONS, LexiconInvalid } from './rules.ts';

const AMBIGUOUS_ALIAS = 'AMBIGUOUS_ALIAS';
const EXPANSION_BOUND = 'EXPANSION_BOUND';
const TYPO_EXCEPTION = 'TYPO_EXCEPTION';
/** These are admission ceilings, not clamps; lower capability bounds are honored exactly. */
export const LexiconBoundsSchema = Schema.Struct({
  maxAlternatives: Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 1 })),
  maxDirections: Schema.Int.check(Schema.isBetween({ maximum: 512, minimum: 1 })),
  maxPhraseTokens: Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 1 })),
  maxRules: Schema.Int.check(Schema.isBetween({ maximum: 128, minimum: 1 })),
});
type LexiconBounds = typeof LexiconBoundsSchema.Type;
const validationInput = Schema.Struct({
  bounds: LexiconBoundsSchema,
  protectedIdentityTerms: Schema.Array(Schema.String),
  rules: Schema.Array(LexiconRuleSchema),
});

/** Core's tokenization defines alias equality; folding never changes the authored terms. */
export const normalizedLexiconPhrase = (text: string): string =>
  tokenizeLexicalText(text)
    .map(({ normalized }) => normalized)
    .join(' ');
const ruleTerms = (rule: LexiconRule): readonly string[] =>
  Match.value(rule).pipe(
    Match.when({ kind: 'ONE_WAY' }, ({ from, to }) => [from, ...to]),
    Match.when({ kind: 'EQUIVALENT' }, ({ terms }) => terms),
    Match.when({ kind: TYPO_EXCEPTION }, ({ term }) => [term]),
    Match.exhaustive,
  );
const directions = (rule: LexiconRule): readonly { readonly source: string; readonly targets: readonly string[] }[] =>
  Match.value(rule).pipe(
    Match.when({ kind: 'ONE_WAY' }, ({ from, to }) => [
      { source: normalizedLexiconPhrase(from), targets: to.map(normalizedLexiconPhrase) },
    ]),
    Match.when({ kind: 'EQUIVALENT' }, ({ terms: authored }) => {
      const terms = authored.map(normalizedLexiconPhrase);
      return terms.map((source) => ({ source, targets: terms.filter((target) => target !== source) }));
    }),
    Match.when({ kind: TYPO_EXCEPTION }, () => []),
    Match.exhaustive,
  );
const containsPhrase = (text: string, phrase: string): boolean => ` ${text} `.includes(` ${phrase} `);
const validateTerm = Effect.fn('CommerceSearch.validateLexiconTerm')(function* validateTerm(
  text: string,
  maximum: number,
) {
  const tokens = tokenizeLexicalText(text);
  if (
    tokens.length === 0 ||
    tokens.some((token) => !token.expandable || (token.normalized.match(/./gsu)?.length ?? 0) > 128)
  ) {
    return yield* new LexiconInvalid({ code: 'INVALID_TERM' });
  }
  if (tokens.length > maximum) {
    return yield* new LexiconInvalid({ code: EXPANSION_BOUND });
  }
  return true;
});
const validateRule = Effect.fn('CommerceSearch.validateLexiconRule')(function* validateRule(
  rule: LexiconRule,
  bounds: LexiconBounds,
  protectedTerms: ReadonlySet<string>,
) {
  const terms = ruleTerms(rule);
  const normalized = terms.map(normalizedLexiconPhrase);
  if (new Set(normalized).size !== normalized.length) {
    return yield* new LexiconInvalid({ code: AMBIGUOUS_ALIAS });
  }
  if (normalized.some((text) => protectedTerms.has(text))) {
    return yield* new LexiconInvalid({ code: 'PROTECTED_IDENTITY' });
  }
  yield* Effect.forEach(
    terms,
    (text) => validateTerm(text, rule.kind === TYPO_EXCEPTION ? 1 : bounds.maxPhraseTokens),
    { concurrency: 1 },
  );
  if (directions(rule).some(({ targets }) => targets.length > bounds.maxAlternatives)) {
    return yield* new LexiconInvalid({ code: EXPANSION_BOUND });
  }
  return true;
});
const ruleEdges = (rule: LexiconRule) =>
  directions(rule).map((direction) => ({
    ...direction,
    kind: rule.kind,
    languageTag: rule.languageTag,
    ruleId: rule.ruleId,
  }));
type RuleEdge = ReturnType<typeof ruleEdges>[number];
const chainsInto = (edge: RuleEdge, other: RuleEdge): boolean =>
  other.languageTag === edge.languageTag &&
  (other.ruleId !== edge.ruleId || edge.kind === 'ONE_WAY') &&
  edge.targets.some((target) => containsPhrase(target, other.source));

/** No language detection or translation is inferred: rules apply only to their authored actual locale. */
export const validateLexiconRules = Effect.fn('CommerceSearch.validateLexiconRules')(function* validateLexiconRules(
  input: typeof validationInput.Encoded,
) {
  const { bounds, protectedIdentityTerms, rules } = yield* Schema.decodeUnknownEffect(
    validationInput,
    LEXICON_PARSE_OPTIONS,
  )(input).pipe(Effect.catchTag('SchemaError', () => Effect.fail(new LexiconInvalid({ code: 'INVALID_DATA' }))));
  if (rules.length > bounds.maxRules) {
    return yield* new LexiconInvalid({ code: EXPANSION_BOUND });
  }
  if (new Set(rules.map(({ ruleId }) => ruleId)).size !== rules.length) {
    return yield* new LexiconInvalid({ code: AMBIGUOUS_ALIAS });
  }
  const protectedTerms = new Set(
    protectedIdentityTerms.flatMap((text) => [normalizeLexicalText(text), normalizedLexiconPhrase(text)]),
  );
  yield* Effect.forEach(rules, (rule) => validateRule(rule, bounds, protectedTerms), { concurrency: 1 });
  const graph = rules.flatMap(ruleEdges);
  if (graph.reduce((total, { targets }) => total + targets.length, 0) > bounds.maxDirections) {
    return yield* new LexiconInvalid({ code: EXPANSION_BOUND });
  }
  const aliases = graph.map(({ languageTag, source }) => `${languageTag}:${source}`);
  const exceptions = rules.flatMap((rule) =>
    rule.kind === TYPO_EXCEPTION ? [`${rule.languageTag}:${normalizedLexiconPhrase(rule.term)}`] : [],
  );
  if (new Set(aliases).size !== aliases.length || new Set(exceptions).size !== exceptions.length) {
    return yield* new LexiconInvalid({ code: AMBIGUOUS_ALIAS });
  }
  if (graph.some((edge) => graph.some((other) => chainsInto(edge, other)))) {
    return yield* new LexiconInvalid({ code: 'CHAIN' });
  }
  return rules;
});
