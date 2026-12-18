import { STRUCTURED_MAX_PREFILTER_OPERANDS } from './model.ts';
import type { LexemePosition, LexemeVector, TsQueryLexemeNode, TsQueryNode } from './model.ts';

/*
 * PostgreSQL text of the structured engine's own tsvector and tsquery values, and the pure
 * evaluator that gives the answer PostgreSQL gives for `vector @@ query`. The texts are sent as
 * bound parameters and cast (`::tsvector`, `::tsquery`); no text-search configuration is involved.
 *
 * The evaluator follows `TS_execute` and `TS_phrase_execute` (PostgreSQL 13 and later) for the
 * operators the engine uses (`&`, `|`, `<->`, same-position exclusion, prefix, weight restriction):
 * - a lexeme without positions satisfies a weight restriction;
 * - inside a phrase, an operand that is present without positions (a lexeme, any alternative of
 *   an `or`, any lexeme a prefix matches) makes the phrase undecidable, and `@@` reports that as
 *   no match (`TS_EXEC_EMPTY` turns `TS_MAYBE` into `TS_NO` at the top phrase operator).
 */

type ExceptNode = Extract<TsQueryNode, { readonly kind: 'except' }>;
type PhraseAlternative = TsQueryLexemeNode | ExceptNode;

const KIND_AND = 'and';
const KIND_EXCEPT = 'except';
const KIND_FALSE = 'false';
const KIND_LEXEME = 'lexeme';
const KIND_OR = 'or';
const KIND_PHRASE = 'phrase';
const KIND_TRUE = 'true';
const ITEMS_KEY = 'items';

const TRUE_NODE: TsQueryNode = { kind: KIND_TRUE };
const FALSE_NODE: TsQueryNode = { kind: KIND_FALSE };

const QUOTE = "'";
const ESCAPED_QUOTE = "''";
const BACKSLASH = '\\';
const ESCAPED_BACKSLASH = String.raw`\\`;
const AND_OPERATOR = ' & ';
const OR_OPERATOR = ' | ';
const PHRASE_OPERATOR = ' <-> ';
const SAME_POSITION_OPERATOR = ' <0> ';
const NOT_OPERATOR = '!';
const MODIFIER_SEPARATOR = ':';
const PREFIX_MODIFIER = '*';
const POSITION_SEPARATOR = ',';
const LEXEME_SEPARATOR = ' ';
const DEFAULT_WEIGHT = 'D';

/**
 * Lexeme of the two constant queries. No vector lexeme can equal it (every indexed lexeme starts
 * with a namespace character and a colon), and the constant queries do not depend on that: they
 * are a tautology and a contradiction over it.
 */
export const STRUCTURED_CONSTANT_LEXEME = '!';

const quoteLexeme = (text: string): string =>
  `${QUOTE}${text.replaceAll(BACKSLASH, ESCAPED_BACKSLASH).replaceAll(QUOTE, ESCAPED_QUOTE)}${QUOTE}`;

/** The alternatives of one simplified phrase operand. */
const phraseAlternatives = (operand: TsQueryNode): readonly PhraseAlternative[] | undefined => {
  if (operand.kind === KIND_LEXEME || operand.kind === KIND_EXCEPT) {
    return [operand];
  }
  if (operand.kind !== KIND_OR) {
    return undefined;
  }
  const alternatives = operand.items.filter((item) => item.kind === KIND_LEXEME || item.kind === KIND_EXCEPT);
  return alternatives.length === operand.items.length ? alternatives : undefined;
};

/**
 * Operands of a phrase in order; undefined = the phrase is `false`. Every operand is simplified
 * first and classified by what it reduces to: a lexeme, exclusion or alternatives are one operand, a phrase
 * is spliced in, anything else (including `true`, however it was written) makes the phrase `false`.
 */
const phraseSlots = (
  items: readonly TsQueryNode[],
  simplify: (node: TsQueryNode) => TsQueryNode,
): readonly (readonly PhraseAlternative[])[] | undefined => {
  const slots: (readonly PhraseAlternative[])[] = [];
  for (const item of items) {
    const operand = simplify(item);
    // The operands of a simplified phrase are lexemes and alternatives already.
    const parts = operand.kind === KIND_PHRASE ? operand.items : [operand];
    for (const part of parts) {
      const alternatives = phraseAlternatives(part);
      if (alternatives === undefined) {
        return undefined;
      }
      slots.push(alternatives);
    }
  }
  return slots;
};

const alternativesNode = (alternatives: readonly PhraseAlternative[]): TsQueryNode => {
  const [only] = alternatives;
  return alternatives.length === 1 && only !== undefined ? only : { items: alternatives, kind: KIND_OR };
};

const simplifyPhrase = (items: readonly TsQueryNode[], simplify: (node: TsQueryNode) => TsQueryNode): TsQueryNode => {
  const slots = phraseSlots(items, simplify);
  if (slots === undefined) {
    return FALSE_NODE;
  }
  const [only] = slots;
  if (only === undefined) {
    return TRUE_NODE;
  }
  return slots.length === 1 ? alternativesNode(only) : { items: slots.map(alternativesNode), kind: KIND_PHRASE };
};

const simplifyJunction = (
  kind: typeof KIND_AND | typeof KIND_OR,
  items: readonly TsQueryNode[],
  simplify: (node: TsQueryNode) => TsQueryNode,
): TsQueryNode => {
  const neutral = kind === KIND_AND ? KIND_TRUE : KIND_FALSE;
  const flat: TsQueryNode[] = [];
  for (const item of items) {
    const simplified = simplify(item);
    if (simplified.kind === kind) {
      for (const child of simplified.items) {
        flat.push(child);
      }
    } else if (simplified.kind !== neutral) {
      flat.push(simplified);
    }
  }
  const [only] = flat;
  if (only === undefined) {
    return { kind: neutral };
  }
  return flat.length === 1 ? only : { items: flat, kind };
};

/**
 * PostgreSQL keeps the text of every tsquery operand, repeated ones included, followed by one
 * terminator byte, and addresses each by a 20-bit offset; a later operand fails the cast with
 * "value is too big in tsquery". A query whose operand storage is at most this many bytes always
 * casts (the exact PostgreSQL rule tests the offset of the last operand, so it admits slightly
 * more).
 */
export const TSQUERY_MAX_STORAGE_BYTES = 1_048_576;
/** Sums stop here; every operand takes at least its terminator byte, so this also bounds the operand count. */
const BUDGET_SATURATION = TSQUERY_MAX_STORAGE_BYTES + 1;
const TERMINATOR_BYTES = 1;
const CONSTANT_OPERANDS = 2;

const LAST_BMP_POINT = 0xff_ff;
/**
 * UTF-8 bytes of a text as `TextEncoder` writes it (a lone surrogate as U+FFFD, 3 bytes), counted without encoding:
 * every lexeme of every query is measured, so this allocates nothing.
 */
const utf8Bytes = (text: string): number => {
  let bytes = 0;
  for (let at = 0; at < text.length; at += 1) {
    const point = text.codePointAt(at) ?? 0;
    if (point < 0x80) {
      bytes += 1;
    } else if (point < 0x8_00) {
      bytes += 2;
    } else if (point > LAST_BMP_POINT) {
      bytes += 4;
      at += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

/** What the normal form of a node is and costs, without building it. */
export interface TsQuerySummary {
  /** An `or` whose operands are all lexemes or exclusions: valid as one phrase operand. */
  readonly alternativesOnly: boolean;
  readonly kind: TsQueryNode['kind'];
  /** Lexeme operands, saturated at `BUDGET_SATURATION`; zero for a constant. */
  readonly operands: number;
  /** UTF-8 bytes of the unprefixed operand texts, saturated at `BUDGET_SATURATION`. */
  readonly textBytes: number;
}

const TRUE_SUMMARY: TsQuerySummary = { alternativesOnly: false, kind: KIND_TRUE, operands: 0, textBytes: 0 };
const FALSE_SUMMARY: TsQuerySummary = { alternativesOnly: false, kind: KIND_FALSE, operands: 0, textBytes: 0 };

const combineSummaries = (
  kind: TsQueryNode['kind'],
  parts: readonly TsQuerySummary[],
  alternativesOnly: boolean,
): TsQuerySummary => {
  const [only] = parts;
  if (parts.length === 1 && only !== undefined) {
    return only;
  }
  return {
    alternativesOnly,
    kind,
    operands: Math.min(
      BUDGET_SATURATION,
      parts.reduce((total, part) => total + part.operands, 0),
    ),
    textBytes: Math.min(
      BUDGET_SATURATION,
      parts.reduce((total, part) => total + part.textBytes, 0),
    ),
  };
};

const isAlternatives = (summary: TsQuerySummary): boolean =>
  summary.kind === KIND_LEXEME ||
  summary.kind === KIND_EXCEPT ||
  (summary.kind === KIND_OR && summary.alternativesOnly);

const summarizeJunction = (
  kind: typeof KIND_AND | typeof KIND_OR,
  items: readonly TsQueryNode[],
  summarize: (node: TsQueryNode) => TsQuerySummary,
): TsQuerySummary => {
  const absorbing = kind === KIND_AND ? KIND_FALSE : KIND_TRUE;
  const neutral = kind === KIND_AND ? KIND_TRUE : KIND_FALSE;
  const parts: TsQuerySummary[] = [];
  for (const item of items) {
    const summary = summarize(item);
    if (summary.kind === absorbing) {
      return summary;
    }
    if (summary.kind !== neutral) {
      parts.push(summary);
    }
  }
  if (parts.length === 0) {
    return kind === KIND_AND ? TRUE_SUMMARY : FALSE_SUMMARY;
  }
  return combineSummaries(kind, parts, kind === KIND_OR && parts.every(isAlternatives));
};

const summarizePhrase = (
  items: readonly TsQueryNode[],
  summarize: (node: TsQueryNode) => TsQuerySummary,
): TsQuerySummary => {
  const parts = items.map(summarize);
  if (parts.some((part) => part.kind !== KIND_PHRASE && !isAlternatives(part))) {
    return FALSE_SUMMARY;
  }
  return parts.length === 0 ? TRUE_SUMMARY : combineSummaries(KIND_PHRASE, parts, false);
};

/** Summaries of nodes measured so far; a summary never depends on the scope prefix. */
export type TsQuerySummaryCache = Map<TsQueryNode, TsQuerySummary>;

/**
 * Summary of the normal form `simplifyTsQuery` gives, computed once per distinct node object: a
 * graph whose alternatives share a suffix costs its number of nodes, not the size of its expansion.
 */
const summarizeTsQuery = (
  node: TsQueryNode,
  done: TsQuerySummaryCache = new Map<TsQueryNode, TsQuerySummary>(),
): TsQuerySummary => {
  const summarize = (current: TsQueryNode): TsQuerySummary => {
    const known = done.get(current);
    if (known !== undefined) {
      return known;
    }
    let summary: TsQuerySummary;
    if (current.kind === KIND_LEXEME) {
      summary = { alternativesOnly: false, kind: KIND_LEXEME, operands: 1, textBytes: utf8Bytes(current.text) };
    } else if (current.kind === KIND_EXCEPT) {
      summary = combineSummaries(KIND_EXCEPT, [summarize(current.item), ...current.excluded.map(summarize)], false);
    } else if (current.kind === KIND_PHRASE) {
      summary = summarizePhrase(current.items, summarize);
    } else if (current.kind === KIND_AND || current.kind === KIND_OR) {
      summary = summarizeJunction(current.kind, current.items, summarize);
    } else {
      summary = current.kind === KIND_TRUE ? TRUE_SUMMARY : FALSE_SUMMARY;
    }
    done.set(current, summary);
    return summary;
  };
  return summarize(node);
};

/**
 * Normal form shared by the renderer and the evaluator:
 * - `true` and `false` survive only as the whole query (an empty `and` or phrase is `true`, an
 *   empty `or` is `false`);
 * - `and` and `or` have at least two operands and never nest in themselves;
 * - a phrase has at least two operands, each a lexeme, an exclusion or an `or` of those; nested
 *   phrases are spliced in. A phrase operand whose own normal form is anything else (`and`,
 *   `true`, `false`, an `or` that holds an `and` or a phrase) makes the phrase `false`. PostgreSQL
 *   can express some of those shapes; they are outside the engine's contract (a phrase item is a
 *   lexeme, an exclusion or an `or` of those), so the engine never builds them and gives them no meaning.
 *
 * The result does not depend on whether a subtree was simplified before. A node object that
 * occurs several times is simplified once and shared in the result.
 */
export const simplifyTsQuery = (node: TsQueryNode): TsQueryNode => {
  const done = new Map<TsQueryNode, TsQueryNode>();
  const summaries = new Map<TsQueryNode, TsQuerySummary>();
  const summarize = (item: TsQueryNode): TsQuerySummary => summarizeTsQuery(item, summaries);
  const simplify = (current: TsQueryNode): TsQueryNode => {
    if (current.kind !== KIND_AND && current.kind !== KIND_OR && current.kind !== KIND_PHRASE) {
      return current;
    }
    const known = done.get(current);
    if (known !== undefined) {
      return known;
    }
    const summary = summarize(current);
    if (summary.kind === KIND_TRUE || summary.kind === KIND_FALSE) {
      return summary.kind === KIND_TRUE ? TRUE_NODE : FALSE_NODE;
    }
    const simplified =
      current.kind === KIND_PHRASE
        ? simplifyPhrase(current.items, simplify)
        : simplifyJunction(current.kind, current.items, simplify);
    done.set(current, simplified);
    return simplified;
  };
  return simplify(node);
};

/**
 * `node` without its positive prefix operands, in normal form: a prefix lexeme, and an exclusion
 * whose item is one, become `false`; excluded lexemes stay, so an exclusion keeps its meaning. It
 * holds on a vector exactly when `node` holds there through its whole-word operands alone.
 */
export const withoutTsQueryPrefixes = (node: TsQueryNode): TsQueryNode => {
  const strip = (current: TsQueryNode): TsQueryNode => {
    if (current.kind === KIND_LEXEME) {
      return current.prefix ? FALSE_NODE : current;
    }
    if (current.kind === KIND_EXCEPT) {
      return current.item.prefix ? FALSE_NODE : current;
    }
    return ITEMS_KEY in current ? { ...current, items: current.items.map(strip) } : current;
  };
  return simplifyTsQuery(strip(node));
};

/** Cost of `renderTsQuery(node, prefix)` in PostgreSQL's terms. */
export interface TsQueryBudget {
  /** Lexeme operands of the rendered query, repeated ones counted; at most `TSQUERY_MAX_STORAGE_BYTES + 1`. */
  readonly operands: number;
  /**
   * Bytes PostgreSQL stores for the operands: per operand the UTF-8 text with the scope prefix
   * plus one terminator. At most `TSQUERY_MAX_STORAGE_BYTES + 1`, which means "more than the limit".
   */
  readonly storageBytes: number;
}

/**
 * Budget of a query, computed without simplifying or rendering it, in time and memory linear in
 * the number of distinct node objects. The compiler checks it before anything is rendered or
 * evaluated: a query with `storageBytes > TSQUERY_MAX_STORAGE_BYTES` cannot be cast to tsquery
 * and is `LexicalTooComplex`, although `evaluateTsQuery` would still answer.
 */
export const measureTsQuery = (node: TsQueryNode, prefix = '', summaries?: TsQuerySummaryCache): TsQueryBudget => {
  const summary = summarizeTsQuery(node, summaries);
  const constant = summary.kind === KIND_TRUE || summary.kind === KIND_FALSE;
  const operands = constant ? CONSTANT_OPERANDS : summary.operands;
  const textBytes = constant ? CONSTANT_OPERANDS * utf8Bytes(STRUCTURED_CONSTANT_LEXEME) : summary.textBytes;
  return {
    operands,
    storageBytes: Math.min(BUDGET_SATURATION, textBytes + operands * (utf8Bytes(prefix) + TERMINATOR_BYTES)),
  };
};

/**
 * Number of lexeme operands of the rendered query (the unit of the prefilter cap), counted without
 * building the query. Saturates at `STRUCTURED_MAX_PREFILTER_OPERANDS + 1`.
 */
export const countTsQueryOperands = (node: TsQueryNode): number =>
  Math.min(STRUCTURED_MAX_PREFILTER_OPERANDS + 1, measureTsQuery(node).operands);

const renderLexeme = (node: TsQueryLexemeNode, prefix: string, weights = node.weights ?? ''): string => {
  const modifiers = `${node.prefix ? PREFIX_MODIFIER : ''}${weights}`;
  const quoted = quoteLexeme(`${prefix}${node.text}`);
  return modifiers === '' ? quoted : `${quoted}${MODIFIER_SEPARATOR}${modifiers}`;
};

const renderConstant = (value: boolean, prefix: string): string => {
  const lexeme = quoteLexeme(`${prefix}${STRUCTURED_CONSTANT_LEXEME}`);
  return `${lexeme}${value ? OR_OPERATOR : AND_OPERATOR}${NOT_OPERATOR}${lexeme}`;
};

const renderSimplified = (node: TsQueryNode, prefix: string): string => {
  if (node.kind === KIND_LEXEME) {
    return renderLexeme(node, prefix);
  }
  if (node.kind === KIND_EXCEPT) {
    const excluded = node.excluded.map((item) => renderLexeme(item, prefix, '')).join(OR_OPERATOR);
    return `( ${renderLexeme(node.item, prefix)}${SAME_POSITION_OPERATOR}${NOT_OPERATOR}( ${excluded} ) )`;
  }
  if (!(ITEMS_KEY in node)) {
    return renderConstant(node.kind === KIND_TRUE, prefix);
  }
  // `<->` binds tighter than `&`, which binds tighter than `|`: only an `or` operand needs parentheses.
  const operand = (item: TsQueryNode): string =>
    item.kind === KIND_OR && node.kind !== KIND_OR
      ? `( ${renderSimplified(item, prefix)} )`
      : renderSimplified(item, prefix);
  const operators = { [KIND_AND]: AND_OPERATOR, [KIND_OR]: OR_OPERATOR, [KIND_PHRASE]: PHRASE_OPERATOR } as const;
  return node.items.map(operand).join(operators[node.kind]);
};

/**
 * tsquery text of a query. `prefix` (the scope prefix of the full vector) is put in front of every
 * lexeme. Every lexeme is quoted with `'` and `\` doubled; a prefix lexeme carries `:*`, a weight
 * restriction its classes (`:A`, `:*AB`). The constant `true` renders as a tautology and `false`
 * as a contradiction over `STRUCTURED_CONSTANT_LEXEME`, because tsquery has no constants; a
 * caller that can skip the statement checks `simplifyTsQuery(node).kind` instead. The text is as
 * large as the expanded query: check `measureTsQuery` first.
 */
export const renderTsQuery = (node: TsQueryNode, prefix = ''): string =>
  renderSimplified(simplifyTsQuery(node), prefix);

const renderPosition = (position: LexemePosition): string =>
  `${position.position}${position.weight === DEFAULT_WEIGHT ? '' : position.weight}`;

/**
 * tsvector text of a vector. `prefix` is put in front of every lexeme. A lexeme with an empty
 * position list is rendered without positions; weight D is PostgreSQL's default and is omitted.
 */
export const renderTsVector = (vector: LexemeVector, prefix = ''): string =>
  Array.from(vector, ([lexeme, positions]) => {
    const quoted = quoteLexeme(`${prefix}${lexeme}`);
    return positions.length === 0
      ? quoted
      : `${quoted}${MODIFIER_SEPARATOR}${positions.map(renderPosition).join(POSITION_SEPARATOR)}`;
  }).join(LEXEME_SEPARATOR);

const positionAllowed = (node: TsQueryLexemeNode, position: LexemePosition): boolean =>
  node.weights === undefined || node.weights.includes(position.weight);

/** A lexeme without positions satisfies every weight restriction, as in PostgreSQL. */
const entryAllowed = (node: TsQueryLexemeNode, positions: readonly LexemePosition[]): boolean =>
  positions.length === 0 || positions.some((position) => positionAllowed(node, position));

/** Position lists of the vector lexemes the operand matches. */
const matchedEntries = (node: TsQueryLexemeNode, vector: LexemeVector): readonly (readonly LexemePosition[])[] => {
  if (!node.prefix) {
    const positions = vector.get(node.text);
    return positions !== undefined && entryAllowed(node, positions) ? [positions] : [];
  }
  const entries: (readonly LexemePosition[])[] = [];
  for (const [lexeme, positions] of vector) {
    if (lexeme.startsWith(node.text) && entryAllowed(node, positions)) {
      entries.push(positions);
    }
  }
  return entries;
};

/** Undefined means a matched entry is positionless and the positional result is unknown. */
const lexemeOccurrence = (node: TsQueryLexemeNode, vector: LexemeVector): Set<number> | undefined => {
  const positions = new Set<number>();
  for (const entry of matchedEntries(node, vector)) {
    if (entry.length === 0) {
      return undefined;
    }
    for (const position of entry) {
      if (positionAllowed(node, position)) {
        positions.add(position.position);
      }
    }
  }
  return positions;
};

const exceptOccurrence = (node: ExceptNode, vector: LexemeVector): ReadonlySet<number> | undefined => {
  const positions = lexemeOccurrence(node.item, vector);
  // PostgreSQL evaluates the left side of <0> first and stops on a non-match.
  if (positions === undefined || positions.size === 0) {
    return positions;
  }
  for (const { prefix, text } of node.excluded) {
    const excluded = lexemeOccurrence({ kind: KIND_LEXEME, prefix, text }, vector);
    if (excluded === undefined) {
      return undefined;
    }
    for (const position of excluded) {
      positions.delete(position);
    }
  }
  return positions;
};

const slotOccurrence = (item: TsQueryNode, vector: LexemeVector): ReadonlySet<number> | undefined => {
  const positions = new Set<number>();
  for (const alternative of phraseAlternatives(item) ?? []) {
    const occurrence =
      alternative.kind === KIND_EXCEPT ? exceptOccurrence(alternative, vector) : lexemeOccurrence(alternative, vector);
    if (occurrence === undefined) {
      return undefined;
    }
    for (const position of occurrence) {
      positions.add(position);
    }
  }
  return positions;
};

/**
 * Left to right as PostgreSQL nests `a <-> b <-> c`: `(a <-> b) <-> c`, distance one each. An
 * operand that is absent or present without positions makes the phrase no match.
 */
const evaluatePhrase = (items: readonly TsQueryNode[], vector: LexemeVector): boolean => {
  let current: ReadonlySet<number> | undefined;
  for (const item of items) {
    const occurrence = slotOccurrence(item, vector);
    if (occurrence === undefined) {
      return false;
    }
    const previous = current;
    const adjacent =
      previous === undefined ? occurrence : new Set([...occurrence].filter((position) => previous.has(position - 1)));
    if (adjacent.size === 0) {
      return false;
    }
    current = adjacent;
  }
  return true;
};

const evaluateSimplified = (node: TsQueryNode, vector: LexemeVector): boolean => {
  if (node.kind === KIND_LEXEME) {
    return matchedEntries(node, vector).length > 0;
  }
  if (node.kind === KIND_EXCEPT) {
    return (exceptOccurrence(node, vector)?.size ?? 0) > 0;
  }
  if (!(ITEMS_KEY in node)) {
    return node.kind === KIND_TRUE;
  }
  if (node.kind === KIND_PHRASE) {
    return evaluatePhrase(node.items, vector);
  }
  return node.kind === KIND_AND
    ? node.items.every((item) => evaluateSimplified(item, vector))
    : node.items.some((item) => evaluateSimplified(item, vector));
};

/**
 * The value of `renderTsVector(vector, p)::tsvector @@ renderTsQuery(node, p)::tsquery` for any
 * prefix `p`, computed without PostgreSQL. The vector respects the builder caps (positions up to
 * 16,383, at most 256 per lexeme), so no clamping is modelled.
 */
export const evaluateTsQuery = (node: TsQueryNode, vector: LexemeVector): boolean =>
  evaluateSimplified(simplifyTsQuery(node), vector);

/**
 * `evaluateTsQuery` of a node already in normal form (a `simplifyTsQuery` result, as every compiled leaf is): a page
 * evaluates the same leaves against every hit's spans and members, so they are simplified once, when compiled.
 */
export const evaluateNormalTsQuery = (node: TsQueryNode, vector: LexemeVector): boolean =>
  evaluateSimplified(node, vector);

/** The lexeme texts of queries, once each: exact operands and prefix operands. */
export interface TsQueryOperandTexts {
  readonly exact: readonly string[];
  readonly prefixes: readonly string[];
}

/**
 * Every lexeme operand of the queries, positive or excluded, without weight restriction: the
 * lexemes, the items and the excluded lexemes of exclusions and every phrase operand. A vector
 * restricted to the lexemes these texts match gives every one of the queries the answer the whole
 * vector gives, so evidence reads only those lexemes.
 */
/** Every lexeme operand of one node, positive or excluded, in node order. */
const operandLexemes = (node: TsQueryNode): readonly TsQueryLexemeNode[] => {
  if (node.kind === KIND_LEXEME) {
    return [node];
  }
  if (node.kind === KIND_EXCEPT) {
    return [node.item, ...node.excluded];
  }
  return ITEMS_KEY in node ? node.items.flatMap(operandLexemes) : [];
};

export const tsQueryOperandTexts = (nodes: readonly TsQueryNode[]): TsQueryOperandTexts => {
  const operands = nodes.flatMap(operandLexemes);
  return {
    exact: [...new Set(operands.flatMap(({ prefix, text }) => (prefix ? [] : [text])))],
    prefixes: [...new Set(operands.flatMap(({ prefix, text }) => (prefix ? [text] : [])))],
  };
};

/** The exclusions a positional node holds: itself, or the alternatives of its phrase slots. */
export const tsQueryExclusions = (node: TsQueryNode): readonly ExceptNode[] => {
  if (node.kind === KIND_EXCEPT) {
    return [node];
  }
  return ITEMS_KEY in node ? node.items.flatMap(tsQueryExclusions) : [];
};

/**
 * A candidate superset of a query over segmented vectors, as a set expression over lookups of
 * single lexemes (each lexeme without weight restriction): `and` intersects, `or` unites, a phrase
 * needs every operand, an exclusion its item. `all` stands for every segmented entry (no lexeme
 * narrows it) and `none` for no entry. The lookups of one `or` of lexemes are one lookup.
 */
export type TsQuerySegmentPlan<Relation> =
  | { readonly kind: 'all' }
  | { readonly kind: 'none' }
  | { readonly kind: 'set'; readonly set: Relation };

/** A lexeme lookup operand: the lexeme without its weight restriction. */
const bareLexeme = ({ prefix, text }: TsQueryLexemeNode): TsQueryLexemeNode => ({ kind: KIND_LEXEME, prefix, text });

export const planTsQuerySegments = <Relation>(
  node: TsQueryNode,
  operations: {
    readonly intersect: (sets: readonly Relation[]) => Relation;
    readonly lookup: (query: TsQueryNode) => Relation;
    readonly unite: (sets: readonly Relation[]) => Relation;
  },
): TsQuerySegmentPlan<Relation> => {
  const ALL: TsQuerySegmentPlan<Relation> = { kind: 'all' };
  const NONE: TsQuerySegmentPlan<Relation> = { kind: 'none' };
  const required = (items: readonly TsQuerySegmentPlan<Relation>[]): TsQuerySegmentPlan<Relation> => {
    if (items.some(({ kind }) => kind === 'none')) {
      return NONE;
    }
    const sets = items.flatMap((item) => (item.kind === 'set' ? [item.set] : []));
    const [only] = sets;
    if (only === undefined) {
      return ALL;
    }
    return { kind: 'set', set: sets.length === 1 ? only : operations.intersect(sets) };
  };
  const plan = (current: TsQueryNode): TsQuerySegmentPlan<Relation> => {
    if (current.kind === KIND_LEXEME || current.kind === KIND_EXCEPT) {
      return { kind: 'set', set: operations.lookup(bareLexeme(current.kind === KIND_LEXEME ? current : current.item)) };
    }
    if (!(ITEMS_KEY in current)) {
      return current.kind === KIND_TRUE ? ALL : NONE;
    }
    if (current.kind === KIND_AND || current.kind === KIND_PHRASE) {
      return required(current.items.map(plan));
    }
    const lexemes = current.items.flatMap((item) => (item.kind === KIND_LEXEME ? [bareLexeme(item)] : []));
    if (lexemes.length === current.items.length) {
      return { kind: 'set', set: operations.lookup({ items: lexemes, kind: KIND_OR }) };
    }
    const items = current.items.map(plan);
    if (items.some(({ kind }) => kind === 'all')) {
      return ALL;
    }
    const sets = items.flatMap((item) => (item.kind === 'set' ? [item.set] : []));
    const [only] = sets;
    if (only === undefined) {
      return NONE;
    }
    return { kind: 'set', set: sets.length === 1 ? only : operations.unite(sets) };
  };
  return plan(simplifyTsQuery(node));
};
