import { Context, Result, Schema } from 'effect';
import type { Effect } from 'effect';

import { AccessTeamIdSchema } from '../../access/decision/authority.ts';
import { evaluateListAccessPredicate } from '../../access/decision/list-access.ts';
import type { ListAccessPredicate } from '../../access/decision/list-access.ts';
import { AgentIdSchema, LegalEntityIdSchema, PrincipalIdSchema, RecordKeySchema } from '../../access/ids.ts';
import type { ScopedTransactionExecutor } from '../../db/scoped-transaction.ts';
import type { OperationalScope } from '../../operations/context.ts';
import { LEGAL_ENTITY_SCOPES } from '../../operations/legal-entity-scope.ts';
import type { LexicalFailure } from '../lexical/contracts.ts';
import { tokenizeLexicalText } from '../lexical/text.ts';
import { CoreSearchProjectionInvalid } from '../projection.ts';
import type { CoreSearchProjectionUnavailableError } from '../projection.ts';
import { STRUCTURED_LEXEME_EXACT_SURFACE, STRUCTURED_LEXEME_MEMBER_EXACT_SURFACE } from '../structured/build.ts';
import {
  compareCoreSearchText,
  CORE_SEARCH_WEIGHT_CLASSES,
  CoreSearchBoundedTextSchema,
  CoreSearchModuleIdSchema,
  CoreSearchPositiveBigintSchema,
  CoreSearchResourceIdSchema,
  CoreSearchResourceTypeSchema,
  CoreSearchServingEpochSchema,
  coreSearchStableDigest,
  coreSearchStableJson,
  CoreSearchStructuredDocumentSchema,
  isCoreSearchPostgresText,
} from '../structured/contracts.ts';
import type {
  CoreSearchFactSource,
  CoreSearchStructuredDocument,
  CoreSearchStructuredOccurrence,
  CoreSearchStructuredOccurrenceDecision,
  CoreSearchStructuredOccurrenceTarget,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
  CoreSearchStructuredProfile,
  CoreSearchWeightClass,
} from '../structured/contracts.ts';
import {
  STRUCTURED_LEXEME_MEMBER_MORPHOLOGY,
  STRUCTURED_LEXEME_MEMBER_SURFACE,
  STRUCTURED_LEXEME_MORPHOLOGY,
  STRUCTURED_LEXEME_SURFACE,
  STRUCTURED_MAX_LEXEME_POSITIONS,
  STRUCTURED_MAX_SCOPE_PREFIX_BYTES,
  STRUCTURED_MAX_TOKEN_CODE_POINTS,
  STRUCTURED_MAX_VECTOR_BYTES,
  STRUCTURED_SEGMENT_FACET_VALUES,
  STRUCTURED_SEGMENT_FIELDS,
  STRUCTURED_SEGMENT_OVERLAP_POSITIONS,
  STRUCTURED_SEGMENT_POSITIONS,
  STRUCTURED_VALUE_POSITION_GAP,
} from '../structured/model.ts';
import type {
  LexemePosition,
  LexemeVector,
  StructuredIndexDocument,
  StructuredIndexMember,
  TsQueryLexemeNode,
  TsQueryNode,
} from '../structured/model.ts';
import { simplifyTsQuery } from '../structured/tsquery.ts';

/*
 * The shared Core Search foundation contract. Both consumers (Commerce Search over sealed public
 * slices, OntOS Search over the unified staff corpus) execute on the one structured engine; this
 * module states what every store, builder and reader of that engine codes against:
 *
 * 1. Segmented storage with logical identity. A logical document inside the bounds of
 *    `structured/model.ts` is never refused or cut for a storage reason. Value sets and field
 *    slots are stored in bounded slot segments that keep the logical slot of every item; a
 *    logical position axis is stored in bounded, overlapping vector segments that keep the
 *    logical position of every token. Evaluation over the segments equals evaluation over the
 *    logical document (`evaluateCoreSearchSegmentedQuery`).
 * 2. Occurrence evidence. A declared fact source of a field value or code is one occurrence row
 *    (entry, member range, field slot and positions or code target, fact and revision, locale,
 *    locus, MATCH and DISPLAY grants); a source that denies MATCH is not indexed. MATCH on a field
 *    authorizes lexical indexing of its text, on a code exact indexing of its value (LOOKUP);
 *    DISPLAY is independent of both. Evidence is decided over all qualifying occurrences.
 * 3. The staff corpus. One scope per (tenant, ontos-search, corpus generation) holds the entries
 *    of every admitted unit with their unit, unit epoch, legal entity (none for a tenant-scoped
 *    record) and list-access projection columns; the identity of an entry is (unit, resource id).
 *    Each unit carries the `legalEntityScope` of its owner's staff LIST read (F-8). The caller's
 *    authorized unit set, its company coverage and tenant-wide admissions, row predicates and
 *    hidden field parts decide what the caller sees before matching, typo statistics, ordering,
 *    counting and limiting. Core provisions the corpus scope and its unit rows when a contributing
 *    module is activated; a write before that is `CoreSearchStaffNotProvisioned`.
 * 4. Entry-first execution. An entry-level decision is taken only where it is proven equal to the
 *    member-path evaluation; every other entry is evaluated on its member paths, where all
 *    conditions must hold on one path (red on member A and size M on member B is no red/M hit).
 *
 * `structured/evaluate.ts` and `structured/in-memory.ts` are the oracle of all of it.
 */

const INVALID_CODE = 'core_search_projection_invalid';
const FIELD = 'field';
const EVERY_PATH = 'every-path';
const MEMBER_PATHS = 'member-paths';
const NO_PATH = 'no-path';

const invalid = (reason: string): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({ code: INVALID_CODE, reason });

/* 1. Segmented storage ------------------------------------------------------------------------ */

/** One bounded physical segment of a logical slot sequence (facet values or field slots). */
export interface CoreSearchSlotSegment<Item> {
  /** Logical slot of the first item: item i of the segment is logical slot `firstSlot + i`. */
  readonly firstSlot: number;
  readonly items: readonly Item[];
  readonly ordinal: number;
}

/** Splits a logical slot sequence into segments of at most `size` items, keeping every slot. */
export const segmentCoreSearchSlots = <Item>(
  items: readonly Item[],
  size: number,
): readonly CoreSearchSlotSegment<Item>[] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, ordinal) => ({
    firstSlot: ordinal * size,
    items: items.slice(ordinal * size, (ordinal + 1) * size),
    ordinal,
  }));

/** The logical slot sequence of a set of slot segments, in any order. */
export const joinCoreSearchSlots = <Item>(segments: readonly CoreSearchSlotSegment<Item>[]): readonly Item[] =>
  segments.toSorted((left, right) => left.firstSlot - right.firstSlot).flatMap(({ items }) => items);

/** Facet values of one facet on one level, in physical segments of `STRUCTURED_SEGMENT_FACET_VALUES`. */
export const segmentCoreSearchFacetValues = <Value>(
  values: readonly Value[],
): readonly CoreSearchSlotSegment<Value>[] => segmentCoreSearchSlots(values, STRUCTURED_SEGMENT_FACET_VALUES);

/** Field values of one level, in physical segments of `STRUCTURED_SEGMENT_FIELDS` slots. */
export const segmentCoreSearchFields = <Field>(fields: readonly Field[]): readonly CoreSearchSlotSegment<Field>[] =>
  segmentCoreSearchSlots(fields, STRUCTURED_SEGMENT_FIELDS);

/** One bounded physical segment of a logical position axis. */
export interface CoreSearchVectorSegment {
  /** Logical position of physical position zero: physical position p is logical `base + p`. */
  readonly base: number;
  /** Segment order; segments of positionless lexemes follow the positional ones. */
  readonly ordinal: number;
  /**
   * Physical positions 1 to `STRUCTURED_SEGMENT_POSITIONS`, at most
   * `STRUCTURED_MAX_LEXEME_POSITIONS` per lexeme, at most `STRUCTURED_MAX_VECTOR_BYTES` as stored
   * with the longest scope prefix. A positionless lexeme is in exactly one segment.
   */
  readonly vector: LexemeVector;
}

interface PositionedLexeme {
  readonly lexeme: string;
  readonly weight: LexemePosition['weight'];
}

const utf8 = new TextEncoder();
/** Alignment byte and position count stored before a position list. */
const POSITION_HEADER_BYTES = 3;
const POSITION_BYTES = 2;
const lexemeBytes = (lexeme: string): number => utf8.encode(lexeme).length + STRUCTURED_MAX_SCOPE_PREFIX_BYTES;

const sortedVector = (vector: ReadonlyMap<string, readonly LexemePosition[]>): LexemeVector =>
  new Map([...vector].toSorted(([left], [right]) => compareCoreSearchText(left, right)));

/** First index of the ascending `axis` whose position is at least `position`. */
const firstAtOrAfter = (axis: readonly number[], position: number): number => {
  let low = 0;
  let high = axis.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((axis[middle] ?? 0) < position) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};

interface Window {
  /** Last logical position the window covers, inclusive. */
  readonly end: number;
  /** Whether the window reached the last position of the axis. */
  readonly final: boolean;
  readonly segment: CoreSearchVectorSegment;
}

/**
 * The window that starts at logical position `start`: every position of the axis from `start`
 * on, until a position would exceed the physical position range, the per-lexeme position bound or
 * the byte bound. The window covers up to the position before the first one that does not fit.
 */
const windowFrom = (
  axis: readonly number[],
  at: ReadonlyMap<number, readonly PositionedLexeme[]>,
  start: number,
  ordinal: number,
): Window => {
  const base = start - 1;
  const vector = new Map<string, LexemePosition[]>();
  let bytes = 0;
  let index = firstAtOrAfter(axis, start);
  let end = base + STRUCTURED_SEGMENT_POSITIONS;
  while (index < axis.length) {
    const position = axis[index] ?? 0;
    const lexemes = at.get(position) ?? [];
    const added = lexemes.reduce(
      (total, { lexeme }) =>
        total + POSITION_BYTES + (vector.has(lexeme) ? 0 : lexemeBytes(lexeme) + POSITION_HEADER_BYTES),
      0,
    );
    const crowded = lexemes.some(({ lexeme }) => (vector.get(lexeme)?.length ?? 0) >= STRUCTURED_MAX_LEXEME_POSITIONS);
    if (position - base > STRUCTURED_SEGMENT_POSITIONS || crowded || bytes + added > STRUCTURED_MAX_VECTOR_BYTES) {
      end = Math.min(end, position - 1);
      break;
    }
    for (const { lexeme, weight } of lexemes) {
      vector.set(lexeme, [...(vector.get(lexeme) ?? []), { position: position - base, weight }]);
    }
    bytes += added;
    index += 1;
  }
  return { end, final: index >= axis.length, segment: { base, ordinal, vector: sortedVector(vector) } };
};

/**
 * The windows of the whole axis, built one after another. The next window starts at the first
 * occupied position of the last `STRUCTURED_SEGMENT_OVERLAP_POSITIONS` positions of the previous
 * one, or, where that overlap holds no position, at the next occupied position: an empty stretch
 * of the axis yields no window, however long. A window that covers no more than the overlap is
 * refused, as it could not hold every phrase.
 */
const positionalSegments = (
  axis: readonly number[],
  at: ReadonlyMap<number, readonly PositionedLexeme[]>,
): Result.Result<readonly CoreSearchVectorSegment[], CoreSearchProjectionInvalid> => {
  const segments: CoreSearchVectorSegment[] = [];
  let [start] = axis;
  while (start !== undefined) {
    const window = windowFrom(axis, at, start, segments.length);
    segments.push(window.segment);
    if (window.final) {
      return Result.succeed(segments);
    }
    if (window.end - start < STRUCTURED_SEGMENT_OVERLAP_POSITIONS) {
      return Result.fail(
        invalid('Core Search structured text holds a phrase window over the storage bound of a vector'),
      );
    }
    start = axis[firstAtOrAfter(axis, window.end - STRUCTURED_SEGMENT_OVERLAP_POSITIONS + 1)];
  }
  return Result.succeed(segments);
};

/** Positionless lexemes in segments of at most `STRUCTURED_MAX_VECTOR_BYTES`. */
const positionlessSegments = (lexemes: readonly string[], firstOrdinal: number): readonly CoreSearchVectorSegment[] => {
  const groups: string[][] = [];
  let bytes = STRUCTURED_MAX_VECTOR_BYTES;
  for (const lexeme of lexemes) {
    const size = lexemeBytes(lexeme);
    if (bytes + size > STRUCTURED_MAX_VECTOR_BYTES) {
      groups.push([]);
      bytes = 0;
    }
    groups.at(-1)?.push(lexeme);
    bytes += size;
  }
  return groups.map((group, index) => ({
    base: 0,
    ordinal: firstOrdinal + index,
    vector: sortedVector(new Map(group.map((lexeme) => [lexeme, []]))),
  }));
};

/**
 * Splits one logical lexeme vector (positions uncut, any number of positions per lexeme) into
 * physical segments. Consecutive positional segments are windows of the logical axis that share
 * `STRUCTURED_SEGMENT_OVERLAP_POSITIONS` positions, so every phrase of at most
 * `STRUCTURED_MAX_PHRASE_POSITIONS` positions lies inside one segment, also where it crosses the
 * end of the previous one. A window that cannot cover more than the overlap within the byte bound
 * is `CoreSearchProjectionInvalid`; it is never cut.
 */
export const segmentCoreSearchVector = (
  vector: LexemeVector,
): Result.Result<readonly CoreSearchVectorSegment[], CoreSearchProjectionInvalid> => {
  const at = new Map<number, PositionedLexeme[]>();
  const positionless: string[] = [];
  for (const [lexeme, positions] of vector) {
    if (positions.length === 0) {
      positionless.push(lexeme);
    }
    for (const { position, weight } of positions) {
      at.set(position, [...(at.get(position) ?? []), { lexeme, weight }]);
    }
  }
  const axis = [...at.keys()].toSorted((left, right) => left - right);
  return positionalSegments(axis, at).pipe(
    Result.map((windows) => [...windows, ...positionlessSegments(positionless, windows.length)]),
  );
};

/** The logical vector of a set of segments: every position at its logical place, once. */
export const joinCoreSearchVectorSegments = (segments: readonly CoreSearchVectorSegment[]): LexemeVector => {
  const joined = new Map<string, Map<number, LexemePosition>>();
  for (const { base, vector } of segments) {
    for (const [lexeme, positions] of vector) {
      const logical = joined.get(lexeme) ?? new Map<number, LexemePosition>();
      for (const { position, weight } of positions) {
        logical.set(base + position, { position: base + position, weight });
      }
      joined.set(lexeme, logical);
    }
  }
  return sortedVector(
    new Map(
      [...joined].map(([lexeme, positions]) => [
        lexeme,
        [...positions.values()].toSorted((left, right) => left.position - right.position),
      ]),
    ),
  );
};

const KIND_TRUE = 'true';
const KIND_LEXEME = 'lexeme';
const KIND_EXCEPT = 'except';
const KIND_PHRASE = 'phrase';
const KIND_OR = 'or';

type ExceptNode = Extract<TsQueryNode, { readonly kind: typeof KIND_EXCEPT }>;

/** What one evaluation knows of the whole logical vector, taken from the segments once. */
interface SegmentedVector {
  /** Each segment overlaid with every positionless lexeme of the logical vector. */
  readonly overlaid: () => readonly LexemeVector[];
  /** Every positionless lexeme of the logical vector. */
  readonly positionless: LexemeVector;
  readonly segments: readonly CoreSearchVectorSegment[];
}

const segmentedVector = (segments: readonly CoreSearchVectorSegment[]): SegmentedVector => {
  const positionless: LexemeVector = new Map(
    segments.flatMap(({ vector }) => [...vector].filter(([, positions]) => positions.length === 0)),
  );
  let overlaid: readonly LexemeVector[] | undefined;
  return {
    overlaid: () => {
      overlaid ??=
        positionless.size === 0
          ? segments.map(({ vector }) => vector)
          : segments.map(({ vector }) => new Map([...vector, ...positionless]));
      return overlaid;
    },
    positionless,
    segments,
  };
};

/** Whether a position carries a weight the lexeme operand admits. */
const weightAllowed = (node: TsQueryLexemeNode, { weight }: LexemePosition): boolean =>
  node.weights === undefined || node.weights.includes(weight);

/** Position lists of the vector lexemes a lexeme operand matches; a positionless lexeme admits every weight. */
const matchedEntries = (node: TsQueryLexemeNode, vector: LexemeVector): readonly (readonly LexemePosition[])[] => {
  const entries: (readonly LexemePosition[])[] = [];
  const admit = (positions: readonly LexemePosition[] | undefined): void => {
    if (positions !== undefined && (positions.length === 0 || positions.some((at) => weightAllowed(node, at)))) {
      entries.push(positions);
    }
  };
  if (node.prefix) {
    for (const [lexeme, positions] of vector) {
      admit(lexeme.startsWith(node.text) ? positions : undefined);
    }
  } else {
    admit(vector.get(node.text));
  }
  return entries;
};

const lexemeHolds = (node: TsQueryLexemeNode, vector: LexemeVector): boolean => matchedEntries(node, vector).length > 0;

/** Undefined: a matched entry is positionless, so the positional answer is unknown. */
const lexemePositions = (node: TsQueryLexemeNode, vector: LexemeVector): Set<number> | undefined => {
  const positions = new Set<number>();
  for (const entry of matchedEntries(node, vector)) {
    if (entry.length === 0) {
      return undefined;
    }
    for (const at of entry) {
      if (weightAllowed(node, at)) {
        positions.add(at.position);
      }
    }
  }
  return positions;
};

/** The item positions at which no excluded lexeme occurs; the item is decided first, as PostgreSQL does. */
const exceptPositions = (node: ExceptNode, vector: LexemeVector): Set<number> | undefined => {
  const positions = lexemePositions(node.item, vector);
  if (positions === undefined || positions.size === 0) {
    return positions;
  }
  const excluded = node.excluded.map(({ prefix, text }) =>
    lexemePositions({ kind: KIND_LEXEME, prefix, text }, vector),
  );
  if (excluded.includes(undefined)) {
    return undefined;
  }
  return new Set([...positions].filter((position) => excluded.every((set) => set?.has(position) !== true)));
};

/** The positions one simplified phrase slot (a lexeme, an exclusion or an `or` of those) holds at. */
const slotPositions = (slot: TsQueryNode, vector: LexemeVector): Set<number> | undefined => {
  if (slot.kind === KIND_LEXEME) {
    return lexemePositions(slot, vector);
  }
  if (slot.kind === KIND_EXCEPT) {
    return exceptPositions(slot, vector);
  }
  if (slot.kind !== KIND_OR || slot.items.some((item) => item.kind !== KIND_LEXEME && item.kind !== KIND_EXCEPT)) {
    return new Set();
  }
  const alternatives = slot.items.map((item) => slotPositions(item, vector));
  return alternatives.includes(undefined) ? undefined : new Set(alternatives.flatMap((set) => [...(set ?? [])]));
};

/**
 * One already simplified positional node (`phrase` or `except`) on one segment overlaid with the
 * positionless lexemes, with the answer `evaluateTsQuery` gives: a phrase is its slots at
 * consecutive positions, an undecidable slot makes it no match. The node is not simplified again.
 */
const positionalHolds = (node: TsQueryNode, vector: LexemeVector): boolean => {
  if (node.kind === KIND_EXCEPT) {
    return (exceptPositions(node, vector)?.size ?? 0) > 0;
  }
  if (node.kind !== KIND_PHRASE) {
    return false;
  }
  let current: ReadonlySet<number> | undefined;
  for (const slot of node.items) {
    const occurrence = slotPositions(slot, vector);
    const previous = current;
    const adjacent =
      occurrence === undefined || previous === undefined
        ? occurrence
        : new Set([...occurrence].filter((position) => previous.has(position - 1)));
    if (adjacent === undefined || adjacent.size === 0) {
      return false;
    }
    current = adjacent;
  }
  return true;
};

/**
 * Whether an exclusion is undecidable on the logical vector, as PostgreSQL decides it: its item
 * holds somewhere (with a position in any segment, or as a positionless lexeme) and an excluded
 * lexeme is positionless. Such an exclusion makes every positional node it is an alternative of
 * undecidable, also where its item has no position in the segment the node holds in.
 */
const undecidableExclusion = (node: ExceptNode, vector: SegmentedVector): boolean =>
  node.excluded.some(({ prefix, text }) => lexemeHolds({ kind: KIND_LEXEME, prefix, text }, vector.positionless)) &&
  vector.segments.some((segment) => lexemeHolds(node.item, segment.vector));

/** The exclusions a simplified positional node holds: itself, or the alternatives of its phrase slots. */
const exclusionsOf = (node: TsQueryNode): readonly ExceptNode[] => {
  if (node.kind === KIND_EXCEPT) {
    return [node];
  }
  return 'items' in node ? node.items.flatMap(exclusionsOf) : [];
};

const segmentedAnswer = (node: TsQueryNode, vector: SegmentedVector): boolean => {
  if (node.kind === KIND_TRUE || node.kind === 'false') {
    return node.kind === KIND_TRUE;
  }
  if (node.kind === 'and') {
    return node.items.every((item) => segmentedAnswer(item, vector));
  }
  if (node.kind === KIND_OR) {
    return node.items.some((item) => segmentedAnswer(item, vector));
  }
  if (node.kind === KIND_LEXEME) {
    return vector.segments.some((segment) => lexemeHolds(node, segment.vector));
  }
  return (
    !exclusionsOf(node).some((exclusion) => undecidableExclusion(exclusion, vector)) &&
    vector.overlaid().some((overlaid) => positionalHolds(node, overlaid))
  );
};

/**
 * A query over the segments of one logical vector, equal to `evaluateTsQuery` over the logical
 * vector without joining its positions. The query is simplified once, and no segment simplifies it again; `and`, `or` and the
 * constants combine the answers of their items; a plain lexeme holds when it holds in any segment.
 * A positional node (`phrase`, `except`) is evaluated on segment-local positions overlaid with
 * every positionless lexeme, collected once: a positionless operand is then undecidable in every
 * segment exactly as on the logical vector. What one segment cannot see is decided over all of
 * them: an exclusion whose item holds anywhere while an excluded lexeme is positionless is
 * undecidable, so no alternative containing it makes the node true in another segment. For every
 * query whose positional operators span at most `STRUCTURED_MAX_PHRASE_POSITIONS` positions the
 * overlap of consecutive segments holds each phrase in one segment, and the answer equals the
 * logical one.
 */
export const evaluateCoreSearchSegmentedQuery = (
  node: TsQueryNode,
  segments: readonly CoreSearchVectorSegment[],
): boolean => segmentedAnswer(simplifyTsQuery(node), segmentedVector(segments));

/* 2. Logical field identity and occurrence evidence ----------------------------------------- */

/** Where one field value lies on the position axis of its level. */
export interface CoreSearchValueSpan {
  /** First logical position of an indexed token of the value. */
  readonly from: number;
  readonly role: string;
  /** Last logical position of an indexed token of the value. */
  readonly to: number;
  /** Index of the value among the field values of its level (its logical field slot). */
  readonly value: number;
}

const codePointLength = (text: string): number => text.match(/./gsu)?.length ?? 0;

/**
 * The logical position layout of the field values of one level, the one layout every builder
 * uses: positions start at 1 and are consumed in profile role order, the values of one role in
 * their order; a value starts `STRUCTURED_VALUE_POSITION_GAP` after the last position of the
 * previous value, so no phrase crosses values, fields or roles; a token longer than
 * `STRUCTURED_MAX_TOKEN_CODE_POINTS` keeps its position but is not indexed. The axis is not cut.
 * A value without an indexed token has no span.
 */
export const layoutCoreSearchFieldValues = (
  fields: readonly { readonly role: string; readonly text: string }[],
  profile: Pick<CoreSearchStructuredProfile, 'roles'>,
): readonly CoreSearchValueSpan[] => {
  const spans: CoreSearchValueSpan[] = [];
  let last = 0;
  for (const { key } of profile.roles) {
    for (const [value, field] of fields.entries()) {
      let position = last === 0 ? 1 : last + STRUCTURED_VALUE_POSITION_GAP;
      let from = 0;
      let to = 0;
      for (const token of field.role === key ? tokenizeLexicalText(field.text) : []) {
        last = position;
        if (codePointLength(token.normalized) <= STRUCTURED_MAX_TOKEN_CODE_POINTS) {
          from = from === 0 ? position : from;
          to = position;
        }
        position += 1;
      }
      if (from > 0) {
        spans.push({ from, role: key, to, value });
      }
    }
  }
  return spans;
};

type MutableOccurrence = {
  -readonly [Key in keyof CoreSearchStructuredOccurrence]: CoreSearchStructuredOccurrence[Key];
};

const occurrenceOf = (
  source: CoreSearchFactSource,
  members: CoreSearchStructuredOccurrence['members'],
  target: CoreSearchStructuredOccurrenceTarget,
): CoreSearchStructuredOccurrence => {
  const occurrence: MutableOccurrence = {
    fact: source.fact,
    grants: { display: source.grants.display, match: source.grants.match },
    members,
    revision: source.revision,
    target,
  };
  if (source.locale !== undefined) {
    occurrence.locale = source.locale;
  }
  if (source.locus !== undefined) {
    occurrence.locus = source.locus;
  }
  return occurrence;
};

/**
 * The occurrence rows of one document: one per field value with a declared source and an indexed
 * token, and one per code with a declared source. Product-level values and codes are incident on
 * every path (the virtual member of a member-less document included); member-level ones on their
 * member. Order: product fields in layout order, then each member's fields in layout order by
 * ordinal, then codes in document order.
 *
 * A field target is stated inside its own role on its level, so it never depends on the text of
 * another role (which a caller's field grants may hide): `from` and `to` are inclusive offsets
 * from the first indexed position of the role on its level (the role span), never document-wide
 * positions; `value` (the field slot) is the zero-based index of the value among the values of that
 * role on that level. The member incidence `members` is an inclusive ordinal range.
 */
export const coreSearchDocumentOccurrences = (
  document: CoreSearchStructuredDocument,
  profile: Pick<CoreSearchStructuredProfile, 'roles'>,
): readonly CoreSearchStructuredOccurrence[] => {
  const everyPath = { from: 0, to: Math.max(document.members.length, 1) - 1 };
  const ordinals = new Map(document.members.map(({ key }, ordinal) => [key, ordinal]));
  const fieldOccurrences = (
    fields: CoreSearchStructuredDocument['fields'],
    members: CoreSearchStructuredOccurrence['members'],
    level: Extract<CoreSearchStructuredOccurrenceTarget, { readonly kind: typeof FIELD }>['level'],
  ): readonly CoreSearchStructuredOccurrence[] => {
    const spans = layoutCoreSearchFieldValues(fields, profile);
    // The first span of a role starts the role span: later entries of the reversed list win.
    const roleStarts = new Map(spans.toReversed().map(({ from, role }) => [role, from]));
    const seen = new Map<string, number>();
    const roleIndexes = fields.map(({ role }) => {
      const index = seen.get(role) ?? 0;
      seen.set(role, index + 1);
      return index;
    });
    return spans.flatMap(({ from, role, to, value }) => {
      const source = fields[value]?.source;
      const start = roleStarts.get(role) ?? from;
      return source === undefined
        ? []
        : [
            occurrenceOf(source, members, {
              from: from - start,
              kind: FIELD,
              level,
              role,
              to: to - start,
              value: roleIndexes[value] ?? 0,
            }),
          ];
    });
  };
  return [
    ...fieldOccurrences(document.fields, everyPath, 'product'),
    ...document.members.flatMap((member, ordinal) =>
      fieldOccurrences(member.fields, { from: ordinal, to: ordinal }, 'member'),
    ),
    ...document.codes.flatMap(({ kind, member, source, state, target, value }) => {
      const ordinal = member === undefined ? undefined : ordinals.get(member);
      return source === undefined
        ? []
        : [
            occurrenceOf(source, ordinal === undefined ? everyPath : { from: ordinal, to: ordinal }, {
              code: { kind, state, target, value },
              kind: 'code',
            }),
          ];
    }),
  ];
};

/**
 * The reason an occurrence gives: everything but its positions and its value slot. The member
 * incidence and the DISPLAY grant are part of it, so the same fact on member A and on member B are
 * two reasons, and so are a shown and a hidden occurrence; a product-level occurrence is one row
 * incident on every path and stays one reason.
 */
const reasonOf = ({ fact, grants, locale, locus, members, revision, target }: CoreSearchStructuredOccurrence): string =>
  coreSearchStableJson([
    fact,
    revision,
    grants.display,
    members.from,
    members.to,
    locale ?? null,
    locus ?? null,
    target.kind === FIELD
      ? [FIELD, target.level, target.role]
      : [target.kind, target.code.kind, target.code.value, target.code.state, target.code.target],
  ]);

/**
 * The evidence decision over ALL qualifying occurrences of one reason request: none, unique (one
 * distinct reason; the first qualifying occurrence is its witness) or ambiguous (several distinct
 * reasons, counted). Occurrences that differ only in positions or value slot are one reason; a
 * different member incidence or DISPLAY grant is another reason, so the decision never depends on
 * member order. The caller passes every qualifying occurrence; nothing is truncated.
 */
export const decideCoreSearchOccurrences = (
  qualifying: readonly CoreSearchStructuredOccurrence[],
): CoreSearchStructuredOccurrenceDecision => {
  const [first] = qualifying;
  if (first === undefined) {
    return { kind: 'none' };
  }
  const reasons = new Set(qualifying.map(reasonOf)).size;
  return reasons === 1 ? { kind: 'unique', occurrence: first } : { kind: 'ambiguous', reasons };
};

/* 3. The staff corpus ------------------------------------------------------------------------ */

const canonicalUuid = Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
/** A stored staff legal entity: a legal entity identifier in the canonical lowercase UUID domain. */
const StaffLegalEntityIdSchema = LegalEntityIdSchema.check(canonicalUuid);
/**
 * Whether an identifier is in the canonical lowercase UUID domain every stored staff legal entity,
 * holder and team identifier has: exactly the identifiers `StaffLegalEntityIdSchema` stores. Core
 * Access compares these identifiers exactly, so another spelling of a stored identifier, or an
 * identifier storage refuses, never names a stored one.
 */
export const isCoreSearchStaffCanonicalUuid: (id: string) => boolean = Schema.is(StaffLegalEntityIdSchema);
/** A stored holder: a Core Access holder whose identifier is in the canonical lowercase UUID domain. */
const StaffHolderSchema = Schema.Union([
  Schema.TaggedStruct('Principal', { principalId: PrincipalIdSchema.check(canonicalUuid) }),
  Schema.TaggedStruct('Agent', { agentId: AgentIdSchema.check(canonicalUuid) }),
]);
/** Text the staff storage keeps: no U+0000 and no lone surrogate. */
const storable = Schema.makeFilter(isCoreSearchPostgresText);
/** No epoch: the serving epoch of a unit that never flipped. */
export const CORE_SEARCH_STAFF_NO_EPOCH = '0';

/**
 * One contributing unit of the staff corpus: the source module, its resource type and the
 * registered writer. Only the writer writes the unit's entries and their visibility columns.
 */
export const CoreSearchStaffUnitSchema = Schema.Struct({
  moduleId: CoreSearchModuleIdSchema,
  resourceType: CoreSearchResourceTypeSchema,
  writerModuleKey: CoreSearchModuleIdSchema,
});
export type CoreSearchStaffUnit = typeof CoreSearchStaffUnitSchema.Type;
export type CoreSearchStaffUnitInput = typeof CoreSearchStaffUnitSchema.Encoded;

/**
 * The company scope of a unit: the `legalEntityScope` of its owner's staff LIST read, exactly as Core
 * Access declares it for that entrypoint (F-8). `required`: every entry names one legal entity;
 * `forbidden`: the unit is tenant-scoped and no entry names one; `optional`: an entry names the
 * legal entity of its record when the record has one. Fixed for a unit epoch.
 */
export const CoreSearchStaffLegalEntityScopeSchema = Schema.Literals(LEGAL_ENTITY_SCOPES);
export type CoreSearchStaffLegalEntityScope = typeof CoreSearchStaffLegalEntityScopeSchema.Type;

/**
 * Whether an entry's legal entity presence fits its unit's company scope: a `required` unit's entry
 * names one, a `forbidden` unit's entry names none, an `optional` unit's entry either. The definer
 * routine refuses an entry that contradicts its unit.
 */
export const coreSearchStaffLegalEntityFits = (
  scope: CoreSearchStaffLegalEntityScope,
  legalEntityId?: string,
): boolean => {
  if (scope === 'optional') {
    return true;
  }
  return (scope === 'required') === (legalEntityId !== undefined);
};

/** The identity of a unit as one key. */
export const coreSearchStaffUnitKey = (unit: CoreSearchStaffUnitInput): string =>
  coreSearchStableJson([unit.moduleId, unit.resourceType, unit.writerModuleKey]);

/**
 * The list-access projection columns of one entry: exactly the `ListRowProjection` the owner's own
 * list path is decided on. An absent column never matches a condition.
 */
export const CoreSearchStaffListAccessSchema = Schema.Struct({
  amount: Schema.optionalKey(
    Schema.Struct({ currency: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u)), minor: Schema.Int }),
  ),
  assigned: Schema.optionalKey(StaffHolderSchema),
  entrusted: Schema.optionalKey(StaffHolderSchema),
  recordKey: RecordKeySchema.check(storable),
  teamIds: Schema.Array(AccessTeamIdSchema.check(canonicalUuid)).check(Schema.isMaxLength(256)),
});

/**
 * The visibility columns an owner writes with its entry, in one commit with its facts.
 * `legalEntityId` is the record's one canonical legal entity; it is absent for a record without one.
 * Its presence must fit the unit's company scope (`coreSearchStaffLegalEntityFits`).
 */
export const CoreSearchStaffEntryWriteColumnsSchema = Schema.Struct({
  legalEntityId: Schema.optionalKey(StaffLegalEntityIdSchema),
  listAccess: CoreSearchStaffListAccessSchema,
  unit: CoreSearchStaffUnitSchema,
});
/** The visibility columns every stored staff entry carries: the written ones and the unit epoch the store set. */
export const CoreSearchStaffEntryColumnsSchema = Schema.Struct({
  ...CoreSearchStaffEntryWriteColumnsSchema.fields,
  unitEpoch: CoreSearchPositiveBigintSchema,
});
export type CoreSearchStaffEntryColumns = typeof CoreSearchStaffEntryColumnsSchema.Type;

/**
 * One unit of the caller's authorized unit set: the company coverage and the current Core Access
 * row predicate under which the caller may list the unit's records, and what the caller's field
 * grants deny in that unit. A unit outside the set is invisible; the predicate is evaluated
 * exactly as `evaluateListAccessPredicate`. A hidden weight class or a hidden title does not
 * exist for the caller (`coreSearchStaffCallerDocument`).
 *
 * Coverage (F-8): an entry with a legal entity is admitted only when `legalEntityIds` names it (the
 * LIST decision of that company admits the caller); an entry without one only when `tenantWide`
 * (the unit's LIST decision admits the caller in the tenant context, `gateScopeOf` of a `forbidden`
 * or `optional` read). The same unit may appear once per decision, each with its own predicate.
 */
export interface CoreSearchStaffAuthorizedUnit {
  /** The caller's field grants deny the entry title in this unit. */
  readonly hiddenTitle: boolean;
  /** Weight classes of the profile whose text the caller's field grants deny in this unit. */
  readonly hiddenWeightClasses: readonly CoreSearchWeightClass[];
  /** The companies whose entries this decision admits. */
  readonly legalEntityIds: readonly string[];
  readonly predicate: ListAccessPredicate;
  /** The decision admits the caller tenant-wide: it admits the entries without a legal entity. */
  readonly tenantWide: boolean;
  readonly unit: CoreSearchStaffUnitInput;
}
export interface CoreSearchStaffAuthorization {
  readonly units: readonly CoreSearchStaffAuthorizedUnit[];
}
/** What decides the visible population of one read: authorization and each unit's serving epoch. */
export interface CoreSearchStaffVisibility {
  readonly authorization: CoreSearchStaffAuthorization;
  /** Serving epoch by `coreSearchStaffUnitKey`; a unit without one serves nothing. */
  readonly servingEpochs: ReadonlyMap<string, string>;
}
/** The field parts of one visible entry the caller's grants hide. */
export interface CoreSearchStaffHiddenFields {
  readonly title: boolean;
  readonly weightClasses: ReadonlySet<CoreSearchWeightClass>;
}

/**
 * The field parts hidden from the caller in a visible entry, or `undefined` when the caller does
 * not see the entry: it must carry staff columns, its unit epoch must be the unit's serving epoch,
 * and an authorized unit of the same identity must cover it (its legal entity among
 * `legalEntityIds`, or no legal entity and `tenantWide`) and admit its list-access columns.
 * Everything else is invisible, an entry without columns included (fail closed). Where several
 * authorized units of the identity admit the entry, every part any of them hides is hidden.
 */
export const coreSearchStaffHiddenFields = (
  columns: CoreSearchStaffEntryColumns | undefined,
  visibility: CoreSearchStaffVisibility,
): CoreSearchStaffHiddenFields | undefined => {
  if (columns === undefined) {
    return undefined;
  }
  const unitKey = coreSearchStaffUnitKey(columns.unit);
  if (visibility.servingEpochs.get(unitKey) !== columns.unitEpoch) {
    return undefined;
  }
  const { legalEntityId } = columns;
  const admitting = visibility.authorization.units.filter(
    ({ legalEntityIds, predicate, tenantWide, unit }) =>
      coreSearchStaffUnitKey(unit) === unitKey &&
      (legalEntityId === undefined ? tenantWide : legalEntityIds.includes(legalEntityId)) &&
      evaluateListAccessPredicate(predicate, columns.listAccess),
  );
  return admitting.length === 0
    ? undefined
    : {
        title: admitting.some(({ hiddenTitle }) => hiddenTitle),
        weightClasses: new Set(admitting.flatMap(({ hiddenWeightClasses }) => hiddenWeightClasses)),
      };
};

/** Whether the caller sees an entry (`coreSearchStaffHiddenFields`). */
export const coreSearchStaffEntryVisible = (
  columns: CoreSearchStaffEntryColumns | undefined,
  visibility: CoreSearchStaffVisibility,
): boolean => coreSearchStaffHiddenFields(columns, visibility) !== undefined;

const MEMBER_NAMESPACES: ReadonlyMap<string, string> = new Map([
  [STRUCTURED_LEXEME_EXACT_SURFACE, STRUCTURED_LEXEME_MEMBER_EXACT_SURFACE],
  [STRUCTURED_LEXEME_MORPHOLOGY, STRUCTURED_LEXEME_MEMBER_MORPHOLOGY],
  [STRUCTURED_LEXEME_SURFACE, STRUCTURED_LEXEME_MEMBER_SURFACE],
]);
const MEMBER_LEVEL_NAMESPACES: ReadonlySet<string> = new Set(MEMBER_NAMESPACES.values());
const NAMESPACE_LENGTH = STRUCTURED_LEXEME_SURFACE.length;
const SHORT_WEIGHT_CLASSES: ReadonlySet<CoreSearchWeightClass> = new Set(CORE_SEARCH_WEIGHT_CLASSES.slice(0, -1));
const namespaceOf = (lexeme: string): string => lexeme.slice(0, NAMESPACE_LENGTH);
const isMemberLevel = (lexeme: string): boolean => MEMBER_LEVEL_NAMESPACES.has(namespaceOf(lexeme));

/** The positional lexemes of a vector without the positions of hidden weight classes; positionless ones stay. */
const withoutClasses = (vector: LexemeVector, hidden: ReadonlySet<CoreSearchWeightClass>): LexemeVector =>
  new Map(
    [...vector].flatMap(([lexeme, positions]): [string, readonly LexemePosition[]][] => {
      const kept = positions.filter(({ weight }) => !hidden.has(weight));
      return positions.length > 0 && kept.length === 0 ? [] : [[lexeme, kept]];
    }),
  );

/** The best weight class of every member-level lexeme over the visible text of all members. */
const memberLevelWeights = (members: readonly StructuredIndexMember[]): ReadonlyMap<string, CoreSearchWeightClass> => {
  const weights = new Map<string, CoreSearchWeightClass>();
  for (const { lexemes } of members) {
    for (const [lexeme, positions] of lexemes ?? []) {
      const key = `${MEMBER_NAMESPACES.get(namespaceOf(lexeme)) ?? ''}${lexeme.slice(NAMESPACE_LENGTH)}`;
      for (const { weight } of positions) {
        const known = weights.get(key) ?? weight;
        weights.set(
          key,
          CORE_SEARCH_WEIGHT_CLASSES.indexOf(weight) < CORE_SEARCH_WEIGHT_CLASSES.indexOf(known) ? weight : known,
        );
      }
    }
  }
  return weights;
};

/**
 * The short vector as the caller sees it: document positions of hidden classes removed, and each
 * member-level lexeme at its one position with its best visible weight class, kept only when that
 * class is scored (A to C).
 */
const callerShort = (
  short: LexemeVector,
  hidden: ReadonlySet<CoreSearchWeightClass>,
  memberWeights: ReadonlyMap<string, CoreSearchWeightClass>,
): LexemeVector =>
  new Map(
    [...short].flatMap(([lexeme, positions]): [string, readonly LexemePosition[]][] => {
      if (isMemberLevel(lexeme)) {
        const weight = memberWeights.get(lexeme);
        return weight === undefined || !SHORT_WEIGHT_CLASSES.has(weight)
          ? []
          : [[lexeme, positions.slice(0, 1).map(({ position }) => ({ position, weight }))]];
      }
      const kept = positions.filter(({ weight }) => !hidden.has(weight));
      return kept.length === 0 ? [] : [[lexeme, kept]];
    }),
  );

/** The occurrence rows of a caller document: absent when none is left. */
const occurrenceParts = (
  occurrences: readonly CoreSearchStructuredOccurrence[],
): Pick<StructuredIndexDocument, 'occurrences'> => (occurrences.length === 0 ? {} : { occurrences });

/** Whether `t:term` holds a position inside a span of one of `roles`. */
const typoTermIn = (
  vector: LexemeVector,
  spans: readonly StructuredIndexDocument['roleSpans'][number][],
  roles: ReadonlySet<string>,
  term: string,
): boolean => {
  const positions = vector.get(`${STRUCTURED_LEXEME_SURFACE}${term}`) ?? [];
  return spans.some(
    ({ from, role, to }) => roles.has(role) && positions.some(({ position }) => position >= from && position <= to),
  );
};

/**
 * The entry as the caller sees it. A position of a hidden weight class does not exist for the
 * caller, on the product level and on every member: no leaf holds on it, it gives no field score,
 * no role in slot evidence and no occurrence. A member-level lexeme is kept only where visible
 * member text still carries it, with the best visible weight class. A typo term is kept only
 * where it still occurs in a visible weight class of a typo-enabled role. With a hidden title the
 * title takes no part: `titleKey`, `titleSort` and the hit title are empty and `titleHidden` is
 * set. Positions of visible text are not renumbered; codes and facets are not affected.
 */
export const coreSearchStaffCallerDocument = (
  document: StructuredIndexDocument,
  hidden: CoreSearchStaffHiddenFields,
  profile: Pick<CoreSearchStructuredProfile, 'roles'>,
): StructuredIndexDocument => {
  const classes = hidden.weightClasses;
  const textHidden = classes.size > 0;
  if (!textHidden && !hidden.title) {
    return document;
  }
  const visibleRoles = new Set(
    profile.roles.flatMap(({ key, weightClass }) => (classes.has(weightClass) ? [] : [key])),
  );
  const typoRoles = new Set(profile.roles.flatMap(({ key, typo }) => (typo && visibleRoles.has(key) ? [key] : [])));
  const visibleSpans = (spans: StructuredIndexDocument['roleSpans']) =>
    spans.filter(({ role }) => visibleRoles.has(role));
  const memberOf = (member: StructuredIndexMember): StructuredIndexMember => {
    const lexemes = member.lexemes === null ? null : withoutClasses(member.lexemes, classes);
    return {
      ...member,
      lexemes: lexemes === null || lexemes.size === 0 ? null : lexemes,
      roleSpans: visibleSpans(member.roleSpans),
    };
  };
  const [head, ...tail] = document.members;
  const members: StructuredIndexDocument['members'] = textHidden
    ? [memberOf(head), ...tail.map(memberOf)]
    : document.members;
  const weights = memberLevelWeights(members);
  const full = withoutClasses(document.full, classes);
  const roleSpans = visibleSpans(document.roleSpans);
  const { occurrences: declared, ...rest } = document;
  const occurrences = (declared ?? []).filter(({ target }) => target.kind !== 'field' || visibleRoles.has(target.role));
  const titleParts = hidden.title
    ? { hit: { ...document.hit, title: '' }, titleHidden: true as const, titleKey: '', titleSort: '' }
    : {};
  return {
    ...rest,
    ...occurrenceParts(occurrences),
    full: textHidden ? new Map([...full].filter(([lexeme]) => !isMemberLevel(lexeme) || weights.has(lexeme))) : full,
    hasMemberText: members.some(({ lexemes }) => lexemes !== null),
    members,
    roleSpans,
    short: callerShort(document.short, classes, weights),
    typoTerms: document.typoTerms.filter(
      (term) =>
        typoTermIn(full, roleSpans, typoRoles, term) ||
        members.some(
          ({ lexemes, roleSpans: spans }) => lexemes !== null && typoTermIn(lexemes, spans, typoRoles, term),
        ),
    ),
    ...titleParts,
  };
};

/**
 * The caller-visible population as the caller sees it: the only documents matching, typo
 * statistics, order and counts see.
 */
export const coreSearchStaffVisibleDocuments = (
  documents: readonly StructuredIndexDocument[],
  visibility: CoreSearchStaffVisibility,
  profile: Pick<CoreSearchStructuredProfile, 'roles'>,
): readonly StructuredIndexDocument[] =>
  documents.flatMap((document) => {
    const hidden = coreSearchStaffHiddenFields(document.staff, visibility);
    return hidden === undefined ? [] : [coreSearchStaffCallerDocument(document, hidden, profile)];
  });

/**
 * The authorization one read is decided under: the intersection of the caller's authorized unit
 * set with the scope's legal entity. Under a company-scoped scope (company A) each unit keeps only
 * A of its legal entities (`[A]` or none); its predicate, its tenant-wide admission and its hidden
 * field parts are kept, and a unit that does not list A never becomes an A grant. So a
 * company-selected read sees company-A entries and the entries without a legal entity of the units
 * admitted tenant-wide, never another company's entries. A tenant-wide scope keeps the caller's
 * authorized legal entities. Only canonical lowercase UUIDs are legal entities
 * (`isCoreSearchStaffCanonicalUuid`), and a unit left with no legal entity and no tenant-wide
 * admission admits nothing and is dropped. Visibility, typo population, counts, order, evidence,
 * paging, the authorization digest and the serving epochs bound into the cursor all use this
 * authorization.
 */
export const coreSearchStaffEffectiveAuthorization = (
  authorization: CoreSearchStaffAuthorization,
  scope: Pick<OperationalScope, 'legalEntityId'>,
): CoreSearchStaffAuthorization => {
  const selected: string | undefined = scope.legalEntityId;
  return {
    units: authorization.units.flatMap((entry) => {
      const legalEntityIds = [...new Set(entry.legalEntityIds)].filter(
        (id) => isCoreSearchStaffCanonicalUuid(id) && (selected === undefined || id === selected),
      );
      return legalEntityIds.length === 0 && !entry.tenantWide ? [] : [{ ...entry, legalEntityIds }];
    }),
  };
};

/** Digest of an authorization, independent of the order of its units; bound into every cursor. */
export const coreSearchStaffAuthorizationDigest = (authorization: CoreSearchStaffAuthorization): string =>
  coreSearchStableDigest(
    authorization.units
      .map(({ hiddenTitle, hiddenWeightClasses, legalEntityIds, predicate, tenantWide, unit }) =>
        coreSearchStableJson([
          coreSearchStaffUnitKey(unit),
          legalEntityIds.toSorted(compareCoreSearchText),
          tenantWide,
          predicate.groups,
          hiddenTitle,
          [...new Set(hiddenWeightClasses)].toSorted(compareCoreSearchText),
        ]),
      )
      .toSorted(compareCoreSearchText),
  );

/** The visibility dimensions Core Access evaluates for a staff entry. */
export const CORE_SEARCH_STAFF_VISIBILITY_DIMENSIONS = [
  'amount',
  'assigned',
  'entrusted',
  'legal-entity',
  'record-key',
  'team',
] as const;

/** How a unit takes part in staff search. A missing declaration is never an allow. */
export type CoreSearchStaffAdoption =
  | { readonly kind: 'blocked'; readonly reason: string }
  | { readonly kind: 'exact-lookup-only'; readonly reason: string }
  | { readonly kind: 'indexed' }
  | { readonly kind: 'nothing-to-search' };

/** What an owner declares about one unit. */
export interface CoreSearchStaffUnitDeclaration {
  /** Every dimension the unit's complete staff visibility depends on. */
  readonly dimensions: readonly string[];
  /** The owner serves a governed exact lookup of one record. */
  readonly exactLookup: boolean;
  /**
   * Caller-dependent field grants of the unit cannot be expressed as hiding the title and whole
   * weight classes (`CoreSearchStaffAuthorizedUnit`), so one shared entry cannot represent what
   * every caller may match. False when the grants do not vary or vary only that way.
   */
  readonly fieldGrantsInexpressible: boolean;
  /** The `legalEntityScope` of the owner's staff LIST read: the company scope of the unit's entries. */
  readonly legalEntityScope: CoreSearchStaffLegalEntityScope;
  /** The unit has records to search. */
  readonly searchable: boolean;
}

const supportedDimensions: ReadonlySet<string> = new Set(CORE_SEARCH_STAFF_VISIBILITY_DIMENSIONS);

/**
 * Only a unit whose complete staff visibility is expressible in the dimensions Core Access
 * evaluates, and whose field grants are expressible as hidden title and weight classes, is
 * indexed. Any other unit is exact-lookup only (when the owner serves an exact lookup) or blocked,
 * with the reason; it is never indexed as visible to everyone.
 */
export const admitCoreSearchStaffUnit = (declaration: CoreSearchStaffUnitDeclaration): CoreSearchStaffAdoption => {
  if (!declaration.searchable) {
    return { kind: 'nothing-to-search' };
  }
  const unsupported = declaration.dimensions.filter((dimension) => !supportedDimensions.has(dimension));
  const reasons = [
    ...unsupported.map((dimension) => `Core Access does not evaluate the visibility dimension ${dimension}`),
    ...(declaration.fieldGrantsInexpressible
      ? ['field grants vary by caller beyond the title and whole weight classes']
      : []),
  ];
  if (reasons.length === 0) {
    return { kind: 'indexed' };
  }
  const reason = reasons.join('; ');
  return declaration.exactLookup ? { kind: 'exact-lookup-only', reason } : { kind: 'blocked', reason };
};

/** One unit offered to a staff corpus: what its owner declares and its identity. */
export interface CoreSearchStaffUnitRegistration {
  readonly declaration: CoreSearchStaffUnitDeclaration;
  readonly unit: CoreSearchStaffUnitInput;
}

const staffResourceId = CoreSearchResourceIdSchema.check(storable);

/**
 * One write of an owner to its unit, inside the owner's own business transaction: an upsert of an
 * entry with its facts and visibility columns, or a tombstone. The identity of an entry is (unit,
 * resource id). No write names a unit epoch: the store keeps the epoch on the stored columns.
 *
 * - A live write (no `rebuildEpoch`) is applied in one atomic step to the unit's serving epoch
 *   (when it has one) and to its building epoch (when one is open); a tombstone is stored in the
 *   building epoch even when that epoch holds no entry yet. Per epoch, a version at or below the
 *   stored one is a replay (the same content) or invalid, and nothing is applied when any epoch
 *   refuses. A unit with neither epoch stores nothing and answers `applied: false`; the first
 *   rebuild reads the owner afterwards. It never fails the owner's transaction.
 * - A backfill (`rebuildEpoch` present, upserts only) must name exactly the unit's building epoch
 *   and is applied to that epoch only. It never replaces an entry or tombstone of an equal or
 *   higher version there and answers `applied: false`; an equal version with different content
 *   (compared without `rebuildEpoch`) is invalid.
 * - The content compared is the whole logical write without `rebuildEpoch`: visibility columns,
 *   title, source revision, facts and their grants; never generated dictionary ids.
 * - Versions and epochs are positive PostgreSQL `bigint`s and every stored text is representable
 *   (`CoreSearchPositiveBigintSchema`, `isCoreSearchPostgresText`); a write outside that domain is
 *   refused before any state is read or changed.
 */
export const CoreSearchStaffEntryWriteSchema = Schema.Union([
  Schema.Struct({
    columns: CoreSearchStaffEntryWriteColumnsSchema,
    kind: Schema.Literal('upsert'),
    rebuildEpoch: Schema.optionalKey(CoreSearchPositiveBigintSchema),
    resourceId: staffResourceId,
    sourceRevision: Schema.optionalKey(CoreSearchBoundedTextSchema.check(storable)),
    structured: CoreSearchStructuredDocumentSchema,
    title: CoreSearchBoundedTextSchema.check(storable),
    version: CoreSearchPositiveBigintSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal('tombstone'),
    resourceId: staffResourceId,
    unit: CoreSearchStaffUnitSchema,
    version: CoreSearchPositiveBigintSchema,
  }),
]);
export type CoreSearchStaffEntryWrite = typeof CoreSearchStaffEntryWriteSchema.Type;
export type CoreSearchStaffEntryWriteInput = typeof CoreSearchStaffEntryWriteSchema.Encoded;

/**
 * Rebuild of one unit: `begin` opens the epoch max(serving, building) + 1, drops an abandoned
 * building epoch and returns the state; when that epoch would exceed the largest `bigint`, `begin`
 * is refused before anything is dropped. `flip` makes the building epoch the serving epoch by
 * compare-and-set on (`expectedEpoch`, `nextEpoch`) and drops the previous epoch's entries.
 */
export const CoreSearchStaffEpochCommandSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('begin'), unit: CoreSearchStaffUnitSchema }),
  Schema.Struct({
    expectedEpoch: CoreSearchServingEpochSchema,
    kind: Schema.Literal('flip'),
    nextEpoch: CoreSearchPositiveBigintSchema,
    unit: CoreSearchStaffUnitSchema,
  }),
]);
export type CoreSearchStaffEpochCommand = typeof CoreSearchStaffEpochCommandSchema.Type;
export type CoreSearchStaffEpochCommandInput = typeof CoreSearchStaffEpochCommandSchema.Encoded;

export interface CoreSearchStaffEpochState {
  readonly buildingEpoch?: string;
  /** `CORE_SEARCH_STAFF_NO_EPOCH` until the first flip. */
  readonly servingEpoch: string;
}
/**
 * The typed refusal of a staff write or epoch command before Core provisioned what it addresses:
 * the tenant's OntOS Search corpus scope (no `unit`) or the unit row of the written unit (`unit`).
 * Core provisions both when the contributing module is activated for the tenant
 * (`provisionOntosSearchStaffCorpus`), never on a business write; the owner surfaces this refusal
 * to the operator and never treats it as an applied or skipped write.
 */
export class CoreSearchStaffNotProvisioned extends Schema.TaggedError<CoreSearchStaffNotProvisioned>()(
  'CoreSearchStaffNotProvisioned',
  {
    code: Schema.Literal('core_search_staff_not_provisioned'),
    reason: Schema.String,
    unit: Schema.optionalKey(CoreSearchStaffUnitSchema),
  },
) {}

export interface CoreSearchStaffWriteResult {
  /**
   * False when nothing was stored: an exact replay, a backfill an equal or newer entry supersedes,
   * or a unit with neither a serving nor a building epoch.
   */
  readonly applied: boolean;
}

/**
 * The staff corpus read port. The registered units are exactly the admitted ones
 * (`admitCoreSearchStaffUnit` is `indexed`); any other unit serves nothing, even when an
 * authorization names it. `queryPage` reads the corpus under the caller's authorization
 * intersected with the scope's legal entity (`coreSearchStaffEffectiveAuthorization`):
 * visibility and the hidden field parts are applied before matching, typo statistics, ordering,
 * counting and limiting, and a caller sees the same answer whatever hidden entries or hidden text
 * exist. Nothing derived from an entry, unit, epoch or text the caller may not see enters a page,
 * its basis, its occurrence evidence or its cursor. The cursor binds the request, the
 * authorization and the serving epoch of every authorized unit, as one snapshot with the hits: a
 * continuation survives row writes (a keyset seek over the current visible population) and stops
 * only when the authorization or such a serving epoch changes.
 */
/**
 * One page of the staff corpus. `unavailableUnits` are the effectively authorized units (in
 * `coreSearchStaffUnitKey` order, once each) that serve nothing yet: no registration, or a
 * registration without a serving epoch. Nothing of a unit outside the effective authorization is
 * named.
 */
export interface CoreSearchStaffPage extends CoreSearchStructuredPage {
  readonly unavailableUnits: readonly CoreSearchStaffUnitInput[];
}

export interface CoreSearchStaffCorpusService {
  readonly queryPage: (
    request: CoreSearchStructuredPageRequestInput,
    authorization: CoreSearchStaffAuthorization,
    scope: OperationalScope,
  ) => Effect.Effect<
    CoreSearchStaffPage,
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError | LexicalFailure
  >;
}

export class CoreSearchStaffCorpus extends Context.Service<CoreSearchStaffCorpus, CoreSearchStaffCorpusService>()(
  '@app/core-runtime/search/foundation/contracts/CoreSearchStaffCorpus',
) {}

/**
 * The staff corpus write port of one owner. A writer service is bound at composition to exactly
 * one writer module key that no caller can put in a payload; it refuses with
 * `CoreSearchProjectionInvalid` every write, tombstone, `begin` and `flip` whose
 * `unit.writerModuleKey` differs from the bound key, and with `CoreSearchStaffNotProvisioned`
 * every one for a unit the corpus has not provisioned (the provisioned set is the admitted set).
 * An upsert whose legal entity presence contradicts its unit's company scope
 * (`coreSearchStaffLegalEntityFits`) is `CoreSearchProjectionInvalid`. The legal entity is the
 * scope's, never the payload's authority: under a company-scoped scope an upsert must name the
 * scope's legal entity or none, and every live entry a write or tombstone replaces in any target
 * epoch must belong to it or to none; `begin` and `flip` affect every legal entity of the unit and
 * need a tenant-wide scope. Every target is checked before any epoch changes; a tenant-wide scope
 * may reassign an entry to another legal entity. `begin` is serialized against the unit's owner
 * writes: a write is either wholly before the epoch opens (the backfill then reads it from the
 * owner) or lands in both epochs.
 */
export interface CoreSearchStaffWriterService {
  readonly changeEpoch: (
    command: CoreSearchStaffEpochCommandInput,
    scope: OperationalScope,
  ) => Effect.Effect<CoreSearchStaffEpochState, CoreSearchStaffWriteFailure>;
  readonly write: (
    input: CoreSearchStaffEntryWriteInput,
    scope: OperationalScope,
  ) => Effect.Effect<CoreSearchStaffWriteResult, CoreSearchStaffWriteFailure>;
}

/** What a staff write or epoch command can fail with. */
export type CoreSearchStaffWriteFailure =
  | CoreSearchProjectionInvalid
  | CoreSearchProjectionUnavailableError
  | CoreSearchStaffNotProvisioned;

export class CoreSearchStaffWriter extends Context.Service<CoreSearchStaffWriter, CoreSearchStaffWriterService>()(
  '@app/core-runtime/search/foundation/contracts/CoreSearchStaffWriter',
) {}

/**
 * The owner business transaction a staff writer runs on (`ScopedTransactionExecutor`): it only
 * invokes the granted Core definer routines and reads no Core table.
 */
export type CoreSearchStaffWriterTransaction = Pick<ScopedTransactionExecutor, 'invoke' | 'scope'>;

/**
 * The staff writers of one owner deployment. Composition binds it once to the owner's writer
 * module key and the neutral staff profile; the owner's write service asks it for the writer of
 * the business transaction it runs in, so every staff write commits or rolls back with the
 * owner's facts. A tenant whose corpus Core has not provisioned has no writer
 * (`CoreSearchStaffNotProvisioned`).
 */
export interface CoreSearchStaffWritersService {
  readonly forTransaction: (
    transaction: CoreSearchStaffWriterTransaction,
  ) => Effect.Effect<
    CoreSearchStaffWriterService,
    CoreSearchProjectionUnavailableError | CoreSearchStaffNotProvisioned
  >;
}

export class CoreSearchStaffWriters extends Context.Service<CoreSearchStaffWriters, CoreSearchStaffWritersService>()(
  '@app/core-runtime/search/foundation/contracts/CoreSearchStaffWriters',
) {}

/* 4. Entry-first execution ------------------------------------------------------------------- */

/**
 * The entry-level answer of one condition: it holds on every path, on no path, or only member
 * paths can tell. Only `member-paths` needs coherent member evaluation.
 */
export type CoreSearchEntryDecision = typeof EVERY_PATH | typeof MEMBER_PATHS | typeof NO_PATH;
/** Uniformity marker of a term value on one entry: carried by every live member, or by some. */
export const CoreSearchValueUniformitySchema = Schema.Literals(['all', 'some']);
export type CoreSearchValueUniformity = typeof CoreSearchValueUniformitySchema.Type;

/** The uniformity markers of an entry from its paths (own and inherited values). */
export const coreSearchEntryUniformity = (
  members: readonly { readonly valueKeys: readonly string[] }[],
): ReadonlyMap<string, CoreSearchValueUniformity> => {
  const carriers = new Map<string, number>();
  for (const { valueKeys } of members) {
    for (const valueKey of new Set(valueKeys)) {
      carriers.set(valueKey, (carriers.get(valueKey) ?? 0) + 1);
    }
  }
  return new Map(
    [...carriers].map(([valueKey, count]) => [valueKey, count === members.length ? 'all' : 'some'] as const),
  );
};

/** A terms condition (any of `valueKeys`) from the markers alone. */
export const decideCoreSearchEntryTerms = (
  uniformity: ReadonlyMap<string, CoreSearchValueUniformity>,
  valueKeys: readonly string[],
): CoreSearchEntryDecision => {
  const markers = new Set(valueKeys.map((valueKey) => uniformity.get(valueKey)));
  if (markers.has('all')) {
    return EVERY_PATH;
  }
  return markers.has('some') ? MEMBER_PATHS : NO_PATH;
};

/** A text leaf: it holds on the document text (every path), on some member's text, or nowhere. */
export const decideCoreSearchEntryText = (holds: {
  readonly document: boolean;
  readonly someMember: boolean;
}): CoreSearchEntryDecision => {
  if (holds.document) {
    return EVERY_PATH;
  }
  return holds.someMember ? MEMBER_PATHS : NO_PATH;
};

/** A code probe: a product-level code (or any code under broad compatibility) is on every path. */
export const decideCoreSearchEntryCodes = (codes: {
  readonly broad: boolean;
  readonly memberLevel: boolean;
  readonly productLevel: boolean;
}): CoreSearchEntryDecision => {
  if (codes.productLevel || (codes.broad && codes.memberLevel)) {
    return EVERY_PATH;
  }
  return codes.memberLevel ? MEMBER_PATHS : NO_PATH;
};

/** Conditions that must all hold on one path. */
export const allCoreSearchEntryDecisions = (decisions: readonly CoreSearchEntryDecision[]): CoreSearchEntryDecision => {
  if (decisions.includes(NO_PATH)) {
    return NO_PATH;
  }
  return decisions.every((decision) => decision === EVERY_PATH) ? EVERY_PATH : MEMBER_PATHS;
};

/** Alternatives of which one must hold on a path. */
export const anyCoreSearchEntryDecisions = (decisions: readonly CoreSearchEntryDecision[]): CoreSearchEntryDecision => {
  if (decisions.includes(EVERY_PATH)) {
    return EVERY_PATH;
  }
  return decisions.every((decision) => decision === NO_PATH) ? NO_PATH : MEMBER_PATHS;
};
