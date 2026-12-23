import { Effect, Option } from 'effect';
import type { Duration } from 'effect';
import { languageCases, WORD_FORM } from './language.mts';
import type { LanguageSwitches } from './language.mts';
import type { GuestRead } from './outcomes.mts';
import { hasCurrentCode, pollPage, questionFor, textMechanisms } from './product-hits.mts';
import type { ProductHit } from './product-hits.mts';
import { check, record } from './report.mts';
import type { TextProductSpec } from './text-products.mts';

/*
 * Default relevance and an explicit sort on populated listings (#1640). `kod<token>` answers the SKU Product, the
 * exact-title Product and one direct match, and `TITLE_ASC` must reorder those same three. `stolem radakod<token>`
 * answers the whole ladder in one listing: a Product whose current SKU is that question, one titled exactly it, then
 * one with both words, one with the lexeme `stůl` (word form) and one with `stoxem` (typo), each disclosing its reasons.
 */

/** The ladder question: the Czech word form `stolem` and a run word only the ladder Products carry. */
export const ladderQuery = (query: string) => `${WORD_FORM} rada${query}`;

export const synonymMarker = (query: string) => `most${query}`;
/** The ladder Products; `marker` is a run word that only names the SKU Product, never the question. */
export const tierSpecs = (query: string, marker: string): readonly TextProductSpec[] => [
  { key: 'tierCode', name: `Gama ${marker}`, servedBy: marker, sku: ladderQuery(query).toUpperCase() },
  { key: 'tierTitle', name: ladderQuery(query), servedBy: `rada${query}` },
  { key: 'direct', name: `Alfa ${query} rada${query} ${WORD_FORM} popis`, servedBy: `rada${query}` },
  { key: 'form', name: `Beta rada${query} stůl`, servedBy: `rada${query}` },
  { key: 'synonym', name: `Epsilon ${WORD_FORM} ${synonymMarker(query)}`, servedBy: synonymMarker(query) },
  { key: 'typo', name: `Delta rada${query} stoxem`, servedBy: `rada${query}` },
];

interface Input {
  readonly query: string;
  readonly read: GuestRead;
  readonly served: ReadonlyMap<string, { readonly productId: string }>;
  readonly switches: Option.Option<LanguageSwitches>;
  readonly timeout: Duration.Duration;
}

/** The reasons each Product must disclose, all of them and nothing that pretends a purer match. */
const TEXT_REASONS = new Map([
  ['direct', 'DIRECT'],
  ['form', 'DIRECT,MORPHOLOGY'],
  ['synonym', 'DIRECT,SYNONYM'],
  ['typo', 'DIRECT,TYPO'],
]);
const CODE_KEYS = new Set(['code', 'tierCode']);
const TITLE_KEYS = new Set(['title', 'tierTitle']);

const disclosesItsTier = (key: string, hit: ProductHit) => {
  if (CODE_KEYS.has(key)) {
    return hasCurrentCode(hit, 'SKU');
  }
  const reasons = textMechanisms(hit);
  if (TITLE_KEYS.has(key)) {
    return reasons.includes('EXACT_TITLE');
  }
  return reasons.join(',') === TEXT_REASONS.get(key);
};

const relevance = ['code', 'title', 'direct'];
const sorted = ['direct', 'title', 'code'];
const ladder = ['tierCode', 'tierTitle', 'direct', 'form', 'typo'];
const phase = 'storefront';
const blocked = (step: string, expected: string) => record(check(phase, step, 'BLOCKED', { expected }));

/** The listing answers exactly these Products in this order, each with the reasons of its tier. */
const prove = (input: Input, step: string, keys: readonly string[], body: ReturnType<typeof questionFor>) =>
  Effect.gen(function* proof() {
    const missing = keys.filter((key) => !input.served.has(key));
    if (missing.length) {
      yield* blocked(step, `served Products: ${missing.join(', ')}`);
      return false;
    }
    const result = yield* pollPage(
      input.read,
      'listing',
      body,
      (page) => {
        const ordered =
          page.complete &&
          page.hits.length === keys.length &&
          keys.every((key, index) => {
            const hit = page.hits[index];
            return (
              hit !== undefined && hit.productId === input.served.get(key)?.productId && disclosesItsTier(key, hit)
            );
          });
        return { fields: { hits: page.hits.length, ordered }, passes: ordered };
      },
      input.timeout,
    );
    yield* record(
      check(phase, step, result.passes ? 'PASS' : 'FAIL', { expected: keys.join(' before '), fields: result.fields }),
    );
    return result.passes;
  });

export const LADDER_STEP = 'listing: current SKU, exact title, direct, Czech word form, typo in one answer';

export const runRelevance = (input: Input) =>
  Effect.gen(function* run() {
    const question = questionFor('listing', input.query);
    const control = yield* prove(
      input,
      'listing: current SKU before exact title before direct matches',
      relevance,
      question,
    );
    const sort = 'listing: TITLE_ASC reorders the same three Products';
    yield* control
      ? prove(input, sort, sorted, { ...question, sort: 'TITLE_ASC' })
      : blocked(sort, 'a complete differently ordered relevance listing');
    const blocker = languageCases({ marker: input.query, switches: input.switches }).flatMap((c) =>
      Option.toArray(c.blockedBy),
    );
    yield* blocker.length
      ? blocked(LADDER_STEP, blocker.join('; '))
      : prove(input, LADDER_STEP, ladder, questionFor('listing', ladderQuery(input.query)));
  });

export const SYNONYM_STEP = 'listing: direct before Czech word form before approved synonym before typo';
export const blockSynonym = (expected: string) => blocked(SYNONYM_STEP, expected);
export const proveSynonymTier = (input: Input, active: boolean) =>
  Effect.gen(function* rank() {
    const step = active ? SYNONYM_STEP : 'listing: no synonym Product before Lexicon activation';
    const blockers = languageCases({ marker: input.query, switches: input.switches }).flatMap((c) =>
      Option.toArray(c.blockedBy),
    );
    if (blockers.length) {
      yield* blocked(step, blockers.join('; '));
      return;
    }
    if (!input.served.has('synonym')) {
      yield* blocked(step, 'served synonym Product');
      return;
    }
    yield* prove(
      input,
      step,
      active ? ['tierCode', 'tierTitle', 'direct', 'form', 'synonym', 'typo'] : ladder,
      questionFor('listing', ladderQuery(input.query)),
    );
  });
