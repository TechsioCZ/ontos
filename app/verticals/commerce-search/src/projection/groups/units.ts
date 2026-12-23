import { GuestCoverageSliceSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  publicCategoryChangesRoutine,
  publicCategoryDocumentsRoutine,
  PublicCategoryChangesRowSchema,
} from '@app/catalog-selection-contracts/public-category-documents';
import {
  publishedStorefrontChangesRoutine,
  publishedStorefrontDocumentsRoutine,
  PublishedStorefrontChangesRowSchema,
} from '@app/content-contracts/published-search-documents';
import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
  CoreSearchProjectionUnitSchema,
  defineScopedRoutine,
} from '@app/core-runtime';
import type {
  CoreSearchCoverageValidation,
  CoreSearchProjectionRegistration,
  CoreSearchProjectionUnit,
  CoreSearchStructuredProfile,
  OutboxWorkerHandlerContext,
  ScopedRoutineInvoker,
} from '@app/core-runtime';
import {
  coreSearchStableDigest,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import { DateTime, Effect, Option, Schema } from 'effect';

import type { CommerceSearchCapabilities } from '../../capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../../shared/configuration/capabilities.ts';
import { discoveryGroupActive } from '../../configuration/policy/effective.ts';
import { discoveryStructuredProfile } from '../../configuration/policy/profile.ts';
import type { SearchOptions } from '../../configuration/policy/schema.ts';
import { DISCOVERY_GROUP_KINDS } from '../../database/schema.ts';
import {
  DiscoverySliceIdSchema,
  discoveryLexicalScope,
  effectiveOptions,
  laneStructured,
} from '../lane-build/descriptor.ts';
import type { LaneWork } from '../lane-build/descriptor.ts';
import { runRoutines } from '../run/routines.sql.ts';
import { contentPageChoice, ContentPageChoiceSchema, wantedOf } from './page-choice.ts';
import type { ContentPageChoice } from './page-choice.ts';
import { discoveryProjectionWorker, isDiscoveryRunner } from '../run/registration.ts';
import {
  CATEGORY_GROUP_MODULE,
  CATEGORY_GROUP_RESOURCE_TYPE,
  CONTENT_GROUP_MODULE,
  CONTENT_GROUP_RESOURCE_TYPE,
} from './documents.ts';

/*
 * The Category and Content group units of one seller (D26): one Core projection unit per storefront, language tag,
 * group and group profile, built from the owners' paged reads and kept current from their change reads. Markets and
 * company slices of one storefront and language share a Category unit. A Content unit holds the pages of one page
 * choice: the storefront's channel and the registration its own determinations are read for, so the Guest slices
 * (B2C) and the company slices (B2B) of a storefront each read their own. The seller's runner alone writes the unit
 * rows, through lease-fenced routines; nothing serves from a unit before step 8 points a slice at it.
 */

export const GROUP_PROJECTION_KEY = 'commerce.search.discovery-groups';
const WRITER_MODULE_KEY = 'commerce.search';

export type DiscoveryGroupKind = (typeof DISCOVERY_GROUP_KINDS)[number];
const CATEGORIES: DiscoveryGroupKind = 'CATEGORIES';
export const isCategoryGroup = (group: DiscoveryGroupKind) => group === CATEGORIES;

const groupSources = {
  CATEGORIES: { moduleId: CATEGORY_GROUP_MODULE, resourceType: CATEGORY_GROUP_RESOURCE_TYPE },
  CONTENT: { moduleId: CONTENT_GROUP_MODULE, resourceType: CONTENT_GROUP_RESOURCE_TYPE },
} as const;
/** The configuration's key of each group's Full Search and suggestion settings. */
const optionGroups = { CATEGORIES: 'categories', CONTENT: 'content' } as const;
/**
 * The owner capability each group is read through; a group whose owner this host does not install has no unit. That
 * is the same host-wide fact the query path reads (`groupOwnerInstalled`). A Tenant on which the owner module is not
 * active needs no exception: the owners' runner reads answer the verified Tenant under the owner's tenant RLS with no
 * module check, never refusing, so its unit builds from what the owner holds for it (nothing, for a Tenant that never
 * used the module) and serves; the group answers that, as the query path's owner reads answer it today.
 */
const groupCapabilities = { CATEGORIES: 'catalog.category-public', CONTENT: 'content.publication' } as const;

const strict = { onExcessProperty: 'error' } as const;
export const groupUnavailable = (reason: string, cause?: unknown) =>
  new CoreSearchProjectionUnavailable({ cause, code: 'core_search_projection_unavailable', reason });
const invalid = (reason: string, cause?: unknown) =>
  new CoreSearchProjectionInvalid({ cause, code: 'core_search_projection_invalid', reason });

const decodeUnit = Schema.decodeEffect(CoreSearchProjectionUnitSchema, strict);
/** The Core projection unit of one group unit: its own slice of the group projection, keyed by the unit id. */
export const groupProjectionUnit = (input: {
  readonly group: DiscoveryGroupKind;
  readonly tenantId: string;
  readonly unitId: string;
}) =>
  decodeUnit({
    ...groupSources[input.group],
    projection: { projectionKey: GROUP_PROJECTION_KEY, sliceKey: input.unitId, writerModuleKey: WRITER_MODULE_KEY },
    tenantId: input.tenantId,
  }).pipe(Effect.mapError((cause) => groupUnavailable('The group unit identity is invalid', cause)));

/* The stored unit ------------------------------------------------------------------------------- */

const DecimalSchema = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)$/u));
/** The id of one group unit row; it is also the slice key of the unit's Core projection. */
export const GroupUnitIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('DiscoveryGroupUnitId'));
/** The Core generation key of one group unit rebuild. */
export const GroupGenerationKeySchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('DiscoveryGroupGenerationKey'),
);
const { storefrontAppId: StorefrontAppIdSchema } = GuestCoverageSliceSchema.fields;

/**
 * The checkpoint of one rebuild, written after every staged Core page. Before the first page it is `{}`; `begun`
 * holds what the traversal started from, `cursor` the last owner key it staged, and `done` that the inventory ended.
 */
export const GroupBuildSchema = Schema.Struct({
  begun: Schema.optionalKey(
    Schema.Struct({
      expectedActiveRevision: DecimalSchema,
      expectedInvalidationRevision: DecimalSchema,
      generationKey: GroupGenerationKeySchema,
      /** The Catalog source incarnation the traversal started under; none for Content. */
      incarnation: Schema.optionalKey(Schema.String),
      /** The owner's next effective edge at the start (epoch milliseconds); none for Content or without one. */
      nextEdgeMs: Schema.optionalKey(Schema.Finite),
      /** The owner position read before the first page: the unit covers it once active. */
      position: DecimalSchema,
      /** When the start position was read (epoch milliseconds). */
      positionAtMs: Schema.Finite,
      rebuildVersion: DecimalSchema,
    }),
  ),
  cursor: Schema.optionalKey(Schema.String),
  digest: Schema.optionalKey(Schema.String),
  documentCount: Schema.optionalKey(Schema.Int),
  done: Schema.optionalKey(Schema.Boolean),
  page: Schema.optionalKey(Schema.Int),
  /** Owner keys of the rows skipped so far, each once. */
  skipped: Schema.String.pipe(Schema.Array, Schema.optionalKey),
});
export type GroupBuild = typeof GroupBuildSchema.Type;

export const GroupUnitRowSchema = Schema.Struct({
  analyzerIdentity: Schema.String,
  build: Schema.OptionFromNullOr(GroupBuildSchema),
  /** A Content unit's channel; none for a Category unit. */
  channel: Schema.OptionFromNullOr(ContentPageChoiceSchema.fields.channel),
  coreActiveRevision: Schema.OptionFromNullOr(DecimalSchema),
  coreInvalidationRevision: Schema.OptionFromNullOr(DecimalSchema),
  coveredAtMs: Schema.OptionFromNullOr(DecimalSchema),
  coveredPosition: Schema.OptionFromNullOr(DecimalSchema),
  groupKind: Schema.Literals(DISCOVERY_GROUP_KINDS),
  incarnation: Schema.OptionFromNullOr(Schema.String),
  languageTag: Schema.String,
  nextEdgeMs: Schema.OptionFromNullOr(DecimalSchema),
  profile: CoreSearchStructuredProfileSchema,
  profileFingerprint: Schema.String,
  skippedCount: Schema.Int,
  state: Schema.Literals(['REQUESTED', 'SERVING']),
  storefrontAppId: StorefrontAppIdSchema,
  /** A Content unit's registration; none for a Category unit. */
  storefrontApplicationId: Schema.OptionFromNullOr(ContentPageChoiceSchema.fields.storefrontApplicationId),
  unitId: GroupUnitIdSchema,
});
export type GroupUnitRow = typeof GroupUnitRowSchema.Type;

/** The page choice a stored Content unit was requested for; none for a Category unit. */
export const pageChoiceOfRow = (row: Pick<GroupUnitRow, 'channel' | 'storefrontApplicationId'>) =>
  Option.map(Option.all({ channel: row.channel, storefrontApplicationId: row.storefrontApplicationId }), (choice) => ({
    channel: choice.channel,
    storefrontApplicationId: choice.storefrontApplicationId,
  }));
const decodeUnitRow = Schema.decodeUnknownEffect(GroupUnitRowSchema, strict);
const encodeBuild = Schema.encodeEffect(GroupBuildSchema);

const define = <Row extends Schema.ConstraintDecoder<object>, const Parameters extends Parameters_>(
  definition: { readonly name: string; readonly parameters: Parameters; readonly routineKey: string },
  resultSchema: Row,
) =>
  defineScopedRoutine({
    name: definition.name,
    ownerModuleKey: 'commerce.search',
    parameters: definition.parameters,
    resultSchema,
    routineKey: definition.routineKey,
    schema: 'commerce_search',
  });
type Parameters_ = (typeof runRoutines)[keyof typeof runRoutines]['parameters'];

const applied = Schema.Struct({ applied: Schema.Literal(true) });
const routines = {
  attachGroupUnits: define(runRoutines.attachGroupUnits, Schema.Struct({ sliceId: DiscoverySliceIdSchema })),
  readGroupUnits: define(runRoutines.readGroupUnits, Schema.Struct({ unit: Schema.Json })),
  rebuildGroupUnits: define(runRoutines.rebuildGroupUnits, Schema.Struct({ unitId: GroupUnitIdSchema })),
  recordGroupBuild: define(runRoutines.recordGroupBuild, applied),
  recordGroupCatchUp: define(runRoutines.recordGroupCatchUp, applied),
  requestGroupUnit: define(runRoutines.requestGroupUnit, applied),
  retireGroupUnits: define(runRoutines.retireGroupUnits, Schema.Struct({ unitId: GroupUnitIdSchema })),
  serveGroupUnit: define(runRoutines.serveGroupUnit, applied),
};

const failed = (routineKey: string) => (cause: unknown) =>
  groupUnavailable(`Group routine ${routineKey} failed`, cause);
const exactlyOne =
  (routineKey: string) =>
  <Row>(rows: readonly Row[]) =>
    rows.length === 1 ? Effect.void : Effect.fail(groupUnavailable(`Group routine ${routineKey} applied nothing`));

/** The Core revisions, owner position and instant a serving unit covers. */
export interface GroupCoverage {
  readonly coreActiveRevision: string;
  readonly coreInvalidationRevision: string;
  readonly coveredAtMs: number;
  readonly coveredPosition: string;
  readonly nextEdgeMs: Option.Option<number>;
}

/** An instant as a routine's timestamptz argument: ISO text at the driver edge. */
const instant = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const edge = (nextEdgeMs: Option.Option<number>) => Option.getOrNull(nextEdgeMs.pipe(Option.map(instant)));

/** The seller's group unit rows under the runner lease of `runnerId`, over one seller-scoped routine invoker. */
export const groupUnitState = (invoker: ScopedRoutineInvoker, runnerId: string) => ({
  /**
   * Point the serving slices at the serving unit of each group wanted under configuration `generation`; nothing once
   * another generation is active. The slices whose pointers moved.
   */
  attachUnits: (wanted: readonly DesiredGroupUnit[], generation: number) =>
    invoker.invoke(routines.attachGroupUnits, [runnerId, wantedOf(wanted), generation]).pipe(
      Effect.mapError(failed(runRoutines.attachGroupUnits.routineKey)),
      Effect.map((rows) => rows.map(({ sliceId }) => sliceId)),
    ),
  /** RECOVER: every live unit rebuilds from empty; the units that will. */
  rebuildUnits: () =>
    invoker.invoke(routines.rebuildGroupUnits, [runnerId]).pipe(
      Effect.mapError(failed(runRoutines.rebuildGroupUnits.routineKey)),
      Effect.map((rows) => rows.map(({ unitId }) => unitId)),
    ),
  /** Retire the live units no wanted group names and no live slice points at; the units retired. */
  readUnits: () =>
    invoker.invoke(routines.readGroupUnits, []).pipe(
      Effect.mapError(failed(runRoutines.readGroupUnits.routineKey)),
      Effect.flatMap((rows) => Effect.forEach(rows, ({ unit }) => decodeUnitRow(unit), { concurrency: 1 })),
      Effect.mapError((cause) => groupUnavailable('The group units are outside their contract', cause)),
    ),
  recordBuild: Effect.fnUntraced(function* recordBuild(unitId: string, build: Option.Option<GroupBuild>) {
    const encoded = Option.isNone(build)
      ? null
      : yield* encodeBuild(build.value).pipe(
          Effect.mapError((cause) => groupUnavailable('The group build checkpoint cannot be encoded', cause)),
        );
    const rows = yield* invoker
      .invoke(routines.recordGroupBuild, [runnerId, unitId, encoded])
      .pipe(Effect.mapError(failed(runRoutines.recordGroupBuild.routineKey)));
    return yield* exactlyOne(runRoutines.recordGroupBuild.routineKey)(rows);
  }),
  recordCatchUp: (unitId: string, coverage: GroupCoverage, skipped: number) =>
    invoker
      .invoke(routines.recordGroupCatchUp, [
        runnerId,
        unitId,
        coverage.coreActiveRevision,
        coverage.coreInvalidationRevision,
        coverage.coveredPosition,
        instant(coverage.coveredAtMs),
        edge(coverage.nextEdgeMs),
        skipped,
      ])
      .pipe(
        Effect.mapError(failed(runRoutines.recordGroupCatchUp.routineKey)),
        Effect.flatMap(exactlyOne(runRoutines.recordGroupCatchUp.routineKey)),
      ),
  requestUnit: (unit: DesiredGroupUnit, unitId: string) =>
    invoker
      .invoke(routines.requestGroupUnit, [
        runnerId,
        unitId,
        unit.storefrontAppId,
        unit.languageTag,
        unit.group,
        unit.profileFingerprint,
        unit.profile,
        unit.analyzerIdentity,
        unit.pageChoice.pipe(
          Option.map(({ channel }) => channel),
          Option.getOrNull,
        ),
        unit.pageChoice.pipe(
          Option.map(({ storefrontApplicationId }) => storefrontApplicationId),
          Option.getOrNull,
        ),
      ])
      .pipe(
        Effect.mapError(failed(runRoutines.requestGroupUnit.routineKey)),
        Effect.map((rows) => rows.length === 1),
      ),
  retireUnits: (wanted: readonly DesiredGroupUnit[]) =>
    invoker.invoke(routines.retireGroupUnits, [runnerId, wantedOf(wanted)]).pipe(
      Effect.mapError(failed(runRoutines.retireGroupUnits.routineKey)),
      Effect.map((rows) => rows.map(({ unitId }) => unitId)),
    ),
  serveUnit: (unitId: string, coverage: GroupCoverage, incarnation: Option.Option<string>, skipped: number) =>
    invoker
      .invoke(routines.serveGroupUnit, [
        runnerId,
        unitId,
        coverage.coreActiveRevision,
        coverage.coreInvalidationRevision,
        coverage.coveredPosition,
        instant(coverage.coveredAtMs),
        edge(coverage.nextEdgeMs),
        Option.getOrNull(incarnation),
        skipped,
      ])
      .pipe(
        Effect.mapError(failed(runRoutines.serveGroupUnit.routineKey)),
        Effect.flatMap(exactlyOne(runRoutines.serveGroupUnit.routineKey)),
      ),
});
export type GroupUnitState = ReturnType<typeof groupUnitState>;

/* The owners' paged and change reads ------------------------------------------------------------ */

const ownerFailed = (reason: string) => (cause: unknown) => groupUnavailable(reason, cause);
const decodeCategoryChanges = Schema.decodeUnknownEffect(PublicCategoryChangesRowSchema);
const decodeContentChanges = Schema.decodeUnknownEffect(PublishedStorefrontChangesRowSchema);
const singleAnswer = <Value>(rows: readonly Value[], reason: string) => {
  const [row] = rows;
  return rows.length === 1 && row !== undefined ? Effect.succeed(row) : Effect.fail(groupUnavailable(reason));
};

/** The pages of one storefront page choice: its application id and its channel and registration. */
export interface ContentReadScope extends ContentPageChoice {
  readonly storefrontAppId: string;
}

/** The Content read scope of a stored Content unit; a unit requested before page choices has none to read. */
export const contentReadScopeOf = (
  row: Pick<GroupUnitRow, 'channel' | 'storefrontAppId' | 'storefrontApplicationId'>,
) =>
  Option.match(pageChoiceOfRow(row), {
    onNone: () => Effect.fail(groupUnavailable('The Content unit names no page choice')),
    onSome: (choice): Effect.Effect<ContentReadScope> =>
      Effect.succeed({ ...choice, storefrontAppId: row.storefrontAppId }),
  });

/**
 * The Catalog and Content runner reads over the seller's routine invoker: scoped routines, the Tenant injected by Core.
 * Document pages come back as raw rows; the builder decodes each one alone. Content is read for one storefront page
 * choice at a time.
 */
export const groupOwnerReads = (invoker: ScopedRoutineInvoker) => ({
  categoryChanges: (afterEpoch: string, edgesAfterMs: Option.Option<number>, limit: number) =>
    invoker.invoke(publicCategoryChangesRoutine, [afterEpoch, edge(edgesAfterMs), limit]).pipe(
      Effect.mapError(ownerFailed('Catalog Category changes are unavailable')),
      Effect.flatMap((rows) => singleAnswer(rows, 'Catalog answered no Category changes')),
      Effect.flatMap(({ public_category_changes: answer }) => decodeCategoryChanges(answer)),
      Effect.mapError(ownerFailed('Catalog Category changes are outside their contract')),
    ),
  categoryDocuments: (
    locale: string,
    page: { readonly after: Option.Option<string>; readonly ids: Option.Option<readonly string[]> },
    limit: number,
  ) =>
    invoker
      .invoke(publicCategoryDocumentsRoutine, [locale, Option.getOrNull(page.after), Option.getOrNull(page.ids), limit])
      .pipe(Effect.mapError(ownerFailed('Catalog public Categories are unavailable'))),
  contentChanges: (scope: ContentReadScope, afterPosition: string, limit: number) =>
    invoker
      .invoke(publishedStorefrontChangesRoutine, [
        afterPosition,
        limit,
        scope.storefrontAppId,
        scope.channel,
        scope.storefrontApplicationId,
      ])
      .pipe(
        Effect.mapError(ownerFailed('Content published page changes are unavailable')),
        Effect.flatMap((rows) => singleAnswer(rows, 'Content answered no published page changes')),
        Effect.flatMap(({ published_search_changes: answer }) => decodeContentChanges(answer)),
        Effect.mapError(ownerFailed('Content published page changes are outside their contract')),
      ),
  contentDocuments: (
    scope: ContentReadScope,
    language: string,
    page: { readonly after: Option.Option<string>; readonly ids: Option.Option<readonly string[]> },
    limit: number,
  ) =>
    invoker
      .invoke(publishedStorefrontDocumentsRoutine, [
        language,
        Option.getOrNull(page.after),
        Option.getOrNull(page.ids),
        limit,
        scope.storefrontAppId,
        scope.channel,
        scope.storefrontApplicationId,
      ])
      .pipe(Effect.mapError(ownerFailed('Content published pages are unavailable'))),
});
export type GroupOwnerReads = ReturnType<typeof groupOwnerReads>;

/* The units the seller's configuration asks for ------------------------------------------------- */

/** One group unit the seller's live slices and the Tenant's effective configuration ask for. */
export interface DesiredGroupUnit {
  readonly analyzerIdentity: string;
  readonly group: DiscoveryGroupKind;
  readonly languageTag: string;
  /** A Content unit's page choice; none for a Category unit. */
  readonly pageChoice: Option.Option<ContentPageChoice>;
  readonly profile: CoreSearchStructuredProfile;
  /**
   * The unit's shape: the fingerprint of its Core profile and, for a Content unit, its page choice. Units are compared,
   * requested, pointed at and retired by it; Core is asked with the profile's own fingerprint.
   */
  readonly profileFingerprint: string;
  readonly storefrontAppId: string;
}

/** The identity a stored unit is compared by: storefront, language, group and shape. */
export const groupUnitKey = (
  unit: Pick<DesiredGroupUnit, 'languageTag' | 'profileFingerprint' | 'storefrontAppId'> & {
    readonly group: DiscoveryGroupKind;
  },
) => coreSearchStableDigest([unit.storefrontAppId, unit.languageTag, unit.group, unit.profileFingerprint]);

type DiscoveryAnalyzer = Parameters<typeof discoveryStructuredProfile>[0]['analyzer'];

/** The shape of a unit: its Core profile's fingerprint, and a Content unit's page choice. */
const unitFingerprint = (profile: CoreSearchStructuredProfile, pageChoice: Option.Option<ContentPageChoice>) => {
  const fingerprint = coreSearchStructuredProfileFingerprint(profile);
  return Option.match(pageChoice, {
    onNone: () => fingerprint,
    onSome: ({ channel, storefrontApplicationId }) =>
      coreSearchStableDigest([fingerprint, channel, storefrontApplicationId]),
  });
};

const unitOfProfile = (
  scope: { readonly languageTag: string; readonly storefrontAppId: string },
  analyzer: DiscoveryAnalyzer,
  group: DiscoveryGroupKind,
  profile: CoreSearchStructuredProfile,
  pageChoice: Option.Option<ContentPageChoice>,
): DesiredGroupUnit => {
  const choice = isCategoryGroup(group) ? Option.none<ContentPageChoice>() : pageChoice;
  return {
    analyzerIdentity: analyzer.kind === 'morphology' ? coreSearchStableDigest(analyzer.identity) : analyzer.kind,
    group,
    languageTag: scope.languageTag,
    pageChoice: choice,
    profile,
    profileFingerprint: unitFingerprint(profile, choice),
    storefrontAppId: scope.storefrontAppId,
  };
};

/**
 * The units one storefront and language needs under one set of effective options: one per group the options answer
 * and the host installs the owner of, each with the group's own profile. The Content unit is the one of `pageChoice`:
 * without a known page choice there is none, so the group is never read from another storefront's pages. The runner
 * asks this of the active configuration, the configuration assessment of the candidate it validates or activates, and
 * the query of the asking storefront.
 */
export const groupUnitsOfOptions = Effect.fn('CommerceSearch.groupUnitsOfOptions')(
  function* groupUnitsOfOptions(input: {
    readonly analyzer: DiscoveryAnalyzer;
    readonly installed: CommerceSearchCapabilityStates;
    readonly options: SearchOptions;
    readonly pageChoice: Option.Option<ContentPageChoice>;
    readonly scope: { readonly languageTag: string; readonly storefrontAppId: string };
  }) {
    const { analyzer, installed, options, pageChoice, scope } = input;
    const [language] = scope.languageTag.split('-');
    if (language !== 'cs' && language !== 'en') {
      return [];
    }
    const groups = DISCOVERY_GROUP_KINDS.filter(
      (group) =>
        discoveryGroupActive(options, optionGroups[group]) &&
        installed[groupCapabilities[group]].kind === 'installed' &&
        (isCategoryGroup(group) || Option.isSome(pageChoice)),
    );
    const profiles = yield* Effect.forEach(
      groups,
      (group) => discoveryStructuredProfile({ analyzer, group, language, metrics: [], options }),
      { concurrency: 1 },
    ).pipe(Effect.mapError((cause) => groupUnavailable('The group profile is invalid', cause)));
    return profiles.map((profile, index) =>
      unitOfProfile(scope, analyzer, groups[index] ?? CATEGORIES, profile, pageChoice),
    );
  },
);

/** One storefront and language of the seller's slices, with the page choices its slices name. */
interface SliceScope {
  readonly languageTag: string;
  readonly pageChoices: readonly ContentPageChoice[];
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

/**
 * The units of one storefront and language: the Category unit its effective configuration answers, and the Content unit
 * of each page choice its slices name.
 */
const unitsOfScope = Effect.fnUntraced(function* unitsOfScope(
  capabilities: CommerceSearchCapabilities['Service'],
  work: LaneWork,
  { pageChoices, ...scope }: SliceScope,
) {
  const analyzer = Option.getOrUndefined(capabilities.scopeEvidence(scope))?.profileAnalyzer;
  if (analyzer === undefined) {
    return [];
  }
  const options = yield* effectiveOptions(work, scope);
  const installed = yield* capabilities.read;
  const ofChoice = (pageChoice: Option.Option<ContentPageChoice>) =>
    groupUnitsOfOptions({ analyzer, installed, options, pageChoice, scope });
  const categories = (yield* ofChoice(Option.none())).filter(({ group }) => isCategoryGroup(group));
  const content = yield* Effect.forEach(pageChoices, (choice) => ofChoice(Option.some(choice)), { concurrency: 1 });
  return [...categories, ...content.flat().filter(({ group }) => !isCategoryGroup(group))];
});

/**
 * One Category unit per storefront, language and active group of the seller's live slices, and one Content unit per
 * page choice of them (each slice's channel and the registration its basis names), under the effective configuration
 * as a lane of that slice resolves it: the same analyzer evidence and the group's own profile. A language without an
 * analyzer, a group no storefront answers, or a slice whose registration is not recorded yet has none.
 */
export const desiredGroupUnits = Effect.fn('CommerceSearch.desiredGroupUnits')(function* desiredGroupUnits(
  capabilities: CommerceSearchCapabilities['Service'],
  target: { readonly tenantId: string; readonly work: LaneWork },
) {
  const { tenantId, work } = target;
  const scopes = new Map<string, SliceScope & { readonly choices: Map<string, ContentPageChoice> }>();
  for (const { channel, languageTag, storefrontAppId, storefrontApplicationId } of work.slices) {
    const key = coreSearchStableDigest([storefrontAppId, languageTag]);
    const scope = scopes.get(key) ?? { choices: new Map(), languageTag, pageChoices: [], storefrontAppId, tenantId };
    scopes.set(key, scope);
    for (const choice of Option.toArray(contentPageChoice(channel, Option.getOrUndefined(storefrontApplicationId)))) {
      scope.choices.set(coreSearchStableDigest([choice.channel, choice.storefrontApplicationId]), choice);
    }
  }
  const units = yield* Effect.forEach(
    [...scopes.values()],
    ({ choices, ...scope }) => unitsOfScope(capabilities, work, { ...scope, pageChoices: [...choices.values()] }),
    { concurrency: 1 },
  );
  return units.flat();
});

/* The Core registration of a unit --------------------------------------------------------------- */

const GroupTraversalCoverageSchema = Schema.Struct({
  documentCount: Schema.Int,
  kind: Schema.Literal('GROUP_TRAVERSAL'),
  position: DecimalSchema,
  skipped: Schema.Array(Schema.String),
  unitId: GroupUnitIdSchema,
});
const GroupChangeCoverageSchema = Schema.Struct({
  fromPosition: DecimalSchema,
  keys: Schema.Array(Schema.String),
  kind: Schema.Literal('GROUP_CHANGE'),
  toPosition: DecimalSchema,
  unitId: GroupUnitIdSchema,
});
/** What the runner states when it activates a rebuilt unit: the complete traversal from one owner position. */
export type GroupTraversalCoverage = typeof GroupTraversalCoverageSchema.Encoded;
/** What the runner states with a covered change: the owner keys it re-read between two owner positions. */
export type GroupChangeCoverage = typeof GroupChangeCoverageSchema.Encoded;

const sameUnit = (input: CoreSearchCoverageValidation, unit: CoreSearchProjectionUnit) =>
  input.tenantId === unit.tenantId &&
  input.moduleId === unit.moduleId &&
  input.resourceType === unit.resourceType &&
  input.projection.projectionKey === unit.projection.projectionKey &&
  input.projection.sliceKey === unit.projection.sliceKey &&
  input.projection.writerModuleKey === unit.projection.writerModuleKey;

/**
 * Core asks the owner adapter to accept each activation and checkpoint of a group unit: only the seller's verified
 * runner delivery, for exactly this unit, with a complete traversal whose document count is the staged one, or a
 * covered change between two owner positions that never goes back.
 */
export const validateGroupCoverage = Effect.fn('CommerceSearch.validateGroupCoverage')(function* validate(
  input: CoreSearchCoverageValidation,
  context: OutboxWorkerHandlerContext,
  unit: CoreSearchProjectionUnit,
) {
  if (!isDiscoveryRunner(context, input.tenantId) || !sameUnit(input, unit)) {
    return yield* invalid('A group unit is written only by its seller runner');
  }
  const sliceKey: string = unit.projection.sliceKey;
  if (input.kind === 'checkpoint') {
    const change = yield* Schema.decodeUnknownEffect(
      GroupChangeCoverageSchema,
      strict,
    )(input.coverage).pipe(Effect.mapError((cause) => invalid('Invalid group change coverage', cause)));
    return change.unitId === sliceKey && BigInt(change.toPosition) >= BigInt(change.fromPosition)
      ? yield* Effect.void
      : yield* invalid('The group change does not cover this unit forward');
  }
  const traversal = yield* Schema.decodeUnknownEffect(
    GroupTraversalCoverageSchema,
    strict,
  )(input.coverage).pipe(Effect.mapError((cause) => invalid('Invalid group traversal coverage', cause)));
  return traversal.unitId === sliceKey &&
    traversal.documentCount === input.documentCount &&
    input.expectedDocumentCount === input.documentCount &&
    input.coveredChangeKeys === undefined
    ? yield* Effect.void
    : yield* invalid('The group traversal does not match the staged generation');
});

/**
 * The registration of exactly one group unit: its group's source, its own slice of the group projection, the stored
 * profile and the storefront's lexical scope, and the seller runner as its only writer.
 */
export const groupRegistration = Effect.fn('CommerceSearch.groupRegistration')(function* groupRegistration(
  row: Pick<GroupUnitRow, 'groupKind' | 'languageTag' | 'profile' | 'storefrontAppId' | 'unitId'>,
  tenantId: string,
) {
  const unit = yield* groupProjectionUnit({ group: row.groupKind, tenantId, unitId: row.unitId });
  const [language = row.languageTag] = row.languageTag.split('-');
  const lexicalScope = yield* discoveryLexicalScope({ language, storefrontAppId: row.storefrontAppId, tenantId }).pipe(
    Effect.mapError((cause) => groupUnavailable('The group lexical scope is invalid', cause)),
  );
  const registration: CoreSearchProjectionRegistration = {
    projectionKey: GROUP_PROJECTION_KEY,
    sources: [groupSources[row.groupKind]],
    structured: laneStructured({ laneId: row.unitId, tenantId }, row.profile, lexicalScope),
    validateCoverage: (input, context) => validateGroupCoverage(input, context, unit),
    workers: [discoveryProjectionWorker],
    writerModuleKey: WRITER_MODULE_KEY,
  };
  return { registration, unit };
});
