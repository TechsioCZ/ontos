// The search rules staff keep for the AKROS e-shops: words that mean the same, and a misspelling with its correction.
// Merchandise applies them to the search texts it answers, so no storefront needs to know them.
import { Schema } from 'effect';

import { readSearchQuery, technicalSearchText } from './search-text.ts';

const SearchTermSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(100));
export const SearchRuleSchema = Schema.Union([
  /** Each term also finds what the other ones find. */
  Schema.Struct({
    kind: Schema.Literal('EQUIVALENT'),
    terms: Schema.Array(SearchTermSchema).check(Schema.isMinLength(2), Schema.isMaxLength(8)),
  }),
  /** `from` also finds what `to` finds, never the other way round. */
  Schema.Struct({ from: SearchTermSchema, kind: Schema.Literal('ONE_WAY'), to: SearchTermSchema }),
]);
export type SearchRule = typeof SearchRuleSchema.Type;

const termsOf = (rule: SearchRule) => (rule.kind === 'EQUIVALENT' ? rule.terms : [rule.from, rule.to]);

/** One letter would stand for half the catalogue; two characters already name a steel („A2“) or a size („4,5“). */
const NAMES_A_WORD = /[\p{L}\p{N}]\S*[\p{L}\p{N}]/u;

/** Every term names a word, and no two read alike: „Šroub“ and „sroub“ find the same without a rule. */
export const isUsableSearchRule = (rule: SearchRule): boolean => {
  const needles = termsOf(rule).map((term) => readSearchQuery(term).needle);
  return needles.every((needle) => NAMES_A_WORD.test(needle)) && new Set(needles).size === needles.length;
};

const MAX_SEARCH_RULES = 200;
export const SearchRulesSchema = Schema.Array(SearchRuleSchema).check(Schema.isMaxLength(MAX_SEARCH_RULES));
export type SearchRules = typeof SearchRulesSchema.Type;

/** What the rules add, each pair once however many rules give it: a text that names `target` is also found by `alias`. */
const aliasPairsOf = (rules: SearchRules) => {
  const groups = rules.flatMap((rule) =>
    rule.kind === 'EQUIVALENT' ? [rule.terms.map((term) => readSearchQuery(term).needle)] : [],
  );
  const pairs = new Map<string, { readonly alias: string; readonly target: string }>();
  const add = (alias: string, targets: readonly string[]) => {
    for (const target of targets) {
      if (target !== alias) {
        pairs.set(`${alias}\u001F${target}`, { alias, target });
      }
    }
  };
  for (const group of groups) {
    for (const alias of group) {
      add(alias, group);
    }
  }
  for (const rule of rules) {
    if (rule.kind === 'ONE_WAY') {
      const corrected = readSearchQuery(rule.to).needle;
      // A correction finds all its word finds, the synonyms of that word included.
      add(readSearchQuery(rule.from).needle, [
        corrected,
        ...groups.filter((group) => group.includes(corrected)).flat(),
      ]);
    }
  }
  return [...pairs.values()];
};

/** Every product and variant is compared with every pair, so the whole list has one budget. */
const MAX_SEARCH_ALIASES = 500;
export const SEARCH_RULE_LIMITS = { aliases: MAX_SEARCH_ALIASES, rules: MAX_SEARCH_RULES } as const;

const identityOf = (rule: SearchRule) => {
  const needles = termsOf(rule).map((term) => readSearchQuery(term).needle);
  return [rule.kind, ...(rule.kind === 'EQUIVALENT' ? needles.toSorted() : needles)].join('\u001F');
};

/** Why a list of usable rules cannot be saved as a whole. */
export const searchRulesProblem = (rules: SearchRules): 'duplicate' | 'tooManyAliases' | 'tooManyRules' | undefined => {
  if (rules.length > MAX_SEARCH_RULES) {
    return 'tooManyRules';
  }
  if (new Set(rules.map(identityOf)).size < rules.length) {
    return 'duplicate';
  }
  return aliasPairsOf(rules).length > MAX_SEARCH_ALIASES ? 'tooManyAliases' : undefined;
};

const WORD_CHARACTER = String.raw`[\p{L}\p{N}]`;
/**
 * A folded word where a text names it: at the start of a word, so that „sroub“ also reads „srouby“ but „tyc“ never reads
 * „stycnik“. A number ends where it ends („m1“ is not „m10“), and a word of two characters or less has no endings.
 */
const wordPattern = (word: string) => {
  const start = `(?<!${WORD_CHARACTER})${RegExp.escape(word)}`;
  if (/\d$/u.test(word)) {
    return String.raw`${start}(?!\d)`;
  }
  return word.length > 2 ? start : `${start}(?!${WORD_CHARACTER})`;
};

interface SearchAlias {
  readonly alias: string;
  /** The whole target, as a name holds it. */
  readonly target: RegExp;
  readonly words: readonly RegExp[];
}
export const searchAliasesOf = (rules: SearchRules): readonly SearchAlias[] =>
  aliasPairsOf(rules).map(({ alias, target }) => ({
    alias,
    target: new RegExp(wordPattern(target), 'gu'),
    words: readSearchQuery(target).words.map((word) => new RegExp(wordPattern(word), 'u')),
  }));

interface SearchTexts {
  readonly nameKey: string;
  readonly text: string;
  readonly variants: readonly { readonly text: string }[];
}
/** Keeps the fields of a folded text apart, as `storefront_search_text` in PostgreSQL does. */
const FIELD = '\u001F';
const withFields = (text: string, fields: readonly string[]) => [...new Set([text, ...fields])].join(FIELD);

/**
 * The search texts of one product with the words the rules add. Rules read the texts as stored, never what another rule
 * added, so two lists of synonyms do not chain. A name gains its aliases too: a hit by a rule ranks like a hit by the word it stands for.
 */
export const withSearchAliases = <Texts extends SearchTexts>(product: Texts, aliases: readonly SearchAlias[]) => {
  const { text } = product;
  // What of each target the product's own text does not name, and a variant still has to.
  const read = aliases.map(({ alias, target, words }) => ({
    alias,
    remaining: words.filter((word) => !word.test(text)),
    target,
  }));
  const ofProduct = read.filter(({ remaining }) => remaining.length === 0);
  const ofVariants = read.filter(({ remaining }) => remaining.length > 0);
  const name = technicalSearchText(product.nameKey);
  return {
    ...product,
    nameKey: withFields(
      product.nameKey,
      ofProduct.flatMap(({ alias, target }) => {
        const renamed = name.replaceAll(target, () => alias);
        return renamed === name ? [] : [renamed];
      }),
    ),
    text: withFields(
      text,
      ofProduct.map(({ alias }) => alias),
    ),
    variants: product.variants.map((variant: Texts['variants'][number]) => ({
      ...variant,
      text: withFields(
        variant.text,
        ofVariants.flatMap(({ alias, remaining }) =>
          remaining.every((word) => word.test(variant.text)) ? [alias] : [],
        ),
      ),
    })),
  };
};
