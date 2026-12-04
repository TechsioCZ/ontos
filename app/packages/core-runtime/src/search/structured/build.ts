import { Result } from 'effect';

import { tokenizeLexicalText } from '../lexical/text.ts';
import type { LexicalToken } from '../lexical/text.ts';
import { CoreSearchProjectionInvalid, validateCoreSearchStructuredDocument } from '../projection.ts';
import type {
  CoreSearchProjectionDocument,
  CoreSearchProjectionHit,
  CoreSearchStructuredBinding,
} from '../projection.ts';
import {
  canonicalCoreSearchDecimal,
  compareCoreSearchDecimal,
  compareCoreSearchText,
  coreSearchStableDigest,
  coreSearchStableJson,
} from './contracts.ts';
import type { CoreSearchStructuredDocument, CoreSearchStructuredProfile } from './contracts.ts';
import {
  STRUCTURED_LEXEME_FACET,
  STRUCTURED_LEXEME_MEMBER_MORPHOLOGY,
  STRUCTURED_LEXEME_MEMBER_SURFACE,
  STRUCTURED_LEXEME_MORPHOLOGY,
  STRUCTURED_LEXEME_SURFACE,
  STRUCTURED_MAX_DOCUMENT_POSITIONS,
  STRUCTURED_MAX_FACET_MARKER_BYTES,
  STRUCTURED_MAX_LEXEME_POSITIONS,
  STRUCTURED_MAX_RESOURCE_ID_BYTES,
  STRUCTURED_MAX_SCOPE_PREFIX_BYTES,
  STRUCTURED_MAX_TITLE_KEY_BYTES,
  STRUCTURED_MAX_TOKEN_CODE_POINTS,
  STRUCTURED_MAX_VECTOR_BYTES,
  STRUCTURED_TYPO_MAX_CODE_POINTS,
  STRUCTURED_TYPO_MIN_CODE_POINTS,
  STRUCTURED_VALUE_POSITION_GAP,
  structuredFacetUnitKey,
  structuredId36,
  structuredValueKey,
} from './model.ts';
import type {
  LexemePosition,
  LexemeVector,
  MorphologyLexicon,
  StructuredIndexCode,
  StructuredIndexDocument,
  StructuredIndexMember,
  StructuredIndexNumber,
  StructuredRoleSpan,
  TsQueryNode,
  WeightClass,
} from './model.ts';

type StructuredFacets = CoreSearchStructuredDocument['facets'];
type StructuredFields = CoreSearchStructuredDocument['fields'];
type StructuredMetrics = CoreSearchStructuredDocument['metrics'];
type StructuredMember = CoreSearchStructuredDocument['members'][number];
type MutableVector = Map<string, LexemePosition[]>;
type MorphologyLookup = (token: LexicalToken) => readonly number[];

/*
 * Surface lexeme contract, shared by this builder and by everything that probes its vectors.
 *
 * A letter-only token (`LexicalToken.expandable`) is a `t:` lexeme. Every other token (a
 * connector-bearing code or URL-like term such as `TR-001`, or one with a digit such as `120`) is
 * an `x:` lexeme: only an equal query token matches it, as in the lexical matcher, where prefix,
 * morphology and typo all need an expandable candidate. Keeping it out of `t:` is what stops the
 * word prefix `t:tr:*` from reaching `TR-001`.
 *
 * - equality of a query token: `structuredEqualityProbe` (`t:<norm> | x:<norm>`);
 * - word prefix of a query token: `structuredPrefixProbe` (`t:<norm>:*` only);
 * - the member-level form of either inside the document vectors: `structuredMemberProbe`.
 */

/** Surface token that only an equal query token matches; never reached by a prefix probe. */
export const STRUCTURED_LEXEME_EXACT_SURFACE = 'x:';
/** Member-level form of an exact-only surface token inside the document vectors. */
export const STRUCTURED_LEXEME_MEMBER_EXACT_SURFACE = 'y:';

/** The single position every member-level lexeme takes in the short vector; it only carries the weight. */
const MEMBER_LEXEME_POSITION = 1;
const POSITION_COUNT_BYTES = 2;
const POSITION_BYTES = 2;
const POSITION_ALIGNMENT = 2;
const NAMESPACE_LENGTH = STRUCTURED_LEXEME_SURFACE.length;
const TITLE_KEY_SEPARATOR = ' ';
const WEIGHT_ORDER: readonly WeightClass[] = ['A', 'B', 'C', 'D'];
const SHORT_WEIGHTS: ReadonlySet<WeightClass> = new Set(WEIGHT_ORDER.slice(0, -1));

const invalid = (reason: string): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({ code: 'core_search_projection_invalid', reason });

const codePointLength = (text: string): number => text.match(/./gsu)?.length ?? 0;

/**
 * Folded, token-joined form of a title or of a raw query: the tokens of `tokenizeLexicalText` in
 * their folded form, joined by one space. The exact-title tier compares the title key of a document
 * with this key of the query, and the name order sorts by it.
 */
export const structuredTitleKey = (text: string): string =>
  tokenizeLexicalText(text)
    .map(({ normalized }) => normalized)
    .join(TITLE_KEY_SEPARATOR);

type StructuredKeyId = Parameters<typeof structuredId36>[0];

/**
 * Marker lexeme of one term facet value: the facet namespace plus the base-36 dictionary key id
 * the scope allocated for the value. The stored full vector and the prefilter of a term filter
 * both use this one form.
 */
export const structuredFacetMarkerLexeme = (keyId: StructuredKeyId): string =>
  `${STRUCTURED_LEXEME_FACET}${structuredId36(keyId)}`;

const sortedTexts = (values: Iterable<string>): readonly string[] =>
  [...new Set(values)].toSorted(compareCoreSearchText);

const sortedVector = (vector: ReadonlyMap<string, readonly LexemePosition[]>): LexemeVector =>
  new Map([...vector].toSorted(([left], [right]) => compareCoreSearchText(left, right)));

const addPosition = (vector: MutableVector, lexeme: string, position: LexemePosition): void => {
  const positions = vector.get(lexeme) ?? [];
  // Positions arrive ascending, so the first ones kept are the lowest ones.
  if (positions.length < STRUCTURED_MAX_LEXEME_POSITIONS) {
    positions.push(position);
    vector.set(lexeme, positions);
  }
};

interface IndexedText {
  readonly spans: readonly StructuredRoleSpan[];
  readonly typoTerms: ReadonlySet<string>;
  readonly vector: MutableVector;
}

const surfaceLexeme = (token: LexicalToken): string =>
  `${token.expandable ? STRUCTURED_LEXEME_SURFACE : STRUCTURED_LEXEME_EXACT_SURFACE}${token.normalized}`;

const LEXEME = 'lexeme';
const lexemeNode = (text: string, prefix: boolean): TsQueryNode => ({ kind: LEXEME, prefix, text });

/**
 * Equality probe of a query token in a document or member vector: its folded form in both surface
 * namespaces, because the namespace is decided by the indexed token, not by the query token.
 */
export const structuredEqualityProbe = (normalized: string): TsQueryNode => ({
  items: [
    lexemeNode(`${STRUCTURED_LEXEME_SURFACE}${normalized}`, false),
    lexemeNode(`${STRUCTURED_LEXEME_EXACT_SURFACE}${normalized}`, false),
  ],
  kind: 'or',
});

/** Word-prefix probe of a query token: letter-only lexemes only, so it never reaches an exact-only token. */
export const structuredPrefixProbe = (normalized: string): TsQueryNode =>
  lexemeNode(`${STRUCTURED_LEXEME_SURFACE}${normalized}`, true);

const weightRank = (weight: WeightClass): number => WEIGHT_ORDER.indexOf(weight);

const isTypoTerm = (token: LexicalToken): boolean => {
  const length = codePointLength(token.normalized);
  return token.expandable && length >= STRUCTURED_TYPO_MIN_CODE_POINTS && length <= STRUCTURED_TYPO_MAX_CODE_POINTS;
};

/**
 * Lays the field values out on one position axis. Positions are consumed in profile role order,
 * whatever the weight classes, so every role owns one contiguous span and the profile alone
 * decides which role the budget cuts; the spans are reported in the same order. A value
 * starts `STRUCTURED_VALUE_POSITION_GAP` after the last position of the previous value, so
 * no phrase crosses values, fields or roles. A token past the position budget is not indexed. A
 * token longer than the lexeme bound keeps its position (a phrase never closes over it) but is
 * not indexed.
 */
const indexFields = (
  fields: StructuredFields,
  profile: CoreSearchStructuredProfile,
  morphology: MorphologyLookup,
): IndexedText => {
  const vector: MutableVector = new Map();
  const typoTerms = new Set<string>();
  const spans: StructuredRoleSpan[] = [];
  let last = 0;
  for (const role of profile.roles) {
    // Positions start at 1, so 0 means the role has no indexed text yet.
    let from = 0;
    let to = 0;
    for (const field of fields) {
      const tokens = field.role === role.key ? tokenizeLexicalText(field.text) : [];
      let position = last === 0 ? 1 : last + STRUCTURED_VALUE_POSITION_GAP;
      for (const token of tokens) {
        if (position > STRUCTURED_MAX_DOCUMENT_POSITIONS) {
          break;
        }
        last = position;
        if (codePointLength(token.normalized) <= STRUCTURED_MAX_TOKEN_CODE_POINTS) {
          const entry: LexemePosition = { position, weight: role.weightClass };
          addPosition(vector, surfaceLexeme(token), entry);
          for (const lexemeId of new Set(morphology(token))) {
            addPosition(vector, `${STRUCTURED_LEXEME_MORPHOLOGY}${structuredId36(lexemeId)}`, entry);
          }
          if (role.typo && isTypoTerm(token)) {
            typoTerms.add(token.normalized);
          }
          from = from === 0 ? position : from;
          to = position;
        }
        position += 1;
      }
    }
    if (from > 0) {
      spans.push({ from, role: role.key, to });
    }
  }
  return { spans, typoTerms, vector };
};

const termKeys = (facets: StructuredFacets): readonly string[] =>
  facets.flatMap(({ facet, values }) =>
    values.flatMap((value) => (value.kind === 'term' ? [structuredValueKey(facet, value.value)] : [])),
  );

const numberValues = (facets: StructuredFacets): readonly StructuredIndexNumber[] =>
  facets.flatMap(({ facet, values }) =>
    values.flatMap((value) =>
      value.kind === 'number'
        ? [{ facetUnit: structuredFacetUnitKey(facet, value.unit), value: canonicalCoreSearchDecimal(value.value) }]
        : [],
    ),
  );

/** Distinct (facet and unit, value) pairs, by key in text order and then by numeric value. */
const sortedNumbers = (numbers: readonly StructuredIndexNumber[]): readonly StructuredIndexNumber[] =>
  [...new Map(numbers.map((entry) => [coreSearchStableJson([entry.facetUnit, entry.value]), entry])).values()].toSorted(
    (left, right) =>
      compareCoreSearchText(left.facetUnit, right.facetUnit) || compareCoreSearchDecimal(left.value, right.value),
  );

/**
 * Positional by `profile.metrics`. A stated metric, known or unknown, wins; only a metric the
 * level does not state takes the inherited value.
 */
const levelMetrics = (
  metrics: StructuredMetrics,
  profile: CoreSearchStructuredProfile,
  inherited: readonly (string | null)[],
): readonly (string | null)[] =>
  profile.metrics.map((key, index) => {
    const stated = metrics.find((metric) => metric.key === key);
    if (stated === undefined) {
      return inherited[index] ?? null;
    }
    return stated.value.kind === 'known' ? canonicalCoreSearchDecimal(stated.value.value) : null;
  });

interface ProductValues {
  readonly metrics: readonly (string | null)[];
  readonly numbers: readonly StructuredIndexNumber[];
  readonly valueKeys: readonly string[];
}

interface BuiltMember {
  readonly member: StructuredIndexMember;
  readonly text: IndexedText;
}

interface MemberContext {
  readonly morphology: MorphologyLookup;
  readonly product: ProductValues;
  readonly profile: CoreSearchStructuredProfile;
}

const indexMember = (source: StructuredMember, ordinal: number, context: MemberContext): BuiltMember => {
  const { morphology, product, profile } = context;
  const text = indexFields(source.fields, profile, morphology);
  const ownValueKeys = sortedTexts(termKeys(source.facets));
  return {
    member: {
      key: source.key,
      lexemes: text.vector.size === 0 ? null : sortedVector(text.vector),
      metrics: levelMetrics(source.metrics, profile, product.metrics),
      numbers: sortedNumbers([...product.numbers, ...numberValues(source.facets)]),
      ordinal,
      ownValueKeys,
      roleSpans: text.spans,
      valueKeys: sortedTexts([...product.valueKeys, ...ownValueKeys]),
    },
    text,
  };
};

/** The one path of a member-less document: no key, no text, the product values only. */
const virtualMember = (product: ProductValues): StructuredIndexMember => ({
  key: null,
  lexemes: null,
  metrics: product.metrics,
  numbers: product.numbers,
  ordinal: 0,
  ownValueKeys: [],
  roleSpans: [],
  valueKeys: product.valueKeys,
});

const betterWeight = (left: WeightClass, right: WeightClass): WeightClass =>
  weightRank(left) <= weightRank(right) ? left : right;

const memberNamespace = (lexeme: string): string => {
  if (lexeme.startsWith(STRUCTURED_LEXEME_MORPHOLOGY)) {
    return STRUCTURED_LEXEME_MEMBER_MORPHOLOGY;
  }
  return lexeme.startsWith(STRUCTURED_LEXEME_EXACT_SURFACE)
    ? STRUCTURED_LEXEME_MEMBER_EXACT_SURFACE
    : STRUCTURED_LEXEME_MEMBER_SURFACE;
};

/** Member-level form of a member vector lexeme: `t:` becomes `u:`, `x:` becomes `y:`, `m:` becomes `n:`. */
const memberLexeme = (lexeme: string): string => `${memberNamespace(lexeme)}${lexeme.slice(NAMESPACE_LENGTH)}`;

/**
 * Member-level form of a probe, for the document vectors: every lexeme takes its member namespace
 * and a phrase becomes the conjunction of its items. Same-position exclusions are dropped
 * because member-level lexemes carry no usable positions (one shared position in the short vector, none in the full vector).
 */
export const structuredMemberProbe = (probe: TsQueryNode): TsQueryNode => {
  if (probe.kind === LEXEME) {
    return { ...probe, text: memberLexeme(probe.text) };
  }
  if (probe.kind === 'except') {
    return structuredMemberProbe(probe.item);
  }
  return 'items' in probe
    ? { items: probe.items.map(structuredMemberProbe), kind: probe.kind === 'or' ? probe.kind : 'and' }
    : probe;
};

/** Distinct member-level lexemes of all members, each with the best weight class it has anywhere. */
const memberLexemeWeights = (members: readonly BuiltMember[]): ReadonlyMap<string, WeightClass> => {
  const weights = new Map<string, WeightClass>();
  for (const { text } of members) {
    for (const [lexeme, positions] of text.vector) {
      const key = memberLexeme(lexeme);
      for (const { weight } of positions) {
        weights.set(key, betterWeight(weight, weights.get(key) ?? weight));
      }
    }
  }
  return weights;
};

const shortVector = (text: IndexedText, memberWeights: ReadonlyMap<string, WeightClass>): LexemeVector => {
  const short = new Map<string, readonly LexemePosition[]>();
  for (const [lexeme, positions] of text.vector) {
    const kept = positions.filter(({ weight }) => SHORT_WEIGHTS.has(weight));
    if (kept.length > 0) {
      short.set(lexeme, kept);
    }
  }
  for (const [lexeme, weight] of memberWeights) {
    if (SHORT_WEIGHTS.has(weight)) {
      short.set(lexeme, [{ position: MEMBER_LEXEME_POSITION, weight }]);
    }
  }
  return sortedVector(short);
};

const positionless = (lexeme: string): [string, readonly LexemePosition[]] => [lexeme, []];

/**
 * `structuredValueKey` of every term value the document carries at product level or on any member,
 * distinct and sorted. A store allocates one dictionary key id for each before it builds the index
 * document; `buildStructuredIndexDocument` refuses a document whose ids are incomplete.
 */
export const structuredDocumentValueKeys = (structured: CoreSearchStructuredDocument): readonly string[] =>
  sortedTexts([...termKeys(structured.facets), ...structured.members.flatMap(({ facets }) => termKeys(facets))]);

/**
 * The full vector: every document position, the member-level lexemes without positions and one
 * positionless facet marker per term value of the document. This is the only place a facet marker
 * is made, so the stored vector and the prefilter of a term filter (`structuredFacetMarkerLexeme`
 * of the same id) agree in both stores.
 */
const fullVector = (
  text: IndexedText,
  memberWeights: ReadonlyMap<string, WeightClass>,
  markers: readonly string[],
): LexemeVector =>
  sortedVector(
    new Map<string, readonly LexemePosition[]>([
      ...text.vector,
      ...[...memberWeights.keys()].map(positionless),
      ...markers.map(positionless),
    ]),
  );

const utf8 = new TextEncoder();

/** PostgreSQL stores lexemes in byte order, aligning each position list to an even offset. */
const vectorBytes = (vector: LexemeVector, full: boolean): number => {
  let bytes = 0;
  for (const [lexeme, positions] of vector) {
    bytes +=
      full && lexeme.startsWith(STRUCTURED_LEXEME_FACET)
        ? STRUCTURED_MAX_FACET_MARKER_BYTES
        : utf8.encode(lexeme).length;
    if (full) {
      bytes += STRUCTURED_MAX_SCOPE_PREFIX_BYTES;
    }
    if (positions.length > 0) {
      const padding = full ? POSITION_ALIGNMENT - 1 : bytes % POSITION_ALIGNMENT;
      bytes += padding + POSITION_COUNT_BYTES + positions.length * POSITION_BYTES;
    }
  }
  return bytes;
};

/** Full vectors reserve the worst-case prefix, marker and padding sizes, independent of allocated ids. */
const vectorsFit = (index: StructuredIndexDocument): boolean =>
  vectorBytes(index.full, true) <= STRUCTURED_MAX_VECTOR_BYTES &&
  vectorBytes(index.short, false) <= STRUCTURED_MAX_VECTOR_BYTES &&
  index.members.every(({ lexemes }) => lexemes === null || vectorBytes(lexemes, false) <= STRUCTURED_MAX_VECTOR_BYTES);

const buildCodes = (structured: CoreSearchStructuredDocument): readonly StructuredIndexCode[] => {
  const ordinals = new Map<string, number>(structured.members.map(({ key }, ordinal) => [key, ordinal]));
  return structured.codes
    .map(({ kind, member, state, target, value }) => ({
      kind,
      ordinal: member === undefined ? null : (ordinals.get(member) ?? null),
      state,
      target,
      value,
    }))
    .toSorted(
      (left, right) =>
        compareCoreSearchText(left.value, right.value) ||
        compareCoreSearchText(left.kind, right.kind) ||
        compareCoreSearchText(left.state, right.state) ||
        compareCoreSearchText(left.target, right.target),
    );
};

type MutableHit = { -readonly [Key in keyof CoreSearchProjectionHit]: CoreSearchProjectionHit[Key] };

/** The hit a structured read returns for the document: its public parts, title included. */
const buildHit = (document: CoreSearchProjectionDocument): CoreSearchProjectionHit => {
  const hit: MutableHit = {
    archived: document.archived,
    facets: document.facets,
    metadata: document.metadata,
    ref: document.ref,
    title: document.title,
  };
  if (document.aliases === undefined && document.matchedRef !== undefined) {
    hit.matchedRef = document.matchedRef;
  }
  if (document.aliases === undefined && document.matchedSubjectRef !== undefined) {
    hit.matchedSubjectRef = document.matchedSubjectRef;
  }
  if (document.selectedLegalEntityId !== undefined) {
    hit.selectedLegalEntityId = document.selectedLegalEntityId;
  }
  if (document.sourceRevision !== undefined) {
    hit.sourceRevision = document.sourceRevision;
  }
  if (document.subjectRef !== undefined) {
    hit.subjectRef = document.subjectRef;
  }
  if (document.temporalFacets !== undefined) {
    hit.temporalFacets = document.temporalFacets;
  }
  return hit;
};

const sameIdentity = (left: MorphologyLexicon['identity'], right: MorphologyLexicon['identity']): boolean =>
  left.analyzerId === right.analyzerId &&
  left.analyzerVersion === right.analyzerVersion &&
  left.dictionaryId === right.dictionaryId &&
  left.dictionaryVersion === right.dictionaryVersion;

const noMorphology: MorphologyLookup = () => [];

/**
 * The lookup the profile asks for. A profile without an analyzer indexes no morphology lexeme,
 * whatever lexicon is passed. A morphology profile needs the lexicon of exactly its identity; it
 * never degrades to indexing without morphology. Only letter-only tokens are analyzed, so codes
 * and other connector-bearing terms never receive a morphology lexeme.
 */
const morphologyLookup = (
  profile: CoreSearchStructuredProfile,
  lexicon: MorphologyLexicon | undefined,
): Result.Result<MorphologyLookup, CoreSearchProjectionInvalid> => {
  if (profile.analyzer.kind === 'none') {
    return Result.succeed(noMorphology);
  }
  if (lexicon === undefined || !sameIdentity(lexicon.identity, profile.analyzer.identity)) {
    return Result.fail(
      invalid('Core Search structured profile declares a morphology analyzer whose lexicon was not supplied'),
    );
  }
  return Result.succeed((token) => (token.expandable ? lexicon.lookup(token.normalized) : []));
};

/**
 * Marker lexemes of the document's term values, from the key ids the scope allocated. A value
 * without an id, or with one that is not a non-negative integer, has no marker and fails the build.
 */
const facetMarkers = (
  structured: CoreSearchStructuredDocument,
  keyIds: ReadonlyMap<string, number>,
): Result.Result<readonly string[], CoreSearchProjectionInvalid> => {
  const ids = structuredDocumentValueKeys(structured).map((valueKey) => keyIds.get(valueKey));
  const markers = ids.flatMap((id) =>
    id !== undefined && Number.isSafeInteger(id) && id >= 0 ? [structuredFacetMarkerLexeme(id)] : [],
  );
  return markers.length === ids.length
    ? Result.succeed(markers)
    : Result.fail(invalid('Core Search structured index needs the allocated key id of every term value'));
};

/** Decimal text of an allocated scope id, the only form `structuredScopePrefix` accepts. */
interface BuildParts {
  readonly binding: CoreSearchStructuredBinding;
  readonly document: CoreSearchProjectionDocument;
  readonly markers: readonly string[];
  readonly morphology: MorphologyLookup;
  readonly structured: CoreSearchStructuredDocument;
}

const build = ({ binding, document, markers, morphology, structured }: BuildParts): StructuredIndexDocument => {
  const { profile } = binding;
  const hit = buildHit(document);
  const product: ProductValues = {
    metrics: levelMetrics(structured.metrics, profile, []),
    numbers: sortedNumbers(numberValues(structured.facets)),
    valueKeys: sortedTexts(termKeys(structured.facets)),
  };
  const text = indexFields(structured.fields, profile, morphology);
  const built = structured.members.map((member, ordinal) =>
    indexMember(member, ordinal, { morphology, product, profile }),
  );
  const [first, ...rest] = built.map(({ member }) => member);
  const members: StructuredIndexDocument['members'] = first === undefined ? [virtualMember(product)] : [first, ...rest];
  const memberWeights = memberLexemeWeights(built);
  return {
    codes: buildCodes(structured),
    fingerprint: coreSearchStableDigest({ hit, profile: binding.fingerprint, structured }),
    full: fullVector(text, memberWeights, markers),
    hasMemberText: built.some(({ member }) => member.lexemes !== null),
    hit,
    members,
    productMetrics: product.metrics,
    productValueKeys: product.valueKeys,
    resourceId: document.ref.resourceId,
    roleSpans: text.spans,
    short: shortVector(text, memberWeights),
    titleKey: structuredTitleKey(document.title),
    titleSort: document.title,
    typoTerms: sortedTexts([...text.typoTerms, ...built.flatMap((member) => [...member.text.typoTerms])]),
  };
};

/**
 * Builds everything both stores hold for one document of one scope. The document must be valid for
 * the binding of its projection unit (`validateCoreSearchStructuredDocument`): a document that
 * carries a row-visibility fact the structured read cannot enforce is never indexed. The result is
 * a pure function of the document, the binding, the lexicon the profile names and the key ids.
 *
 * - `fingerprint` digests the returned hit (title and source revision included), the structured
 *   content and the profile fingerprint (which carries the lexicon identity). It does not cover the
 *   scope id or the key ids.
 * - Document text and each member's text have their own position axis, starting at 1, consumed in
 *   profile role order.
 * - A letter-only token is a `t:` lexeme; any other token is an exact-only `x:` lexeme.
 * - `short` keeps the document positions of weight classes A to C and every distinct member-level
 *   lexeme whose best weight class in any member is A to C, at one position with that class.
 * - `full` keeps every document position, the member-level lexemes without positions and the
 *   facet marker of every term value, made from `keyIds` (`structuredDocumentValueKeys` names the
 *   values that need an id). There is no index document without its markers.
 * - A document exceeding the order key or vector storage bounds is invalid; nothing is cut to
 *   fit. The full vector is bounded independently of scope and dictionary key ids.
 * - A member inherits every product term value, numeric value and unstated metric; a document
 *   without members is one virtual member with the product values.
 */
export const buildStructuredIndexDocument = (input: {
  readonly binding: CoreSearchStructuredBinding;
  readonly document: CoreSearchProjectionDocument;
  /** Dictionary key id of every `structuredValueKey` of the document, as allocated by the scope. */
  readonly keyIds: ReadonlyMap<string, number>;
  readonly lexicon: MorphologyLexicon | undefined;
}): Result.Result<StructuredIndexDocument, CoreSearchProjectionInvalid> => {
  const { binding, document, keyIds, lexicon } = input;
  const { structured } = document;
  if (structured === undefined) {
    return Result.fail(invalid('Core Search structured index needs structured content on the document'));
  }
  return validateCoreSearchStructuredDocument(document, binding).pipe(
    Result.flatMap(() => morphologyLookup(binding.profile, lexicon)),
    Result.flatMap((morphology) =>
      Result.map(facetMarkers(structured, keyIds), (markers) =>
        build({ binding, document, markers, morphology, structured }),
      ),
    ),
    Result.flatMap((index) => {
      if (utf8.encode(index.resourceId).length > STRUCTURED_MAX_RESOURCE_ID_BYTES) {
        return Result.fail(invalid('Core Search structured resource id exceeds the order key storage bound'));
      }
      if (utf8.encode(index.titleKey).length > STRUCTURED_MAX_TITLE_KEY_BYTES) {
        return Result.fail(invalid('Core Search structured title key exceeds the order key storage bound'));
      }
      return vectorsFit(index)
        ? Result.succeed(index)
        : Result.fail(invalid('Core Search structured document text exceeds the storage bound of a search vector'));
    }),
  );
};
