#!/usr/bin/env node
import { Effect, Order, Result, Schema } from 'effect';

import type { CsPartOfSpeech } from '../src/search/lexical/morphology/cs-lexicon.ts';
import { normalizeLexicalText } from '../src/search/lexical/text.ts';

/**
 * Converts the Majka "Czech Limited" 2.0 automaton and a Czech Wiktionary pages-articles dump into
 * the TSV inputs of build-cs-morphology.mts. It reads local files only, downloads nothing and
 * never executes its inputs.
 */

export class CsLexiconSourceInvalid extends Schema.TaggedError<CsLexiconSourceInvalid>()('CsLexiconSourceInvalid', {
  reason: Schema.String,
}) {}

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

const MAJKA_HEADER_SIZE = 20;
const MAJKA_VERSION = 5;
const MAJKA_MARKER = 1;
const MAJKA_ASCII_A = 65;
const MAJKA_FINAL_FLAG = 1;
const MAJKA_LAST_FLAG = 2;
const MAJKA_NEXT_FLAG = 4;
const MAJKA_COMPOUND_BANG = 0x21;
const MAJKA_COMPOUND_CARET = 0x5e;
const MAJKA_HEADER_REASON = 'majka-header';
const MAJKA_TYPE_REASON = 'majka-type';
const MAJKA_LAYOUT_REASON = 'majka-layout';

interface MajkaHeader {
  readonly annotSep: number;
  readonly gtl: number;
  readonly type: 1 | 129;
}

interface MajkaWalkFrame {
  readonly node: number;
  readonly path: readonly number[];
  readonly root: boolean;
}

interface MajkaArc {
  readonly child: number;
  readonly final: boolean;
  readonly label: number;
  readonly last: boolean;
  readonly size: number;
}

interface MajkaRawEntry {
  readonly formBytes: Uint8Array;
  readonly lemmaBytes: Uint8Array;
  readonly tagBytes: Uint8Array;
}

interface CsLexiconEntry {
  readonly form: string;
  readonly lemma: string;
  readonly tag: string;
}

const failMajka = (reason: string): Result.Result<never, CsLexiconSourceInvalid> =>
  Result.fail(new CsLexiconSourceInvalid({ reason }));

const hasFlag = (flags: number, flag: number): boolean => Math.floor(flags / flag) % 2 === 1;

const readMajkaHeader = (bytes: Uint8Array): Result.Result<MajkaHeader, CsLexiconSourceInvalid> => {
  if (bytes.length < MAJKA_HEADER_SIZE) {
    return failMajka(MAJKA_HEADER_REASON);
  }
  if (bytes[0] !== 0x5c || bytes[1] !== 0x66 || bytes[2] !== 0x73 || bytes[3] !== 0x61) {
    return failMajka(MAJKA_HEADER_REASON);
  }
  if (bytes[4] !== MAJKA_VERSION || bytes[9] !== MAJKA_MARKER) {
    return failMajka(MAJKA_HEADER_REASON);
  }
  const gtl = (bytes[7] ?? 0) % 16;
  if (gtl < 1 || gtl > 6) {
    return failMajka(MAJKA_HEADER_REASON);
  }
  const type = bytes[8] ?? 0;
  if (type !== 1 && type !== 129) {
    return failMajka(MAJKA_TYPE_REASON);
  }
  return Result.succeed({ annotSep: bytes[6] ?? 0, gtl, type });
};

const readMajkaArc = (
  dict: Uint8Array,
  offset: number,
  gtl: number,
): Result.Result<MajkaArc, CsLexiconSourceInvalid> => {
  if (offset + 1 >= dict.length) {
    return failMajka(MAJKA_LAYOUT_REASON);
  }
  const label = dict[offset] ?? 0;
  const flags = (dict[offset + 1] ?? 0) % 8;
  const final = hasFlag(flags, MAJKA_FINAL_FLAG);
  const last = hasFlag(flags, MAJKA_LAST_FLAG);
  const next = hasFlag(flags, MAJKA_NEXT_FLAG);
  if (next) {
    if (!last) {
      return failMajka(MAJKA_LAYOUT_REASON);
    }
    const child = offset + 2;
    if (child >= dict.length) {
      return failMajka(MAJKA_LAYOUT_REASON);
    }
    return Result.succeed({ child, final, label, last, size: 2 });
  }
  if (offset + 1 + gtl > dict.length) {
    return failMajka(MAJKA_LAYOUT_REASON);
  }
  let value = 0;
  for (let index = gtl; index > 0; index -= 1) {
    value = value * 256 + (dict[offset + index] ?? 0);
  }
  const child = Math.floor(value / 8);
  if (child !== 0 && child >= dict.length) {
    return failMajka(MAJKA_LAYOUT_REASON);
  }
  return Result.succeed({ child, final, label, last, size: 1 + gtl });
};

interface MajkaClue {
  readonly cut: number;
  readonly head: number;
  readonly restStart: number;
}

const readMajkaClue = (
  entry: Uint8Array,
  header: MajkaHeader,
  clueStart: number,
  clueEnd: number,
): Result.Result<MajkaClue, CsLexiconSourceInvalid> => {
  if (header.type === 1) {
    if (clueStart >= clueEnd) {
      return failMajka(MAJKA_LAYOUT_REASON);
    }
    return Result.succeed({
      cut: (entry[clueStart] ?? 0) - MAJKA_ASCII_A,
      head: 0,
      restStart: clueStart + 1,
    });
  }
  if (clueStart + 1 >= clueEnd) {
    return failMajka(MAJKA_LAYOUT_REASON);
  }
  return Result.succeed({
    cut: (entry[clueStart + 1] ?? 0) - MAJKA_ASCII_A,
    head: (entry[clueStart] ?? 0) - MAJKA_ASCII_A,
    restStart: clueStart + 2,
  });
};

const readMajkaRawEntry = (
  entry: Uint8Array,
  header: MajkaHeader,
): Result.Result<MajkaRawEntry, CsLexiconSourceInvalid> =>
  Result.gen(function* readMajkaEntryFields() {
    const firstSeparator = entry.indexOf(header.annotSep);
    if (firstSeparator === -1) {
      return yield* failMajka(MAJKA_LAYOUT_REASON);
    }
    const secondSeparator = entry.indexOf(header.annotSep, firstSeparator + 1);
    if (secondSeparator === -1) {
      return yield* failMajka(MAJKA_LAYOUT_REASON);
    }
    const clue = yield* readMajkaClue(entry, header, firstSeparator + 1, secondSeparator);
    const formLength = firstSeparator;
    if (
      clue.head < 0 ||
      clue.cut < 0 ||
      clue.head > formLength ||
      clue.cut > formLength ||
      clue.head > formLength - clue.cut
    ) {
      return yield* failMajka(MAJKA_LAYOUT_REASON);
    }
    const prefixBytes = entry.subarray(clue.head, formLength - clue.cut);
    const restBytes = entry.subarray(clue.restStart, secondSeparator);
    const lemmaBytes = new Uint8Array(prefixBytes.length + restBytes.length);
    lemmaBytes.set(prefixBytes, 0);
    lemmaBytes.set(restBytes, prefixBytes.length);
    return {
      formBytes: entry.subarray(0, formLength),
      lemmaBytes,
      tagBytes: entry.subarray(secondSeparator + 1),
    };
  });

const readMajkaEntriesResult = (bytes: Uint8Array): Result.Result<readonly CsLexiconEntry[], CsLexiconSourceInvalid> =>
  Result.gen(function* readMajkaAutomaton() {
    const header = yield* readMajkaHeader(bytes);
    const dict = bytes.subarray(MAJKA_HEADER_SIZE);
    const rawEntries: MajkaRawEntry[] = [];
    const stack: MajkaWalkFrame[] = [{ node: 1 + header.gtl, path: [], root: true }];
    while (stack.length > 0) {
      const frame = stack.pop();
      if (frame === undefined) {
        break;
      }
      let offset = frame.node;
      let finished = false;
      while (!finished) {
        const arc = yield* readMajkaArc(dict, offset, header.gtl);
        finished = arc.last;
        offset += arc.size;
        const compound = frame.root && (arc.label === MAJKA_COMPOUND_BANG || arc.label === MAJKA_COMPOUND_CARET);
        if (!compound) {
          const path = [...frame.path, arc.label];
          if (arc.final) {
            rawEntries.push(yield* readMajkaRawEntry(Uint8Array.from(path), header));
          }
          if (arc.child !== 0) {
            stack.push({ node: arc.child, path, root: false });
          }
        }
      }
    }
    const decoder = new TextDecoder('iso-8859-2');
    return rawEntries.map(({ formBytes, lemmaBytes, tagBytes }) => ({
      form: decoder.decode(formBytes),
      lemma: decoder.decode(lemmaBytes),
      tag: decoder.decode(tagBytes),
    }));
  });

/** Reads the entries of a Majka "Czech Limited" 2.0 automaton from its raw bytes without running it. */
export const readMajkaEntries = Effect.fn('CsLexiconSources.readMajkaEntries')(function* readMajkaEntries(
  bytes: Uint8Array,
) {
  return yield* Effect.fromResult(readMajkaEntriesResult(bytes));
});

const MAJKA_TAG_PAIR_SIZE = 2;
const MAJKA_NEGATED_PAIR = 'eN';
const CS_LOWERCASE_WORD = /^\p{Ll}+$/u;

interface MajkaSkipCounts {
  name: number;
  'negated-conflict': number;
  'no-forms': number;
  pos: number;
  tag: number;
}

const MAJKA_POS = new Map<string, CsPartOfSpeech>([
  ['k1', 'noun'],
  ['k2', 'adjective'],
  ['k5', 'verb'],
]);

const majkaTagPairs = (tag: string): readonly string[] => {
  const pairs: string[] = [];
  for (let offset = 0; offset < tag.length; offset += MAJKA_TAG_PAIR_SIZE) {
    pairs.push(tag.slice(offset, offset + MAJKA_TAG_PAIR_SIZE));
  }
  return pairs;
};

type MajkaEntryOutcome =
  | {
      readonly form: string;
      readonly key: string;
      readonly kind: 'form';
      readonly lemma: string;
      readonly negated: boolean;
      readonly pos: CsPartOfSpeech;
    }
  | { readonly kind: 'skip'; readonly reason: keyof MajkaSkipCounts };

const classifyMajkaEntry = ({ form, lemma, tag }: CsLexiconEntry): MajkaEntryOutcome => {
  if (tag.length % MAJKA_TAG_PAIR_SIZE !== 0) {
    return { kind: 'skip', reason: 'tag' };
  }
  const pairs = majkaTagPairs(tag);
  const posPair = pairs.find((pair) => pair.startsWith('k'));
  const pos = posPair === undefined ? undefined : MAJKA_POS.get(posPair);
  if (pos === undefined) {
    return { kind: 'skip', reason: 'pos' };
  }
  if (!CS_LOWERCASE_WORD.test(lemma) || !CS_LOWERCASE_WORD.test(form)) {
    return { kind: 'skip', reason: 'name' };
  }
  return {
    form,
    key: keyOf({ forms: [], lemma, negated: [], pos }),
    kind: 'form',
    lemma,
    negated: pairs.includes(MAJKA_NEGATED_PAIR),
    pos,
  };
};

/** Turns Majka entries into lexeme rows, dropping tag, part-of-speech and name rejects and negated conflicts. */
export const convertMajka = Effect.fn('CsLexiconSources.convertMajka')(function* convertMajka(bytes: Uint8Array) {
  const entries = yield* readMajkaEntries(bytes);
  const skipped: MajkaSkipCounts = { name: 0, 'negated-conflict': 0, 'no-forms': 0, pos: 0, tag: 0 };
  const groups = new Map<string, { forms: Set<string>; lemma: string; negated: Set<string>; pos: CsPartOfSpeech }>();
  for (const entry of entries) {
    const outcome = classifyMajkaEntry(entry);
    if (outcome.kind === 'skip') {
      skipped[outcome.reason] += 1;
    } else {
      let group = groups.get(outcome.key);
      if (group === undefined) {
        group = { forms: new Set(), lemma: outcome.lemma, negated: new Set(), pos: outcome.pos };
        groups.set(outcome.key, group);
      }
      if (outcome.negated) {
        group.negated.add(outcome.form);
      } else {
        group.forms.add(outcome.form);
      }
    }
  }
  const rows: CsSourceRow[] = [];
  const withForms: { forms: Set<string>; lemma: string; negated: Set<string>; pos: CsPartOfSpeech }[] = [];
  for (const group of groups.values()) {
    if (group.forms.size === 0) {
      skipped['no-forms'] += 1;
    } else {
      withForms.push(group);
    }
  }
  for (const { forms, lemma, negated, pos } of withForms) {
    const folded = new Set([...forms].map(normalizeLexicalText));
    const keptNegated: string[] = [];
    for (const form of negated) {
      if (folded.has(normalizeLexicalText(form))) {
        skipped['negated-conflict'] += 1;
      } else {
        keptNegated.push(form);
      }
    }
    rows.push({
      forms: [...forms].toSorted(Order.String),
      lemma,
      negated: keptNegated.toSorted(Order.String),
      pos,
    });
  }
  return { entries: entries.length, rows: rows.toSorted(rowOrder), skipped };
});
