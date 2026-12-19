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
const MEBI = 1024 * 1024;

/**
 * The size limits of one data version, checked by the loader before it hashes or decodes anything
 * and therefore also by the build, which reads its own result back. A larger lexicon is refused
 * with the limit it breaks, never cut down.
 *
 * Memory of a loaded version: the data module text (at most `maxDataCodeUnits`, one or two bytes
 * per code unit) plus the decoded lookup (at most `maxIndexBytes`: two bytes per code unit of the
 * folded forms, eight per form and four per lexeme id of a form). A process holds the current
 * version and each superseded version an active generation still resolves.
 */
export const CS_LEXICON_LIMITS = {
  /** Code units of the lexeme identities, front-coded forms and postings together. */
  maxDataCodeUnits: 32 * MEBI,
  /** Distinct folded forms. */
  maxFoldedForms: 2_000_000,
  /** Bytes of the decoded lookup. */
  maxIndexBytes: 64 * MEBI,
  /** Form-to-lexeme pairs: the lexeme ids of all forms together. */
  maxLexemeIds: 4_000_000,
  /** Lexemes. */
  maxLexemes: 1_000_000,
} as const;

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

/** What identity readers need of a data version: no forms. */
export type CsLexiconVersion = Pick<CsLexiconData, 'coverage' | 'dataVersion' | 'formatVersion'>;

const CsLexiconInvalidCodeSchema = Schema.Literals([
  'columns',
  DATA_INVALID,
  'data-size-limit',
  DATA_VERSION_INVALID,
  EMPTY_INVALID,
  FORM_INVALID,
  'form-limit',
  HOMONYM_LIMIT_INVALID,
  'index-size-limit',
  'lemma',
  'lexeme-id',
  'lexeme-id-limit',
  'lexeme-limit',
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
  /** Bytes the decoded lookup holds, measured on its arrays; at most `CS_LEXICON_LIMITS.maxIndexBytes`. */
  readonly indexBytes: number;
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
  /** `formOffsets[n]` to `formOffsets[n + 1]` is the code unit range of form `n` in `units`. */
  readonly formOffsets: Int32Array;
  /** `idOffsets[n]` to `idOffsets[n + 1]` is the id range of form `n` in `ids`. */
  readonly idOffsets: Int32Array;
  /** Lexeme ids of all forms, concatenated in form order. */
  readonly ids: Int32Array;
  readonly kind: 'index';
  /** Every folded form in ascending order, as UTF-16 code units, one after the other. */
  readonly units: Uint16Array;
}

/** Bytes the decoded lookup holds; nothing else is allocated per form. */
const indexBytesOf = ({ formOffsets, idOffsets, ids, units }: FoldedIndex): number =>
  units.byteLength + formOffsets.byteLength + idOffsets.byteLength + ids.byteLength;

/** The same count, from sizes known before anything is allocated. */
const plannedIndexBytes = (codeUnits: number, forms: number, ids: number): number =>
  Uint16Array.BYTES_PER_ELEMENT * codeUnits + Int32Array.BYTES_PER_ELEMENT * (2 * (forms + 1) + ids);

const SUPPLEMENTARY_START = 0x1_00_00;
const HIGH_SURROGATE_START = 0xd8_00;
const SURROGATE_SPAN = 0x4_00;

/**
 * The UTF-16 code unit at a position, the unit `Order.String` sorts forms by. At a low surrogate
 * `codePointAt` already returns the unit; at a high surrogate it returns the whole code point.
 */
const codeUnitAt = (text: string, at: number): number => {
  const point = text.codePointAt(at) ?? 0;
  return point < SUPPLEMENTARY_START
    ? point
    : HIGH_SURROGATE_START + Math.floor((point - SUPPLEMENTARY_START) / SURROGATE_SPAN);
};

const codeUnitsOf = (text: string): Uint16Array =>
  Uint16Array.from({ length: text.length }, (_, at) => codeUnitAt(text, at));

/** How often a separator occurs in a text, without splitting it. */
const occurrences = (text: string, separator: string): number => {
  let count = 0;
  for (let at = text.indexOf(separator); at !== -1; at = text.indexOf(separator, at + 1)) {
    count += 1;
  }
  return count;
};

/** Visits the space-separated entries of a text in order; stops at the first one the visitor refuses. */
const everyEntry = (text: string, visit: (entry: string, index: number) => boolean): boolean => {
  let start = 0;
  let index = 0;
  while (start <= text.length) {
    const separator = text.indexOf(ENTRY_SEPARATOR, start);
    const end = separator === -1 ? text.length : separator;
    if (!visit(text.slice(start, end), index)) {
      return false;
    }
    start = end + 1;
    index += 1;
  }
  return true;
};

const FRONT_CODED_ENTRY = /^(?<shared>\d+)(?<rest>\D.*)$/su;

/** The decoded length of every form, checked before anything is allocated: `undefined` = malformed. */
const decodedCodeUnits = (forms: string): number | undefined => {
  let previous = 0;
  let total = 0;
  const wellFormed = everyEntry(forms, (entry) => {
    const { rest = '', shared = '' } = FRONT_CODED_ENTRY.exec(entry)?.groups ?? {};
    const prefix = Number(shared);
    if (rest.length === 0 || prefix > previous) {
      return false;
    }
    previous = prefix + rest.length;
    total += previous;
    return true;
  });
  return wellFormed ? total : undefined;
};

/** Code unit order of the range `start` to `end` of `units` against all of `other`: negative, zero or positive. */
const compareUnits = (units: Uint16Array, start: number, end: number, other: Uint16Array): number => {
  const shared = Math.min(end - start, other.length);
  for (let at = 0; at < shared; at += 1) {
    const difference = (units[start + at] ?? 0) - (other[at] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return end - start - other.length;
};

const idOf = (text: string): number => (/^\d+$/u.test(text) ? Number(text) : Number.NaN);

/**
 * Decodes the front-coded forms and their postings into typed arrays of exactly the measured size,
 * in one pass and without folding or sorting. The forms must be strictly ascending and every form
 * must name at most 32 ascending lexeme ids of this data version.
 */
const readIndex = (data: CsLexiconData, size: IndexSize): FoldedIndex | CsLexiconUnreadable => {
  const index: FoldedIndex = {
    formOffsets: new Int32Array(size.forms + 1),
    idOffsets: new Int32Array(size.forms + 1),
    ids: new Int32Array(size.ids),
    kind: 'index',
    units: new Uint16Array(size.codeUnits),
  };
  const { formOffsets, idOffsets, ids, units } = index;
  let failure: CsLexiconUnreadable = invalid(DATA_INVALID);
  let postingStart = 0;
  const decoded = everyEntry(data.forms, (entry, position) => {
    const { rest = '', shared = '' } = FRONT_CODED_ENTRY.exec(entry)?.groups ?? {};
    const prefix = Number(shared);
    const previousStart = formOffsets[Math.max(position - 1, 0)] ?? 0;
    const start = formOffsets[position] ?? 0;
    units.copyWithin(start, previousStart, previousStart + prefix);
    units.set(codeUnitsOf(rest), start + prefix);
    const end = start + prefix + rest.length;
    formOffsets[position + 1] = end;
    const previous = units.subarray(previousStart, start);
    const postingEnd = data.postings.indexOf(ENTRY_SEPARATOR, postingStart);
    const listed = data.postings
      .slice(postingStart, postingEnd === -1 ? data.postings.length : postingEnd)
      .split(ID_SEPARATOR)
      .map(idOf);
    postingStart = postingEnd + 1;
    if (position > 0 && compareUnits(units, start, end, previous) <= 0) {
      return false;
    }
    if (listed.length > MAX_LEXEMES_PER_FORM) {
      failure = invalid(HOMONYM_LIMIT_INVALID);
      return false;
    }
    if (!listed.every((id, at) => id > (listed[at - 1] ?? -1) && id < data.lexemes.length)) {
      return false;
    }
    const idStart = idOffsets[position] ?? 0;
    ids.set(listed, idStart);
    idOffsets[position + 1] = idStart + listed.length;
    return true;
  });
  return decoded ? index : failure;
};

const positionOf = ({ formOffsets, units }: FoldedIndex, folded: string): number => {
  const query = codeUnitsOf(folded);
  let low = 0;
  let high = formOffsets.length - 2;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const order = compareUnits(units, formOffsets[middle] ?? 0, formOffsets[middle + 1] ?? 0, query);
    if (order === 0) {
      return middle;
    }
    if (order < 0) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return -1;
};

interface IndexSize {
  readonly codeUnits: number;
  readonly forms: number;
  readonly ids: number;
}

/**
 * Checks every size limit from the counts alone, before the digest is computed or anything is
 * decoded, so data over a limit costs no memory beyond its own text.
 */
const sizeOf = (data: CsLexiconData): IndexSize | CsLexiconUnreadable => {
  if (data.lexemes.length > CS_LEXICON_LIMITS.maxLexemes) {
    return invalid('lexeme-limit');
  }
  const dataCodeUnits = data.lexemes.reduce(
    (total, key) => total + key.length,
    data.forms.length + data.postings.length,
  );
  if (dataCodeUnits > CS_LEXICON_LIMITS.maxDataCodeUnits) {
    return invalid('data-size-limit');
  }
  const forms = occurrences(data.forms, ENTRY_SEPARATOR) + 1;
  if (forms > CS_LEXICON_LIMITS.maxFoldedForms) {
    return invalid('form-limit');
  }
  const postings = occurrences(data.postings, ENTRY_SEPARATOR) + 1;
  const ids = postings + occurrences(data.postings, ID_SEPARATOR);
  if (ids > CS_LEXICON_LIMITS.maxLexemeIds) {
    return invalid('lexeme-id-limit');
  }
  if (forms !== postings) {
    return invalid(DATA_INVALID);
  }
  const codeUnits = decodedCodeUnits(data.forms);
  if (codeUnits === undefined) {
    return invalid(DATA_INVALID);
  }
  if (plannedIndexBytes(codeUnits, forms, ids) > CS_LEXICON_LIMITS.maxIndexBytes) {
    return invalid('index-size-limit');
  }
  return { codeUnits, forms, ids };
};

/**
 * Reads one data version into a lexicon, synchronously. Fails when the data is not what the build
 * script produced for its own content (digest over coverage, lexemes, forms and postings), is
 * empty, breaks a size limit, or would report an identity the port contract rejects, so a lexicon
 * never serves under a version that does not describe it.
 */
export const readCsLexicon = (input: CsLexiconData): CsLexiconRead => {
  if (!isData(input)) {
    return invalid(DATA_INVALID);
  }
  if (input.lexemes.length === 0 || input.forms.length === 0) {
    return invalid(EMPTY_INVALID);
  }
  const size = sizeOf(input);
  if ('kind' in size) {
    return size;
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
  const index = readIndex(input, size);
  if (index.kind === 'invalid') {
    return index;
  }
  return {
    kind: 'loaded',
    lexicon: {
      coverage: {
        foldedForms: size.forms,
        indexBytes: indexBytesOf(index),
        kind: input.coverage,
        lexemes: input.lexemes.length,
      },
      identity,
      lexemeKeys: input.lexemes,
      lookup: (folded) => {
        const position = positionOf(index, folded);
        return position === -1
          ? NO_LEXEMES
          : [...index.ids.subarray(index.idOffsets[position], index.idOffsets[position + 1])];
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
 * the port admits, or a lexicon over one of `CS_LEXICON_LIMITS`).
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
