import type { ReadServiceFactory, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { Array as Arr, DateTime, Effect, Option, Order, Schema } from 'effect';

import { ProjectionWorkTupleSchema } from '../../../shared/actions/request-search-projection-work.ts';
import { ConfigurationRecordIdSchema } from '@app/commerce-search-contracts/domain/configuration-identity';
import {
  SearchConfigurationReadinessRequestSchema,
  SearchConfigurationReadinessResponseSchema,
} from '../../../shared/apis/search-configuration-readiness.ts';
import type { SearchConfigurationReadiness } from '../../../shared/apis/search-configuration-readiness.ts';
import {
  ActivationStatusSchema,
  CONFIGURATION_READ_PARSE_OPTIONS,
  CapabilitiesViewSchema,
  ConfigurationRevisionsPageSchema,
  ConfigurationViewSchema,
} from '../../../shared/configuration-contracts.ts';
import type {
  ActivationStatus,
  CapabilitiesView,
  ConfigurationRevisionsPage,
  ConfigurationView,
} from '../../../shared/configuration-contracts.ts';
import {
  ConfigurationTargetSchema,
  MembershipModeSchema,
  PriceAvailabilityPolicySchema,
  SEARCH_TIERS,
  SearchGroupSchema,
  SearchSortSchema,
  TypoBudgetsSchema,
  VariantPolicySchema,
  WeightClassSchema,
} from '../../../shared/configuration/policy.ts';
import type { OptionsSection, SearchSort } from '../../../shared/configuration/policy.ts';
import { StorefrontSortKeySchema } from '@app/commerce-search-contracts/domain/storefront-search';
import { CommerceSearchCapabilities } from '../../capabilities/registry.ts';
import { commerceSearchCapabilityKeys } from '../../../shared/configuration/capabilities.ts';
import type { CommerceSearchCapabilityStates } from '../../../shared/configuration/capabilities.ts';
import {
  configurationActivations,
  configurationHeads,
  configurationRevisions,
  configurationValidations,
  discoverySlices,
} from '../../database/schema.ts';
import { makeConfigurationRepository } from '../persistence/configuration-persistence.ts';
import type { ConfigurationRevision } from '../persistence/configuration-persistence.ts';
import { BusinessDefaultsCatalog } from '../policy/defaults.ts';
import {
  SUGGESTION_LIMIT_MAXIMA,
  effectiveCapabilityRequirements,
  resolveEffectivePolicy,
} from '../policy/effective.ts';
import type { EffectivePolicy, ResolveEffectivePolicyInput } from '../policy/effective.ts';
import { collectConfigurationAssessmentFacts } from './assessment-inputs.ts';
import { READY } from './contracts.ts';
import type { ConfigurationNotFound } from './errors.ts';
import { ConfigurationPersistenceUnavailable } from './errors.ts';
import { ConfigurationJsonSchema, fingerprintConfigurationSection } from './fingerprint.ts';
import { assessActivationReadiness, configurationStorageCodecs } from './operations.ts';
import type { ConfigurationCommandContext } from './operations.ts';
import { configurationTargetVisible, storefrontRowAccess } from '../storefront-access.ts';
import type { StorefrontRowAccess } from '../storefront-access.ts';

const ACTIVATION = 'ACTIVATION';
const VALIDATION = 'VALIDATION';
const REVISION = 'REVISION';
const INSTALLED = 'installed';
const ACCEPTED = 'ACCEPTED';
const SCHEMA_ERROR = 'SchemaError';
const MAX_HISTORY_PAGE = 100;
const emptySection = { layers: [], schemaVersion: 1 } as const;

/** A request the read cannot answer as asked; nothing was read. */
export class ConfigurationReadInvalid extends Schema.TaggedError<ConfigurationReadInvalid>()(
  'CONFIGURATION_READ_INVALID',
  { reason: Schema.String },
) {}

const unavailable = (cause: unknown) => new ConfigurationPersistenceUnavailable({ cause });
const invalid = (reason: string) => new ConfigurationReadInvalid({ reason });
const strict = CONFIGURATION_READ_PARSE_OPTIONS;

/**
 * A stored instant as UTC text with microseconds, rendered by PostgreSQL. It orders like the
 * instant and survives a round trip without the millisecond truncation of a JavaScript date.
 */
export const utcInstantText = (column: AnyPgColumn) =>
  sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Optional public fields are absent, never null: drop the null columns of a row projection. */
export const withoutNulls = <Fields extends Readonly<Record<string, typeof Schema.Unknown.Type>>>(fields: Fields) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null));

const { languageTag, marketId, storefrontAppId } = ProjectionWorkTupleSchema.fields;
export const ConfigurationViewRequestSchema = Schema.Struct({
  languageTag,
  target: Schema.Struct({ kind: Schema.Literal('STOREFRONT'), storefrontAppId }),
});
export type ConfigurationViewRequest = typeof ConfigurationViewRequestSchema.Encoded;
export const CapabilitiesViewRequestSchema = Schema.Struct({ ...ConfigurationViewRequestSchema.fields, marketId });
export type CapabilitiesViewRequest = typeof CapabilitiesViewRequestSchema.Encoded;
const RevisionsRequestSchema = Schema.Struct({
  cursor: Schema.optionalKey(Schema.String),
  limit: Schema.Int.check(Schema.isBetween({ maximum: MAX_HISTORY_PAGE, minimum: 1 })),
});
export type ConfigurationRevisionsRequest = typeof RevisionsRequestSchema.Encoded;
const ActivationStatusRequestSchema = Schema.Struct({ actionInvocationId: ConfigurationRecordIdSchema });
export type ActivationStatusRequest = typeof ActivationStatusRequestSchema.Encoded;
export type RevisionReadinessRequest = typeof SearchConfigurationReadinessRequestSchema.Encoded;

const admit = <A, I>(schema: Schema.Codec<A, I>, input: I, reason: string) =>
  Schema.decodeUnknownEffect(
    schema,
    strict,
  )(input).pipe(Effect.catchTag(SCHEMA_ERROR, () => Effect.fail(invalid(reason))));

/** Ranks of one history instant: activations first, then validations, then revisions. */
const HISTORY_KINDS = [ACTIVATION, VALIDATION, REVISION] as const;
type HistoryKind = (typeof HISTORY_KINDS)[number];
const historyRank = (kind: HistoryKind) => HISTORY_KINDS.indexOf(kind);

const RENDERED_LENGTH = 'YYYY-MM-DDTHH:MM:SS.uuuuuuZ'.length;
const MILLISECOND_END = 'YYYY-MM-DDTHH:MM:SS.mmm'.length;
const MICROSECOND_TAIL = /^\d{3}Z$/u;
/**
 * Exactly the SQL rendering of a real instant: the millisecond prefix decodes to the same instant (a
 * calendar overflow such as 02-30 is refused) and three more digits carry the microseconds.
 */
const isRenderedInstant = (value: string) =>
  value.length === RENDERED_LENGTH &&
  !value.startsWith('0000-') &&
  MICROSECOND_TAIL.test(value.slice(MILLISECOND_END)) &&
  Option.exists(
    DateTime.make(value),
    (instant) => DateTime.formatIso(instant) === `${value.slice(0, MILLISECOND_END)}Z`,
  );
/** The keyset sort key: the microsecond rendering of recorded_at, compared only in SQL. */
const HistoryInstantKeySchema = Schema.String.check(Schema.makeFilter(isRenderedInstant)).pipe(
  Schema.brand('HistoryInstantKey'),
);
const HistoryPositionSchema = Schema.Struct({
  id: ConfigurationRecordIdSchema,
  instantKey: HistoryInstantKeySchema,
  kind: Schema.Literals(HISTORY_KINDS),
});
type HistoryPosition = typeof HistoryPositionSchema.Encoded;
/** Opaque to clients: base64url of the position of the last returned item. */
const HistoryCursorSchema = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(Schema.fromJsonString(HistoryPositionSchema)),
);
const decodeCursor = (cursor: string) =>
  Schema.decodeUnknownEffect(
    HistoryCursorSchema,
    strict,
  )(cursor).pipe(Effect.catchTag(SCHEMA_ERROR, () => Effect.fail(invalid('Malformed history cursor'))));
const encodeCursor = (position: HistoryPosition) =>
  Schema.encodeUnknownEffect(HistoryCursorSchema, strict)(position).pipe(Effect.mapError(unavailable));

/**
 * The rows after the cursor in the order (recorded_at desc, kind rank asc, id desc). The kind rank
 * is constant within one statement, so the comparison reduces to the instant and, for the cursor's
 * own kind, the id. The instant is compared in SQL at full precision.
 */
const afterCursor = (
  cursor: typeof HistoryPositionSchema.Type | undefined,
  kind: HistoryKind,
  recordedAt: AnyPgColumn,
  id: AnyPgColumn,
): SQL | undefined => {
  if (cursor === undefined) {
    return undefined;
  }
  const instant = sql`${cursor.instantKey}::timestamptz`;
  const order = historyRank(kind) - historyRank(cursor.kind);
  if (order > 0) {
    return sql`${recordedAt} <= ${instant}`;
  }
  if (order < 0) {
    return sql`${recordedAt} < ${instant}`;
  }
  return sql`(${recordedAt}, ${id}) < (${instant}, ${cursor.id}::uuid)`;
};

interface HistoryEntry {
  /** Raw row projection; the page codec decodes every item strictly. */
  readonly item: typeof Schema.Unknown.Type;
  readonly position: HistoryPosition;
}
const historyOrder = Order.combineAll<HistoryEntry>([
  Order.flip(Order.mapInput(Order.String, ({ position }: HistoryEntry) => position.instantKey)),
  Order.mapInput(Order.Number, ({ position }: HistoryEntry) => historyRank(position.kind)),
  Order.flip(Order.mapInput(Order.String, ({ position }: HistoryEntry) => position.id)),
]);

/** Preserve the named projection when collecting a bounded branch into one statement. */
export const jsonObject = (fields: Readonly<Record<string, AnyPgColumn | SQL | SQL.Aliased>>) =>
  sql`jsonb_build_object(${sql.join(
    Object.entries(fields).map(([key, value]) => sql`${key}::text, ${value}`),
    sql`, `,
  )})`;

export const collectRows = <Row>(branch: SQL) =>
  sql<readonly Row[]>`(select coalesce(jsonb_agg(entry), '[]'::jsonb) from (${branch}) as collected_rows)`;

export const readAnchor = sql`(select statement_timestamp() as read_at) as read_instant`;

type SqlInstant = typeof Schema.DateTimeUtcFromString.Encoded;
interface HistoryActivationRow {
  readonly activationId: string;
  readonly recordedAt: SqlInstant;
}
interface HistoryRevisionRow {
  readonly recordedAt: SqlInstant;
  readonly revisionId: string;
}
interface HistoryValidationRow {
  readonly outcome: unknown;
  readonly problems: unknown;
  readonly recordedAt: SqlInstant;
  readonly validationId: string;
  readonly warnings: unknown;
}

/**
 * The SQL filter admitting only rows whose stored target is a Storefront of the access's list; a row
 * with any other target or a Storefront outside the list is indistinguishable from a missing row.
 */
const visibleTarget = (target: SQL, rows: StorefrontRowAccess): SQL | undefined => {
  if (rows.kind === 'EVERY_ROW') {
    return undefined;
  }
  const ids = rows.storefrontAppIds;
  if (ids.length === 0) {
    return sql`false`;
  }
  const rowStorefrontAppId = sql`${target} ->> 'storefrontAppId'`;
  return sql`(${target} ->> 'kind') = 'STOREFRONT' and ${inArray(rowStorefrontAppId, ids)}`;
};

const readHistory = Effect.fn('CommerceSearch.readConfigurationRevisions')(function* readHistory(
  transaction: ScopedTransactionExecutor,
  request: ConfigurationRevisionsRequest,
  access: StorefrontRowAccess,
) {
  const { cursor, limit } = yield* admit(RevisionsRequestSchema, request, 'History page limit must be 1 to 100');
  const position = cursor === undefined ? undefined : yield* decodeCursor(cursor);
  const { tenantId } = transaction.scope;
  const rows = limit + 1;
  const activationsFields = {
    actionInvocationId: configurationActivations.actionInvocationId,
    activationId: configurationActivations.activationId,
    basisFingerprint: configurationActivations.basisFingerprint,
    generation: configurationActivations.generation,
    operation: configurationActivations.operation,
    previousActivationId: configurationActivations.previousActivationId,
    principalId: configurationActivations.principalId,
    recordedAt: utcInstantText(configurationActivations.recordedAt),
    revisionId: configurationActivations.revisionId,
    sourceActivationId: configurationActivations.sourceActivationId,
    target: configurationActivations.target,
    validationId: configurationActivations.validationId,
  };
  const activationsBranch = transaction
    .select({ entry: jsonObject(activationsFields).as('entry') })
    .from(configurationActivations)
    .where(
      and(
        eq(configurationActivations.tenantId, tenantId),
        visibleTarget(sql`${configurationActivations.target}`, access),
        afterCursor(position, ACTIVATION, configurationActivations.recordedAt, configurationActivations.activationId),
      ),
    )
    .orderBy(desc(configurationActivations.recordedAt), desc(configurationActivations.activationId))
    .limit(rows)
    .getSQL();
  const validationsFields = {
    actionInvocationId: configurationValidations.actionInvocationId,
    basisFingerprint: configurationValidations.basisFingerprint,
    observedGeneration: configurationValidations.observedGeneration,
    outcome: configurationValidations.outcome,
    principalId: configurationValidations.principalId,
    problems: configurationValidations.problems,
    recordedAt: utcInstantText(configurationValidations.recordedAt),
    revisionFingerprint: configurationValidations.revisionFingerprint,
    revisionId: configurationValidations.revisionId,
    validationId: configurationValidations.validationId,
    warnings: configurationValidations.warnings,
  };
  const validationsBranch = transaction
    .select({ entry: jsonObject(validationsFields).as('entry') })
    .from(configurationValidations)
    .where(
      and(
        eq(configurationValidations.tenantId, tenantId),
        visibleTarget(sql`${configurationValidations.basis} -> 'target'`, access),
        afterCursor(position, VALIDATION, configurationValidations.recordedAt, configurationValidations.validationId),
      ),
    )
    .orderBy(desc(configurationValidations.recordedAt), desc(configurationValidations.validationId))
    .limit(rows)
    .getSQL();
  const revisionsFields = {
    actionInvocationId: configurationRevisions.actionInvocationId,
    basedOnRevisionId: configurationRevisions.basedOnRevisionId,
    businessDefaultsVersion: configurationRevisions.businessDefaultsVersion,
    editedSection: configurationRevisions.editedSection,
    editedTarget: configurationRevisions.editedTarget,
    fingerprint: configurationRevisions.fingerprint,
    principalId: configurationRevisions.principalId,
    recordedAt: utcInstantText(configurationRevisions.recordedAt),
    revisionId: configurationRevisions.revisionId,
    revisionNumber: configurationRevisions.revisionNumber,
  };
  const revisionsBranch = transaction
    .select({ entry: jsonObject(revisionsFields).as('entry') })
    .from(configurationRevisions)
    .where(
      and(
        eq(configurationRevisions.tenantId, tenantId),
        visibleTarget(sql`${configurationRevisions.editedTarget}`, access),
        afterCursor(position, REVISION, configurationRevisions.recordedAt, configurationRevisions.revisionId),
      ),
    )
    .orderBy(desc(configurationRevisions.recordedAt), desc(configurationRevisions.revisionId))
    .limit(rows)
    .getSQL();
  const [cut] = yield* transaction
    .select({
      activations: collectRows<HistoryActivationRow>(activationsBranch),
      revisions: collectRows<HistoryRevisionRow>(revisionsBranch),
      validations: collectRows<HistoryValidationRow>(validationsBranch),
    })
    .from(readAnchor)
    .pipe(Effect.mapError(unavailable));
  if (cut === undefined) {
    return yield* unavailable('Missing history cut');
  }
  const { activations, revisions, validations } = cut;
  const entries = Arr.sort(
    [
      ...activations.map((activation): HistoryEntry => ({
        item: { activation: withoutNulls({ ...activation }), kind: ACTIVATION },
        position: { id: activation.activationId, instantKey: activation.recordedAt, kind: ACTIVATION },
      })),
      ...validations.map(({ outcome, problems, warnings, ...validation }): HistoryEntry => ({
        // The recorded verdict as stored; the page codec decodes it with ValidationVerdictSchema.
        item: { kind: VALIDATION, validation: { ...validation, assessment: { outcome, problems, warnings } } },
        position: { id: validation.validationId, instantKey: validation.recordedAt, kind: VALIDATION },
      })),
      ...revisions.map((revision): HistoryEntry => ({
        item: { kind: REVISION, revision: withoutNulls({ ...revision }) },
        position: { id: revision.revisionId, instantKey: revision.recordedAt, kind: REVISION },
      })),
    ],
    historyOrder,
  );
  const page = entries.slice(0, limit);
  const last = page.at(-1);
  const next = entries.length > limit && last !== undefined ? yield* encodeCursor(last.position) : null;
  return yield* Schema.decodeUnknownEffect(
    ConfigurationRevisionsPageSchema,
    strict,
  )(withoutNulls({ items: page.map(({ item }) => item), next })).pipe(Effect.mapError(unavailable));
});

type StoredRead<A> = Effect.Effect<A, ConfigurationNotFound | ConfigurationPersistenceUnavailable>;
/** A stored reference that does not resolve is a damaged store, not a client error. */
const missingAsUnavailable = <A>(read: StoredRead<A>) =>
  read.pipe(Effect.catchTag('CONFIGURATION_NOT_FOUND', (missing) => missing.pipe(unavailable, Effect.fail)));
/** The repository reads the configuration views use, bound to the read transaction. */
interface ConfigurationRecords {
  readonly loadRevision: (revisionId: string) => StoredRead<ConfigurationRevision>;
  readonly loadSections: (revisionId: string) => StoredRead<{ readonly options: OptionsSection }>;
}

/** The one (Storefront, language) whose effective configuration a view reports. */
const viewScope = (transaction: ScopedTransactionExecutor, request: ConfigurationViewRequest) => ({
  languageTag: request.languageTag,
  storefrontAppId: request.target.storefrontAppId,
  tenantId: transaction.scope.tenantId,
});

const captureActive = (
  transaction: ScopedTransactionExecutor,
  scope: ResolveEffectivePolicyInput['scope'],
  slice?: { readonly legalEntityId: string; readonly marketId: string },
) => {
  const { tenantId } = scope;
  const sliceActive =
    slice === undefined
      ? sql<boolean>`false`
      : sql<boolean>`exists (
    select 1 from ${discoverySlices} where ${and(
      eq(discoverySlices.tenantId, tenantId),
      eq(discoverySlices.sellingLegalEntityId, slice.legalEntityId),
      eq(discoverySlices.storefrontAppId, scope.storefrontAppId),
      eq(discoverySlices.languageTag, scope.languageTag),
      eq(discoverySlices.marketId, slice.marketId),
      eq(discoverySlices.channel, 'B2C'),
      eq(discoverySlices.subjectClass, 'GUEST'),
      eq(discoverySlices.state, 'ACTIVE'),
    )}
  )`;
  return transaction
    .select({
      activationId: configurationActivations.activationId,
      activeGeneration: configurationHeads.activeGeneration,
      draftVersion: configurationHeads.draftVersion,
      initialDefaultsVersion: configurationHeads.initialDefaultsVersion,
      revisionId: configurationActivations.revisionId,
      sliceActive,
    })
    .from(readAnchor)
    .leftJoin(configurationHeads, eq(configurationHeads.tenantId, tenantId))
    .leftJoin(
      configurationActivations,
      and(
        eq(configurationActivations.tenantId, configurationHeads.tenantId),
        eq(configurationActivations.generation, configurationHeads.activeGeneration),
      ),
    )
    .pipe(Effect.mapError(unavailable));
};

/**
 * The active generation resolved at its revision's pinned business defaults. Without an activation the
 * Tenant runs on its initial defaults with no layer, so no value origin can cite a revision.
 */
const resolveActive = Effect.fn('CommerceSearch.resolveActiveConfiguration')(function* resolveActive(
  transaction: ScopedTransactionExecutor,
  records: ConfigurationRecords,
  scope: ResolveEffectivePolicyInput['scope'],
  slice?: { readonly legalEntityId: string; readonly marketId: string },
) {
  const [head] = yield* captureActive(transaction, scope, slice);
  if (head === undefined) {
    return yield* unavailable('Missing configuration cut');
  }
  const { activationId, activeGeneration, draftVersion, revisionId, sliceActive } = head;
  const generation = activeGeneration ?? 0;
  if (generation !== 0 && (activationId === null || revisionId === null)) {
    return yield* unavailable('Missing active configuration activation');
  }
  const revision = revisionId === null ? undefined : yield* missingAsUnavailable(records.loadRevision(revisionId));
  const businessDefaultsVersion =
    revision?.businessDefaultsVersion ?? head.initialDefaultsVersion ?? BusinessDefaultsCatalog.currentVersion;
  const businessDefaults = BusinessDefaultsCatalog.documents.get(businessDefaultsVersion);
  if (businessDefaults === undefined) {
    return yield* unavailable('Unsupported pinned business defaults version');
  }
  const section =
    revisionId === null ? emptySection : (yield* missingAsUnavailable(records.loadSections(revisionId))).options;
  const policy = yield* resolveEffectivePolicy({
    businessDefaults,
    revisionId: revisionId ?? businessDefaultsVersion,
    scope,
    section,
  }).pipe(Effect.mapError(unavailable));
  const effective =
    activationId === null || revisionId === null
      ? { businessDefaultsVersion, generation }
      : {
          activationId,
          businessDefaultsVersion,
          generation,
          revisionId,
        };
  return { draftVersion: draftVersion ?? 0, effective, policy, sliceActive };
});

const readView = Effect.fn('CommerceSearch.readConfigurationView')(function* readView(
  transaction: ScopedTransactionExecutor,
  records: ConfigurationRecords,
  request: ConfigurationViewRequest,
) {
  const scope = viewScope(
    transaction,
    yield* admit(ConfigurationViewRequestSchema, request, 'Invalid configuration view request'),
  );
  const { draftVersion, effective, policy } = yield* resolveActive(transaction, records, scope);
  return yield* Schema.decodeUnknownEffect(
    ConfigurationViewSchema,
    strict,
  )({
    ...effective,
    draftVersion,
    options: policy.options,
    provenance: Object.fromEntries(policy.provenance),
    scope,
  }).pipe(Effect.mapError(unavailable));
});

const toggles = [false, true] as const;
const nonNegative = { minimum: 0 } as const;
/** What validation admits, independent of the Tenant's values and of installed adapters. */
const supportedValues = {
  autocompleteEnabled: toggles,
  autocompleteLimits: {
    categories: { maximum: SUGGESTION_LIMIT_MAXIMA.categories, minimum: 0 },
    content: { maximum: SUGGESTION_LIMIT_MAXIMA.content, minimum: 0 },
    products: { maximum: SUGGESTION_LIMIT_MAXIMA.products, minimum: 0 },
    total: {
      maximum: SUGGESTION_LIMIT_MAXIMA.categories + SUGGESTION_LIMIT_MAXIMA.content + SUGGESTION_LIMIT_MAXIMA.products,
      minimum: 0,
    },
  },
  classWeights: { maximum: 1000, minimum: 0 },
  facetSelections: { enabled: toggles, order: nonNegative },
  fields: { enabled: toggles, typo: toggles, weightClasses: WeightClassSchema.literals },
  fullSearch: { categories: toggles, content: toggles, products: [true] },
  groups: SearchGroupSchema.literals,
  membershipModes: MembershipModeSchema.literals,
  morphologyEnabled: toggles,
  pageSize: { maximum: 24, minimum: 1 },
  priceAvailabilityPolicies: PriceAvailabilityPolicySchema.literals,
  semanticEnabled: toggles,
  sorts: SearchSortSchema.literals,
  synonymsEnabled: toggles,
  tiers: SEARCH_TIERS,
  typoBudgets: { long: TypoBudgetsSchema.fields.long.literals, medium: TypoBudgetsSchema.fields.medium.literals },
  typoEnabled: toggles,
  variantPolicies: VariantPolicySchema.literals,
  wordPrefixEnabled: toggles,
};

const isStorefrontSort = Schema.is(StorefrontSortKeySchema);

/**
 * What answers now: an installed capability, and every configured sort a Storefront can request whose
 * Products search and own requirements need only installed capabilities.
 */
const usableNow = Effect.fnUntraced(function* usableNow(
  policy: EffectivePolicy,
  states: CommerceSearchCapabilityStates,
  sliceActive: boolean,
) {
  const { requirements } = yield* effectiveCapabilityRequirements(policy);
  const installed = (key: keyof CommerceSearchCapabilityStates) => sliceActive && states[key].kind === INSTALLED;
  const ready = (group: string, value: string) =>
    requirements
      .filter(({ path: [first, second] }) => first === group && second === value)
      .every(({ capability }) => installed(capability));
  return {
    capabilities: Object.fromEntries(commerceSearchCapabilityKeys.map((key) => [key, installed(key)])),
    sorts: policy.options.allowedSorts.filter(
      (sort: SearchSort) =>
        sliceActive && isStorefrontSort(sort) && ready('fullSearch', 'products') && ready('allowedSorts', sort),
    ),
  };
});

const readCapabilities = Effect.fn('CommerceSearch.readCapabilitiesView')(function* readCapabilities(
  transaction: ScopedTransactionExecutor,
  records: ConfigurationRecords,
  request: CapabilitiesViewRequest,
) {
  const { legalEntityId } = transaction.scope;
  if (legalEntityId === undefined) {
    return yield* unavailable('Capability readiness is read for one selling legal entity');
  }
  const { marketId: requestedMarket, ...view } = yield* admit(
    CapabilitiesViewRequestSchema,
    request,
    'Invalid capabilities view request',
  );
  const scope = viewScope(transaction, view);
  const { read, revision } = yield* CommerceSearchCapabilities;
  const states = yield* read;
  const { effective, policy, sliceActive } = yield* resolveActive(transaction, records, scope, {
    legalEntityId,
    marketId: requestedMarket,
  });
  return yield* Schema.decodeUnknownEffect(
    CapabilitiesViewSchema,
    strict,
  )({
    ...effective,
    capabilitiesRevision: revision,
    configured: policy.options,
    installed: states,
    scope,
    supported: supportedValues,
    usableNow: yield* usableNow(policy, states, sliceActive),
  }).pipe(Effect.mapError(unavailable));
});

const decodeStatus = Schema.decodeUnknownEffect(ActivationStatusSchema, strict);
const targetVisibleTo = (target: typeof Schema.Unknown.Type, rows: StorefrontRowAccess): boolean => {
  const decoded = Schema.decodeUnknownOption(ConfigurationTargetSchema, strict)(target);
  return Option.exists(decoded, (value) => configurationTargetVisible(value, rows));
};

/**
 * The outcome of one action invocation from its immutable rows only: an activation, else a validation,
 * else a draft revision; no row means the invocation never committed and a retry is safe. A row
 * whose target is outside the read's rows answers exactly as a missing row does.
 */
const readStatus = Effect.fn('CommerceSearch.readActivationStatus')(function* readStatus(
  transaction: ScopedTransactionExecutor,
  request: ActivationStatusRequest,
  rows: StorefrontRowAccess,
) {
  const { actionInvocationId } = yield* admit(ActivationStatusRequestSchema, request, 'Invalid action invocation id');
  const { tenantId } = transaction.scope;
  const activation = transaction
    .select({
      entry: jsonObject({
        activationId: configurationActivations.activationId,
        generation: configurationActivations.generation,
        revisionId: configurationActivations.revisionId,
        target: configurationActivations.target,
      }).as('entry'),
    })
    .from(configurationActivations)
    .where(
      and(
        eq(configurationActivations.tenantId, tenantId),
        eq(configurationActivations.actionInvocationId, actionInvocationId),
      ),
    );
  const validation = transaction
    .select({
      entry: jsonObject({
        outcome: configurationValidations.outcome,
        revisionId: configurationValidations.revisionId,
        target: sql`${configurationValidations.basis} -> 'target'`,
      }).as('entry'),
    })
    .from(configurationValidations)
    .where(
      and(
        eq(configurationValidations.tenantId, tenantId),
        eq(configurationValidations.actionInvocationId, actionInvocationId),
      ),
    );
  const revision = transaction
    .select({ entry: jsonObject({ target: configurationRevisions.editedTarget }).as('entry') })
    .from(configurationRevisions)
    .where(
      and(
        eq(configurationRevisions.tenantId, tenantId),
        eq(configurationRevisions.actionInvocationId, actionInvocationId),
      ),
    );
  const [cut] = yield* transaction
    .select({
      activation: sql<{
        activationId: string;
        generation: number;
        revisionId: string;
        target: unknown;
      } | null>`(${activation})`,
      activeGeneration: configurationHeads.activeGeneration,
      revision: sql<{ target: unknown } | null>`(${revision})`,
      validation: sql<{ outcome: string; revisionId: string; target: unknown } | null>`(${validation})`,
    })
    .from(readAnchor)
    .leftJoin(configurationHeads, eq(configurationHeads.tenantId, tenantId))
    .pipe(Effect.mapError(unavailable));
  const decode = (status: typeof Schema.Unknown.Type) => decodeStatus(status).pipe(Effect.mapError(unavailable));
  if (cut === undefined) {
    return yield* unavailable('Missing activation status cut');
  }
  const answer = cut.activation ?? cut.validation ?? cut.revision;
  if (answer === null || !targetVisibleTo(answer.target, rows)) {
    return yield* decode({ state: 'UNKNOWN' });
  }
  if (cut.activation !== null) {
    return yield* decode(
      cut.activation.generation === cut.activeGeneration
        ? { ...cut.activation, state: 'EFFECTIVE' }
        : { state: ACCEPTED, target: cut.activation.target },
    );
  }
  if (cut.validation !== null) {
    const { outcome, revisionId, target } = cut.validation;
    return yield* decode(
      outcome === 'READY'
        ? { revisionId, state: 'PREPARED', target }
        : { code: 'NOT_READY', state: 'REJECTED', target },
    );
  }
  return yield* decode(cut.revision === null ? { state: 'UNKNOWN' } : { state: ACCEPTED, target: cut.revision.target });
});

const decodeReadiness = (readiness: typeof Schema.Unknown.Type) =>
  Schema.decodeUnknownEffect(
    SearchConfigurationReadinessResponseSchema,
    strict,
  )(readiness).pipe(Effect.mapError(unavailable));
const targetsEqual = Schema.toEquivalence(ConfigurationTargetSchema);
const basisFingerprint = (envelope: typeof Schema.Unknown.Type) =>
  Schema.decodeUnknownEffect(ConfigurationJsonSchema)(envelope).pipe(
    Effect.flatMap(fingerprintConfigurationSection),
    Effect.mapError(unavailable),
  );

/**
 * Whether ACTIVATE can take one revision for one target now. The candidate is assessed exactly as a validation
 * assesses it, recording nothing, requesting no lane and locking no row: every statement reads its own committed
 * snapshot, so activation and the projection runner never wait on this read. The answer is advice; activation
 * re-checks everything under its own locks. The head is read last, after the latest validation: READY therefore
 * names a validation recorded at the generation it reports, and an activation committing during the read turns
 * the answer to VALIDATION_REQUIRED at the new generation instead of READY at a replaced one.
 */
const readReadiness = Effect.fn('CommerceSearch.readRevisionReadiness')(function* readReadiness(
  context: ConfigurationCommandContext,
  request: RevisionReadinessRequest,
) {
  const { revisionId, target } = yield* admit(
    SearchConfigurationReadinessRequestSchema,
    request,
    'Invalid revision readiness request',
  );
  const { records, tenantId } = context;
  const revision = yield* records.loadRevision(revisionId).pipe(
    Effect.map(Option.some),
    Effect.catchTag('CONFIGURATION_NOT_FOUND', () => Effect.succeedNone),
  );
  if (Option.isNone(revision)) {
    return yield* decodeReadiness({ state: 'UNKNOWN' });
  }
  const sections = yield* missingAsUnavailable(records.loadSections(revisionId));
  const registry = yield* CommerceSearchCapabilities;
  const current = yield* assessActivationReadiness(
    context,
    { revision: revision.value, sections, target },
    (inventory) => collectConfigurationAssessmentFacts(tenantId, inventory, registry),
  ).pipe(
    Effect.map(Option.some),
    Effect.catchTags({
      CONFIGURATION_NOT_FOUND: (missing) => missing.pipe(unavailable, Effect.fail),
      INVALID_CONFIGURATION_WRITE: () => Effect.succeedNone,
    }),
  );
  const ready = Option.exists(current, ({ verdict }) => verdict.outcome === READY);
  const validation = ready ? yield* records.loadLatestValidation(revisionId) : undefined;
  const { activeGeneration } = yield* records.loadHead();
  const assessed = { activeGeneration, revisionId, target };
  if (Option.isNone(current)) {
    return yield* decodeReadiness({ ...assessed, state: 'INELIGIBLE' });
  }
  const { basis, verdict } = current.value;
  if (!ready) {
    return yield* decodeReadiness({
      ...assessed,
      problems: verdict.problems,
      state: 'BLOCKED',
      warnings: verdict.warnings,
    });
  }
  const holds =
    validation !== undefined &&
    validation.outcome === READY &&
    targetsEqual(validation.target, target) &&
    validation.revisionFingerprint === revision.value.fingerprint &&
    validation.observedGeneration === activeGeneration &&
    validation.basisFingerprint === (yield* basisFingerprint({ basis, target }));
  return yield* decodeReadiness(
    holds
      ? { ...assessed, state: READY, validationId: validation.validationId, warnings: verdict.warnings }
      : { ...assessed, state: 'VALIDATION_REQUIRED', warnings: verdict.warnings },
  );
});

type ReadFailure = ConfigurationPersistenceUnavailable | ConfigurationReadInvalid;

/** Tenant configuration reads, revision readiness and seller-scoped capability readiness. */
export interface ConfigurationReads {
  readonly readActivationStatus: (request: ActivationStatusRequest) => Effect.Effect<ActivationStatus, ReadFailure>;
  readonly readCapabilitiesView: (
    request: CapabilitiesViewRequest,
  ) => Effect.Effect<CapabilitiesView, ReadFailure, CommerceSearchCapabilities>;
  readonly readConfigurationRevisions: (
    request: ConfigurationRevisionsRequest,
  ) => Effect.Effect<ConfigurationRevisionsPage, ReadFailure>;
  readonly readConfigurationView: (request: ConfigurationViewRequest) => Effect.Effect<ConfigurationView, ReadFailure>;
  readonly readRevisionReadiness: (
    request: RevisionReadinessRequest,
  ) => Effect.Effect<SearchConfigurationReadiness, ReadFailure, CommerceSearchCapabilities>;
}

/** Only capability readiness combines tenant policy with seller-scoped evidence. */
export const makeConfigurationReads: ReadServiceFactory<ConfigurationReads> = (
  transaction,
  scope,
  _compositionRevision,
  listAccess,
) =>
  Effect.sync(() => {
    const rows = storefrontRowAccess(listAccess);
    const repository = makeConfigurationRepository(transaction, {
      codecs: configurationStorageCodecs,
      principalId: scope.principalId,
    });
    const records: ConfigurationRecords = repository;
    const context: ConfigurationCommandContext = {
      records: repository,
      routines: transaction,
      tenantId: transaction.scope.tenantId,
    };
    const tenantWide = <A, E, R>(read: Effect.Effect<A, E, R>) =>
      transaction.scope.legalEntityId === undefined
        ? read
        : Effect.fail(unavailable('Configuration reads run in a Tenant-wide transaction'));
    return {
      readActivationStatus: (request) => tenantWide(readStatus(transaction, request, rows)),
      readCapabilitiesView: (request) => readCapabilities(transaction, records, request),
      readConfigurationRevisions: (request) => tenantWide(readHistory(transaction, request, rows)),
      readConfigurationView: (request) => tenantWide(readView(transaction, records, request)),
      readRevisionReadiness: (request) => tenantWide(readReadiness(context, request)),
    };
  });
