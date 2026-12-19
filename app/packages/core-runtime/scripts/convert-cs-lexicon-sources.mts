#!/usr/bin/env node
import { Order } from 'effect';

import type { CsPartOfSpeech } from '../src/search/lexical/morphology/cs-lexicon.ts';

/**
 * Converts the Majka "Czech Limited" 2.0 automaton and a Czech Wiktionary pages-articles dump into
 * the TSV inputs of build-cs-morphology.mts. It reads local files only, downloads nothing and
 * never executes its inputs.
 */

export interface CsSourceRow {
  readonly forms: readonly string[];
  readonly lemma: string;
  readonly negated: readonly string[];
  readonly pos: CsPartOfSpeech;
}

const COLUMN_SEPARATOR = '\t';
const ENTRY_SEPARATOR = ' ';
const ROW_SEPARATOR = '\n';
const COMMENT_MARKER = '#';

const keyOf = (row: CsSourceRow): string => [row.lemma, row.pos].join(COLUMN_SEPARATOR);

/** Keys of the seed rows: the first two tab-separated columns of every row line. */
const seedKeys = (seed: string): ReadonlySet<string> => {
  const keys = new Set<string>();
  for (const line of seed.split(/\r?\n/u)) {
    if (line.length > 0 && !line.startsWith(COMMENT_MARKER)) {
      keys.add(line.split(COLUMN_SEPARATOR).slice(0, 2).join(COLUMN_SEPARATOR));
    }
  }
  return keys;
};

/** One row per lemma and part of speech, in first-seen order, with forms and negated forms united. */
const mergeSameKey = (rows: readonly CsSourceRow[]): readonly CsSourceRow[] => {
  const merged = new Map<string, { forms: Set<string>; lemma: string; negated: Set<string>; pos: CsPartOfSpeech }>();
  for (const row of rows) {
    const existing = merged.get(keyOf(row));
    if (existing === undefined) {
      merged.set(keyOf(row), {
        forms: new Set(row.forms),
        lemma: row.lemma,
        negated: new Set(row.negated),
        pos: row.pos,
      });
    } else {
      for (const form of row.forms) {
        existing.forms.add(form);
      }
      for (const form of row.negated) {
        existing.negated.add(form);
      }
    }
  }
  return [...merged.values()].map(({ forms, lemma, negated, pos }) => ({
    forms: [...forms],
    lemma,
    negated: [...negated],
    pos,
  }));
};

/**
 * Splits the converted sources: `source` holds the Majka rows the seed does not cover, and
 * `supplement` the Wiktionary rows covered by neither the seed nor the Majka input.
 */
export const mergeCsSources = (input: {
  readonly majka: readonly CsSourceRow[];
  readonly seed: string;
  readonly wiktionary: readonly CsSourceRow[];
}) => {
  const seedSet = seedKeys(input.seed);
  const majkaRows = mergeSameKey(input.majka);
  const majkaSet = new Set(majkaRows.map(keyOf));
  return {
    source: majkaRows.filter((row) => !seedSet.has(keyOf(row))),
    supplement: mergeSameKey(input.wiktionary).filter((row) => !seedSet.has(keyOf(row)) && !majkaSet.has(keyOf(row))),
  };
};

const rowOrder = Order.combine(
  Order.mapInput(Order.String, ({ lemma }: CsSourceRow) => lemma),
  Order.mapInput(Order.String, ({ pos }: CsSourceRow) => pos),
);

/**
 * Renders the TSV input of build-cs-morphology.mts: a comment first line, then one lexeme per
 * line sorted by lemma and part of speech, with sorted distinct forms and an optional fourth
 * column of sorted distinct negated forms.
 */
export const renderCsSourceTsv = (rows: readonly CsSourceRow[], comment: string): string =>
  [
    `${COMMENT_MARKER} ${comment}`,
    ...rows.toSorted(rowOrder).map((row) => {
      const forms = [...new Set(row.forms)].toSorted(Order.String).join(ENTRY_SEPARATOR);
      const negated = [...new Set(row.negated)].toSorted(Order.String).join(ENTRY_SEPARATOR);
      const columns = [row.lemma, row.pos, forms];
      if (negated.length > 0) {
        columns.push(negated);
      }
      return columns.join(COLUMN_SEPARATOR);
    }),
  ]
    .map((line) => `${line}${ROW_SEPARATOR}`)
    .join('');
