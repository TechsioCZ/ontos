#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { Console, Effect, FileSystem, Layer, Order, Path, Result, Schema, Stream } from 'effect';
import { Command, Flag } from 'effect/cli';

import type { CsPartOfSpeech } from '../src/search/lexical/morphology/cs-lexicon.ts';
import { normalizeLexicalText } from '../src/search/lexical/text.ts';
import { CS_SEED_SOURCE } from './build-cs-morphology.mts';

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
const MAJKA_SEPARATOR = 0x3a;
const MAJKA_COMPOUND = 0x2d;
const MAJKA_WORD_START = 0x5e;
const MAJKA_PATH_LENGTH = 512;
const MAJKA_ASCII_A = 65;
const MAJKA_FINAL_FLAG = 1;
const MAJKA_LAST_FLAG = 2;
const MAJKA_NEXT_FLAG = 4;
const MAJKA_HEADER_REASON = 'majka-header';
const MAJKA_TYPE_REASON = 'majka-type';
const MAJKA_LAYOUT_REASON = 'majka-layout';

interface MajkaHeader {
  readonly gtl: number;
  readonly type: 1 | 129;
}

interface MajkaWalkFrame {
  depth: number;
  inForm: boolean;
  nextArc: number;
  readonly trackers: readonly number[];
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
  if ((bytes[7] ?? 0) >= 16) {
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
  return Result.succeed({ gtl, type });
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
    const firstSeparator = entry.indexOf(MAJKA_SEPARATOR);
    if (firstSeparator === -1) {
      return yield* failMajka(MAJKA_LAYOUT_REASON);
    }
    const secondSeparator = entry.indexOf(MAJKA_SEPARATOR, firstSeparator + 1);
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

const readMajkaRootChild = (dict: Uint8Array, header: MajkaHeader): Result.Result<number, CsLexiconSourceInvalid> =>
  Result.gen(function* readMajkaRoot() {
    const arc = yield* readMajkaArc(dict, 1 + header.gtl, header.gtl);
    if (arc.label !== MAJKA_WORD_START || !arc.last || arc.child === 0) {
      return yield* failMajka(MAJKA_LAYOUT_REASON);
    }
    return arc.child;
  });

const readMajkaArcCached = (
  dict: Uint8Array,
  cache: Map<number, Result.Result<MajkaArc, CsLexiconSourceInvalid>>,
  offset: number,
  gtl: number,
): Result.Result<MajkaArc, CsLexiconSourceInvalid> => {
  const cached = cache.get(offset);
  if (cached !== undefined) {
    return cached;
  }
  const arc = readMajkaArc(dict, offset, gtl);
  cache.set(offset, arc);
  return arc;
};

/**
 * Finds the single shared second-part automaton that the generated compound words continue into:
 * every arc labelled '-' must point to the same node. Returns undefined when no '-' arc exists.
 */
const readMajkaCompoundChild = (
  dict: Uint8Array,
  rootChild: number,
  gtl: number,
  cache: Map<number, Result.Result<MajkaArc, CsLexiconSourceInvalid>>,
): Result.Result<number | undefined, CsLexiconSourceInvalid> =>
  Result.gen(function* scanMajkaCompounds() {
    const seen = new Set<number>([rootChild]);
    const pending = [rootChild];
    let compound = 0;
    while (pending.length > 0) {
      const node = pending.pop();
      if (node === undefined) {
        break;
      }
      let nextArc = node;
      let last = false;
      while (!last) {
        const arc = yield* readMajkaArcCached(dict, cache, nextArc, gtl);
        const { child, label, size } = arc;
        ({ last } = arc);
        nextArc += size;
        if (label === MAJKA_COMPOUND && child !== 0) {
          if (compound !== 0 && compound !== child) {
            return yield* failMajka(MAJKA_LAYOUT_REASON);
          }
          compound = child;
        }
        if (child !== 0 && !seen.has(child)) {
          seen.add(child);
          pending.push(child);
        }
        if (!last && nextArc >= dict.length) {
          return yield* failMajka(MAJKA_LAYOUT_REASON);
        }
      }
    }
    return compound === 0 ? undefined : compound;
  });

interface MajkaCompoundMatch {
  readonly pruned: boolean;
  readonly trackers: readonly number[];
}

/**
 * Advances every second-part tracker by arc label a.label: a tracker without that arc is dropped,
 * a node that reaches the same child as the arc prunes the arc, and the others carry their child
 * forward.
 */
const matchMajkaCompounds = (
  dict: Uint8Array,
  cache: Map<number, Result.Result<MajkaArc, CsLexiconSourceInvalid>>,
  gtl: number,
  trackers: readonly number[],
  arc: MajkaArc,
): Result.Result<MajkaCompoundMatch, CsLexiconSourceInvalid> =>
  Result.gen(function* matchCompounds() {
    let pruned = false;
    const matched: number[] = [];
    const matchedSeen = new Set<number>();
    const seenTrackers = new Set<number>();
    for (const h of trackers) {
      if (seenTrackers.has(h)) {
        continue;
      }
      seenTrackers.add(h);
      let nextArc = h;
      let last = false;
      while (!last) {
        const match = yield* readMajkaArcCached(dict, cache, nextArc, gtl);
        const { child, label, size } = match;
        ({ last } = match);
        nextArc += size;
        if (label === arc.label) {
          if (arc.child !== 0 && child === arc.child) {
            pruned = true;
          } else if (child !== 0 && !matchedSeen.has(child)) {
            matchedSeen.add(child);
            matched.push(child);
          }
          break;
        }
        if (!last && nextArc >= dict.length) {
          return yield* failMajka(MAJKA_LAYOUT_REASON);
        }
      }
    }
    return { pruned, trackers: matched };
  });

/**
 * Visits every final arc reachable from the word-start child, passing a view of the shared path
 * buffer from depth 0 through the arc's depth. Generated compound words continue into one shared
 * second-part automaton after any '-' arc; when a form position of depth 1 or more runs alongside
 * that automaton into the identical node, the arc belongs to generated compound words and is
 * skipped. Fails 'majka-layout' when a path would exceed MAJKA_PATH_LENGTH bytes.
 */
const walkMajkaAutomaton = (
  bytes: Uint8Array,
  visit: (entry: CsLexiconEntry) => void,
): Result.Result<number, CsLexiconSourceInvalid> =>
  Result.gen(function* walkMajka() {
    const header = yield* readMajkaHeader(bytes);
    const dict = bytes.subarray(MAJKA_HEADER_SIZE);
    const rootChild = yield* readMajkaRootChild(dict, header);
    const cache = new Map<number, Result.Result<MajkaArc, CsLexiconSourceInvalid>>();
    const compound = yield* readMajkaCompoundChild(dict, rootChild, header.gtl, cache);
    const decoder = new TextDecoder('iso-8859-2');
    const path = new Uint8Array(MAJKA_PATH_LENGTH);
    const stack: MajkaWalkFrame[] = [{ depth: -1, inForm: true, nextArc: rootChild, trackers: [] }];
    let count = 0;
    let frame = stack.at(-1);
    while (frame !== undefined) {
      if (frame.nextArc === 0) {
        stack.pop();
      } else {
        const arc = yield* readMajkaArcCached(dict, cache, frame.nextArc, header.gtl);
        frame.nextArc = arc.last ? 0 : frame.nextArc + arc.size;
        const depth = frame.depth + 1;
        if (depth >= MAJKA_PATH_LENGTH) {
          return yield* failMajka(MAJKA_LAYOUT_REASON);
        }
        path[depth] = arc.label;
        let pruned = false;
        let trackers: readonly number[] = [];
        if (compound !== undefined) {
          const starts =
            frame.inForm && arc.label !== MAJKA_SEPARATOR && depth >= 1
              ? [...frame.trackers, compound]
              : frame.trackers;
          const matched = yield* matchMajkaCompounds(dict, cache, header.gtl, starts, arc);
          ({ pruned, trackers } = matched);
        }
        if (arc.final) {
          const { formBytes, lemmaBytes, tagBytes } = yield* readMajkaRawEntry(path.subarray(0, depth + 1), header);
          count += 1;
          visit({
            form: decoder.decode(formBytes),
            lemma: decoder.decode(lemmaBytes),
            tag: decoder.decode(tagBytes),
          });
        }
        if (arc.child !== 0 && !pruned) {
          stack.push({
            depth,
            inForm: frame.inForm && arc.label !== MAJKA_SEPARATOR,
            nextArc: arc.child,
            trackers,
          });
        }
      }
      frame = stack.at(-1);
    }
    return count;
  });

const readMajkaEntriesResult = (bytes: Uint8Array): Result.Result<readonly CsLexiconEntry[], CsLexiconSourceInvalid> =>
  Result.gen(function* readMajkaAutomaton() {
    const entries: CsLexiconEntry[] = [];
    yield* walkMajkaAutomaton(bytes, (entry) => {
      entries.push(entry);
    });
    return entries;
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
  const skipped: MajkaSkipCounts = { name: 0, 'negated-conflict': 0, 'no-forms': 0, pos: 0, tag: 0 };
  const groups = new Map<string, { forms: Set<string>; lemma: string; negated: Set<string>; pos: CsPartOfSpeech }>();
  const entries = yield* Effect.fromResult(
    walkMajkaAutomaton(bytes, (entry) => {
      const outcome = classifyMajkaEntry(entry);
      if (outcome.kind === 'skip') {
        skipped[outcome.reason] += 1;
        return;
      }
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
    }),
  );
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
  return { entries, rows: rows.toSorted(rowOrder), skipped };
});

const WIKTIONARY_CZECH_HEADING = '== čeština ==';
const MIN_WIKTIONARY_FORMS = 2;

interface WiktionaryHeadTemplate {
  readonly name: string;
  readonly pos: CsPartOfSpeech;
}

const WIKTIONARY_HEAD_TEMPLATES: readonly WiktionaryHeadTemplate[] = [
  { name: 'Substantivum (cs)', pos: 'noun' },
  { name: 'Adjektivum (cs)', pos: 'adjective' },
];

/** Lines of the Czech section of a Czech Wiktionary page, up to the next level-two heading. */
const wiktionaryCzechLines = (wikitext: string): readonly string[] => {
  const lines = wikitext.split(/\r?\n/u);
  const start = lines.findIndex((line) => line.trim() === WIKTIONARY_CZECH_HEADING);
  if (start === -1) {
    return [];
  }
  const section: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('== ')) {
      break;
    }
    section.push(line);
  }
  return section;
};

/** Finds the closing `}}` of a template call by counting `{{` and `}}` nesting depth. */
const wiktionaryCallEnd = (text: string, start: number): number | undefined => {
  let depth = 0;
  for (let index = start; index < text.length;) {
    if (text.startsWith('{{', index)) {
      depth += 1;
      index += 2;
    } else if (text.startsWith('}}', index)) {
      depth -= 1;
      index += 2;
      if (depth === 0) {
        return index;
      }
    } else {
      index += 1;
    }
  }
  return undefined;
};

interface WiktionaryCall {
  readonly body: string;
  readonly pos: CsPartOfSpeech;
}

/** Noun and adjective template calls in a Czech section, in order of appearance. */
const wiktionaryCalls = (section: readonly string[]): readonly WiktionaryCall[] => {
  const text = section.join('\n');
  const calls: WiktionaryCall[] = [];
  for (let index = 0; index < text.length;) {
    const template = WIKTIONARY_HEAD_TEMPLATES.find(({ name }) => text.startsWith(`{{${name}`, index));
    const end = template === undefined ? undefined : wiktionaryCallEnd(text, index);
    if (template !== undefined && end !== undefined) {
      calls.push({
        body: text.slice(index + 2 + template.name.length, end - 2),
        pos: template.pos,
      });
      index = end;
    } else {
      index += 1;
    }
  }
  return calls;
};

const stripWiktionaryTemplates = (text: string): string => {
  let stripped = text;
  for (;;) {
    const next = stripped.replaceAll(/\{\{[^{}]*\}\}/gu, '');
    if (next === stripped) {
      return stripped;
    }
    stripped = next;
  }
};

const isRefTag = (tag: string): boolean => /^ref(?:[\s/]|$)/u.test(tag);

/** Removes ref and other angle-bracket tags without regex backtracking. */
const stripWiktionaryTags = (text: string): string => {
  let result = '';
  let index = 0;
  while (index < text.length) {
    const close = text[index] === '<' ? text.indexOf('>', index + 1) : -1;
    if (index < text.length && text[index] !== '<') {
      result += text[index];
      index += 1;
    } else if (close === -1) {
      result += text.slice(index);
      index = text.length;
    } else {
      const tag = text.slice(index + 1, close);
      const refBody = isRefTag(tag) && !tag.endsWith('/');
      const refEnd = refBody ? text.indexOf('</ref>', close + 1) : -1;
      index = refEnd === -1 ? close + 1 : refEnd + '</ref>'.length;
    }
  }
  return result;
};

/** Resolves `[[target|label]]` to the label and `[[target]]` to the target. */
const stripWiktionaryLinks = (text: string): string => {
  let result = '';
  let index = 0;
  while (index < text.length) {
    const close = text.startsWith('[[', index) ? text.indexOf(']]', index + 2) : -1;
    if (close === -1) {
      result += text[index];
      index += 1;
    } else {
      const inner = text.slice(index + 2, close);
      const pipe = inner.indexOf('|');
      result += pipe === -1 ? inner : inner.slice(pipe + 1);
      index = close + 2;
    }
  }
  return result;
};

const stripWiktionaryMarkup = (text: string): string =>
  stripWiktionaryLinks(stripWiktionaryTags(stripWiktionaryTemplates(text)));

/** Distinct lowercase word forms of one Czech noun or adjective template body, in sight order. */
const wiktionaryTemplateForms = (body: string): ReadonlySet<string> => {
  const forms = new Set<string>();
  for (const part of stripWiktionaryMarkup(body).split('|')) {
    const separator = part.indexOf('=');
    if (separator === -1) {
      continue;
    }
    for (const token of part.slice(separator + 1).split(/[\s,/]+/u)) {
      if (CS_LOWERCASE_WORD.test(token)) {
        forms.add(token);
      }
    }
  }
  return forms;
};

/**
 * Extracts Czech noun and adjective lexeme rows from one Czech Wiktionary page title and wikitext.
 * Only tables in the Czech section are read; tables with fewer than two distinct forms are skipped
 * and tables sharing a part of speech merge into one row.
 */
export const wiktionaryPageRows = (title: string, wikitext: string): readonly CsSourceRow[] => {
  if (!CS_LOWERCASE_WORD.test(title)) {
    return [];
  }
  const groups = new Map<CsPartOfSpeech, Set<string>>();
  for (const { body, pos } of wiktionaryCalls(wiktionaryCzechLines(wikitext))) {
    const forms = wiktionaryTemplateForms(body);
    if (forms.size < MIN_WIKTIONARY_FORMS) {
      continue;
    }
    const existing = groups.get(pos);
    if (existing === undefined) {
      groups.set(pos, new Set(forms));
    } else {
      for (const form of forms) {
        existing.add(form);
      }
    }
  }
  return [...groups].map(([pos, forms]) => ({
    forms: [...forms].toSorted(Order.String),
    lemma: title,
    negated: [],
    pos,
  }));
};

const XML_ENTITIES: readonly (readonly [string, string])[] = [
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
  ['&#039;', "'"],
  ['&amp;', '&'],
];

const unescapeXml = (text: string): string => {
  let result = text;
  for (const [entity, character] of XML_ENTITIES) {
    result = result.replaceAll(entity, character);
  }
  return result;
};

const XML_PAGE_OPEN = '<page>';
const XML_TITLE_OPEN = '<title>';
const XML_TITLE_CLOSE = '</title>';
const XML_NAMESPACE_OPEN = '<ns>';
const XML_NAMESPACE_CLOSE = '</ns>';
const XML_TEXT_OPEN = '<text';
const XML_TEXT_CLOSE = '</text>';
const XML_SELF_CLOSING = '/>';
const XML_TEXT_END = '>';

interface WiktionaryScanState {
  readonly ns: string;
  readonly text: string[] | null;
  readonly title: string;
}

const finishWiktionaryText = (
  rows: CsSourceRow[],
  state: WiktionaryScanState,
  lines: readonly string[],
): WiktionaryScanState => {
  if (state.ns === '0') {
    rows.push(...wiktionaryPageRows(unescapeXml(state.title), unescapeXml(lines.join('\n'))));
  }
  return { ns: state.ns, text: null, title: state.title };
};

const scanWiktionaryLine = (rows: CsSourceRow[], state: WiktionaryScanState, line: string): WiktionaryScanState => {
  let current = state;
  let rest = line;
  for (;;) {
    if (current.text !== null) {
      const close = rest.indexOf(XML_TEXT_CLOSE);
      if (close === -1) {
        current.text.push(rest);
        return current;
      }
      current.text.push(rest.slice(0, close));
      current = finishWiktionaryText(rows, current, current.text);
      rest = rest.slice(close + XML_TEXT_CLOSE.length);
      continue;
    }
    const positions = [
      rest.indexOf(XML_PAGE_OPEN),
      rest.indexOf(XML_TITLE_OPEN),
      rest.indexOf(XML_NAMESPACE_OPEN),
      rest.indexOf(XML_TEXT_OPEN),
    ].filter((position) => position !== -1);
    if (positions.length === 0) {
      return current;
    }
    const next = Math.min(...positions);
    const tag = rest.slice(next);
    if (tag.startsWith(XML_PAGE_OPEN)) {
      current = { ns: '', text: null, title: '' };
      rest = tag.slice(XML_PAGE_OPEN.length);
    } else if (tag.startsWith(XML_TITLE_OPEN)) {
      const close = tag.indexOf(XML_TITLE_CLOSE);
      if (close === -1) {
        return current;
      }
      current = { ...current, title: tag.slice(XML_TITLE_OPEN.length, close) };
      rest = tag.slice(close + XML_TITLE_CLOSE.length);
    } else if (tag.startsWith(XML_NAMESPACE_OPEN)) {
      const close = tag.indexOf(XML_NAMESPACE_CLOSE);
      if (close === -1) {
        return current;
      }
      current = { ...current, ns: tag.slice(XML_NAMESPACE_OPEN.length, close) };
      rest = tag.slice(close + XML_NAMESPACE_CLOSE.length);
    } else {
      const end = tag.indexOf(XML_TEXT_END);
      if (end === -1) {
        return current;
      }
      rest = tag.slice(end + 1);
      current = tag.slice(0, end).endsWith(XML_SELF_CLOSING)
        ? finishWiktionaryText(rows, current, [])
        : { ...current, text: [] };
    }
  }
};

/** Parses a MediaWiki export stream line by line, keeping no more than the current text block. */
const scanWiktionaryPages = (fileSystem: FileSystem.FileSystem, path: string) => {
  const hash = sha256.create();
  const rows: CsSourceRow[] = [];
  const initial: WiktionaryScanState = { ns: '', text: null, title: '' };
  return fileSystem.stream(path).pipe(
    Stream.tap((chunk) => Effect.sync(() => hash.update(chunk))),
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runFold(
      () => initial,
      (state, line) => scanWiktionaryLine(rows, state, line),
    ),
    Effect.map(() => ({ hex: bytesToHex(hash.digest()), rows })),
  );
};

const DOWNLOADED_DATE = /^\d{4}-\d{2}-\d{2}$/u;

const convertCsLexiconSources = Effect.fn('CsLexiconSources.convertCsLexiconSources')(
  function* convertCsLexiconSources(input: {
    readonly downloaded: string;
    readonly majka: string;
    readonly noticeOut: string;
    readonly sourceOut: string;
    readonly supplementOut: string;
    readonly wiktionary: string;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const nodePath = yield* Path.Path;
    const downloaded = yield* DOWNLOADED_DATE.test(input.downloaded)
      ? Effect.succeed(input.downloaded)
      : Effect.fail(new CsLexiconSourceInvalid({ reason: 'downloaded-date' }));
    const majkaBytes = yield* fileSystem
      .readFile(input.majka)
      .pipe(Effect.mapError(() => new CsLexiconSourceInvalid({ reason: `cannot read ${input.majka}` })));
    const majkaHex = bytesToHex(sha256(majkaBytes));
    const majka = yield* convertMajka(majkaBytes);
    const wiktionary = yield* scanWiktionaryPages(fileSystem, input.wiktionary).pipe(
      Effect.mapError(() => new CsLexiconSourceInvalid({ reason: `cannot read ${input.wiktionary}` })),
    );
    const { source, supplement } = mergeCsSources({
      majka: majka.rows,
      seed: CS_SEED_SOURCE,
      wiktionary: wiktionary.rows,
    });
    const writeText = (path: string, content: string) =>
      fileSystem
        .writeFileString(path, content)
        .pipe(Effect.mapError(() => new CsLexiconSourceInvalid({ reason: `cannot write ${path}` })));
    yield* writeText(
      input.sourceOut,
      renderCsSourceTsv(
        source,
        `Majka Czech Limited 2.0 (CC BY-SA 4.0), downloaded ${downloaded}, converted by scripts/convert-cs-lexicon-sources.mts`,
      ),
    );
    yield* writeText(
      input.supplementOut,
      renderCsSourceTsv(
        supplement,
        `Czech Wiktionary ${nodePath.basename(input.wiktionary)} (CC BY-SA 4.0), downloaded ${downloaded}, converted by scripts/convert-cs-lexicon-sources.mts`,
      ),
    );
    const notice = [
      'Czech word forms derived from:',
      `- Majka "Czech Limited" 2.0, Natural Language Processing Centre, Faculty of Informatics, Masaryk University, Brno (https://nlp.fi.muni.cz/ma/), CC BY-SA 4.0; file ${nodePath.basename(input.majka)}, SHA-256 ${majkaHex}.`,
      `- Czech Wiktionary contributors (https://cs.wiktionary.org), dump ${nodePath.basename(input.wiktionary)}, SHA-256 ${wiktionary.hex}, CC BY-SA 4.0.`,
      `Downloaded ${downloaded}.`,
      'Changes: kept Majka nouns, adjectives and verbs and Wiktionary noun and adjective tables; dropped generated compound words (forms that continue into the shared second-part automaton), proper names and capitalised words, and lexemes the reviewed seed already has; negated forms moved to a separate column; Wiktionary only adds lemmas Majka does not have.',
      'This data file is licensed under CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/); share-alike applies to this data file.',
    ].join('\n');
    yield* writeText(input.noticeOut, `${notice}\n`);
    yield* Console.log(
      [
        `${input.sourceOut}: ${source.length} source rows, ${input.supplementOut}: ${supplement.length} supplement rows,`,
        `Majka ${majka.entries} entries read, skipped tag ${majka.skipped.tag},`,
        `pos ${majka.skipped.pos}, name ${majka.skipped.name},`,
        `no-forms ${majka.skipped['no-forms']}, negated-conflict ${majka.skipped['negated-conflict']}`,
      ].join(' '),
    );
  },
);

export const convertCsLexiconSourcesCommand = Command.make(
  'convert-cs-lexicon-sources',
  {
    downloaded: Flag.String('downloaded'),
    majka: Flag.String('majka'),
    noticeOut: Flag.String('notice-out'),
    sourceOut: Flag.String('source-out'),
    supplementOut: Flag.String('supplement-out'),
    wiktionary: Flag.String('wiktionary'),
  },
  convertCsLexiconSources,
);

const [, invokedPath] = process.argv;
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  const mainLayer = convertCsLexiconSourcesCommand.pipe(
    Command.run({ version: '1.0.0' }),
    Layer.effectDiscard,
    Layer.provide(NodeServices.layer),
  );
  NodeRuntime.runMain(mainLayer.pipe(Layer.build, Effect.scoped, Effect.asVoid));
}
