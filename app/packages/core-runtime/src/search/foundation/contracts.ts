import { Context, Result, Schema } from 'effect';
import type { Effect } from 'effect';

import { AccessTeamIdSchema } from '../../access/decision/authority.ts';
import { evaluateListAccessPredicate } from '../../access/decision/list-access.ts';
import type { ListAccessPredicate } from '../../access/decision/list-access.ts';
import { AgentIdSchema, LegalEntityIdSchema, PrincipalIdSchema, RecordKeySchema } from '../../access/ids.ts';
import type { AccessDeclaration, AccessFieldGroup } from '../../authorization/access-declaration.ts';
import type { ScopedTransactionExecutor } from '../../db/scoped-transaction.ts';
import type { OperationalScope } from '../../operations/context.ts';
import { LEGAL_ENTITY_SCOPES } from '../../operations/legal-entity-scope.ts';
import { tokenizeLexicalText } from '../lexical/text.ts';
import { CoreSearchProjectionInvalid } from '../projection.ts';
import type { CoreSearchProjectionHit, CoreSearchProjectionUnavailableError } from '../projection.ts';
import {
  STRUCTURED_LEXEME_EXACT_SURFACE,
  STRUCTURED_LEXEME_MEMBER_EXACT_SURFACE,
  structuredIndexedTokens,
} from '../structured/build.ts';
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
  STRUCTURED_MAX_VECTOR_BYTES,
  STRUCTURED_SEGMENT_FACET_VALUES,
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
import type { CoreSearchStaffNotProvisioned } from './staff-not-provisioned.ts';
import type { CoreSearchStaffWriterService } from './staff-writer.ts';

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
 *    counting and limiting. Core reconciles the corpus scope and the unit rows of a contributing
 *    module with the module's complete current registration set (`provisionOntosSearchStaffCorpus`);
 *    a write before that is `CoreSearchStaffNotProvisioned`. A unit is bound to its registration by
 *    `coreSearchStaffRegistrationFingerprint`: writers, authorizations and cursors carry it, and an
 *    old incarnation of a unit is neither written nor served.
 * 4. Entry-first execution. The SQL reader takes an entry-level decision only from the per-key
 *    summaries of an entry (a key whose effective values are the same on every member path); every
 *    other entry is evaluated on its member paths, where all conditions must hold on one path (red
 *    on member A and size M on member B is no red/M hit). The oracle never takes an entry-level
 *    decision: it evaluates every path, so it checks the summaries instead of sharing them.
 *
 * `structured/evaluate.ts` and `structured/in-memory.ts` are the oracle of all of it.
 */

const INVALID_CODE = 'core_search_projection_invalid';
const FIELD = 'field';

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

/** One bounded physical segment of a logical position axis. */
export interface CoreSearchVectorSegment {
  /** Logical position of physical position zero: physical position p is logical `base + p`. */
  readonly base: number;
  /**
   * Segment order: the positional windows, then the member marker groups, then the groups of
   * positionless lexemes.
   */
  readonly ordinal: number;
  /**
   * Physical positions 1 to `STRUCTURED_SEGMENT_POSITIONS`, at most
   * `STRUCTURED_MAX_LEXEME_POSITIONS` per lexeme, at most `STRUCTURED_MAX_VECTOR_BYTES` as stored
   * with the longest scope prefix. A member marker or a positionless lexeme is in exactly one
   * segment.
   */
  readonly vector: LexemeVector;
}

interface PositionedLexeme {
  readonly lexeme: string;
  readonly weight: LexemePosition['weight'];
}

const MEMBER_NAMESPACES: ReadonlyMap<string, string> = new Map([
  [STRUCTURED_LEXEME_EXACT_SURFACE, STRUCTURED_LEXEME_MEMBER_EXACT_SURFACE],
  [STRUCTURED_LEXEME_MORPHOLOGY, STRUCTURED_LEXEME_MEMBER_MORPHOLOGY],
  [STRUCTURED_LEXEME_SURFACE, STRUCTURED_LEXEME_MEMBER_SURFACE],
]);
const MEMBER_LEVEL_NAMESPACES: ReadonlySet<string> = new Set(MEMBER_NAMESPACES.values());
const NAMESPACE_LENGTH = STRUCTURED_LEXEME_SURFACE.length;
const namespaceOf = (lexeme: string): string => lexeme.slice(0, NAMESPACE_LENGTH);
/** A member-level lexeme (`u:`, `y:`, `n:`) of the document vectors. */
const isMemberLevel = (lexeme: string): boolean => MEMBER_LEVEL_NAMESPACES.has(namespaceOf(lexeme));

const utf8 = new TextEncoder();
/** Alignment byte and position count stored before a position list. */
const POSITION_HEADER_BYTES = 3;
const POSITION_BYTES = 2;
const lexemeBytes = (lexeme: string): number => utf8.encode(lexeme).length + STRUCTURED_MAX_SCOPE_PREFIX_BYTES;
/** Stored bytes of one lexeme with `positions` positions: the lexeme, its prefix and its position list. */
const entryBytes = (lexeme: string, positions: number): number =>
  lexemeBytes(lexeme) + (positions === 0 ? 0 : POSITION_HEADER_BYTES + positions * POSITION_BYTES);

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
      const positions = vector.get(lexeme);
      const placed = { position: position - base, weight };
      if (positions === undefined) {
        vector.set(lexeme, [placed]);
      } else {
        positions.push(placed);
      }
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

/**
 * Lexemes that keep their logical positions as they are (base zero) in consecutive groups of at
 * most `STRUCTURED_MAX_VECTOR_BYTES`, counted with their position lists: the member markers and the
 * positionless lexemes. Each lexeme is in exactly one group.
 */
const groupedSegments = (
  entries: readonly (readonly [string, readonly LexemePosition[]])[],
  firstOrdinal: number,
): readonly CoreSearchVectorSegment[] => {
  const groups: (readonly [string, readonly LexemePosition[]])[][] = [];
  let bytes = STRUCTURED_MAX_VECTOR_BYTES;
  for (const entry of entries) {
    const size = entryBytes(entry[0], entry[1].length);
    if (bytes + size > STRUCTURED_MAX_VECTOR_BYTES) {
      groups.push([]);
      bytes = 0;
    }
    groups.at(-1)?.push(entry);
    bytes += size;
  }
  return groups.map((group, index) => ({
    base: 0,
    ordinal: firstOrdinal + index,
    vector: sortedVector(new Map(group)),
  }));
};

/** Whether a member marker fits one physical segment as it is: its positions inside the physical range. */
const markerFits = (positions: readonly LexemePosition[]): boolean =>
  positions.length <= STRUCTURED_MAX_LEXEME_POSITIONS &&
  positions.every(({ position }) => position >= 1 && position <= STRUCTURED_SEGMENT_POSITIONS);

/**
 * Splits one logical lexeme vector (positions uncut, any number of positions per lexeme) into
 * physical segments of three kinds:
 *
 * - Positional windows of the real position axis. Consecutive windows share
 *   `STRUCTURED_SEGMENT_OVERLAP_POSITIONS` positions, so every phrase of at most
 *   `STRUCTURED_MAX_PHRASE_POSITIONS` positions lies inside one window, also where it crosses the
 *   end of the previous one. A window that cannot cover more than the overlap within the byte
 *   bound is `CoreSearchProjectionInvalid`; it is never cut.
 * - Member marker groups. A member-level lexeme with positions (the `u:`, `y:` and `n:` markers of
 *   the short vector, each at one synthetic position carrying its best weight class) is a weighted
 *   presence summary, not a phrase position: the markers are split by bytes into their own groups,
 *   independently of the windows, each marker at its logical position and weight. However many
 *   distinct markers 1,000 members have, they never crowd a window.
 * - Groups of positionless lexemes, split by bytes.
 *
 * Joining the segments (`joinCoreSearchVectorSegments`) gives back exactly the logical vector.
 */
export const segmentCoreSearchVector = (
  vector: LexemeVector,
): Result.Result<readonly CoreSearchVectorSegment[], CoreSearchProjectionInvalid> => {
  const at = new Map<number, PositionedLexeme[]>();
  const markers: (readonly [string, readonly LexemePosition[]])[] = [];
  const positionless: (readonly [string, readonly LexemePosition[]])[] = [];
  for (const [lexeme, positions] of vector) {
    if (positions.length === 0) {
      positionless.push([lexeme, positions]);
    } else if (isMemberLevel(lexeme)) {
      markers.push([lexeme, positions]);
    } else {
      for (const { position, weight } of positions) {
        const lexemes = at.get(position);
        if (lexemes === undefined) {
          at.set(position, [{ lexeme, weight }]);
        } else {
          lexemes.push({ lexeme, weight });
        }
      }
    }
  }
  if (!markers.every(([, positions]) => markerFits(positions))) {
    return Result.fail(invalid('Core Search structured member marker lies outside the positions of a vector'));
  }
  const axis = [...at.keys()].toSorted((left, right) => left - right);
  return positionalSegments(axis, at).pipe(
    Result.map((windows) => {
      const markerGroups = groupedSegments(markers, windows.length);
      return [...windows, ...markerGroups, ...groupedSegments(positionless, windows.length + markerGroups.length)];
    }),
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
 * undecidable, so no alternative containing it makes the node true in another segment. A member
 * marker is a weighted presence summary: a lexeme operand on it (with or without a weight
 * restriction) holds when it holds in its one marker group, and no positional operator names a
 * marker (`structuredMemberProbe` turns a member-level phrase into a conjunction), so phrase
 * adjacency only ever comes from real positions of one axis. For every query whose positional
 * operators span at most `STRUCTURED_MAX_PHRASE_POSITIONS` positions and name no member marker,
 * the overlap of consecutive windows holds each phrase in one window, and the answer equals the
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

/**
 * The logical position layout of the field values of one level, the one layout every builder
 * uses: positions start at 1 and are consumed in profile role order, the values of one role in
 * their order; a value starts `STRUCTURED_VALUE_POSITION_GAP` after the last position of the
 * previous value, so no phrase crosses values, fields or roles; a token with nothing to index at
 * its position (`structuredIndexedTokens`) keeps its position but has none. The axis is not cut.
 * A value without an indexed token has no span.
 */
export const layoutCoreSearchFieldValues = (
  fields: readonly { readonly role: string; readonly text: string }[],
  profile: Pick<CoreSearchStructuredProfile, 'roles'>,
): readonly CoreSearchValueSpan[] => {
  const spans: CoreSearchValueSpan[] = [];
  let last = 0;
  for (const role of profile.roles) {
    for (const [value, field] of fields.entries()) {
      let position = last === 0 ? 1 : last + STRUCTURED_VALUE_POSITION_GAP;
      let from = 0;
      let to = 0;
      for (const token of field.role === role.key ? tokenizeLexicalText(field.text) : []) {
        last = position;
        if (structuredIndexedTokens(token, role).length > 0) {
          from = from === 0 ? position : from;
          to = position;
        }
        position += 1;
      }
      if (from > 0) {
        spans.push({ from, role: role.key, to, value });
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
 * reasons, each with its first qualifying occurrence as witness, in document order). Occurrences
 * that differ only in positions or value slot are one reason; a different member incidence or
 * DISPLAY grant is another reason, so which reasons qualify never depends on member order. The
 * caller passes every qualifying occurrence and receives a witness for every reason: nothing is
 * truncated, so a consumer can set aside what its caller may not see before it names the rest.
 */
export const decideCoreSearchOccurrences = (
  qualifying: readonly CoreSearchStructuredOccurrence[],
): CoreSearchStructuredOccurrenceDecision => {
  const witnesses = new Map<string, CoreSearchStructuredOccurrence>();
  for (const occurrence of qualifying) {
    const key = reasonOf(occurrence);
    if (!witnesses.has(key)) {
      witnesses.set(key, occurrence);
    }
  }
  const occurrences = [...witnesses.values()];
  const [first] = occurrences;
  if (first === undefined) {
    return { kind: 'none' };
  }
  return occurrences.length === 1 ? { kind: 'unique', occurrence: first } : { kind: 'ambiguous', occurrences };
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

/** The most related entries one staff entry names. */
export const CORE_SEARCH_STAFF_MAX_RELATED = 16;

/**
 * One entry of another unit a staff entry is related to: the target unit (one its registration declares in
 * `relations`) and the target's record key. The entry also matches a query an admitted related entry matches, under
 * the related unit's own authorization and field grants; nothing of the related entry is copied into it.
 */
export const CoreSearchStaffRelatedSchema = Schema.Struct({
  recordKey: RecordKeySchema.check(storable),
  unit: CoreSearchStaffUnitSchema,
});
export type CoreSearchStaffRelatedInput = typeof CoreSearchStaffRelatedSchema.Encoded;

/**
 * The stored reference of a related entry: the target unit key and its record key, joined by U+001F (a unit key is
 * JSON, which escapes every control character, so the first separator splits it).
 */
export const coreSearchStaffRelatedRef = ({ recordKey, unit }: CoreSearchStaffRelatedInput): string =>
  `${coreSearchStaffUnitKey(unit)}\u001F${recordKey}`;

/**
 * The alias keys of a unit's records: another key a related entry may name a record by (a Counterparty names its
 * Party), written by the unit's own writer in the transaction that establishes the key. `aliases` names (alias key,
 * record key) pairs, each alias key once; `moved` re-points every alias of one record key to another (a merged record);
 * `complete` records that every alias of the unit's current owner data is written (its first build). The answer says
 * whether the unit's aliases are complete.
 */
export const CoreSearchStaffAliasWriteSchema = Schema.Struct({
  aliases: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ aliasKey: RecordKeySchema.check(storable), recordKey: RecordKeySchema.check(storable) }),
    ).check(Schema.isMaxLength(1000)),
  ),
  complete: Schema.optionalKey(Schema.Boolean),
  moved: Schema.optionalKey(
    Schema.Struct({ from: RecordKeySchema.check(storable), to: RecordKeySchema.check(storable) }),
  ),
  unit: CoreSearchStaffUnitSchema,
});
export type CoreSearchStaffAliasWriteInput = typeof CoreSearchStaffAliasWriteSchema.Encoded;

/** Whether a unit's aliases are complete after an alias write. */
export interface CoreSearchStaffAliasWriteResult {
  readonly complete: boolean;
}

/**
 * The visibility columns an owner writes with its entry, in one commit with its facts.
 * `legalEntityId` is the record's one canonical legal entity; it is absent for a record without one.
 * Its presence must fit the unit's company scope (`coreSearchStaffLegalEntityFits`).
 */
export const CoreSearchStaffEntryWriteColumnsSchema = Schema.Struct({
  /** Optional owner-defined end of visibility, in Unix epoch milliseconds. */
  expiresAtEpochMillis: Schema.optionalKey(Schema.Int),
  legalEntityId: Schema.optionalKey(StaffLegalEntityIdSchema),
  listAccess: CoreSearchStaffListAccessSchema,
  /** The related entries of other units, each of a unit the registration declares in `relations`. */
  related: Schema.optionalKey(
    Schema.Array(CoreSearchStaffRelatedSchema).check(Schema.isMaxLength(CORE_SEARCH_STAFF_MAX_RELATED)),
  ),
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
  /**
   * The unit's owner visibility function (`CoreSearchStaffOwnerVisibility.sqlFunction`), present
   * exactly for an owner-checked unit: an entry is admitted only when the function, asked for the
   * scope's principal, names its record.
   */
  readonly ownerFunction?: string;
  readonly predicate: ListAccessPredicate;
  /**
   * `coreSearchStaffRegistrationFingerprint` of the registration the decision was taken under. The
   * unit serves this decision only while it is registered under exactly this fingerprint
   * (`coreSearchStaffRegisteredAuthorization`); the fingerprint is part of the authorization digest.
   */
  readonly registrationFingerprint: string;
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
  /**
   * The record ids an owner visibility function names for the read's principal, by function name
   * (the in-memory stand-in of the function PostgreSQL calls in the page statement); a function it
   * does not know names nothing.
   */
  readonly ownerVisible?: (sqlFunction: string) => ReadonlySet<string>;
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
  resourceId?: string,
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
    ({ legalEntityIds, ownerFunction, predicate, tenantWide, unit }) =>
      coreSearchStaffUnitKey(unit) === unitKey &&
      (legalEntityId === undefined ? tenantWide : legalEntityIds.includes(legalEntityId)) &&
      evaluateListAccessPredicate(predicate, columns.listAccess) &&
      (ownerFunction === undefined ||
        (resourceId !== undefined && visibility.ownerVisible?.(ownerFunction).has(resourceId) === true)),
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

const SHORT_WEIGHT_CLASSES: ReadonlySet<CoreSearchWeightClass> = new Set(CORE_SEARCH_WEIGHT_CLASSES.slice(0, -1));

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
    const hidden = coreSearchStaffHiddenFields(document.staff, visibility, document.resourceId);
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

/**
 * The authorized units a read may serve: those registered under exactly the registration
 * fingerprint their decision names (`registered`: fingerprint by `coreSearchStaffUnitKey`). A unit
 * whose mapping, company scope or LIST authority changed since the decision, or that is withdrawn,
 * serves nothing to it: no hit, count, suggestion, typo statistic or evidence. It is applied with
 * the visibility, before anything is read.
 */
export const coreSearchStaffRegisteredAuthorization = (
  authorization: CoreSearchStaffAuthorization,
  registered: ReadonlyMap<string, string>,
): CoreSearchStaffAuthorization => ({
  units: authorization.units.filter(
    ({ registrationFingerprint, unit }) => registered.get(coreSearchStaffUnitKey(unit)) === registrationFingerprint,
  ),
});

/** Digest of an authorization, independent of the order of its units; bound into every cursor. */
export const coreSearchStaffAuthorizationDigest = (authorization: CoreSearchStaffAuthorization): string =>
  coreSearchStableDigest(
    authorization.units
      .map(
        ({ hiddenTitle, hiddenWeightClasses, legalEntityIds, predicate, registrationFingerprint, tenantWide, unit }) =>
          coreSearchStableJson([
            coreSearchStaffUnitKey(unit),
            registrationFingerprint,
            legalEntityIds.toSorted(compareCoreSearchText),
            tenantWide,
            predicate.groups,
            hiddenTitle,
            [...new Set(hiddenWeightClasses)].toSorted(compareCoreSearchText),
          ]),
      )
      .toSorted(compareCoreSearchText),
  );

/**
 * The visibility dimensions Core Access evaluates for a staff entry. `unrecorded-legal-entity`: the
 * unit's governed read is decided in the selected company, but its records record no company, so
 * its entries name none and the company question admits them (`CoreSearchStaffListRead.legalEntityScope`).
 */
export const CORE_SEARCH_STAFF_VISIBILITY_DIMENSIONS = [
  'amount',
  'assigned',
  'entrusted',
  'legal-entity',
  'record-key',
  'team',
  'unrecorded-legal-entity',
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

/** Exact-lookup only when the owner serves an exact lookup of the resource, otherwise blocked. */
const exactOrBlocked = (exactLookup: boolean, reason: string): CoreSearchStaffAdoption =>
  exactLookup ? { kind: 'exact-lookup-only', reason } : { kind: 'blocked', reason };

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
  return exactOrBlocked(declaration.exactLookup, reasons.join('; '));
};

/** The fields of a unit that fill the text roles and the identifier codes of the neutral staff profile. */
export interface CoreSearchStaffFieldMapping {
  readonly body: readonly string[];
  readonly identifiers: readonly string[];
  readonly secondary: readonly string[];
  readonly title: string;
}

/** The field read groups governing one mapped field (an empty list attests none). */
export interface CoreSearchStaffFieldGate {
  readonly field: string;
  readonly gates: readonly string[];
}

/**
 * The governed staff read of a unit: the owner's LIST read, or, for a unit the owner lists nowhere,
 * its governed detail read. `readKey` names it; its access declaration and its field read groups
 * are those of that read's registered descriptor, which the governed path resolves and checks
 * before a registration reaches Core. `fieldGates` names the gates of every mapped field exactly
 * once. `legalEntityScope` is present only when the read is decided in another company context
 * than the unit's entries record (`unrecorded-legal-entity`: a `required` read over entries that
 * name no company).
 */
export interface CoreSearchStaffListRead {
  readonly accessDeclaration: AccessDeclaration;
  readonly accessFieldGroups: readonly AccessFieldGroup[];
  readonly fieldGates: readonly CoreSearchStaffFieldGate[];
  readonly legalEntityScope?: CoreSearchStaffLegalEntityScope;
  readonly readKey: string;
}

/**
 * The owner's published staff visibility function of a unit whose record visibility Core Access
 * cannot evaluate alone (DATABASE_TRUST_BOUNDARIES, "Owner-published read functions"):
 * `<schema>.<name>(principal uuid) returns setof text`, STABLE and read-only, granted to
 * `ontos_runtime`. It answers the record ids of the unit the principal may see in the Tenant and
 * company of the session scope, by the same rules as the owner's detail read. Its presence makes the
 * unit owner-checked: Core's page statement admits an entry of the unit only when the function names
 * it, in the page's own snapshot, so hidden records never leave PostgreSQL and every count is exact.
 */
export interface CoreSearchStaffOwnerVisibility {
  /** Schema-qualified function name (`coreSearchStaffOwnerFunctionPattern`). */
  readonly sqlFunction: string;
}

/** The grammar of an owner visibility function name: one lowercase schema and one lowercase name. */
export const CORE_SEARCH_STAFF_OWNER_FUNCTION_PATTERN = /^[a-z][a-z\d_]{0,62}\.[a-z][a-z\d_]{0,62}$/u;

/**
 * One unit offered to a staff corpus: its identity, what its owner declares, the field mapping, the
 * governed staff read its visibility is decided under (absent: none, so never indexed) and, for an
 * owner-checked unit, the owner's batched visibility read.
 */
export interface CoreSearchStaffUnitRegistration {
  readonly declaration: CoreSearchStaffUnitDeclaration;
  readonly fields: CoreSearchStaffFieldMapping;
  readonly listRead?: CoreSearchStaffListRead;
  readonly ownerVisibility?: CoreSearchStaffOwnerVisibility;
  /**
   * The units of other owners whose entries the unit's entries may be related to (`CoreSearchStaffRelatedSchema`):
   * an entry also matches what an admitted related entry matches.
   */
  readonly relations?: readonly CoreSearchStaffUnitInput[];
  readonly unit: CoreSearchStaffUnitInput;
}

/** Whether `registration` declares `target` as a unit its entries may be related to. */
export const coreSearchStaffRelationDeclared = (
  registration: Pick<CoreSearchStaffUnitRegistration, 'relations'>,
  target: CoreSearchStaffUnitInput,
): boolean =>
  (registration.relations ?? []).some((unit) => coreSearchStaffUnitKey(unit) === coreSearchStaffUnitKey(target));

/** Whether Core's candidates of the unit pass the owner's batched visibility read before release. */
export const isCoreSearchStaffOwnerChecked = (registration: Pick<CoreSearchStaffUnitRegistration, 'ownerVisibility'>) =>
  registration.ownerVisibility !== undefined;

const FIELD_READ = 'field_read';

const sortedTexts = (values: readonly string[]): readonly string[] =>
  [...new Set(values)].toSorted(compareCoreSearchText);

/**
 * Whether a field read group path governs a mapped field: the same path, a path inside the field
 * (the field carries it) or the field inside the path.
 */
const governsField = (path: string, field: string): boolean =>
  path === field || field.startsWith(`${path}.`) || path.startsWith(`${field}.`);

/**
 * Why the LIST read of a registration cannot carry an indexed unit, or undefined: it must exist,
 * its field read groups must be distinct field read groups, its field gates must name every mapped
 * field exactly once and only groups of the read, every group of the read that governs a mapped
 * field must be among that field's gates (an empty gate set never attests a protected path away),
 * all fields of one text role must be gated alike (a caller's denied gate hides whole weight
 * classes) and no identifier may be gated (no hidden class can hide a code).
 */
const listReadIssue = ({ fields, listRead }: CoreSearchStaffUnitRegistration): string | undefined => {
  if (listRead === undefined) {
    return 'the unit binds no governed list read';
  }
  const groups = new Set(listRead.accessFieldGroups.map(({ key }): string => key));
  if (
    groups.size !== listRead.accessFieldGroups.length ||
    listRead.accessFieldGroups.some(({ kind }) => kind !== FIELD_READ)
  ) {
    return 'the field read groups of the list read are not distinct field read groups';
  }
  const mapped = [fields.title, ...fields.secondary, ...fields.body, ...fields.identifiers];
  const gates = new Map(listRead.fieldGates.map(({ field, gates: keys }) => [field, keys]));
  if (
    new Set(mapped).size !== mapped.length ||
    gates.size !== listRead.fieldGates.length ||
    gates.size !== mapped.length ||
    mapped.some((field) => !gates.has(field))
  ) {
    return 'the field gates do not cover every mapped field exactly once';
  }
  if (listRead.fieldGates.some(({ gates: keys }) => keys.some((key) => !groups.has(key)))) {
    return 'a field gate is not a field read group of the list read';
  }
  const gateSets = new Map(listRead.fieldGates.map(({ field, gates: keys }) => [field, new Set(keys)]));
  const omitted = mapped.some((field) =>
    listRead.accessFieldGroups.some(
      ({ fields: paths, key }) =>
        paths.some((path) => governsField(path, field)) && gateSets.get(field)?.has(key) !== true,
    ),
  );
  if (omitted) {
    return 'a field read group of the list read governs a mapped field whose gates omit it';
  }
  const gateSet = (field: string): string => coreSearchStableJson(sortedTexts(gates.get(field) ?? []));
  const alike = (roleFields: readonly string[]): boolean => new Set(roleFields.map(gateSet)).size <= 1;
  return alike(fields.secondary) &&
    alike(fields.body) &&
    fields.identifiers.every((field) => (gates.get(field) ?? []).length === 0)
    ? undefined
    : 'field gates differ within one weight class or gate an identifier';
};

/** Why a unit without records to search, whose owner serves an exact lookup, is exact-lookup only. */
const EXACT_READ_ONLY = 'the unit is not searchable, only read exactly by reference';

/**
 * The one staff admission decision, for writes and reads alike: the declaration
 * (`admitCoreSearchStaffUnit`) and the LIST read the registration binds. A unit without records to
 * search is exact-lookup only when its owner serves an exact lookup and nothing to search otherwise.
 * A registration without a LIST read, or with field gates the corpus cannot represent, is
 * exact-lookup only (when the owner serves an exact lookup) or blocked, with the reason. An
 * owner-checked registration (`ownerVisibility`) is indexed although Core Access cannot evaluate its
 * visibility alone: the owner's batched visibility read decides every candidate before release. Only
 * an `indexed` registration is provisioned and searched; Shell adoption reports exactly this decision.
 */
export const admitCoreSearchStaffRegistration = (
  registration: CoreSearchStaffUnitRegistration,
): CoreSearchStaffAdoption => {
  const declared = admitCoreSearchStaffUnit(registration.declaration);
  if (declared.kind === 'nothing-to-search') {
    return registration.declaration.exactLookup ? exactOrBlocked(true, EXACT_READ_ONLY) : declared;
  }
  const admission: CoreSearchStaffAdoption = isCoreSearchStaffOwnerChecked(registration)
    ? { kind: 'indexed' }
    : declared;
  const reason = admission.kind === 'indexed' ? listReadIssue(registration) : undefined;
  if (reason === undefined) {
    return admission;
  }
  return exactOrBlocked(registration.declaration.exactLookup, reason);
};

/** An access declaration with its unordered sets (modes, selectors, former keys) in one order. */
const canonicalAccessDeclaration = ({ lineage, modes, selectors, ...rest }: AccessDeclaration) => [
  rest,
  sortedTexts(modes),
  sortedTexts(selectors),
  lineage === undefined ? null : [lineage.splitFrom ?? null, sortedTexts(lineage.renamedFrom ?? [])],
];

/** A field read group with its unordered sets (governed paths, modes, selectors) in one order. */
const canonicalAccessFieldGroup = ({ fields, modes, selectors, ...rest }: AccessFieldGroup) => [
  rest,
  sortedTexts(fields),
  sortedTexts(modes),
  sortedTexts(selectors),
];

/**
 * The registration fingerprint of a unit under the index profile `profileFingerprint`: the digest
 * of the unit identity, the declaration, the complete field mapping and the governed LIST read.
 * Order is ignored only where it carries no meaning (the visibility dimensions, the modes,
 * selectors and former keys of the access declaration, the field read groups and their governed
 * paths, modes and selectors, the field gates and the gates of one field); the fields of one role
 * keep their order, as it lays out their positions. An identical registration has the identical
 * fingerprint, so a reconciliation keeps its unit and epochs; any change of mapping, company scope
 * or authority is another fingerprint, a new incarnation of the unit that serves nothing until it
 * is rebuilt. The read's own company context and the owner visibility read take part only when
 * present, so a registration without them keeps the fingerprint it had before they existed.
 */
export const coreSearchStaffRegistrationFingerprint = (
  { declaration, fields, listRead, ownerVisibility, relations, unit }: CoreSearchStaffUnitRegistration,
  profileFingerprint: string,
): string =>
  coreSearchStableDigest([
    profileFingerprint,
    [unit.moduleId, unit.resourceType, unit.writerModuleKey],
    [
      sortedTexts(declaration.dimensions),
      declaration.exactLookup,
      declaration.fieldGrantsInexpressible,
      declaration.legalEntityScope,
      declaration.searchable,
    ],
    [fields.title, fields.secondary, fields.body, fields.identifiers],
    listRead === undefined
      ? null
      : [
          listRead.readKey,
          canonicalAccessDeclaration(listRead.accessDeclaration),
          listRead.accessFieldGroups
            .toSorted((left, right) => compareCoreSearchText(left.key, right.key))
            .map(canonicalAccessFieldGroup),
          listRead.fieldGates
            .map(({ field, gates }) => [field, sortedTexts(gates)] as const)
            .toSorted(([left], [right]) => compareCoreSearchText(left, right)),
          ...(listRead.legalEntityScope === undefined ? [] : [listRead.legalEntityScope]),
        ],
    ...(ownerVisibility === undefined ? [] : [[ownerVisibility.sqlFunction]]),
    ...(relations === undefined ? [] : [['relations', sortedTexts(relations.map(coreSearchStaffUnitKey))]]),
  ]);

/**
 * One unit a reconciliation left without a serving epoch, with the registration and the incarnation
 * it must be rebuilt under: with the tenant and the corpus generation, the idempotent identity of
 * the durable rebuild work its owner performs (begin, backfill from authoritative pages, flip). A
 * repeated reconciliation names the same target; a withdrawn and readmitted unit is another
 * incarnation, so even an identical registration names new work. Work whose incarnation is no
 * longer current does nothing.
 */
export interface CoreSearchStaffRebuildTarget {
  /**
   * The persisted identity of this incarnation of the unit (the unit row id, canonical decimal
   * text), never used again by another incarnation of it.
   */
  readonly incarnation: string;
  readonly registrationFingerprint: string;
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
 *   refuses. A provisioned unit with neither epoch stores nothing and answers `applied: false`
 *   (unlike an unprovisioned one, `CoreSearchStaffNotProvisioned`): the provisioning that left it
 *   unserved recorded its rebuild (`CoreSearchStaffRebuildTarget`), and that rebuild reads the
 *   owner afterwards. It never fails the owner's transaction.
 * - A backfill (`rebuildEpoch` present, upserts only) runs under a tenant-wide scope, must name
 *   exactly the unit's building epoch and is applied to that epoch only. It never replaces an entry
 *   or tombstone of an equal or higher version there and answers `applied: false`; an equal version
 *   with different content (compared without `rebuildEpoch`) is invalid.
 * - Company authority is judged before any version. Every write names the owner of its resource
 *   (`legalEntityId`; absent: owned by the tenant, never unknown), fitting the unit's company scope:
 *   a `required` unit names a company, a `forbidden` one none, an `optional` one the attribution of
 *   the record (for a tombstone, the record's last attribution, captured in the owner's business
 *   transaction). A company-selected scope writes only its own company's or tenant-owned resources,
 *   and only over stored entries and tombstones of its own company or of the tenant: a stored
 *   resource keeps its owner after deletion, so no company takes over a foreign resource by a
 *   higher version. A tombstone must name exactly the stored owner of the resource in every target
 *   epoch (the serving one included when the building one holds nothing yet); only a tenant-wide
 *   upsert reassigns a resource to another owner.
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
    legalEntityId: Schema.optionalKey(StaffLegalEntityIdSchema),
    resourceId: staffResourceId,
    unit: CoreSearchStaffUnitSchema,
    version: CoreSearchPositiveBigintSchema,
  }),
]);
export type CoreSearchStaffEntryWrite = typeof CoreSearchStaffEntryWriteSchema.Type;
export type CoreSearchStaffEntryWriteInput = typeof CoreSearchStaffEntryWriteSchema.Encoded;

/**
 * Rebuild of one unit. An epoch is an opaque positive PostgreSQL `bigint` (canonical decimal text):
 * `begin` allocates a building epoch never handed out before, to this or any other unit, whatever
 * happened to it (a replaced, withdrawn or readmitted incarnation, an abandoned build, another
 * corpus generation), so a token of an old incarnation or generation never names a new one; callers
 * use the returned tokens and never compute or predict one. Begin and flip run tenant-wide. `begin` abandons an open building epoch and returns the state; when no epoch is left
 * to allocate it is refused before anything changes. `flip` makes the building epoch the serving
 * epoch by compare-and-set on (`expectedEpoch`, `nextEpoch`). A backfill or flip naming an epoch
 * the unit does not build is refused.
 *
 * An abandoned or flipped-away epoch is logically gone from the commit of the `begin` or `flip` on:
 * no read serves it and no write targets it. Its rows are deleted later, physically and in bounded
 * batches, by the shared runtime's retirement of dead staff epochs; nothing waits for that.
 *
 * `begin-first` opens or resumes the building epoch of a unit that has never served. After any epoch
 * starts serving, the command changes nothing and returns only the serving epoch.
 */
export const CoreSearchStaffEpochCommandSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(['begin', 'begin-first']), unit: CoreSearchStaffUnitSchema }),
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

export interface CoreSearchStaffWriteResult {
  /**
   * False when nothing was stored: an exact replay, a backfill an equal or newer entry supersedes,
   * or a unit with neither a serving nor a building epoch.
   */
  readonly applied: boolean;
}

/**
 * One page of the staff corpus. `unavailableUnits` are the effectively authorized units (in
 * `coreSearchStaffUnitKey` order, once each) that serve nothing yet: no registration, or a
 * registration without a serving epoch. Nothing of a unit outside the effective authorization is
 * named.
 */
export interface CoreSearchStaffPage extends CoreSearchStructuredPage {
  readonly unavailableUnits: readonly CoreSearchStaffUnitInput[];
}

/** Ranked staff references for discovery, without member, code or occurrence details. */
export interface CoreSearchStaffReferencePage extends Omit<CoreSearchStaffPage, 'hits'> {
  readonly references: readonly Pick<CoreSearchProjectionHit, 'ref' | 'title'>[];
}

/** What a staff write or epoch command can fail with. */
export type CoreSearchStaffWriteFailure =
  | CoreSearchProjectionInvalid
  | CoreSearchProjectionUnavailableError
  | CoreSearchStaffNotProvisioned;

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
