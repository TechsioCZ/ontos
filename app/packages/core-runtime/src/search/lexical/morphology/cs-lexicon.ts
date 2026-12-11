import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';

import { DateTime, Effect, Option, Order, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import type { MorphologyLexicon } from '../../structured/model.ts';
import { MorphologyAnalysisSchema, MorphologyIdentitySchema } from '../contracts.ts';
import { normalizeLexicalText } from '../text.ts';

/*
 * Attested Czech inflection lexicon (ruling R6). A lexeme is one lemma with one part of speech
 * and the inflected forms that a reviewed source lists for it. Two word forms are related only
 * when a lexeme lists both. There are no suffix rules, no derivations and no negated forms: a
 * form that no lexeme lists has no identity and cannot produce a morphology match.
 */

export const CS_MORPHOLOGY_ANALYZER_ID = 'core.cs-inflection';
export const CS_MORPHOLOGY_ANALYZER_VERSION = '1';
export const CS_MORPHOLOGY_DICTIONARY_ID = 'core.cs-inflection-lexicon';

/** The port contract admits at most this many lexeme identities for one folded form. */
const MAX_LEXEMES_PER_FORM = 32;
/** Shorter folded forms are too ambiguous to relate words and are not indexed. */
const MIN_FORM_CODE_POINTS = 3;
const DIGEST_LENGTH = 8;
const COLUMN_SEPARATOR = '\t';
const ENTRY_SEPARATOR = ' ';
const ID_SEPARATOR = ',';
const KEY_SEPARATOR = ':';
const ROW_SEPARATOR = '\n';
const COMMENT_MARKER = '#';
const POSITIVE_COLUMNS = 3;
const POLARITY_COLUMNS = 4;
const DATA_VERSION_SEPARATOR = '.';
const NO_LEXEMES: readonly number[] = [];
const LAST_BASIC_PLANE_CODE_POINT = 0xff_ff;
const NEGATION_PREFIX = 'ne';

const DATA_INVALID = 'data';
const DATA_VERSION_INVALID = 'data-version';
const EMPTY_INVALID = 'empty';
const FORM_INVALID = 'form';
const HOMONYM_LIMIT_INVALID = 'homonym-limit';

export const CsPartOfSpeechSchema = Schema.Literals(['adjective', 'noun', 'verb']);
export type CsPartOfSpeech = typeof CsPartOfSpeechSchema.Type;

/** `seed` = the reviewed fixture vocabulary only; `full` = a licence-cleared general lexicon. */
export const CsLexiconCoverageKindSchema = Schema.Literals(['seed', 'full']);
export type CsLexiconCoverageKind = typeof CsLexiconCoverageKindSchema.Type;

/** A real calendar day written as `YYYY-MM-DD`: the day the source was taken. */
const isSourceDate = (value: string): boolean =>
  Option.match(DateTime.make(value), {
    onNone: () => false,
    onSome: (day) => DateTime.formatIsoDateUtc(day) === value,
  });

/**
 * The generated data module: the lookup exactly as it is served, built once by the build script.
 *
 * - `lexemes`: lexeme identities `<lemma>:<part of speech>:<homonym ordinal>`, ordered by lemma
 *   and part of speech; the position is the numeric lexeme id of this data version.
 * - `forms`: every folded form in ascending code unit order, front-coded and separated by one
 *   space. An entry is the count of leading code units shared with the previous form, followed
 *   by the rest of the form.
 * - `postings`: for each form in the same order, its ascending lexeme ids separated by commas.
 * - `dataVersion`: `<source date>.<first 8 hex digits of the SHA-256 of the coverage, lexemes,
 *   forms and postings>`, so data that was edited without the build script does not load.
 */
export const CsLexiconDataSchema = Schema.Struct({
  coverage: CsLexiconCoverageKindSchema,
  dataVersion: Schema.String,
  formatVersion: Schema.Literal(1),
  forms: Schema.String,
  lexemes: Schema.Array(Schema.String),
  postings: Schema.String,
});
export type CsLexiconData = typeof CsLexiconDataSchema.Encoded;

const CsLexiconInvalidCodeSchema = Schema.Literals([
  'columns',
  DATA_INVALID,
  DATA_VERSION_INVALID,
  EMPTY_INVALID,
  FORM_INVALID,
  HOMONYM_LIMIT_INVALID,
  'lemma',
  'lexeme-id',
  'no-forms',
  'overlap',
  'part-of-speech',
  'polarity',
  'source-date',
]);
export type CsLexiconInvalidCode = typeof CsLexiconInvalidCodeSchema.Type;

export class CsLexiconInvalid extends Schema.TaggedError<CsLexiconInvalid>()('CsLexiconInvalid', {
  code: CsLexiconInvalidCodeSchema,
  /** One-based line of the source text, when the defect belongs to one row. */
  line: Schema.optionalKey(Schema.Int),
  /** Zero-based position of that source text among the sources of the build. */
  source: Schema.optionalKey(Schema.Int),
}) {}

export interface CsLexiconCoverage {
  readonly foldedForms: number;
  readonly kind: CsLexiconCoverageKind;
  readonly lexemes: number;
}

/** A loaded lexicon. Numeric lexeme ids index `lexemeKeys` and are valid for this data version only. */
export interface CsLexicon extends MorphologyLexicon {
  readonly coverage: CsLexiconCoverage;
  /** `<lemma>:<part of speech>:<homonym ordinal>`, the lexeme identity reported through the port. */
  readonly lexemeKeys: readonly string[];
}

export interface CsLexiconUnreadable {
  readonly code: CsLexiconInvalidCode;
  readonly kind: 'invalid';
}
export type CsLexiconRead = CsLexiconUnreadable | { readonly kind: 'loaded'; readonly lexicon: CsLexicon };

const invalid = (code: CsLexiconInvalidCode): CsLexiconUnreadable => ({ code, kind: 'invalid' });

const isWord = (value: string): boolean => /^[\p{L}\p{M}]+$/u.test(value);
const isPartOfSpeech = Schema.is(CsPartOfSpeechSchema);
const isData = Schema.is(CsLexiconDataSchema);
const isIdentity = Schema.is(MorphologyIdentitySchema);
const isAnalysis = Schema.is(MorphologyAnalysisSchema);
/** The port's own constraint on one reported lexeme identity. */
const isLexemeKey = (key: string): boolean => isAnalysis({ kind: 'attested', lexemeIds: [key] });
const codePoints = (value: string): number => value.match(/./gsu)?.length ?? 0;
const wordsOf = (text: string): readonly string[] =>
  text
    .split(/[\s,]+/u)
    .filter((form) => form.length > 0)
    .map((form) => form.normalize('NFC'));

interface SourceLexeme {
  /** Distinct folded positive forms of at least the minimum length; none when all were dropped. */
  readonly folded: readonly string[];
  readonly lemma: string;
  readonly pos: CsPartOfSpeech;
}

const parseRow = (text: string, line: number, source: number): Effect.Effect<SourceLexeme, CsLexiconInvalid> => {
  const columns = text.split(COLUMN_SEPARATOR);
  const [lemmaText = '', pos = '', formsText = '', negatedText = ''] = columns;
  const lemma = lemmaText.trim().normalize('NFC');
  if (columns.length !== POSITIVE_COLUMNS && columns.length !== POLARITY_COLUMNS) {
    return Effect.fail(new CsLexiconInvalid({ code: 'columns', line, source }));
  }
  if (!isWord(lemma)) {
    return Effect.fail(new CsLexiconInvalid({ code: 'lemma', line, source }));
  }
  if (!isPartOfSpeech(pos)) {
    return Effect.fail(new CsLexiconInvalid({ code: 'part-of-speech', line, source }));
  }
  const listed = wordsOf(formsText);
  if (listed.length === 0) {
    return Effect.fail(new CsLexiconInvalid({ code: 'no-forms', line, source }));
  }
  // The lemma is a form of its own lexeme, also when the source leaves the headword out.
  const positive = [lemma, ...listed];
  const negated = wordsOf(negatedText);
  const foldedPositive = positive.map(normalizeLexicalText);
  if (![...positive, ...negated, ...foldedPositive].every(isWord)) {
    return Effect.fail(new CsLexiconInvalid({ code: FORM_INVALID, line, source }));
  }
  const foldedNegated = new Set(negated.map(normalizeLexicalText));
  if (foldedPositive.some((form) => foldedNegated.has(form))) {
    return Effect.fail(new CsLexiconInvalid({ code: 'polarity', line, source }));
  }
  const distinct = new Set(foldedPositive);
  // For a lemma starting with `ne`, keep its prefixed forms unless stripping `ne` finds
  // another listed form in the same row. Other lemmas drop all `ne`-prefixed forms.
  const lemmaStartsWithNe = normalizeLexicalText(lemma).startsWith(NEGATION_PREFIX);
  const isNegated = (form: string): boolean =>
    form.startsWith(NEGATION_PREFIX) && (!lemmaStartsWithNe || distinct.has(form.slice(NEGATION_PREFIX.length)));
  return Effect.succeed({
    folded: [...distinct].filter((form) => codePoints(form) >= MIN_FORM_CODE_POINTS && !isNegated(form)),
    lemma,
    pos,
  });
};

/** The usable lexemes of one source. A lexeme whose forms were all dropped is left out, not an error. */
const parseRows = (
  text: string,
  source: number,
  familySources: Map<string, number>,
): Effect.Effect<readonly SourceLexeme[], CsLexiconInvalid> =>
  Effect.forEach(
    text
      .split(/\r?\n/u)
      .map((row, index) => ({ line: index + 1, row }))
      .filter(({ row }) => row.trim().length > 0 && !row.startsWith(COMMENT_MARKER)),
    ({ line, row }) =>
      parseRow(row, line, source).pipe(
        Effect.flatMap((lexeme) => {
          const family = [lexeme.lemma, lexeme.pos].join(KEY_SEPARATOR);
          const previous = familySources.get(family);
          if (previous !== undefined && previous !== source) {
            return Effect.fail(new CsLexiconInvalid({ code: 'overlap', line, source }));
          }
          familySources.set(family, source);
          return Effect.succeed(lexeme);
        }),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((rows) => rows.filter(({ folded }) => folded.length > 0)));

const lexemeOrder = Order.combine(
  Order.mapInput(Order.String, ({ lemma }: SourceLexeme) => lemma),
  Order.mapInput(Order.String, ({ pos }: SourceLexeme) => pos),
);

/** Code units shared by two adjacent forms, never cutting a surrogate pair. */
const sharedPrefix = (previous: string, next: string): number => {
  let shared = 0;
  while (shared < previous.length && shared < next.length && previous[shared] === next[shared]) {
    shared += 1;
  }
  // A code point above the basic plane starts at the last shared unit: its second unit differs.
  return shared > 0 && (next.codePointAt(shared - 1) ?? 0) > LAST_BASIC_PLANE_CODE_POINT ? shared - 1 : shared;
};

interface LexiconContent {
  readonly forms: string;
  readonly lexemes: readonly string[];
  readonly postings: string;
}

/** Lexemes in stable lemma and part of speech order; every source row is its own lexeme. */
const indexLexemes = (rows: readonly SourceLexeme[]): LexiconContent => {
  const ordinals = new Map<string, number>();
  const idsByForm = new Map<string, number[]>();
  const lexemes: string[] = [];
  for (const [id, { folded, lemma, pos }] of rows.toSorted(lexemeOrder).entries()) {
    const family = [lemma, pos].join(KEY_SEPARATOR);
    const ordinal = (ordinals.get(family) ?? 0) + 1;
    ordinals.set(family, ordinal);
    lexemes.push([family, ordinal].join(KEY_SEPARATOR));
    for (const form of folded) {
      const ids = idsByForm.get(form) ?? [];
      ids.push(id);
      idsByForm.set(form, ids);
    }
  }
  const sorted = [...idsByForm.keys()].toSorted(Order.String);
  return {
    forms: sorted
      .map((form, index) => {
        const shared = sharedPrefix(sorted[index - 1] ?? '', form);
        return `${shared}${form.slice(shared)}`;
      })
      .join(ENTRY_SEPARATOR),
    lexemes,
    postings: sorted.map((form) => (idsByForm.get(form) ?? []).join(ID_SEPARATOR)).join(ENTRY_SEPARATOR),
  };
};

const digestOf = (coverage: CsLexiconCoverageKind, { forms, lexemes, postings }: LexiconContent): string =>
  Hex.encode(
    sha256(
      utf8ToBytes(
        [['coverage', coverage].join(COLUMN_SEPARATOR), lexemes.join(ENTRY_SEPARATOR), forms, postings].join(
          ROW_SEPARATOR,
        ),
      ),
    ),
  ).slice(0, DIGEST_LENGTH);

interface FoldedIndex {
  readonly forms: readonly string[];
  /** Lexeme ids of all forms, concatenated in form order. */
  readonly ids: Int32Array;
  readonly kind: 'index';
  /** `offsets[n]` to `offsets[n + 1]` is the id range of form `n`. */
  readonly offsets: Int32Array;
}

const idOf = (text: string): number => (/^\d+$/u.test(text) ? Number(text) : Number.NaN);

/** Decodes the front-coded forms and their postings, in one pass and without folding or sorting. */
const readIndex = (data: CsLexiconData): FoldedIndex | CsLexiconUnreadable => {
  const entries = data.forms.split(ENTRY_SEPARATOR);
  const postings = data.postings.split(ENTRY_SEPARATOR);
  if (entries.length !== postings.length) {
    return invalid(DATA_INVALID);
  }
  const forms: string[] = [];
  const ids: number[] = [];
  const offsets = new Int32Array(entries.length + 1);
  let previous = '';
  for (const [index, entry] of entries.entries()) {
    const { rest = '', shared = '' } = /^(?<shared>\d+)(?<rest>\D.*)$/su.exec(entry)?.groups ?? {};
    const prefix = Number(shared);
    const form = `${previous.slice(0, prefix)}${rest}`;
    const listed = (postings[index] ?? '').split(ID_SEPARATOR).map(idOf);
    if (rest.length === 0 || prefix > previous.length || form <= previous) {
      return invalid(DATA_INVALID);
    }
    if (listed.length > MAX_LEXEMES_PER_FORM) {
      return invalid(HOMONYM_LIMIT_INVALID);
    }
    if (!listed.every((id, at) => id > (listed[at - 1] ?? -1) && id < data.lexemes.length)) {
      return invalid(DATA_INVALID);
    }
    forms.push(form);
    ids.push(...listed);
    offsets[index + 1] = ids.length;
    previous = form;
  }
  return { forms, ids: Int32Array.from(ids), kind: 'index', offsets };
};

const positionOf = (forms: readonly string[], folded: string): number => {
  let low = 0;
  let high = forms.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = forms[middle] ?? '';
    if (candidate === folded) {
      return middle;
    }
    if (candidate < folded) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return -1;
};

/**
 * Reads one data version into a lexicon, synchronously. Fails when the data is not what the build
 * script produced for its own content (digest over coverage, lexemes, forms and postings), is
 * empty, or would report an identity the port contract rejects, so a lexicon never serves under a
 * version that does not describe it.
 */
export const readCsLexicon = (input: CsLexiconData): CsLexiconRead => {
  if (!isData(input)) {
    return invalid(DATA_INVALID);
  }
  if (input.lexemes.length === 0 || input.forms.length === 0) {
    return invalid(EMPTY_INVALID);
  }
  const [day = '', digest = '', ...excess] = input.dataVersion.split(DATA_VERSION_SEPARATOR);
  const identity = {
    analyzerId: CS_MORPHOLOGY_ANALYZER_ID,
    analyzerVersion: CS_MORPHOLOGY_ANALYZER_VERSION,
    dictionaryId: CS_MORPHOLOGY_DICTIONARY_ID,
    dictionaryVersion: input.dataVersion,
  };
  if (!isSourceDate(day) || digest !== digestOf(input.coverage, input) || excess.length > 0 || !isIdentity(identity)) {
    return invalid(DATA_VERSION_INVALID);
  }
  if (!input.lexemes.every(isLexemeKey)) {
    return invalid('lexeme-id');
  }
  if (new Set(input.lexemes).size !== input.lexemes.length) {
    return invalid(DATA_INVALID);
  }
  const index = readIndex(input);
  if (index.kind === 'invalid') {
    return index;
  }
  return {
    kind: 'loaded',
    lexicon: {
      coverage: { foldedForms: index.forms.length, kind: input.coverage, lexemes: input.lexemes.length },
      identity,
      lexemeKeys: input.lexemes,
      lookup: (folded) => {
        const position = positionOf(index.forms, folded);
        return position === -1
          ? NO_LEXEMES
          : [...index.ids.subarray(index.offsets[position], index.offsets[position + 1])];
      },
    },
  };
};

/** `readCsLexicon` as an Effect: the lexicon, or `CsLexiconInvalid` with the reason. */
export const loadCsLexicon = Effect.fn('CoreSearch.morphology.loadCsLexicon')(function* loadCsLexicon(
  input: CsLexiconData,
) {
  const read = readCsLexicon(input);
  return read.kind === 'loaded' ? read.lexicon : yield* new CsLexiconInvalid({ code: read.code });
});

/**
 * Converts source text into the data module content. Each source is tab-separated text with one
 * lexeme per line: lemma, part of speech (`adjective`, `noun`, `verb`), inflected forms separated
 * by spaces or commas, and an optional fourth column with the negated forms of the lexeme.
 * The lemma is always a form of its lexeme, also when the forms column leaves it out.
 *
 * Negated forms never enter the lexicon. The fourth column is checked and left out, and a form
 * listed in both columns is an error. If the folded lemma does not start with `ne`, every folded
 * form starting with `ne` is dropped, even without a listed positive counterpart. If the folded
 * lemma starts with `ne`, a folded form is dropped by this rule only when it is `ne` plus another
 * listed form in the same row. Forms shorter than three code points are left out; a lexeme left
 * with no form is skipped, and a row without a forms column is
 * an error. Empty lines and lines starting with `#` are ignored. Every row is its own lexeme: rows
 * with the same lemma and part of speech are homonyms, numbered in source order, also when their
 * paradigms are identical. A row defect carries its one-based line and the position of its source.
 *
 * The result is read back with `readCsLexicon`, so the conversion fails for everything the loader
 * would reject (no lexeme at all, more lexemes on one folded form or a longer lexeme identity than
 * the port admits).
 */
export const buildCsLexiconData = Effect.fn('CoreSearch.morphology.buildCsLexiconData')(
  function* buildCsLexiconData(input: {
    readonly coverage: CsLexiconCoverageKind;
    readonly sourceDate: string;
    readonly sources: readonly string[];
  }) {
    if (!isSourceDate(input.sourceDate)) {
      return yield* new CsLexiconInvalid({ code: 'source-date' });
    }
    const familySources = new Map<string, number>();
    const parsed = yield* Effect.forEach(input.sources, (text, source) => parseRows(text, source, familySources), {
      concurrency: 1,
    });
    const content = indexLexemes(parsed.flat());
    const data: CsLexiconData = {
      coverage: input.coverage,
      dataVersion: [input.sourceDate, digestOf(input.coverage, content)].join(DATA_VERSION_SEPARATOR),
      formatVersion: 1,
      forms: content.forms,
      lexemes: content.lexemes,
      postings: content.postings,
    };
    const read = readCsLexicon(data);
    return read.kind === 'loaded' ? data : yield* new CsLexiconInvalid({ code: read.code });
  },
);
