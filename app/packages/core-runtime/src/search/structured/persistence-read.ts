import type { SQL } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import { LegalEntityIdSchema } from '../../access/ids.ts';
import type { CoreTransaction } from '../../db/types.ts';
import type { OperationalScope } from '../../operations/context.ts';
import {
  CORE_SEARCH_STAFF_NO_EPOCH,
  coreSearchStaffAuthorizationDigest,
  coreSearchStaffRegisteredAuthorization,
  coreSearchStaffUnitKey,
  decideCoreSearchOccurrences,
  joinCoreSearchVectorSegments,
} from '../foundation/contracts.ts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffReferencePage,
  CoreSearchStaffUnitInput,
} from '../foundation/contracts.ts';
import { CoreSearchProjectionHitSchema } from '../projection.ts';
import type {
  CoreSearchProjectionDocument,
  CoreSearchProjectionHit,
  CoreSearchProjectionUnavailableError,
  CoreSearchStructuredBinding,
} from '../projection.ts';
import { structuredFacetMarkerLexeme, structuredTitleKey } from './build.ts';
import { compileStructuredQuery, finalizeStructuredPrefilter, structuredMarkerFilters } from './compile.ts';
import {
  compareCoreSearchText,
  CORE_SEARCH_WEIGHT_CLASSES,
  CoreSearchModuleIdSchema,
  CoreSearchResourceIdSchema,
  CoreSearchResourceTypeSchema,
  CoreSearchRevisionSchema,
  CoreSearchTenantIdSchema,
  coreSearchStableDigest,
  coreSearchStructuredCursorAfter,
} from './contracts.ts';
import type {
  CoreSearchStructuredCodeMatch,
  CoreSearchStructuredCount,
  CoreSearchStructuredGroupPage,
  CoreSearchStructuredCountBucket,
  CoreSearchStructuredHit,
  CoreSearchStructuredOccurrence,
  CoreSearchStructuredOccurrenceDecision,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageBasis,
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredProfile,
  CoreSearchStructuredReadConstraint,
  CoreSearchStructuredSlotEvidence,
} from './contracts.ts';
import {
  structuredAttestedMembers,
  structuredEvidenceGraph,
  structuredExactTitleBelow,
  structuredMemberContributesText,
  structuredSlotEvidence,
  structuredSpanTexts,
} from './evaluate.ts';
import type { StructuredEvidenceGraph, StructuredSpanTexts } from './evaluate.ts';
import type {
  CompiledStructuredQuery,
  LexemePosition,
  LexemeVector,
  MorphologyLexicon,
  ResolvedCountRequest,
  StructuredCompiledEdge,
  StructuredRoleSpan,
  TsQueryNode,
  TypoCandidateSource,
} from './model.ts';
import {
  distinctTexts,
  executeStructured,
  lookupStructuredKeys,
  structuredInvalid,
  structuredPrivateUnavailable,
  structuredRowsDecoder,
  structuredUnavailable,
} from './persistence.ts';
import type { StructuredScope } from './persistence.ts';
import {
  STRUCTURED_HIDDEN_CLASS_BITS,
  STRUCTURED_HIDDEN_TITLE_BIT,
  STRUCTURED_KEY_KIND_NUMBER,
  STRUCTURED_KEY_KIND_TERM,
  structuredPublicResourcesStatement,
  structuredStaffTypoFrequencyStatement,
  structuredStaffTypoTermsStatement,
  structuredStaffUnitsStatement,
  structuredGroupTypoLookupStatement,
  structuredStaffVisibleKeysStatement,
  structuredTypoLookupStatement,
} from './sql/candidates.ts';
import type {
  StructuredSqlAuthorizedUnit,
  StructuredSqlPlan,
  StructuredSqlScope,
  StructuredSqlVisibility,
} from './sql/candidates.ts';
import { structuredCountColumn } from './sql/counts.ts';
import {
  structuredGroupPagesStatement,
  structuredHitMetric,
  structuredPageDetailsStatement,
  structuredPageStatement,
  structuredTierPriorities,
} from './sql/order.ts';
import { structuredSelectorValueKeys } from './sql/paths.ts';
import { structuredGroupFenceStatement, structuredRoleSpansOf } from './sql/write.ts';
import type { StructuredUnitColumns } from './sql/write.ts';
import { evaluateNormalTsQuery, withoutTsQueryPrefixes } from './tsquery.ts';

/*
 * The read half of the structured index: one page of a scope inside the caller's REPEATABLE READ
 * transaction, and the decoding of its hits and counts. The typo lookup, the dictionary lookups,
 * the page statement (hits, total and counts over the complete visible population) and the details
 * statement (members, codes, vectors and occurrence rows of the page rows only) all read one
 * snapshot. Slot and occurrence evidence are decided here, by the rules of the reference evaluator
 * (`evaluate.ts`), on what the details statement returned; occurrence evidence is decided over all
 * qualifying occurrences of the hit.
 *
 * Two corpus kinds are read: a public slice generation (its basis is the active and invalidation
 * revision of the unit) and a staff corpus (its basis binds the caller's authorization and the
 * serving epoch of every authorized unit, and the caller's visibility is applied before matching,
 * typo statistics, ordering, counting and limiting). No query text reaches an error.
 */

const TERMS = 'terms';
const RANGE = 'range';
const METRIC_RANGE = 'metric-range';
const FIELD = 'field';
const CODE = 'code';
const CONTINUATION_REASON = 'Core Search continuation belongs to a changed projection generation or request';
const UNSCORED_WEIGHT: LexemePosition['weight'] = 'D';

const decodePublicResources = structuredRowsDecoder(
  Schema.Struct({ approved: Schema.Boolean, approved_ids: Schema.Array(Schema.String.check(Schema.isUUID())) }),
);

export const verifyStructuredPublicResources = Effect.fnUntraced(function* verifyStructuredPublicResources(
  transaction: CoreTransaction,
  scope: StructuredScope,
  { publishedResourceIds, resourceIds }: CoreSearchStructuredReadConstraint,
) {
  const [corpus] = yield* executeStructured(
    transaction,
    structuredPublicResourcesStatement(scope, publishedResourceIds, resourceIds),
  ).pipe(Effect.flatMap(decodePublicResources));
  if (corpus?.approved !== true || corpus.approved_ids.length !== resourceIds.length) {
    return yield* structuredUnavailable();
  }
  return { ...scope, approvedEntryIds: corpus.approved_ids };
});

const decodeTypoLookupRows = structuredRowsDecoder(
  Schema.Struct({ doc_frequency: Schema.Number, term: Schema.String }),
);
const decodeTypoTermRows = structuredRowsDecoder(Schema.Struct({ term: Schema.String }));
const decodeVisibleKeyRows = structuredRowsDecoder(Schema.Struct({ key_id: Schema.Number }));
const decodeUnitRows = structuredRowsDecoder(
  Schema.Struct({
    registration_fingerprint: Schema.String,
    serving_epoch: CoreSearchRevisionSchema,
    source_module_key: Schema.String,
    source_resource_type: Schema.String,
    writer_module_key: Schema.String,
  }),
);

const WeightSchema = Schema.Literals(CORE_SEARCH_WEIGHT_CLASSES);
const LexemeRowSchema = Schema.Tuple([Schema.String, Schema.Array(Schema.Number), Schema.Array(WeightSchema)]);
const VectorRowSchema = Schema.Struct({ base: Schema.Number, lexemes: Schema.Array(LexemeRowSchema) });
/** The columns of a hit's index row; a structured document never carries a legal entity. */
const DocumentRowSchema = Schema.Struct({
  bodyText: Schema.String,
  facetsJson: Schema.Unknown,
  legalEntityId: Schema.OptionFromNullOr(LegalEntityIdSchema),
  projectionVersion: CoreSearchRevisionSchema,
  sourceModuleKey: CoreSearchModuleIdSchema,
  sourceResourceId: CoreSearchResourceIdSchema,
  sourceResourceType: CoreSearchResourceTypeSchema,
  tenantId: CoreSearchTenantIdSchema,
  title: Schema.String,
  writerModuleKey: CoreSearchModuleIdSchema,
});
const StaffDocumentRowSchema = Schema.Struct({
  moduleId: CoreSearchModuleIdSchema,
  resourceId: CoreSearchResourceIdSchema,
  resourceType: CoreSearchResourceTypeSchema,
  sourceRevision: Schema.OptionFromNullOr(Schema.String),
  title: Schema.String,
});
/** `search_structured_entries.entry_id` of a page row. */
const StructuredEntryIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('StructuredEntryId'));
const CodeStateSchema = Schema.Literals(['current', 'historical']);
const HitRowSchema = Schema.Struct({
  document: Schema.Unknown,
  entryId: StructuredEntryIdSchema,
  hidden: Schema.Number,
  metric: Schema.OptionFromNullOr(Schema.String),
  pinned: Schema.Boolean,
  protected: Schema.Boolean,
  textLevel: Schema.OptionFromNullOr(Schema.Number),
  tierPosition: Schema.OptionFromNullOr(Schema.Number),
});
const PageRowSchema = Schema.Struct({
  anchored: Schema.OptionFromNullOr(Schema.Number),
  hits: Schema.Array(HitRowSchema),
  total: Schema.OptionFromNullOr(Schema.Number),
});
const CountColumnsSchema = Schema.Record(Schema.String, Schema.Unknown);
const TermsCountRowSchema = Schema.Array(Schema.Tuple([Schema.String, Schema.Number]));
const RangeCountRowSchema = Schema.Struct({
  buckets: Schema.Number.pipe(Schema.Array, Schema.OptionFromNullOr),
  max: Schema.OptionFromNullOr(Schema.String),
  min: Schema.OptionFromNullOr(Schema.String),
});
const OccurrenceRowSchema = Schema.Struct({
  codeKind: Schema.OptionFromNullOr(Schema.String),
  codeState: Schema.OptionFromNullOr(CodeStateSchema),
  codeTarget: Schema.OptionFromNullOr(Schema.String),
  codeValue: Schema.OptionFromNullOr(Schema.String),
  displayGranted: Schema.Boolean,
  fact: Schema.String,
  factRevision: Schema.String,
  fieldLevel: Schema.OptionFromNullOr(Schema.Literals(['member', 'product'])),
  fieldRole: Schema.OptionFromNullOr(Schema.String),
  fieldSlot: Schema.OptionFromNullOr(Schema.Number),
  locale: Schema.OptionFromNullOr(Schema.String),
  locus: Schema.OptionFromNullOr(Schema.String),
  matchGranted: Schema.Boolean,
  memberFrom: Schema.Number,
  memberTo: Schema.Number,
  ordinal: Schema.Number,
  positionFrom: Schema.OptionFromNullOr(Schema.Number),
  positionTo: Schema.OptionFromNullOr(Schema.Number),
  targetKind: Schema.Literals([FIELD, CODE]),
});
const DetailsRowSchema = Schema.Struct({
  /** Present exactly when the request includes adjustments (`structuredPageDetailsStatement`). */
  adjustments: Schema.Number.pipe(Schema.Array, Schema.optionalKey),
  codeOccurrences: Schema.Boolean,
  codePrefix: Schema.Boolean,
  codes: Schema.Array(
    Schema.Tuple([Schema.String, Schema.OptionFromNullOr(Schema.String), CodeStateSchema, Schema.String]),
  ),
  document: Schema.Array(VectorRowSchema),
  documentSpans: Schema.Array(Schema.Number),
  entryId: StructuredEntryIdSchema,
  evidence: Schema.OptionFromNullOr(Schema.Struct({ bits: Schema.Array(Schema.Boolean), ordinal: Schema.Number })),
  matchedMembers: Schema.Array(Schema.String),
  members: Schema.Array(
    Schema.Struct({
      bits: Schema.Array(Schema.Boolean),
      key: Schema.OptionFromNullOr(Schema.String),
      ordinal: Schema.Number,
      spans: Schema.Array(Schema.Number),
      vectors: Schema.Array(VectorRowSchema),
    }),
  ),
  occurrenceRoles: Schema.Array(Schema.String),
  occurrences: Schema.Array(OccurrenceRowSchema),
});
const DetailsStatementRowSchema = Schema.Struct({ details: Schema.Array(DetailsRowSchema) });

type HitRow = typeof HitRowSchema.Type;
type DetailsRow = typeof DetailsRowSchema.Type;
type VectorRow = typeof VectorRowSchema.Type;
type OccurrenceRow = typeof OccurrenceRowSchema.Type;
type RangeCountRow = typeof RangeCountRowSchema.Type;
/** The columns of a hit's index row the Core Search store decodes its document from. */
export type StructuredHitDocumentRow = typeof DocumentRowSchema.Type;

const decodePageRow = Schema.decodeUnknownEffect(PageRowSchema);
const decodeCountColumns = Schema.decodeUnknownEffect(CountColumnsSchema);
const decodeTermsCount = Schema.decodeUnknownEffect(TermsCountRowSchema);
const decodeRangeCount = Schema.decodeUnknownEffect(RangeCountRowSchema);
const decodeDocumentRow = Schema.decodeUnknownEffect(DocumentRowSchema);
const decodeStaffDocumentRow = Schema.decodeUnknownEffect(StaffDocumentRowSchema);
const decodeProjectionHit = Schema.decodeUnknownEffect(CoreSearchProjectionHitSchema);
const decodeDetailsRows = structuredRowsDecoder(DetailsStatementRowSchema);

type MutableDocumentHit = { -readonly [Key in keyof CoreSearchProjectionHit]: CoreSearchProjectionHit[Key] };
type EncodedHit = typeof CoreSearchProjectionHitSchema.Encoded;
type MutableEncodedHit = { -readonly [Key in keyof EncodedHit]: EncodedHit[Key] };
type MutableHit = { -readonly [Key in keyof CoreSearchStructuredHit]: CoreSearchStructuredHit[Key] };
type MutablePage = { -readonly [Key in keyof CoreSearchStructuredPage]: CoreSearchStructuredPage[Key] };
type MutableBucket = { -readonly [Key in keyof CoreSearchStructuredCountBucket]: CoreSearchStructuredCountBucket[Key] };
type MutableOccurrence = {
  -readonly [Key in keyof CoreSearchStructuredOccurrence]: CoreSearchStructuredOccurrence[Key];
};
type RangeCount = Extract<CoreSearchStructuredCount, { readonly kind: 'range' }>;
type MetricCount = Extract<CoreSearchStructuredCount, { readonly kind: 'metric-range' }>;
type MutableRangeCount = { -readonly [Key in keyof RangeCount]: RangeCount[Key] };
type MutableMetricCount = { -readonly [Key in keyof MetricCount]: MetricCount[Key] };
type FieldTarget = Extract<CoreSearchStructuredOccurrence['target'], { readonly kind: 'field' }>;

/** The hit of a stored document: the same public parts the index builder puts on its hit. */
const hitDocument = (document: CoreSearchProjectionDocument): CoreSearchProjectionHit => {
  const hit: MutableDocumentHit = {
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

/* Caller view and vectors --------------------------------------------------------------------- */

/** Whether a mask of distinct powers of two holds `bit`. */
const hasBit = (mask: number, bit: number): boolean => Math.floor(mask / bit) % 2 === 1;

/** The profile roles the caller sees in an entry with hidden mask `hidden`. */
const visibleRolesOf = (profile: CoreSearchStructuredProfile, hidden: number): ReadonlySet<string> =>
  new Set(
    profile.roles.flatMap(({ key, weightClass }) =>
      hasBit(hidden, STRUCTURED_HIDDEN_CLASS_BITS[weightClass]) ? [] : [key],
    ),
  );

const vectorOf = (rows: readonly VectorRow[]): LexemeVector =>
  joinCoreSearchVectorSegments(
    rows.map(({ base, lexemes }, ordinal) => ({
      base,
      ordinal,
      vector: new Map(
        lexemes.map(([lexeme, positions, weights]) => [
          lexeme,
          positions.map((position, index): LexemePosition => ({ position, weight: weights[index] ?? UNSCORED_WEIGHT })),
        ]),
      ),
    })),
  );

/** The role spans of stored triples the caller sees; undefined when the triples are not whole. */
const visibleSpansOf = (
  triples: readonly number[],
  roles: readonly string[],
  visible: ReadonlySet<string>,
): readonly StructuredRoleSpan[] | undefined =>
  Option.fromNullishOr(structuredRoleSpansOf(triples, roles)).pipe(
    Option.map((spans) => spans.filter(({ role }) => visible.has(role))),
    Option.getOrUndefined,
  );

/** The vector restricted to the positions of one span; positionless lexemes belong to no span. */
const withinSpan = (vector: LexemeVector, span: StructuredRoleSpan): LexemeVector => {
  const restricted = new Map<string, readonly LexemePosition[]>();
  for (const [lexeme, positions] of vector) {
    const kept = positions.filter(({ position }) => position >= span.from && position <= span.to);
    if (kept.length > 0) {
      restricted.set(lexeme, kept);
    }
  }
  return restricted;
};

/** One text level as the evidence reads it: its vector and its visible role spans. */
interface TextLevel {
  readonly spans: readonly StructuredRoleSpan[];
  readonly vector: LexemeVector;
}

/** What the evidence of one page hit is decided on. */
interface HitEvidence {
  /**
   * Ordinals of the matched paths a reason may be stated on, ascending: the evidence path and every
   * matched path whose member a field occurrence the caller sees is recorded on. The details
   * statement returns the member text of each (`p.ordinal = ev.ordinal` or a member occurrence).
   */
  readonly candidates: readonly number[];
  readonly compiled: CompiledStructuredQuery;
  readonly document: TextLevel;
  /** The evidence path: its ordinal, leaf bits and member text. */
  readonly evidence: { readonly bits: readonly boolean[]; readonly member: TextLevel | undefined } | undefined;
  /** The member texts the details statement read, by ordinal. */
  readonly members: ReadonlyMap<number, TextLevel>;
  /** The caller's occurrences, or undefined when the entry declares none the caller sees. */
  readonly occurrences: readonly CoreSearchStructuredOccurrence[] | undefined;
  /** Keys of `profile.roles`, in profile order. */
  readonly roles: readonly string[];
}

const occurrenceTarget = (row: OccurrenceRow): Option.Option<CoreSearchStructuredOccurrence['target']> =>
  row.targetKind === FIELD
    ? Option.map(
        Option.all({
          from: row.positionFrom,
          level: row.fieldLevel,
          role: row.fieldRole,
          slot: row.fieldSlot,
          to: row.positionTo,
        }),
        ({ from, level, role, slot, to }): CoreSearchStructuredOccurrence['target'] => ({
          from,
          kind: FIELD,
          level,
          role,
          to,
          value: slot,
        }),
      )
    : Option.map(
        Option.all({ kind: row.codeKind, state: row.codeState, target: row.codeTarget, value: row.codeValue }),
        (code): CoreSearchStructuredOccurrence['target'] => ({ code, kind: CODE }),
      );

const occurrenceOf = (row: OccurrenceRow): Option.Option<CoreSearchStructuredOccurrence> =>
  Option.map(occurrenceTarget(row), (target) => {
    const occurrence: MutableOccurrence = {
      fact: row.fact,
      grants: { display: row.displayGranted, match: row.matchGranted },
      members: { from: row.memberFrom, to: row.memberTo },
      revision: row.factRevision,
      target,
    };
    if (Option.isSome(row.locale)) {
      occurrence.locale = row.locale.value;
    }
    if (Option.isSome(row.locus)) {
      occurrence.locus = row.locus.value;
    }
    return occurrence;
  });

/* Slot and occurrence evidence ---------------------------------------------------------------- */

const edgeLeafHolds = (edge: StructuredCompiledEdge, level: number, holds: (leaf: number) => boolean): boolean => {
  const leaf = edge.leaves[level] ?? null;
  return leaf !== null && holds(leaf);
};

/** The logical span of a field target: its offsets placed on the role span of its level. */
const targetSpan = (spans: readonly StructuredRoleSpan[], target: FieldTarget): StructuredRoleSpan | undefined => {
  const start = spans.find(({ role }) => role === target.role)?.from;
  return start === undefined ? undefined : { from: start + target.from, role: target.role, to: start + target.to };
};

/** The field occurrence holds the leaf inside its span, on the text of its level. */
const occurrenceHolds = (
  evidence: HitEvidence,
  occurrence: CoreSearchStructuredOccurrence,
  target: FieldTarget,
  leaf: TsQueryNode,
): boolean => {
  const text = target.level === 'product' ? evidence.document : evidence.members.get(occurrence.members.from);
  const span = text === undefined ? undefined : targetSpan(text.spans, target);
  return text !== undefined && span !== undefined && evaluateNormalTsQuery(leaf, withinSpan(text.vector, span));
};

/**
 * Slot occurrence evidence, one decision per role in `roles` order: over the field occurrences of
 * that role on every matched path that satisfy `leaf`.
 */
const slotOccurrences = (
  evidence: HitEvidence,
  occurrences: readonly CoreSearchStructuredOccurrence[],
  leaf: TsQueryNode,
  roles: readonly string[],
): readonly CoreSearchStructuredOccurrenceDecision[] => {
  const qualifying = occurrences.flatMap((occurrence) =>
    occurrence.target.kind === FIELD && occurrenceHolds(evidence, occurrence, occurrence.target, leaf)
      ? [{ occurrence, role: occurrence.target.role }]
      : [],
  );
  return roles.map((role) =>
    decideCoreSearchOccurrences(qualifying.flatMap((item) => (item.role === role ? [item.occurrence] : []))),
  );
};

/** The visible text of one level, each role span restricted once; none for a level without text. */
const spanTextsOf = (text: TextLevel | undefined): StructuredSpanTexts =>
  text === undefined ? [] : structuredSpanTexts(text.vector, text.spans);

const edgeEvidence = (
  evidence: HitEvidence,
  graph: StructuredEvidenceGraph,
  edge: StructuredCompiledEdge,
): CoreSearchStructuredSlotEvidence | undefined => {
  const { satisfiedBy } = graph;
  const level = graph.tierFormulas.findIndex((_, index) => edgeLeafHolds(edge, index, graph.holds));
  const leafIndex = edge.leaves[level] ?? null;
  const leaf = leafIndex === null ? undefined : graph.leaves[leafIndex];
  const mechanism = graph.tierFormulas[level]?.mechanism;
  if (leaf === undefined || mechanism === undefined) {
    return undefined;
  }
  const satisfied = satisfiedBy(leaf);
  const roles = evidence.roles.filter((role) => satisfied.has(role));
  const slot = structuredSlotEvidence(edge, mechanism, roles, () => satisfiedBy(withoutTsQueryPrefixes(leaf)));
  return evidence.occurrences === undefined
    ? slot
    : { ...slot, occurrences: slotOccurrences(evidence, evidence.occurrences, leaf, roles) };
};

/**
 * Slot evidence by the rule of `CompiledStructuredQuery.edges`, on the evidence path: from slot 0,
 * the first edge that starts at the current slot, holds at the hit's best lexical level and from
 * whose end the remaining slots can still be covered; stated on the evidence graph
 * (`structuredEvidenceGraph`) over the candidate paths (`HitEvidence.candidates`).
 */
const slotEvidence = (
  evidence: HitEvidence,
  level: number,
): readonly CoreSearchStructuredSlotEvidence[] | undefined => {
  const { compiled } = evidence;
  const path = evidence.evidence;
  if (path === undefined) {
    return undefined;
  }
  const graph = structuredEvidenceGraph(
    compiled,
    spanTextsOf(evidence.document),
    { bits: path.bits, level, member: spanTextsOf(path.member) },
    () => evidence.candidates.map((ordinal) => spanTextsOf(evidence.members.get(ordinal))),
  );
  if (graph === undefined) {
    return undefined;
  }
  const slotCount = compiled.scoreQueries.length;
  const usable = graph.edges.filter((edge) => edge.end > edge.start && edgeLeafHolds(edge, graph.level, graph.holds));
  const coverable = new Set<number>();
  const reaches = (slot: number): boolean => slot >= slotCount || coverable.has(slot);
  let from = slotCount;
  while (from > 0) {
    from -= 1;
    const start = from;
    if (usable.some((edge) => edge.start === start && reaches(edge.end))) {
      coverable.add(start);
    }
  }
  const slots: CoreSearchStructuredSlotEvidence[] = [];
  let slot = 0;
  while (slot < slotCount) {
    const current = slot;
    const edge = usable.find((candidate) => candidate.start === current && reaches(candidate.end));
    const found = edge === undefined ? undefined : edgeEvidence(evidence, graph, edge);
    if (edge === undefined || found === undefined) {
      return undefined;
    }
    slots.push(...Array.from({ length: Math.min(edge.end, slotCount) - current }, () => found));
    slot = edge.end;
  }
  return slots;
};

/* Hits ------------------------------------------------------------------------------------------ */

/** What every hit of one page is assembled with. */
interface HitContext {
  readonly compiled: CompiledStructuredQuery;
  /** The request includes the boosts and buries of each hit. */
  readonly includesAdjustments: boolean;
  readonly profile: CoreSearchStructuredProfile;
  /** Keys of `profile.roles`, in profile order. */
  readonly roles: readonly string[];
}

/** The text level of stored vectors and triples as the caller sees it; undefined when the triples are not whole. */
const textLevelOf = (
  context: HitContext,
  visible: ReadonlySet<string>,
  vectors: readonly VectorRow[],
  triples: readonly number[],
): TextLevel | undefined => {
  const spans = visibleSpansOf(triples, context.roles, visible);
  return spans === undefined ? undefined : { spans, vector: vectorOf(vectors) };
};

const hitEvidenceOf = (context: HitContext, hidden: number, details: DetailsRow): HitEvidence | undefined => {
  const visible = visibleRolesOf(context.profile, hidden);
  const document = textLevelOf(context, visible, details.document, details.documentSpans);
  const members = new Map(
    details.members.flatMap(({ ordinal, spans, vectors }) => {
      const level = textLevelOf(context, visible, vectors, spans);
      return level === undefined ? [] : [[ordinal, level] as const];
    }),
  );
  if (document === undefined || members.size !== details.members.length) {
    return undefined;
  }
  const occurrences = details.occurrences.flatMap((row) =>
    Option.match(occurrenceOf(row), {
      onNone: () => [],
      onSome: (occurrence) =>
        occurrence.target.kind === FIELD && !visible.has(occurrence.target.role) ? [] : [occurrence],
    }),
  );
  const declares = details.codeOccurrences || details.occurrenceRoles.some((role) => visible.has(role));
  const path = Option.getOrUndefined(details.evidence);
  const attested = structuredAttestedMembers(occurrences);
  if ([...attested].some((ordinal) => !members.has(ordinal))) {
    return undefined;
  }
  const candidates = [...new Set([...(path === undefined ? [] : [path.ordinal]), ...attested])].toSorted(
    (left, right) => left - right,
  );
  return {
    candidates,
    compiled: context.compiled,
    document,
    evidence: path === undefined ? undefined : { bits: path.bits, member: members.get(path.ordinal) },
    members,
    occurrences: declares ? occurrences : undefined,
    roles: context.roles,
  };
};

const codeMatchesOf = (details: DetailsRow | undefined): readonly CoreSearchStructuredCodeMatch[] =>
  (details?.codes ?? []).map(([kind, member, state, target]) =>
    Option.match(member, {
      onNone: (): CoreSearchStructuredCodeMatch => ({ kind, state, target }),
      onSome: (key): CoreSearchStructuredCodeMatch => ({ kind, member: key, state, target }),
    }),
  );

/**
 * The exact-title test of a page row the order ranks above its exact title
 * (`structuredExactTitleBelow`), which the page statement therefore never made: the title the
 * caller sees, keyed as it was stored (`structuredTitleKey` of the document title), equals the
 * query key.
 */
const exactTitleHolds = (context: HitContext, row: HitRow, document: CoreSearchProjectionHit): boolean =>
  context.profile.exactTitle &&
  context.compiled.queryKey !== null &&
  !hasBit(row.hidden, STRUCTURED_HIDDEN_TITLE_BIT) &&
  structuredTitleKey(document.title) === context.compiled.queryKey;

/** The tier the order ranked the hit at, and the exact title the page statement left undecided. */
const setTierOf = (context: HitContext, row: HitRow, document: CoreSearchProjectionHit, hit: MutableHit): void => {
  const tier = row.tierPosition.pipe(
    Option.flatMapNullishOr((position) => structuredTierPriorities(context.compiled)[position]),
    Option.getOrUndefined,
  );
  if (tier !== undefined) {
    hit.tier = tier;
  }
  if (structuredExactTitleBelow(context.compiled, tier) && exactTitleHolds(context, row, document)) {
    hit.exactTitle = true;
  }
};

/** The protected tier ranks without adjustments; a read without details ranks without relevance. */
const hitAdjustmentsOf = (row: HitRow, details: DetailsRow | undefined): readonly number[] | undefined =>
  row.protected || details === undefined ? [] : details.adjustments;

const structuredHit = (
  context: HitContext,
  row: HitRow,
  document: CoreSearchProjectionHit,
  details: DetailsRow | undefined,
): Effect.Effect<CoreSearchStructuredHit, CoreSearchProjectionUnavailableError> => {
  const { compiled } = context;
  const hit: MutableHit = {
    codeMatches: codeMatchesOf(details),
    document,
    key: { rowId: row.entryId },
    matchedMembers: details?.matchedMembers ?? [],
    pinned: row.pinned,
    protected: row.protected,
  };
  if (context.includesAdjustments) {
    const applied = hitAdjustmentsOf(row, details);
    if (applied === undefined) {
      return Effect.fail(structuredUnavailable());
    }
    hit.adjustments = applied;
  }
  if (details?.codePrefix === true && hit.codeMatches.length > 0) {
    hit.codePrefix = true;
  }
  const use = structuredHitMetric(compiled);
  if (use !== undefined) {
    hit.metric = Option.match(row.metric, {
      onNone: () => ({ key: use.metric }),
      onSome: (value) => ({ key: use.metric, value }),
    });
  }
  setTierOf(context, row, document, hit);
  if (details === undefined || (compiled.tierFormulas.length === 0 && compiled.codes === undefined)) {
    return Effect.succeed(hit);
  }
  const evidence = hitEvidenceOf(context, row.hidden, details);
  if (evidence === undefined) {
    return Effect.fail(structuredUnavailable());
  }
  if (
    !details.codePrefix &&
    details.members.some(({ bits, key, ordinal }) => {
      const member = evidence.members.get(ordinal);
      return (
        member !== undefined &&
        Option.isSome(key) &&
        bits.length > 0 &&
        hit.codeMatches.some((code) => code.member !== undefined && code.member !== key.value) &&
        structuredMemberContributesText(compiled, bits, member.vector, member.spans)
      );
    })
  ) {
    hit.hasCompetingMemberText = true;
  }
  if (evidence.occurrences !== undefined && hit.codeMatches.length > 0) {
    hit.codeOccurrence = decideCoreSearchOccurrences(
      evidence.occurrences.filter(({ target }) => target.kind === 'code'),
    );
  }
  const level = Option.getOrUndefined(row.textLevel);
  const slots = level === undefined ? undefined : slotEvidence(evidence, level);
  if (slots !== undefined) {
    hit.slots = slots;
  }
  return Effect.succeed(hit);
};

/* Counts ---------------------------------------------------------------------------------------- */

/** Bucket i covers [b(i-1), b(i)); the first is unbounded below and the last unbounded above. */
const bucketsOf = (
  boundaries: readonly string[],
  counts: readonly number[],
): readonly CoreSearchStructuredCountBucket[] =>
  counts.map((count, index) => {
    const bucket: MutableBucket = { count };
    const from = boundaries[index - 1];
    const to = boundaries[index];
    if (from !== undefined) {
      bucket.from = from;
    }
    if (to !== undefined) {
      bucket.to = to;
    }
    return bucket;
  });

/** The extremes and buckets a range row carries, added to the count of its request. */
const withRangeRow = <Count extends MutableMetricCount | MutableRangeCount>(
  count: Count,
  row: RangeCountRow,
  boundaries: readonly string[] | undefined,
): Count => {
  const max = Option.getOrUndefined(row.max);
  const min = Option.getOrUndefined(row.min);
  const buckets = Option.getOrUndefined(row.buckets);
  if (max !== undefined) {
    count.max = max;
  }
  if (min !== undefined) {
    count.min = min;
  }
  if (boundaries !== undefined && buckets !== undefined) {
    count.buckets = bucketsOf(boundaries, buckets);
  }
  return count;
};

const countOf = Effect.fn('CoreSearchStructuredPersistence.countOf')(function* countOf(
  request: ResolvedCountRequest,
  column: typeof Schema.Unknown.Type,
) {
  if (request.kind === TERMS) {
    const pairs = yield* decodeTermsCount(column).pipe(Effect.mapError(structuredPrivateUnavailable));
    const count: CoreSearchStructuredCount = {
      facet: request.facet,
      kind: TERMS,
      values: pairs.map(([value, total]) => ({ count: total, value })),
    };
    return count;
  }
  const row = yield* decodeRangeCount(column).pipe(Effect.mapError(structuredPrivateUnavailable));
  const range: CoreSearchStructuredCount =
    request.kind === RANGE
      ? withRangeRow<MutableRangeCount>({ facet: request.facet, kind: RANGE, unit: request.unit }, row, request.buckets)
      : withRangeRow<MutableMetricCount>({ kind: METRIC_RANGE, metric: request.metric }, row, request.buckets);
  return range;
});

/* Dictionary ------------------------------------------------------------------------------------ */

/** The dictionary ids of everything the compiled request names. */
const requestDictionary = Effect.fn('CoreSearchStructuredPersistence.requestDictionary')(function* requestDictionary(
  transaction: CoreTransaction,
  scope: StructuredSqlScope,
  compiled: CompiledStructuredQuery,
) {
  const selectors = structuredSelectorValueKeys(compiled);
  const named = [...compiled.filters, ...compiled.counts];
  // One snapshot and one connection: the lookups run one after another.
  return yield* Effect.all(
    {
      numberKeyIds: lookupStructuredKeys(
        transaction,
        scope,
        STRUCTURED_KEY_KIND_NUMBER,
        distinctTexts(named.flatMap((use) => (use.kind === RANGE ? [use.facetUnit] : []))),
      ),
      termKeyIds: lookupStructuredKeys(
        transaction,
        scope,
        STRUCTURED_KEY_KIND_TERM,
        distinctTexts([...named.flatMap((use) => (use.kind === TERMS ? (use.valueKeys ?? []) : [])), ...selectors]),
      ),
    },
    { concurrency: 1 },
  );
});

/* The corpus kinds ------------------------------------------------------------------------------ */

/** A public slice generation: its basis is the active and invalidation revision of the unit. */
export interface StructuredPublicCorpus {
  readonly activeRevision: string;
  readonly approvedResourceIds?: readonly string[] | undefined;
  /** `decodeRow` of the Core Search store for the index row of a hit. */
  readonly decodeDocument: (
    row: StructuredHitDocumentRow,
  ) => Effect.Effect<CoreSearchProjectionDocument, CoreSearchProjectionUnavailableError>;
  readonly invalidationRevision: string;
  readonly kind: 'public';
}
/**
 * A staff corpus read under the caller's effective authorization: the caller's authorized unit set
 * already intersected with the scope's legal entity (`coreSearchStaffEffectiveAuthorization`).
 */
export interface StructuredStaffCorpus {
  readonly authorization: CoreSearchStaffAuthorization;
  readonly kind: 'staff';
}

/** Everything one page read needs once the read gate of the unit is open. */
export interface StructuredPageRead {
  readonly binding: CoreSearchStructuredBinding;
  readonly corpus: StructuredPublicCorpus | StructuredStaffCorpus;
  readonly lexicon: MorphologyLexicon | undefined;
  readonly request: CoreSearchStructuredPageRequest;
  readonly scope: OperationalScope;
  readonly structuredScope: StructuredScope;
}

/** One page and, for a staff corpus, the effectively authorized units that serve nothing yet. */
export interface StructuredPageResult {
  readonly page: CoreSearchStructuredPage;
  /** In `coreSearchStaffUnitKey` order, once each; always empty for a public slice. */
  readonly unavailableUnits: readonly CoreSearchStaffUnitInput[];
}

const lexemeNode = (text: string): TsQueryNode => ({ kind: 'lexeme', prefix: false, text });

/**
 * Typo statistics of a staff corpus, in the snapshot of the page: one dictionary discovery of the
 * probe keys (`structuredStaffTypoTermsStatement`, no frequency), then one count of exactly the
 * verified terms over the caller-visible population as the caller sees it
 * (`structuredStaffTypoFrequencyStatement`).
 */
const staffTypoSource = (
  transaction: CoreTransaction,
  plan: Pick<StructuredSqlPlan, 'scope' | 'visibility'>,
  profile: CoreSearchStructuredProfile,
): TypoCandidateSource => {
  const typoRoles = profile.roles.flatMap(({ typo }, index) => (typo ? [index] : []));
  return {
    mode: 'staff',
    source: {
      countVisible: (terms) =>
        executeStructured(transaction, structuredStaffTypoFrequencyStatement(plan, terms, typoRoles)).pipe(
          Effect.flatMap(decodeTypoLookupRows),
          Effect.map((rows) => rows.map((row) => ({ documentFrequency: row.doc_frequency, term: row.term }))),
        ),
      lookupTerms: (keys) =>
        executeStructured(transaction, structuredStaffTypoTermsStatement(plan.scope, keys)).pipe(
          Effect.flatMap(decodeTypoTermRows),
          Effect.map((rows) => rows.map(({ term }) => term)),
        ),
    },
  };
};

const publicTypoSource = (transaction: CoreTransaction, scope: StructuredSqlScope): TypoCandidateSource => ({
  mode: 'public',
  source: {
    lookup: (keys) =>
      executeStructured(transaction, structuredTypoLookupStatement(scope, keys)).pipe(
        Effect.flatMap(decodeTypoLookupRows),
        Effect.map((rows) => rows.map((row) => ({ documentFrequency: row.doc_frequency, term: row.term }))),
      ),
  },
});

/** The caller's authorized units as the population reads them. */
const staffVisibility = (
  authorization: CoreSearchStaffAuthorization,
  principalId: string,
): StructuredSqlVisibility => ({
  units: authorization.units.map((unit) => {
    const authorized: StructuredSqlAuthorizedUnit = {
      hiddenTitle: unit.hiddenTitle,
      hiddenWeightClasses: unit.hiddenWeightClasses,
      legalEntityIds: unit.legalEntityIds,
      predicate: unit.predicate,
      registrationFingerprint: unit.registrationFingerprint,
      tenantWide: unit.tenantWide,
      unit: unit.unit,
      unitKey: coreSearchStaffUnitKey(unit.unit),
    };
    // An owner-checked unit is admitted only through its owner's function, asked for the read's principal.
    return unit.ownerFunction === undefined
      ? authorized
      : { ...authorized, owner: { principalId, sqlFunction: unit.ownerFunction } };
  }),
});

/**
 * The registered units of a staff corpus scope in the snapshot of the page: the decisions they
 * serve (`coreSearchStaffRegisteredAuthorization` of the effective authorization: only those taken
 * under a unit's current registration fingerprint) and the serving epoch of each authorized unit
 * that serves them (`0` for a unit that serves none). Read before anything else of the page, so no
 * statistic, hit or count reads a unit for a decision taken under another registration.
 */
const staffRegistrations = Effect.fn('CoreSearchStructuredPersistence.staffRegistrations')(function* staffRegistrations(
  transaction: CoreTransaction,
  scope: StructuredScope,
  authorization: CoreSearchStaffAuthorization,
) {
  const rows = yield* executeStructured(transaction, structuredStaffUnitsStatement(scope)).pipe(
    Effect.flatMap(decodeUnitRows),
  );
  const registered = rows.map((row) => ({
    fingerprint: row.registration_fingerprint,
    servingEpoch: row.serving_epoch,
    unitKey: coreSearchStaffUnitKey({
      moduleId: row.source_module_key,
      resourceType: row.source_resource_type,
      writerModuleKey: row.writer_module_key,
    }),
  }));
  const servable = coreSearchStaffRegisteredAuthorization(
    authorization,
    new Map(registered.map(({ fingerprint, unitKey }) => [unitKey, fingerprint])),
  );
  const servableUnits = new Set(servable.units.map(({ unit }) => coreSearchStaffUnitKey(unit)));
  const servingEpochs: ReadonlyMap<string, string> = new Map(
    registered.flatMap(({ servingEpoch, unitKey }): [string, string][] =>
      servableUnits.has(unitKey) ? [[unitKey, servingEpoch]] : [],
    ),
  );
  return { servable, servingEpochs };
});

/**
 * The basis of a staff page and its unavailable units: no generation revisions; the fingerprint
 * binds the request, the effective authorization and the serving epoch of every authorized unit
 * (`0` for a unit that serves the caller nothing), read in the snapshot of the page. An authorized
 * unit the corpus does not register, registers under another registration than the decision, or
 * registers without a serving epoch, serves nothing yet.
 */
const staffBasis = (
  scope: StructuredScope,
  compiled: CompiledStructuredQuery,
  authorization: CoreSearchStaffAuthorization,
  servingEpochs: ReadonlyMap<string, string>,
) => {
  const authorized = [...new Map(authorization.units.map(({ unit }) => [coreSearchStaffUnitKey(unit), unit]))].toSorted(
    ([left], [right]) => compareCoreSearchText(left, right),
  );
  const servingOf = (unitKey: string): string => servingEpochs.get(unitKey) ?? CORE_SEARCH_STAFF_NO_EPOCH;
  const basis: CoreSearchStructuredPageBasis = {
    activeRevision: CORE_SEARCH_STAFF_NO_EPOCH,
    fingerprint: coreSearchStableDigest([
      compiled.fingerprint,
      coreSearchStaffAuthorizationDigest(authorization),
      authorized.map(([unitKey]) => [unitKey, servingOf(unitKey)]),
    ]),
    invalidationRevision: CORE_SEARCH_STAFF_NO_EPOCH,
    scopeId: scope.scopeId,
  };
  const unavailableUnits = authorized.flatMap(([unitKey, unit]): CoreSearchStaffUnitInput[] =>
    servingOf(unitKey) === CORE_SEARCH_STAFF_NO_EPOCH
      ? [{ moduleId: unit.moduleId, resourceType: unit.resourceType, writerModuleKey: unit.writerModuleKey }]
      : [],
  );
  return { basis, unavailableUnits };
};

/** A continuation continues only the page basis it was issued for. */
const continuationFits = (
  basis: CoreSearchStructuredPageBasis,
  after: NonNullable<CoreSearchStructuredPageRequest['after']>,
): boolean =>
  after.activeRevision === basis.activeRevision &&
  after.fingerprint === basis.fingerprint &&
  after.invalidationRevision === basis.invalidationRevision &&
  after.scopeId === basis.scopeId;

/** The hit document of a page row: the decoded index row, or the staff entry the caller sees. */
const hitDocumentOf = (read: StructuredPageRead, row: HitRow) => {
  const { corpus } = read;
  if (corpus.kind === 'public') {
    return decodeDocumentRow(row.document).pipe(
      Effect.mapError(structuredPrivateUnavailable),
      Effect.flatMap(corpus.decodeDocument),
      Effect.map(hitDocument),
    );
  }
  return decodeStaffDocumentRow(row.document).pipe(
    Effect.flatMap((staff) => {
      const hit: MutableEncodedHit = {
        archived: false,
        facets: [],
        metadata: [],
        ref: {
          moduleId: staff.moduleId,
          resourceId: staff.resourceId,
          resourceType: staff.resourceType,
          tenantId: read.structuredScope.tenantId,
        },
        title: hasBit(row.hidden, STRUCTURED_HIDDEN_TITLE_BIT) ? '' : staff.title,
      };
      if (Option.isSome(staff.sourceRevision)) {
        hit.sourceRevision = staff.sourceRevision.value;
      }
      return decodeProjectionHit(hit);
    }),
    Effect.mapError(structuredPrivateUnavailable),
  );
};

/** Whether the hits of the request need the details of their page rows: matched members, codes or evidence. */
const needsDetails = ({ compiled, window }: StructuredSqlPlan): boolean =>
  compiled.tierFormulas.length > 0 || compiled.codes !== undefined || window.include.matchedMembers > 0;

/**
 * The details of the page rows, keyed by entry id; none when no hit needs them. Every page row of
 * a request that needs them has its details, read in the same snapshot; a missing one is
 * `CoreSearchProjectionUnavailable`, never a hit without its members or evidence.
 */
const readDetails = Effect.fn('CoreSearchStructuredPersistence.readDetails')(function* readDetails(
  transaction: CoreTransaction,
  plan: StructuredSqlPlan,
  rows: readonly HitRow[],
) {
  if (!needsDetails(plan) || rows.length === 0) {
    const none: ReadonlyMap<string, DetailsRow> = new Map();
    return none;
  }
  const statementRows = yield* executeStructured(
    transaction,
    structuredPageDetailsStatement(
      plan,
      rows.map(({ entryId }) => entryId),
    ),
  ).pipe(Effect.flatMap(decodeDetailsRows));
  const details: ReadonlyMap<string, DetailsRow> = new Map(
    statementRows.flatMap((row) => row.details.map((detail) => [detail.entryId, detail] as const)),
  );
  if (rows.some(({ entryId }) => !details.has(entryId))) {
    return yield* structuredUnavailable();
  }
  return details;
});

/**
 * The dictionary ids the candidate query may carry markers of. In a public slice every allocated
 * id. In a staff corpus only the ids of marker-filter values some caller-visible entry carries,
 * as the reference evaluator restricts them to the visible population, with or without a lexical
 * query: a value only hidden entries carry adds no marker and no operand (so it never reaches the
 * operand caps), and a filter left without a visible value has no candidate, which is the answer
 * the visible population gives. A code-only read takes no markers and looks up nothing.
 */
const prefilterKeyIds = Effect.fn('CoreSearchStructuredPersistence.prefilterKeyIds')(function* prefilterKeyIds(
  transaction: CoreTransaction,
  plan: Pick<StructuredSqlPlan, 'compiled' | 'scope' | 'termKeyIds' | 'visibility'>,
) {
  const { compiled, termKeyIds, visibility } = plan;
  if (
    (visibility === undefined && plan.scope.approvedEntryIds === undefined) ||
    (compiled.prefilter === undefined && compiled.codes !== undefined)
  ) {
    return termKeyIds;
  }
  const named = structuredMarkerFilters(compiled).flatMap((index) => {
    const filter = compiled.filters[index];
    return filter === undefined || filter.kind !== TERMS ? [] : filter.valueKeys;
  });
  const allocated = [...new Set(named)].flatMap((valueKey) => {
    const keyId = termKeyIds.get(valueKey);
    return keyId === undefined ? [] : [[valueKey, keyId] as const];
  });
  if (allocated.length === 0) {
    return termKeyIds;
  }
  const rows = yield* executeStructured(
    transaction,
    structuredStaffVisibleKeysStatement(
      plan,
      allocated.map(([, keyId]) => keyId),
      (keyId) => lexemeNode(structuredFacetMarkerLexeme(keyId)),
    ),
  ).pipe(Effect.flatMap(decodeVisibleKeyRows));
  const visible = new Set(rows.map(({ key_id }) => key_id));
  const markerKeys = new Set(allocated.map(([valueKey]) => valueKey));
  const kept: ReadonlyMap<string, number> = new Map(
    [...termKeyIds].filter(([valueKey, keyId]) => !markerKeys.has(valueKey) || visible.has(keyId)),
  );
  return kept;
});

/**
 * One page of a structured scope inside the caller's REPEATABLE READ transaction: the typo lookup,
 * the dictionary lookups, the page statement and, for full hits, the details statement all read
 * the same snapshot. A cursor of another basis is `CoreSearchProjectionInvalid` before the page
 * statement runs; a cursor whose anchor row is no longer a hit of this read (removed, no longer
 * visible or no longer matching) is `CoreSearchProjectionInvalid` after it: the client restarts,
 * nothing is skipped or repeated. A staff read must carry the effective authorization
 * (`coreSearchStaffEffectiveAuthorization`).
 */
const readPageRows = Effect.fn('CoreSearchStructuredPersistence.readPageRows')(function* readPageRows(
  transaction: CoreTransaction,
  read: StructuredPageRead,
) {
  const { binding, corpus, request, structuredScope } = read;
  const { profile } = binding;
  const { scopeId } = structuredScope;
  // A staff read serves only the decisions taken under each unit's current registration, from here on.
  const staff =
    corpus.kind === 'staff' ? yield* staffRegistrations(transaction, structuredScope, corpus.authorization) : undefined;
  const population =
    staff === undefined
      ? { scope: structuredScope }
      : { scope: structuredScope, visibility: staffVisibility(staff.servable, read.scope.principalId) };
  const compiled = yield* compileStructuredQuery({
    approvedResourceIds: corpus.kind === 'public' ? corpus.approvedResourceIds : undefined,
    lexicalScope: binding.lexicalScope,
    lexicon: read.lexicon,
    profile,
    request,
    scope: read.scope,
    scopeId,
    typo:
      corpus.kind === 'staff'
        ? staffTypoSource(transaction, population, profile)
        : publicTypoSource(transaction, structuredScope),
  });
  const { basis, unavailableUnits } =
    corpus.kind === 'staff'
      ? staffBasis(structuredScope, compiled, corpus.authorization, staff?.servingEpochs ?? new Map())
      : {
          basis: {
            activeRevision: corpus.activeRevision,
            fingerprint: compiled.fingerprint,
            invalidationRevision: corpus.invalidationRevision,
            scopeId,
          },
          unavailableUnits: [],
        };
  if (request.after !== undefined && !continuationFits(basis, request.after)) {
    return yield* structuredInvalid(CONTINUATION_REASON);
  }
  const dictionary = yield* requestDictionary(transaction, structuredScope, compiled);
  const keyIds = yield* prefilterKeyIds(transaction, { ...population, compiled, termKeyIds: dictionary.termKeyIds });
  const prefilter = yield* Effect.fromResult(finalizeStructuredPrefilter({ compiled, keyIds }));
  const plan: StructuredSqlPlan = {
    ...dictionary,
    ...population,
    compiled,
    exactTitle: profile.exactTitle,
    prefilter,
    window: request,
  };
  const rows = yield* executeStructured(transaction, structuredPageStatement(plan));
  const [raw] = rows;
  if (raw === undefined) {
    return yield* structuredUnavailable();
  }
  const columns = yield* decodeCountColumns(raw).pipe(Effect.mapError(structuredPrivateUnavailable));
  const row = yield* decodePageRow(columns).pipe(Effect.mapError(structuredPrivateUnavailable));
  if (request.after !== undefined && Option.getOrUndefined(row.anchored) !== 1) {
    return yield* structuredInvalid(CONTINUATION_REASON);
  }
  const total = Option.getOrUndefined(row.total);
  if (request.include.total && total === undefined) {
    return yield* structuredUnavailable();
  }
  const pageRows = row.hits.slice(0, request.pageSize);
  const counts = yield* Effect.forEach(
    compiled.counts,
    (count, index) => countOf(count, columns[structuredCountColumn(index)]),
    { concurrency: 1 },
  );
  const page: Omit<MutablePage, 'hits'> = { basis, counts };
  const last = pageRows.at(-1);
  if (last !== undefined && row.hits.length > request.pageSize) {
    page.next = coreSearchStructuredCursorAfter(basis, { rowId: last.entryId });
  }
  if (request.include.total && total !== undefined) {
    page.total = total;
  }
  return { page, pageRows, plan, unavailableUnits };
});

export const readStructuredReferencePage = Effect.fn('CoreSearchStructuredPersistence.readReferencePage')(
  function* readStructuredReferencePage(transaction: CoreTransaction, read: StructuredPageRead) {
    const { page, pageRows, unavailableUnits } = yield* readPageRows(transaction, read);
    const references = yield* Effect.forEach(
      pageRows,
      (row) => hitDocumentOf(read, row).pipe(Effect.map(({ ref, title }) => ({ ref, title }))),
      { concurrency: 1 },
    );
    const result: CoreSearchStaffReferencePage = { ...page, references, unavailableUnits };
    return result;
  },
);

export const readStructuredPage = Effect.fn('CoreSearchStructuredPersistence.readPage')(function* readStructuredPage(
  transaction: CoreTransaction,
  read: StructuredPageRead,
) {
  const { page, pageRows, plan, unavailableUnits } = yield* readPageRows(transaction, read);
  const { compiled } = plan;
  const { profile } = read.binding;
  const details = yield* readDetails(transaction, plan, pageRows);
  const context: HitContext = {
    compiled,
    includesAdjustments: plan.window.include.adjustments === true,
    profile,
    roles: profile.roles.map(({ key }): string => key),
  };
  const hits = yield* Effect.forEach(
    pageRows,
    (hit) =>
      hitDocumentOf(read, hit).pipe(
        Effect.flatMap((document) => structuredHit(context, hit, document, details.get(hit.entryId))),
      ),
    { concurrency: 1 },
  );
  const result: StructuredPageResult = { page: { ...page, hits }, unavailableUnits };
  return result;
});

/* Group pages ----------------------------------------------------------------------------------- */

const decodeGroupFenceRows = structuredRowsDecoder(
  Schema.Struct({
    active_revision: CoreSearchRevisionSchema,
    coverage_verified: Schema.Boolean,
    covered_invalidation_revision: CoreSearchRevisionSchema,
    invalidation_revision: CoreSearchRevisionSchema,
    lexical_scope: Schema.OptionFromNullOr(Schema.String),
    ordinal: Schema.Number,
    profile_fingerprint: Schema.OptionFromNullOr(Schema.String),
    scope_id: Schema.OptionFromNullOr(Schema.String),
  }),
);
const decodeGroupTypoRows = structuredRowsDecoder(
  Schema.Struct({ doc_frequency: Schema.Number, ordinal: Schema.Number, term: Schema.String }),
);
const decodeGroupPageRows = structuredRowsDecoder(
  Schema.Struct({ hits: Schema.Array(HitRowSchema), ordinal: Schema.Number }),
);

/** One group page admitted before any SQL: its unit, its trusted binding and lexicon, and its page request. */
export interface StructuredGroupRead {
  readonly binding: CoreSearchStructuredBinding;
  /** The lexicon of a morphology profile; absent for a profile without an analyzer. */
  readonly lexicon?: MorphologyLexicon | undefined;
  /** `coreSearchStructuredGroupPageRequest` of the group request. */
  readonly request: CoreSearchStructuredPageRequest;
  readonly unit: StructuredUnitColumns;
  /** The group request's `withheld`: only for a unit whose profile `requiresPageEntries`. */
  readonly withheld?: readonly string[];
}

/** Runs one statement in the snapshot of the read (`executeStructured` over its transaction). */
export type StructuredStatementRunner = (
  statement: SQL,
) => Effect.Effect<typeof Schema.Unknown.Type, CoreSearchProjectionUnavailableError>;

/** The group pages of one read, and what their hits are decoded with. */
export interface StructuredGroupPagesRead {
  readonly decodeDocument: StructuredPublicCorpus['decodeDocument'];
  /** The page's scope as the page reads it: a unit whose profile `requiresPageEntries` needs its entries. */
  readonly page: StructuredSqlScope;
  readonly reads: readonly StructuredGroupRead[];
  readonly scope: OperationalScope;
}

type GroupFenceRow = Effect.Success<ReturnType<typeof decodeGroupFenceRows>>[number];

/** A group unit whose read gate is open: its read, its index among the read's groups, scope and revisions. */
interface OpenGroup {
  readonly activeRevision: string;
  readonly invalidationRevision: string;
  readonly ordinal: number;
  readonly read: StructuredGroupRead;
  readonly scope: StructuredScope;
}

/**
 * The read gate of one group unit: the fence open (verified coverage, no invalidation beyond the covered one), the
 * active generation begun under the slice the binding resolves to now, and its public scope row pinned to the
 * binding's profile. Anything else, a unit without a rebuild row included, is `CoreSearchProjectionUnavailable`.
 */
const openGroup = (
  read: StructuredGroupRead,
  ordinal: number,
  rows: readonly GroupFenceRow[],
): Effect.Effect<OpenGroup, CoreSearchProjectionUnavailableError> => {
  const row = rows.find((candidate) => candidate.ordinal === ordinal);
  const scopeId = Option.flatMap(Option.fromNullishOr(row), ({ scope_id }) => scope_id);
  if (
    row === undefined ||
    Option.isNone(scopeId) ||
    !row.coverage_verified ||
    BigInt(row.invalidation_revision) > BigInt(row.covered_invalidation_revision) ||
    Option.getOrUndefined(row.lexical_scope) !== read.binding.slicePin ||
    Option.getOrUndefined(row.profile_fingerprint) !== read.binding.fingerprint
  ) {
    return Effect.fail(structuredUnavailable());
  }
  return Effect.succeed({
    activeRevision: row.active_revision,
    invalidationRevision: row.invalidation_revision,
    ordinal,
    read,
    scope: { profileFingerprint: read.binding.fingerprint, scopeId: scopeId.value, tenantId: read.unit.tenantId },
  });
};

/** The query of one open group unit, its typo terms taken from `typo`. */
const compileGroup = (open: OpenGroup, scope: OperationalScope, typo: TypoCandidateSource) =>
  compileStructuredQuery({
    lexicalScope: open.read.binding.lexicalScope,
    lexicon: open.read.lexicon,
    profile: open.read.binding.profile,
    request: open.read.request,
    scope,
    scopeId: open.scope.scopeId,
    typo,
  });

/** The page plan of one group unit, by its index among the read's groups. */
interface GroupPlan {
  readonly ordinal: number;
  readonly plan: StructuredSqlPlan;
}

/** The plan of a unit whose profile `requiresPageEntries`: its requirements held in `page`, none of them withheld. */
const requiringPlan = (plan: StructuredSqlPlan, page: StructuredSqlScope, withheld: readonly string[] | undefined) =>
  withheld === undefined ? { ...plan, requiredIn: page } : { ...plan, requiredIn: page, withheld };

/**
 * The page plan of one compiled group query: no dictionary keys, since a group request names none. A unit whose
 * profile `requiresPageEntries` reads only the entries whose requirements `page` holds and that require none of the
 * resource ids the read withholds.
 */
const groupPlan = (open: OpenGroup, compiled: CompiledStructuredQuery, page: StructuredSqlScope) =>
  Effect.fromResult(finalizeStructuredPrefilter({ compiled, keyIds: new Map() })).pipe(
    Effect.map((prefilter): GroupPlan => {
      const plan: StructuredSqlPlan = {
        compiled,
        exactTitle: open.read.binding.profile.exactTitle,
        numberKeyIds: new Map(),
        prefilter,
        scope: open.scope,
        termKeyIds: new Map(),
        window: open.read.request,
      };
      return {
        ordinal: open.ordinal,
        plan:
          open.read.binding.profile.requiresPageEntries === true ? requiringPlan(plan, page, open.read.withheld) : plan,
      };
    }),
  );

/** The hits of one group page row, at most its page size, decoded as the page's public hits are. */
const groupPage = Effect.fnUntraced(function* groupPage(
  open: OpenGroup,
  plan: StructuredSqlPlan,
  rows: readonly { readonly hits: readonly HitRow[]; readonly ordinal: number }[],
  decodeDocument: StructuredPublicCorpus['decodeDocument'],
) {
  const row = rows.find(({ ordinal }) => ordinal === open.ordinal);
  if (row === undefined) {
    return yield* structuredUnavailable();
  }
  const hits = yield* Effect.forEach(
    row.hits.slice(0, open.read.request.pageSize),
    (hit) =>
      decodeDocumentRow(hit.document).pipe(
        Effect.mapError(structuredPrivateUnavailable),
        Effect.flatMap(decodeDocument),
        Effect.map(hitDocument),
      ),
    { concurrency: 1 },
  );
  const page: CoreSearchStructuredGroupPage = {
    basis: {
      activeRevision: open.activeRevision,
      fingerprint: plan.compiled.fingerprint,
      invalidationRevision: open.invalidationRevision,
      scopeId: open.scope.scopeId,
    },
    hits,
  };
  return page;
});

/**
 * Up to two group pages inside the caller's REPEATABLE READ transaction, after its page, in at most three
 * statements of one snapshot, each run by `run` over that transaction: (1) the fence, lexical-scope pin and scope row of every unit
 * (`structuredGroupFenceStatement`); (2) one typo lookup across their scopes, only when a query token of some unit
 * probes (`structuredGroupTypoLookupStatement`); (3) one statement of every unit's page, each with its own order
 * and limit (`structuredGroupPagesStatement`). No details, dictionary, total or count statement runs: a group
 * request has none of them. The typo probe keys are scope-salted and depend on the request and profile only, so
 * each unit is compiled once to learn its keys and, when it has some, again over the looked-up terms.
 */
export const readGroupPages = Effect.fn('CoreSearchStructuredPersistence.readGroupPages')(function* readGroupPages(
  run: StructuredStatementRunner,
  { decodeDocument, page, reads, scope }: StructuredGroupPagesRead,
) {
  const fences = yield* run(structuredGroupFenceStatement(reads.map(({ unit }) => unit))).pipe(
    Effect.flatMap(decodeGroupFenceRows),
  );
  const opened = yield* Effect.forEach(reads, (read, ordinal) => openGroup(read, ordinal, fences), {
    concurrency: 1,
  });
  const probed = new Map<number, readonly bigint[]>();
  const learned = yield* Effect.forEach(
    opened,
    (open) =>
      compileGroup(open, scope, {
        mode: 'public',
        source: {
          lookup: (keys) =>
            Effect.sync(() => {
              probed.set(open.ordinal, keys);
              return [];
            }),
        },
      }),
    { concurrency: 1 },
  );
  const lookups = opened.flatMap((open) => {
    const keys = probed.get(open.ordinal);
    return keys === undefined ? [] : [{ keys, ordinal: open.ordinal, scope: open.scope }];
  });
  const terms =
    lookups.length === 0
      ? []
      : yield* run(structuredGroupTypoLookupStatement(lookups)).pipe(Effect.flatMap(decodeGroupTypoRows));
  const termsOf = (ordinal: number) =>
    terms.flatMap((row) => (row.ordinal === ordinal ? [{ documentFrequency: row.doc_frequency, term: row.term }] : []));
  const plans = yield* Effect.forEach(
    opened,
    Effect.fnUntraced(function* planGroup(open: OpenGroup, index: number) {
      const first = learned[index];
      const query =
        first !== undefined && !probed.has(open.ordinal)
          ? first
          : yield* compileGroup(open, scope, {
              mode: 'public',
              source: { lookup: () => Effect.succeed(termsOf(open.ordinal)) },
            });
      return yield* groupPlan(open, query, page);
    }),
    { concurrency: 1 },
  );
  const pages = yield* run(structuredGroupPagesStatement(plans)).pipe(Effect.flatMap(decodeGroupPageRows));
  return yield* Effect.forEach(
    opened,
    (open, index) => {
      const plan = plans[index]?.plan;
      return plan === undefined ? Effect.fail(structuredUnavailable()) : groupPage(open, plan, pages, decodeDocument);
    },
    { concurrency: 1 },
  );
});
