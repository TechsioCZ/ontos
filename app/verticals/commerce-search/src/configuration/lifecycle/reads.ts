import type { ReadServiceFactory, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { Array as Arr, DateTime, Effect, Option, Order, Schema } from 'effect';

import { ConfigurationRecordIdSchema } from '../../../shared/actions/save-search-configuration-draft.ts';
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
  SearchLanguageTagSchema,
  SearchSortSchema,
  TypoBudgetsSchema,
  VariantPolicySchema,
  WeightClassSchema,
} from '../../../shared/configuration/policy.ts';
import type { OptionsSection, SearchSort } from '../../../shared/configuration/policy.ts';
import { StorefrontSortKeySchema } from '../../../shared/storefront-search-contracts.ts';
import { CommerceSearchCapabilities, commerceSearchCapabilityKeys } from '../../capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../capabilities/registry.ts';
import { configurationActivations, configurationRevisions, configurationValidations } from '../../database/schema.ts';
import { makeConfigurationRepository } from '../persistence/configuration-persistence.ts';
import type { ConfigurationActivation, ConfigurationRevision } from '../persistence/configuration-persistence.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../policy/defaults.ts';
import { effectiveCapabilityRequirements, resolveEffectivePolicy } from '../policy/effective.ts';
import type { EffectivePolicy, ResolveEffectivePolicyInput } from '../policy/effective.ts';
import type { ConfigurationNotFound } from './errors.ts';
import { ConfigurationPersistenceUnavailable } from './errors.ts';
import { configurationStorageCodecs } from './operations.ts';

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

const ViewRequestSchema = Schema.Struct({
  languageTag: Schema.optionalKey(SearchLanguageTagSchema),
  target: ConfigurationTargetSchema,
});
export type ConfigurationViewRequest = typeof ViewRequestSchema.Encoded;
const RevisionsRequestSchema = Schema.Struct({
  cursor: Schema.optionalKey(Schema.String),
  limit: Schema.Int.check(Schema.isBetween({ maximum: MAX_HISTORY_PAGE, minimum: 1 })),
});
export type ConfigurationRevisionsRequest = typeof RevisionsRequestSchema.Encoded;
const ActivationStatusRequestSchema = Schema.Struct({ actionInvocationId: ConfigurationRecordIdSchema });
export type ActivationStatusRequest = typeof ActivationStatusRequestSchema.Encoded;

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

const readHistory = Effect.fn('CommerceSearch.readConfigurationRevisions')(function* readHistory(
  transaction: ScopedTransactionExecutor,
  request: ConfigurationRevisionsRequest,
) {
  const { cursor, limit } = yield* admit(RevisionsRequestSchema, request, 'History page limit must be 1 to 100');
  const position = cursor === undefined ? undefined : yield* decodeCursor(cursor);
  const { tenantId } = transaction.scope;
  const rows = limit + 1;
  const [activations, validations, revisions] = yield* Effect.all(
    [
      transaction
        .select({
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
        })
        .from(configurationActivations)
        .where(
          and(
            eq(configurationActivations.tenantId, tenantId),
            afterCursor(
              position,
              ACTIVATION,
              configurationActivations.recordedAt,
              configurationActivations.activationId,
            ),
          ),
        )
        .orderBy(desc(configurationActivations.recordedAt), desc(configurationActivations.activationId))
        .limit(rows),
      transaction
        .select({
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
        })
        .from(configurationValidations)
        .where(
          and(
            eq(configurationValidations.tenantId, tenantId),
            afterCursor(
              position,
              VALIDATION,
              configurationValidations.recordedAt,
              configurationValidations.validationId,
            ),
          ),
        )
        .orderBy(desc(configurationValidations.recordedAt), desc(configurationValidations.validationId))
        .limit(rows),
      transaction
        .select({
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
        })
        .from(configurationRevisions)
        .where(
          and(
            eq(configurationRevisions.tenantId, tenantId),
            afterCursor(position, REVISION, configurationRevisions.recordedAt, configurationRevisions.revisionId),
          ),
        )
        .orderBy(desc(configurationRevisions.recordedAt), desc(configurationRevisions.revisionId))
        .limit(rows),
    ],
    { concurrency: 1 },
  ).pipe(Effect.mapError(unavailable));
  const entries = Arr.sort(
    [
      ...activations.map((activation): HistoryEntry => ({
        item: { activation: withoutNulls(activation), kind: ACTIVATION },
        position: { id: activation.activationId, instantKey: activation.recordedAt, kind: ACTIVATION },
      })),
      ...validations.map(({ outcome, problems, warnings, ...validation }): HistoryEntry => ({
        // The recorded verdict as stored; the page codec decodes it with ValidationVerdictSchema.
        item: { kind: VALIDATION, validation: { ...validation, assessment: { outcome, problems, warnings } } },
        position: { id: validation.validationId, instantKey: validation.recordedAt, kind: VALIDATION },
      })),
      ...revisions.map((revision): HistoryEntry => ({
        item: { kind: REVISION, revision: withoutNulls(revision) },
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
  read.pipe(Effect.catchTag('CONFIGURATION_NOT_FOUND', (missing) => Effect.fail(unavailable(missing))));
/** The repository reads the configuration views use, bound to the read transaction. */
interface ConfigurationRecords {
  readonly loadActivationByInvocation: (actionInvocationId: string) => StoredRead<ConfigurationActivation | undefined>;
  readonly loadActive: () => StoredRead<ConfigurationActivation | undefined>;
  readonly loadHead: () => StoredRead<{ readonly activeGeneration: number; readonly draftVersion: number }>;
  readonly loadRevision: (revisionId: string) => StoredRead<ConfigurationRevision>;
  readonly loadSections: (revisionId: string) => StoredRead<{ readonly options: OptionsSection }>;
}

/** The one (Storefront, language) whose effective configuration a view reports. */
const viewScope = Effect.fnUntraced(function* viewScope(
  transaction: ScopedTransactionExecutor,
  request: ConfigurationViewRequest,
) {
  const { languageTag, target } = yield* admit(ViewRequestSchema, request, 'Invalid configuration view request');
  if (target.kind !== 'STOREFRONT' || languageTag === undefined) {
    return yield* invalid('An effective configuration view names one Storefront target and its language');
  }
  return { languageTag, storefrontAppId: target.storefrontAppId, tenantId: transaction.scope.tenantId };
});

/**
 * The active generation resolved at its revision's pinned business defaults. Without an activation the
 * Tenant runs on the current defaults with no layer, so no value origin can cite a revision.
 */
const resolveActive = Effect.fn('CommerceSearch.resolveActiveConfiguration')(function* resolveActive(
  records: ConfigurationRecords,
  scope: ResolveEffectivePolicyInput['scope'],
) {
  const [head, active] = yield* missingAsUnavailable(
    Effect.all([records.loadHead(), records.loadActive()], { concurrency: 1 }),
  );
  if (active === undefined && head.activeGeneration !== 0) {
    return yield* unavailable('Missing active configuration activation');
  }
  const revision =
    active === undefined ? undefined : yield* missingAsUnavailable(records.loadRevision(active.revisionId));
  const businessDefaultsVersion = revision?.businessDefaultsVersion ?? BUSINESS_DEFAULTS_VERSION;
  if (businessDefaultsVersion !== discoveryDefaultsV1.version) {
    return yield* unavailable('Unsupported pinned business defaults version');
  }
  const section =
    active === undefined
      ? emptySection
      : (yield* missingAsUnavailable(records.loadSections(active.revisionId))).options;
  const policy = yield* resolveEffectivePolicy({
    businessDefaults: discoveryDefaultsV1,
    revisionId: active?.revisionId ?? businessDefaultsVersion,
    scope,
    section,
  }).pipe(Effect.mapError(unavailable));
  const effective =
    active === undefined
      ? { businessDefaultsVersion, generation: 0 }
      : {
          activationId: active.activationId,
          businessDefaultsVersion,
          generation: active.generation,
          revisionId: active.revisionId,
        };
  return { draftVersion: head.draftVersion, effective, policy };
});

const readView = Effect.fn('CommerceSearch.readConfigurationView')(function* readView(
  transaction: ScopedTransactionExecutor,
  records: ConfigurationRecords,
  request: ConfigurationViewRequest,
) {
  const scope = yield* viewScope(transaction, request);
  const { draftVersion, effective, policy } = yield* resolveActive(records, scope);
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
/** What the schema admits, independent of the Tenant's values and of installed adapters. */
const supportedValues = {
  autocompleteEnabled: toggles,
  autocompleteLimits: nonNegative,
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
) {
  const { requirements } = yield* effectiveCapabilityRequirements(policy);
  const installed = (key: keyof CommerceSearchCapabilityStates) => states[key].kind === INSTALLED;
  const ready = (group: string, value: string) =>
    requirements
      .filter(({ path: [first, second] }) => first === group && second === value)
      .every(({ capability }) => installed(capability));
  return {
    capabilities: Object.fromEntries(commerceSearchCapabilityKeys.map((key) => [key, installed(key)])),
    sorts: policy.options.allowedSorts.filter(
      (sort: SearchSort) => isStorefrontSort(sort) && ready('fullSearch', 'products') && ready('allowedSorts', sort),
    ),
  };
});

const readCapabilities = Effect.fn('CommerceSearch.readCapabilitiesView')(function* readCapabilities(
  transaction: ScopedTransactionExecutor,
  records: ConfigurationRecords,
  request: ConfigurationViewRequest,
) {
  const scope = yield* viewScope(transaction, request);
  const { read, revision } = yield* CommerceSearchCapabilities;
  const states = yield* read;
  const { effective, policy } = yield* resolveActive(records, scope);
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
    usableNow: yield* usableNow(policy, states),
  }).pipe(Effect.mapError(unavailable));
});

const decodeStatus = Schema.decodeUnknownEffect(ActivationStatusSchema, strict);

/**
 * The outcome of one action invocation from its immutable rows only: an activation, else a validation,
 * else a draft revision; no row means the invocation never committed and a retry is safe.
 */
const readStatus = Effect.fn('CommerceSearch.readActivationStatus')(function* readStatus(
  transaction: ScopedTransactionExecutor,
  records: ConfigurationRecords,
  request: ActivationStatusRequest,
) {
  const { actionInvocationId } = yield* admit(ActivationStatusRequestSchema, request, 'Invalid action invocation id');
  const { tenantId } = transaction.scope;
  const decode = (status: typeof Schema.Unknown.Type) => decodeStatus(status).pipe(Effect.mapError(unavailable));
  const activation = yield* missingAsUnavailable(records.loadActivationByInvocation(actionInvocationId));
  if (activation !== undefined) {
    const { activeGeneration } = yield* missingAsUnavailable(records.loadHead());
    const { activationId, generation, revisionId, target } = activation;
    return yield* decode(
      generation === activeGeneration
        ? { activationId, generation, revisionId, state: 'EFFECTIVE', target }
        : { state: ACCEPTED, target },
    );
  }
  const [validation] = yield* transaction
    .select({
      outcome: configurationValidations.outcome,
      revisionId: configurationValidations.revisionId,
      target: sql<Schema.Json>`${configurationValidations.basis} -> 'target'`,
    })
    .from(configurationValidations)
    .where(
      and(
        eq(configurationValidations.tenantId, tenantId),
        eq(configurationValidations.actionInvocationId, actionInvocationId),
      ),
    )
    .pipe(Effect.mapError(unavailable));
  if (validation !== undefined) {
    const { outcome, revisionId, target } = validation;
    return yield* decode(
      outcome === 'READY'
        ? { revisionId, state: 'PREPARED', target }
        : { code: 'NOT_READY', state: 'REJECTED', target },
    );
  }
  const [revision] = yield* transaction
    .select({ editedTarget: configurationRevisions.editedTarget })
    .from(configurationRevisions)
    .where(
      and(
        eq(configurationRevisions.tenantId, tenantId),
        eq(configurationRevisions.actionInvocationId, actionInvocationId),
      ),
    )
    .pipe(Effect.mapError(unavailable));
  return yield* decode(
    revision === undefined ? { state: 'UNKNOWN' } : { state: ACCEPTED, target: revision.editedTarget },
  );
});

type ReadFailure = ConfigurationPersistenceUnavailable | ConfigurationReadInvalid;

/** The four configuration reads of one Tenant-wide read transaction. */
export interface ConfigurationReads {
  readonly readActivationStatus: (request: ActivationStatusRequest) => Effect.Effect<ActivationStatus, ReadFailure>;
  readonly readCapabilitiesView: (
    request: ConfigurationViewRequest,
  ) => Effect.Effect<CapabilitiesView, ReadFailure, CommerceSearchCapabilities>;
  readonly readConfigurationRevisions: (
    request: ConfigurationRevisionsRequest,
  ) => Effect.Effect<ConfigurationRevisionsPage, ReadFailure>;
  readonly readConfigurationView: (request: ConfigurationViewRequest) => Effect.Effect<ConfigurationView, ReadFailure>;
}

/**
 * The configuration documents are Tenant-wide: a seller-scoped transaction is not their address and
 * every read fails before any statement.
 */
export const makeConfigurationReads: ReadServiceFactory<ConfigurationReads> = (transaction, scope) =>
  Effect.sync(() => {
    const records: ConfigurationRecords = makeConfigurationRepository(transaction, {
      codecs: configurationStorageCodecs,
      principalId: scope.principalId,
    });
    const tenantWide = <A, E, R>(read: Effect.Effect<A, E, R>) =>
      transaction.scope.legalEntityId === undefined
        ? read
        : Effect.fail(unavailable('Configuration reads run in a Tenant-wide transaction'));
    return {
      readActivationStatus: (request) => tenantWide(readStatus(transaction, records, request)),
      readCapabilitiesView: (request) => tenantWide(readCapabilities(transaction, records, request)),
      readConfigurationRevisions: (request) => tenantWide(readHistory(transaction, request)),
      readConfigurationView: (request) => tenantWide(readView(transaction, records, request)),
    };
  });
