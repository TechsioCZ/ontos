// The search rules staff keep for the AKROS e-shops: words that mean the same, and a misspelling with its correction.
// Merchandise applies them to the search texts it answers, so no storefront needs to know them.
import { Schema } from 'effect';

import { holdsWords, readSearchQuery, technicalSearchText } from './search-text.ts';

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

/** Every term names a word, and no two read alike: „Šroub“ and „sroub“ find the same without a rule. */
export const isUsableSearchRule = (rule: SearchRule): boolean => {
  const terms = termsOf(rule).map(readSearchQuery);
  return (
    terms.every(({ words }) => words.length > 0) && new Set(terms.map(({ needle }) => needle)).size === terms.length
  );
};

export const SearchRulesSchema = Schema.Array(SearchRuleSchema).check(Schema.isMaxLength(200));
export type SearchRules = typeof SearchRulesSchema.Type;

/** A text that holds every word of `target` is also found by `alias`. */
interface SearchAlias {
  readonly alias: string;
  readonly target: ReturnType<typeof readSearchQuery>;
}
export const searchAliasesOf = (rules: SearchRules): readonly SearchAlias[] => {
  const groups = rules.flatMap((rule) => (rule.kind === 'EQUIVALENT' ? [rule.terms.map(readSearchQuery)] : []));
  const synonymsOf = (needle: string) =>
    groups.flatMap((group) =>
      group.some((term) => term.needle === needle) ? group.filter((term) => term.needle !== needle) : [],
    );
  const aliases = groups.flatMap((group) =>
    group.flatMap((from) => group.flatMap((target) => (target === from ? [] : [{ alias: from.needle, target }]))),
  );
  // A correction finds all its word finds, the synonyms of that word included.
  const corrections = rules.flatMap((rule) => {
    if (rule.kind === 'EQUIVALENT') {
      return [];
    }
    const { needle: alias } = readSearchQuery(rule.from);
    const corrected = readSearchQuery(rule.to);
    return [corrected, ...synonymsOf(corrected.needle)].map((target) => ({ alias, target }));
  });
  return [...aliases, ...corrections];
};

interface SearchTexts {
  readonly nameKey: string;
  readonly text: string;
  readonly variants: readonly { readonly text: string }[];
}
/** Keeps the fields of a folded text apart, as `storefront_search_text` in PostgreSQL does. */
const FIELD = '\u001F';
const withFields = (text: string, fields: readonly string[]) => [text, ...fields].join(FIELD);

/**
 * The search texts of one product with the words the rules add. Rules read the texts as stored, never what another rule
 * added, so two lists of synonyms do not chain. A name gains its aliases too: a hit by a rule ranks like a hit by the word it stands for.
 */
export const withSearchAliases = <Texts extends SearchTexts>(product: Texts, aliases: readonly SearchAlias[]) => {
  const { text } = product;
  const ofProduct = aliases.filter(({ target }) => holdsWords(text, target.words));
  const ofVariants = aliases.filter(({ target }) => !holdsWords(text, target.words));
  const name = technicalSearchText(product.nameKey);
  return {
    ...product,
    nameKey: withFields(
      product.nameKey,
      ofProduct.flatMap(({ alias, target: { needle } }) =>
        name.includes(needle) ? [name.replaceAll(needle, () => alias)] : [],
      ),
    ),
    text: withFields(
      text,
      ofProduct.map(({ alias }) => alias),
    ),
    variants: product.variants.map((variant: Texts['variants'][number]) => ({
      ...variant,
      text: withFields(
        variant.text,
        ofVariants.flatMap(({ alias, target }) =>
          holdsWords(`${text}${FIELD}${variant.text}`, target.words) ? [alias] : [],
        ),
      ),
    })),
  };
};
