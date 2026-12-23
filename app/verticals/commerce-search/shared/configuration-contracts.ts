import { Schema } from 'effect';
import type { SchemaAST } from 'effect';

import { CapabilityKeySchema, CommerceSearchCapabilityStatesSchema } from './configuration/capabilities.ts';
import { ValueOriginSchema } from '../src/configuration/policy/effective.ts';
import { LANE_RECLAMATION_FAILURES } from '../src/database/lane-reclamation-failures.ts';
import { RUN_STALL_CODES, RUN_STALL_OWNERS } from '../src/database/run-stall.ts';
import { ActivateTenantSearchConfigurationPayloadSchema } from './actions/activate-tenant-search-configuration.ts';
import { ProjectionWorkTupleSchema } from './actions/request-search-projection-work.ts';
import { ConfigurationRecordIdSchema } from '@app/commerce-search-contracts/domain/configuration-identity';
import { ConfigurationCounterSchema } from './actions/save-search-configuration-draft.ts';
import { ValidationVerdictSchema } from './actions/validate-search-configuration.ts';
import {
  ConfigurationScopeSchema,
  ConfigurationTargetSchema,
  MembershipModeSchema,
  PriceAvailabilityPolicySchema,
  SEARCH_TIERS,
  SearchGroupSchema,
  SearchOptionsSchema,
  SearchSortSchema,
  TypoBudgetsSchema,
  VariantPolicySchema,
  WeightClassSchema,
} from './configuration/policy.ts';
import { StorefrontSortKeySchema } from '@app/commerce-search-contracts/domain/storefront-search';

export const CONFIGURATION_READ_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;

const Id = ConfigurationRecordIdSchema;
const Counter = ConfigurationCounterSchema;
const RevisionText = Schema.NonEmptyString;
const Instant = Schema.DateTimeUtcFromString;
const ready = 'READY';
const PositiveInteger = Schema.Int.check(Schema.isGreaterThan(0));
const activeFields = { activationId: Id, generation: Counter.check(Schema.isGreaterThan(0)), revisionId: Id };
const effectiveGeneration = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Union([
    Schema.Struct({ ...fields, businessDefaultsVersion: RevisionText, generation: Schema.Literal(0) }),
    Schema.Struct({ ...fields, ...activeFields, businessDefaultsVersion: RevisionText }),
  ]);
const auditFields = { actionInvocationId: Id, principalId: Id, recordedAt: Instant };
const keysetCursor = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));

export const ConfigurationViewSchema = effectiveGeneration({
  draftVersion: Counter,
  options: SearchOptionsSchema,
  provenance: Schema.Record(Schema.NonEmptyString, ValueOriginSchema),
  scope: ConfigurationScopeSchema,
});

const RevisionHistoryItemSchema = Schema.Struct({
  ...auditFields,
  basedOnRevisionId: Schema.optionalKey(Id),
  businessDefaultsVersion: RevisionText,
  editedSection: Schema.Literals(['OPTIONS', 'LEXICON', 'MERCHANDISING', 'DEFAULTS_ADOPTION']),
  editedTarget: ConfigurationTargetSchema,
  fingerprint: RevisionText,
  revisionId: Id,
  revisionNumber: Counter,
});
const ValidationHistoryItemSchema = Schema.Struct({
  ...auditFields,
  assessment: ValidationVerdictSchema,
  basisFingerprint: RevisionText,
  observedGeneration: Counter,
  revisionFingerprint: RevisionText,
  revisionId: Id,
  validationId: Id,
});
const ActivationHistoryItemSchema = Schema.Struct({
  ...auditFields,
  ...activeFields,
  basisFingerprint: RevisionText,
  operation: Schema.Literals(
    ActivateTenantSearchConfigurationPayloadSchema.fields.operation.members.map(
      (operation) => operation.fields.kind.literal,
    ),
  ),
  previousActivationId: Schema.optionalKey(Id),
  sourceActivationId: Schema.optionalKey(Id),
  target: ConfigurationTargetSchema,
  validationId: Id,
});
export const ConfigurationRevisionsPageSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal('REVISION'), revision: RevisionHistoryItemSchema }),
      Schema.Struct({ kind: Schema.Literal('VALIDATION'), validation: ValidationHistoryItemSchema }),
      Schema.Struct({ activation: ActivationHistoryItemSchema, kind: Schema.Literal('ACTIVATION') }),
    ]),
  ),
  next: Schema.optionalKey(keysetCursor),
});

const supportedValues = <const Values extends readonly SchemaAST.LiteralValue[]>(values: Values) =>
  Schema.Tuple(values.map((value) => Schema.Literal(value)));
const toggleValues = supportedValues([false, true]);
const nonNegativeBounds = Schema.Struct({ minimum: Schema.Literal(0) });
const suggestionBounds = Schema.Struct({ maximum: Schema.Literal(24), minimum: Schema.Literal(0) });

export const CapabilitiesViewSchema = effectiveGeneration({
  capabilitiesRevision: RevisionText,
  configured: SearchOptionsSchema,
  installed: CommerceSearchCapabilityStatesSchema,
  scope: ConfigurationScopeSchema,
  supported: Schema.Struct({
    autocompleteEnabled: toggleValues,
    autocompleteLimits: Schema.Struct({
      categories: suggestionBounds,
      content: suggestionBounds,
      products: suggestionBounds,
      total: Schema.Struct({ maximum: Schema.Literal(72), minimum: Schema.Literal(0) }),
    }),
    classWeights: Schema.Struct({ maximum: Schema.Literal(1000), minimum: Schema.Literal(0) }),
    facetSelections: Schema.Struct({ enabled: toggleValues, order: nonNegativeBounds }),
    fields: Schema.Struct({
      enabled: toggleValues,
      typo: toggleValues,
      weightClasses: supportedValues(WeightClassSchema.literals),
    }),
    fullSearch: Schema.Struct({ categories: toggleValues, content: toggleValues, products: supportedValues([true]) }),
    groups: supportedValues(SearchGroupSchema.literals),
    membershipModes: supportedValues(MembershipModeSchema.literals),
    morphologyEnabled: toggleValues,
    pageSize: Schema.Struct({ maximum: Schema.Literal(24), minimum: Schema.Literal(1) }),
    priceAvailabilityPolicies: supportedValues(PriceAvailabilityPolicySchema.literals),
    semanticEnabled: toggleValues,
    sorts: supportedValues(SearchSortSchema.literals),
    synonymsEnabled: toggleValues,
    tiers: supportedValues(SEARCH_TIERS),
    typoBudgets: TypoBudgetsSchema.mapFields(({ long, medium }) => ({
      long: supportedValues(long.literals),
      medium: supportedValues(medium.literals),
    })),
    typoEnabled: toggleValues,
    variantPolicies: supportedValues(VariantPolicySchema.literals),
    wordPrefixEnabled: toggleValues,
  }),
  usableNow: Schema.Struct({
    capabilities: Schema.Record(CapabilityKeySchema, Schema.Boolean),
    sorts: Schema.Array(StorefrontSortKeySchema),
  }),
});

export const ActivationStatusSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal('UNKNOWN') }),
  Schema.Struct({ state: Schema.Literal('ACCEPTED'), target: ConfigurationTargetSchema }),
  Schema.Struct({ revisionId: Id, state: Schema.Literal('PREPARED'), target: ConfigurationTargetSchema }),
  Schema.Struct({ ...activeFields, state: Schema.Literal('EFFECTIVE'), target: ConfigurationTargetSchema }),
  Schema.Struct({
    code: Schema.Literals(['STALE_GENERATION', 'STALE_VALIDATION', 'INVOCATION_CONFLICT', 'NOT_READY']),
    state: Schema.Literal('REJECTED'),
    target: ConfigurationTargetSchema,
  }),
  Schema.Struct({ state: Schema.Literal('UNVERIFIED'), target: ConfigurationTargetSchema }),
]);

/**
 * The current stall of a RUNNING run (#1697 section D): failed attempts since its last staged page, the class and owner
 * of the last failure, when it happened and the pages the run keeps. Staff evidence only; no storefront read uses it.
 */
const ProjectionRunStallSchema = Schema.Struct({
  code: Schema.Literals(RUN_STALL_CODES),
  failedAttempts: Schema.Int.check(Schema.isGreaterThan(0)),
  lastAttemptAt: Instant,
  owner: Schema.optionalKey(Schema.Literals(RUN_STALL_OWNERS)),
  pagesStaged: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
const ProjectionRunSchema = Schema.Struct({
  failure: Schema.optionalKey(ProjectionRunStallSchema),
  finishedAt: Schema.optionalKey(Instant),
  laneId: Id,
  runId: Id,
  startedAt: Instant,
  status: Schema.Literals(['RUNNING', 'ACTIVATED', 'ABANDONED']),
});
/**
 * The physical removal of a retired slice's lane (#1703): `PENDING` until its Core unit holds no row of the company or
 * Guest tuple, then `RECLAIMED`. A lane whose last step failed names why and when it is tried again; any step that
 * works clears its failed attempts.
 */
const ProjectionLaneReclamationSchema = Schema.Struct({
  failedAttempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  failure: Schema.optionalKey(Schema.Literals(LANE_RECLAMATION_FAILURES)),
  retryAt: Schema.optionalKey(Instant),
  state: Schema.Literals(['PENDING', 'RECLAIMED']),
});
const ProjectionLaneSchema = Schema.Struct({
  laneId: Id,
  profileFingerprint: RevisionText,
  /** Present on every retired lane of a retired slice: the lanes whose stored index is removed. */
  reclamation: Schema.optionalKey(ProjectionLaneReclamationSchema),
  state: Schema.Literals(['REQUESTED', 'VERIFIED', 'SERVING', 'RETIRED']),
});
/**
 * A live group unit (D26 design section 4): the Category or Content index of one storefront, language and group
 * profile. A unit serves once its first build activated; `rebuilding` while a build of it is staged.
 */
const ProjectionGroupUnitSchema = Schema.Struct({
  coveredAt: Schema.optionalKey(Instant),
  groupKind: Schema.Literals(['CATEGORIES', 'CONTENT']),
  languageTag: ProjectionWorkTupleSchema.fields.languageTag,
  profileFingerprint: RevisionText,
  rebuilding: Schema.Boolean,
  skippedCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  state: Schema.Literals(['REQUESTED', 'SERVING']),
  storefrontAppId: ProjectionWorkTupleSchema.fields.storefrontAppId,
  unitId: Id,
});
const ProjectionSliceSchema = Schema.Struct({
  ...ProjectionWorkTupleSchema.fields,
  /** The serving Category unit; set only while that unit serves. */
  categoryUnitId: Schema.optionalKey(Id),
  /** The serving Content unit; set only while that unit serves. */
  contentUnitId: Schema.optionalKey(Id),
  freshness: Schema.Literals([ready, 'STALE', 'UNVERIFIED']),
  lanes: Schema.Array(ProjectionLaneSchema),
  lastVerifiedAt: Schema.optionalKey(Instant),
  runs: Schema.Array(ProjectionRunSchema),
  servingLaneId: Schema.optionalKey(Id),
  sliceId: Id,
  state: Schema.Literals(['PLANNED', 'BUILDING', 'ACTIVE', 'RETIRED']),
});
export const ProjectionStatusSchema = Schema.Struct({
  groupUnits: Schema.Array(ProjectionGroupUnitSchema),
  nextReconciliationAt: Schema.optionalKey(Instant),
  reconciliationIntervalMs: PositiveInteger,
  runnerHeartbeatAt: Schema.optionalKey(Instant),
  slices: Schema.Array(ProjectionSliceSchema),
});

export type ConfigurationView = typeof ConfigurationViewSchema.Type;
export type ConfigurationRevisionsPage = typeof ConfigurationRevisionsPageSchema.Type;
export type CapabilitiesView = typeof CapabilitiesViewSchema.Type;
export type ActivationStatus = typeof ActivationStatusSchema.Type;
export type ProjectionStatus = typeof ProjectionStatusSchema.Type;
