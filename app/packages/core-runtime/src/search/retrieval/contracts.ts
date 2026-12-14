import { Schema } from 'effect';

import { CoreSearchResourceRefSchema } from '../projection.ts';

const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const revision = text.pipe(Schema.brand('SearchSourceRevision'));
export type UnparsedRetrievalInput = typeof Schema.Unknown.Type;
export const CURRENT_EXACT_CODE = 'current-exact-code';
export const HISTORICAL_CODE = 'historical-code';
/** A code the query starts, found as it is typed; never an exact code, so never protected. */
export const CODE_PREFIX = 'code-prefix';
export const OWNER_SOURCE = 'owner-source';
export const EXACT_PUBLIC_TITLE = 'exact-public-title';
const comparison = Schema.Literals(['eq', 'lte', 'gte']);
const representationId = text.pipe(Schema.brand('SearchRepresentationId'));
const ownerSource = Schema.Literal(OWNER_SOURCE);

export const RetrievalModeSchema = Schema.Literals(['RANK_ONLY', 'EXPAND']);
export type RetrievalMode = typeof RetrievalModeSchema.Type;
export const RetrievalPathSchema = Schema.Literals(['lexical', 'semantic', 'visual', 'document']);
export type RetrievalPath = typeof RetrievalPathSchema.Type;

/** Result groups are consumer-owned; Core never compares relevance across groups. */
export const RetrievalGroupSchema = text.pipe(Schema.brand('SearchRetrievalGroup'));
export type RetrievalGroup = typeof RetrievalGroupSchema.Type;

const region = Schema.Struct({
  coordinateSystem: Schema.Literals(['pixels', 'points', 'normalized']),
  height: Schema.Finite.check(Schema.isGreaterThan(0)),
  width: Schema.Finite.check(Schema.isGreaterThan(0)),
  x: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  y: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
}).check(
  Schema.makeFilter((value) =>
    value.coordinateSystem !== 'normalized' || (value.x + value.width <= 1 && value.y + value.height <= 1)
      ? undefined
      : 'A normalized source region must fit inside the source',
  ),
);

export const RetrievalLocatorSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('entity') }),
  Schema.Struct({
    kind: Schema.Literal('text-span'),
    length: positive,
    offsetUnit: Schema.Literals(['unicode-code-points', 'utf16-code-units', 'bytes']),
    start: natural,
  }),
  Schema.Struct({
    kind: Schema.Literal('document-page'),
    page: positive,
    region: Schema.optionalKey(region),
  }),
  Schema.Struct({
    column: text,
    kind: Schema.Literal('table-cell'),
    page: Schema.optionalKey(positive),
    row: positive,
    table: text,
  }),
  Schema.Struct({ kind: Schema.Literal('image'), region: Schema.optionalKey(region) }),
]);
export type RetrievalLocator = typeof RetrievalLocatorSchema.Type;

const sourceFields = {
  field: text,
  locale: text,
  ref: CoreSearchResourceRefSchema,
  representationId,
  representationRevision: revision,
  revision,
  use: text,
};

/** Origin describes the representation, not an assertion that extracted text is a domain fact. */
export const RetrievalSourceBasisSchema = Schema.Struct({
  ...sourceFields,
  origin: Schema.Literals([OWNER_SOURCE, 'ocr', 'model-derived']),
});
export type RetrievalSourceBasis = typeof RetrievalSourceBasisSchema.Type;

export const OrdinaryMatchReasonSchema = Schema.Literals([
  EXACT_PUBLIC_TITLE,
  'direct',
  'morphology',
  'synonym',
  'typo',
  HISTORICAL_CODE,
  CODE_PREFIX,
  'semantic',
  'visual',
]);
export type OrdinaryMatchReason = typeof OrdinaryMatchReasonSchema.Type;

const evidenceFields = { locator: RetrievalLocatorSchema };
/** The owner code kinds a code evidence names. */
const RetrievalCodeKindSchema = Schema.Literals(['sku', 'gtin']);

export const RetrievalEvidenceSchema = Schema.Union([
  Schema.Struct({
    ...evidenceFields,
    attributedRef: CoreSearchResourceRefSchema,
    basis: Schema.Struct({ ...sourceFields, origin: ownerSource }),
    codeKind: RetrievalCodeKindSchema,
    kind: Schema.Literal(CURRENT_EXACT_CODE),
  }),
  Schema.Struct({
    ...evidenceFields,
    basis: Schema.Struct({ ...sourceFields, origin: Schema.Literals([OWNER_SOURCE, 'ocr']) }),
    kind: Schema.Literal('lexical'),
    mechanism: Schema.Literals([EXACT_PUBLIC_TITLE, 'direct', 'morphology', 'synonym', 'typo']),
    slots: Schema.NonEmptyArray(text),
  }),
  Schema.Struct({
    ...evidenceFields,
    attributedRef: CoreSearchResourceRefSchema,
    basis: Schema.Struct({ ...sourceFields, origin: ownerSource }),
    kind: Schema.Literal(HISTORICAL_CODE),
  }),
  Schema.Struct({
    ...evidenceFields,
    attributedRef: CoreSearchResourceRefSchema,
    basis: Schema.Struct({ ...sourceFields, origin: ownerSource }),
    codeKind: RetrievalCodeKindSchema,
    kind: Schema.Literal(CODE_PREFIX),
  }),
  Schema.Struct({
    ...evidenceFields,
    basis: RetrievalSourceBasisSchema,
    kind: Schema.Literal('semantic'),
  }),
  Schema.Struct({
    ...evidenceFields,
    basis: Schema.Struct({ ...sourceFields, origin: ownerSource }),
    kind: Schema.Literal('visual'),
    locator: Schema.Struct({ kind: Schema.Literal('image'), region: Schema.optionalKey(region) }),
  }),
]);
export type RetrievalEvidence = typeof RetrievalEvidenceSchema.Type;

const predicateFields = {
  id: text.pipe(Schema.brand('SearchPredicateId')),
  ownerModuleId: CoreSearchResourceRefSchema.fields.moduleId,
};

export const RetrievalHardPredicateSchema = Schema.Union([
  Schema.Struct({ ...predicateFields, kind: Schema.Literal('identity'), ref: CoreSearchResourceRefSchema }),
  Schema.Struct({
    ...predicateFields,
    from: CoreSearchResourceRefSchema,
    kind: Schema.Literal('relation'),
    relationType: text,
    to: CoreSearchResourceRefSchema,
  }),
  Schema.Struct({
    ...predicateFields,
    field: text,
    kind: Schema.Literal('quantity'),
    operator: comparison,
    unit: text,
    value: Schema.Finite,
  }),
  Schema.Struct({
    ...predicateFields,
    currency: text,
    kind: Schema.Literal('price'),
    operator: comparison,
    value: Schema.Finite,
  }),
  Schema.Struct({
    ...predicateFields,
    kind: Schema.Literal('availability'),
    required: Schema.Boolean,
  }),
  Schema.Struct({
    ...predicateFields,
    kind: Schema.Literal('owner-rule'),
    rule: text,
    ruleRevision: revision,
  }),
]);
export type RetrievalHardPredicate = typeof RetrievalHardPredicateSchema.Type;

export const RetrievalRequestSchema = Schema.Struct({
  consumer: text,
  groups: Schema.NonEmptyArray(RetrievalGroupSchema).check(
    Schema.makeFilter((groups) =>
      new Set(groups).size === groups.length ? undefined : 'Result groups must be unique',
    ),
  ),
  hardPredicates: Schema.Array(RetrievalHardPredicateSchema).check(
    Schema.makeFilter((predicates) =>
      predicates.every(
        (predicate, index) =>
          !predicates
            .slice(0, index)
            .some((previous) => previous.id === predicate.id && previous.ownerModuleId === predicate.ownerModuleId),
      )
        ? undefined
        : 'An owner predicate id must identify exactly one hard condition',
    ),
  ),
  mode: RetrievalModeSchema,
  paths: Schema.NonEmptyArray(RetrievalPathSchema).check(
    Schema.makeFilter((paths) => (new Set(paths).size === paths.length ? undefined : 'Retrieval paths must be unique')),
  ),
  requiredTextSlots: Schema.Array(text),
  /** Opaque binding issued by the trusted planner; includes scope, query, policy and current reads. */
  requestBinding: text,
  tenantId: CoreSearchResourceRefSchema.fields.tenantId,
});
export type RetrievalRequest = typeof RetrievalRequestSchema.Type;

export const RetrievalCandidateSchema = Schema.Struct({
  coherentSubject: CoreSearchResourceRefSchema,
  evidence: Schema.NonEmptyArray(RetrievalEvidenceSchema),
  group: RetrievalGroupSchema,
  ref: CoreSearchResourceRefSchema,
  revision,
});
export type RetrievalCandidate = typeof RetrievalCandidateSchema.Type;

/**
 * An owner-verified, query-specific evidence grant. Parsing this shape does not grant permission.
 * The owner checks disclosure, source attribution and the actual match mechanism before issuing it.
 */
export const RetrievalEvidenceGrantSchema = Schema.Struct({
  evidence: RetrievalEvidenceSchema,
});

export const RetrievalCurrentReadSchema = Schema.Struct({
  coherentSubject: CoreSearchResourceRefSchema,
  evidenceGrants: Schema.Array(RetrievalEvidenceGrantSchema),
  group: RetrievalGroupSchema,
  predicateResults: Schema.Array(
    Schema.Struct({
      coherentSubject: CoreSearchResourceRefSchema,
      predicate: RetrievalHardPredicateSchema,
      status: Schema.Literals(['satisfied', 'not-satisfied', 'unavailable']),
    }),
  ),
  ref: CoreSearchResourceRefSchema,
  revision,
});
export type RetrievalCurrentRead = typeof RetrievalCurrentReadSchema.Type;

/** Trusted owner read output, not a client input or a permission inferred from a ResourceRef. */
export const RetrievalAuthoritySnapshotSchema = Schema.Struct({
  consumer: text,
  reads: Schema.Array(RetrievalCurrentReadSchema),
  requestBinding: text,
  tenantId: CoreSearchResourceRefSchema.fields.tenantId,
});
export type RetrievalAuthoritySnapshot = typeof RetrievalAuthoritySnapshotSchema.Type;

export const RetrievalReadinessSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('ready'), revision: text }),
  Schema.Struct({ kind: Schema.Literal('disabled') }),
  Schema.Struct({ kind: Schema.Literal('unsupported') }),
  Schema.Struct({ kind: Schema.Literal('unavailable') }),
]);
export type RetrievalReadiness = typeof RetrievalReadinessSchema.Type;

export const RetrievalCoverageSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('limited-candidates') }),
  Schema.Struct({
    kind: Schema.Literal('ann-top-k'),
    limit: positive,
  }),
]);
export type RetrievalCoverage = typeof RetrievalCoverageSchema.Type;

export const RetrievalBatchSchema = Schema.Struct({
  candidates: Schema.Array(RetrievalCandidateSchema),
  coverage: RetrievalCoverageSchema,
  requestBinding: text,
});
export type RetrievalBatch = typeof RetrievalBatchSchema.Type;

export const RetrievalGroupPolicySchema = Schema.Struct({
  group: RetrievalGroupSchema,
  ordinaryPriority: Schema.NonEmptyArray(OrdinaryMatchReasonSchema).check(
    Schema.makeFilter((reasons) =>
      new Set(reasons).size === OrdinaryMatchReasonSchema.literals.length &&
      reasons.length === OrdinaryMatchReasonSchema.literals.length
        ? undefined
        : 'Ordinary priorities must contain every supported match reason exactly once',
    ),
  ),
});
export type RetrievalGroupPolicy = typeof RetrievalGroupPolicySchema.Type;

export const RetrievalMergeInputSchema = Schema.Struct({
  authority: Schema.Unknown,
  batches: Schema.Array(RetrievalBatchSchema),
  policies: Schema.Array(RetrievalGroupPolicySchema).check(
    Schema.makeFilter((policies) =>
      new Set(policies.map((policy) => policy.group)).size === policies.length
        ? undefined
        : 'A result group must have only one effective relevance policy',
    ),
  ),
  request: RetrievalRequestSchema,
});

export const RetrievalRerankOrderSchema = Schema.Struct({
  group: RetrievalGroupSchema,
  orderedRefs: Schema.Array(CoreSearchResourceRefSchema),
});
export type RetrievalRerankOrder = typeof RetrievalRerankOrderSchema.Type;

export const RetrievalMembershipSchema = Schema.Literals([
  CURRENT_EXACT_CODE,
  'lexical',
  HISTORICAL_CODE,
  CODE_PREFIX,
  'semantic',
  'visual',
]);
export const RetrievalProofPathSchema = Schema.Struct({
  coherentSubject: CoreSearchResourceRefSchema,
  evidence: Schema.NonEmptyArray(RetrievalEvidenceSchema),
  membership: RetrievalMembershipSchema,
  satisfiedPredicates: Schema.Array(RetrievalHardPredicateSchema),
});
export type RetrievalProofPath = typeof RetrievalProofPathSchema.Type;
export const RetrievalMergedHitSchema = Schema.Struct({
  evidence: Schema.NonEmptyArray(RetrievalEvidenceSchema),
  membership: RetrievalMembershipSchema,
  paths: Schema.NonEmptyArray(RetrievalProofPathSchema),
  ref: CoreSearchResourceRefSchema,
  revision,
});
export const RetrievalRankedGroupSchema = Schema.Struct({
  group: RetrievalGroupSchema,
  hits: Schema.Array(RetrievalMergedHitSchema),
  ranking: Schema.Literals(['base', 'reranked']),
});

export const defaultOrdinaryPriority: RetrievalGroupPolicy['ordinaryPriority'] = [
  EXACT_PUBLIC_TITLE,
  'direct',
  'morphology',
  'synonym',
  'typo',
  HISTORICAL_CODE,
  CODE_PREFIX,
  'semantic',
  'visual',
];
Object.freeze(defaultOrdinaryPriority);

/** Complete sets/aggregates are a distinct owner read, never a property inferred from candidate size. */
export const RetrievalCompleteSetEvidenceSchema = Schema.Struct({
  authorityRef: CoreSearchResourceRefSchema,
  authorityRevision: revision,
  distinctCount: natural,
  group: RetrievalGroupSchema,
  kind: Schema.Literal('owner-verified-complete-set'),
  matchingMode: RetrievalModeSchema,
  requestBinding: text,
  setRevision: revision,
});
export type RetrievalCompleteSetEvidence = typeof RetrievalCompleteSetEvidenceSchema.Type;
