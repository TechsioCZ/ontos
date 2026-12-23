import {
  PUBLIC_CATEGORY_DOCUMENT_PAGE,
  PublicCategoryDocumentRowSchema,
} from '@app/catalog-selection-contracts/public-category-documents';
import {
  PUBLISHED_SEARCH_DOCUMENT_PAGE,
  PublishedSearchScopeSchema,
  PublishedStorefrontDocumentRowSchema,
  STOREFRONT_SEARCH_TARGETS,
} from '@app/content-contracts/published-search-documents';
import type {
  CoreSearchProjectionDocument,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStoreService,
  CoreSearchProjectionUnavailable,
  CoreSearchProjectionUnit,
  CoreSearchStructuredBinding,
  OutboxWorkerHandlerContext,
} from '@app/core-runtime';
import { Clock, DateTime, Effect, Option, Predicate, Schema } from 'effect';

import { categoryGroupDocument, contentDocumentKey, contentGroupDocument, skippedGroupDocument } from './documents.ts';
import type { GroupDocumentOutcome } from './documents.ts';
import {
  contentReadScopeOf,
  GroupGenerationKeySchema,
  groupUnavailable,
  groupUnitKey,
  isCategoryGroup,
} from './units.ts';
import type {
  DesiredGroupUnit,
  GroupBuild,
  GroupOwnerReads,
  GroupTraversalCoverage,
  GroupUnitRow,
  GroupUnitState,
} from './units.ts';

/*
 * Rebuilding a group unit from empty, page by page, in the runner's rebuild slot after the Product lane builds (D26
 * design section 4). The owner position is read first; the owner inventory is then read in key order (Catalog 500,
 * Content 100 rows per read) and staged at most 1,000 documents per Core page; the checkpoint after each staged page
 * lets the next turn continue where this one stopped. Each owner row is decoded on its own: a row that does not decode
 * or a document Core refuses is skipped, logged and listed in the activation's coverage, and the rest of the unit
 * builds. The unit then covers the start position; catch-up continues from it, so a change during the traversal is
 * never lost.
 */

type Unavailable = InstanceType<typeof CoreSearchProjectionUnavailable>;

/** Most owner rows one Core page stages. */
export const GROUP_STAGE_ROWS = 1000;

/** The Core store of one group unit, bound to that unit's registration. */
export interface GroupUnitStore {
  readonly binding: CoreSearchStructuredBinding;
  readonly projection: Pick<CoreSearchProjectionStoreService, 'readGenerationForWorker' | 'rebuildGeneration'>;
  readonly unit: CoreSearchProjectionUnit;
}

/** One leased seller transaction of this delivery's runner: the unit rows and the owners' runner reads. */
export type GroupLease = <A>(
  work: (scope: { readonly owners: GroupOwnerReads; readonly state: GroupUnitState }) => Effect.Effect<A, Unavailable>,
) => Effect.Effect<A, Unavailable>;

export interface GroupBuildPorts {
  readonly context: OutboxWorkerHandlerContext;
  readonly leased: GroupLease;
  /** A new random identifier: a unit id or a generation key. */
  readonly newId: Effect.Effect<string>;
  readonly storeFor: (row: GroupUnitRow) => Effect.Effect<GroupUnitStore, Unavailable>;
}

/** Request every unit the seller's configuration asks for that no live unit stands for yet. */
export const requestGroupUnits = Effect.fn('CommerceSearch.requestGroupUnits')(function* requestGroupUnits(
  ports: Pick<GroupBuildPorts, 'leased' | 'newId'>,
  desired: readonly DesiredGroupUnit[],
  stored: readonly GroupUnitRow[],
) {
  const known = new Set(stored.map((row) => groupUnitKey({ ...row, group: row.groupKind })));
  const missing = desired.filter((unit) => !known.has(groupUnitKey(unit)));
  return yield* Effect.forEach(
    missing,
    (unit) =>
      ports.newId.pipe(Effect.flatMap((unitId) => ports.leased(({ state }) => state.requestUnit(unit, unitId)))),
    { concurrency: 1 },
  );
});

/* One owner row ------------------------------------------------------------------------------- */

const decodeCategoryRow = Schema.decodeUnknownOption(PublicCategoryDocumentRowSchema);
const decodeContentRow = Schema.decodeUnknownOption(PublishedStorefrontDocumentRowSchema);

/** The owner key a raw row names, whatever else it holds; the traversal continues after it. */
/** One row as an owner read returns it, before it is decoded. */
export type GroupOwnerRow = typeof Schema.Unknown.Type;

const rowKey = (row: GroupOwnerRow, field: 'categoryId' | 'useKey'): Option.Option<string> =>
  Predicate.hasProperty(row, field) && Predicate.isString(row[field]) && row[field].length > 0
    ? Option.some(row[field])
    : Option.none();

/** The document key a raw Content row names, whatever else it holds. */
const isScope = Schema.is(PublishedSearchScopeSchema);
export const contentRowKey = (raw: GroupOwnerRow): Option.Option<string> => {
  const scope = Predicate.hasProperty(raw, 'publicationScope') ? raw.publicationScope : undefined;
  return isScope(scope)
    ? Option.map(rowKey(raw, 'useKey'), (useKey) => contentDocumentKey(scope, useKey))
    : Option.none();
};

/** One owner row as a document of the unit, or the reason it is skipped. */
export const groupRowOutcome = (
  row: GroupUnitRow,
  binding: CoreSearchStructuredBinding,
  projectionVersion: string,
  raw: GroupOwnerRow,
): GroupDocumentOutcome => {
  const category = isCategoryGroup(row.groupKind);
  const key = Option.getOrElse(category ? rowKey(raw, 'categoryId') : contentRowKey(raw), () => '');
  const context = { binding, projectionVersion };
  return category
    ? Option.match(decodeCategoryRow(raw), {
        onNone: () => skippedGroupDocument(key, 'UNDECODABLE_ROW'),
        onSome: (decoded) => categoryGroupDocument(decoded, context),
      })
    : Option.match(decodeContentRow(raw), {
        onNone: () => skippedGroupDocument(key, 'UNDECODABLE_ROW'),
        onSome: (decoded) => contentGroupDocument(decoded, context),
      });
};

/** A skipped row in the log: group, unit, owner key and reason, never owner text. */
export const logSkipped = (row: GroupUnitRow, outcomes: readonly GroupDocumentOutcome[]) =>
  Effect.forEach(
    outcomes.flatMap((outcome) => (outcome.kind === 'skipped' ? [outcome] : [])),
    ({ reason, resourceId }) =>
      Effect.logWarning('commerce-search.group-document-skipped').pipe(
        Effect.annotateLogs({ group: row.groupKind, reason, resourceId, unitId: row.unitId }),
      ),
    { concurrency: 1, discard: true },
  );

/* The rebuild ---------------------------------------------------------------------------------- */

const pageSizeOf = (row: GroupUnitRow) =>
  isCategoryGroup(row.groupKind) ? PUBLIC_CATEGORY_DOCUMENT_PAGE : PUBLISHED_SEARCH_DOCUMENT_PAGE;
/** Most rows one owner page answers: a Content page is whole uses, each with up to one row per storefront target. */
const pageRowsOf = (row: GroupUnitRow) =>
  isCategoryGroup(row.groupKind)
    ? PUBLIC_CATEGORY_DOCUMENT_PAGE
    : PUBLISHED_SEARCH_DOCUMENT_PAGE * STOREFRONT_SEARCH_TARGETS;

/** The owner's position, the instant it was read at, its next edge and its incarnation, before the first page. */
const readStart = (owners: GroupOwnerReads, row: GroupUnitRow) =>
  isCategoryGroup(row.groupKind)
    ? owners.categoryChanges('0', Option.none(), 0).pipe(
        Effect.map((changes) => ({
          incarnation: Option.some(changes.incarnation),
          nextEdgeMs: changes.nextEdge.pipe(Option.map(DateTime.toEpochMillis)),
          position: changes.sourceEpoch,
          positionAtMs: DateTime.toEpochMillis(changes.edgesAt),
        })),
      )
    : Effect.all([contentReadScopeOf(row), Clock.currentTimeMillis], { concurrency: 1 }).pipe(
        Effect.flatMap(([scope, positionAtMs]) =>
          owners.contentChanges(scope, '0', 0).pipe(
            Effect.map((changes) => ({
              incarnation: Option.none<string>(),
              nextEdgeMs: Option.none<number>(),
              position: changes.position,
              positionAtMs,
            })),
          ),
        ),
      );

const maxOf = (left: bigint, right: bigint) => (left > right ? left : right);

/**
 * The version of the unit's next Core write: one above both its rebuild version and the latest version written into
 * it. Versions are the unit's own line, independent of owner positions: Core accepts a covered change only above
 * the rebuild version and a document only at or above its stored one, so an effective edge with no new owner
 * position, or the first change after a rebuild or RECOVER, still writes above everything the unit holds.
 */
export const groupNextVersion = (state: {
  readonly latestProjectionVersion: string;
  readonly rebuildVersion: string;
}) => (maxOf(BigInt(state.latestProjectionVersion), BigInt(state.rebuildVersion)) + 1n).toString();

const decodeGenerationKey = (key: string) =>
  Schema.decodeUnknownEffect(GroupGenerationKeySchema)(key).pipe(
    Effect.mapError((cause) => groupUnavailable('The new generation key is not a UUID', cause)),
  );

/** Begin a new generation from the owner position read now. */
const beginBuild = Effect.fn('CommerceSearch.beginGroupBuild')(function* beginBuild(
  ports: GroupBuildPorts,
  row: GroupUnitRow,
  store: GroupUnitStore,
) {
  const [start, state, generationKey] = yield* Effect.all(
    [
      ports.leased(({ owners }) => readStart(owners, row)),
      store.projection.readGenerationForWorker(store.unit, ports.context),
      ports.newId.pipe(Effect.flatMap(decodeGenerationKey)),
    ],
    { concurrency: 1 },
  );
  // The unit's own version line: a new generation and every staged document sit one above all Core holds for it.
  const rebuildVersion = groupNextVersion(state);
  const progress = yield* store.projection.rebuildGeneration(
    {
      ...store.unit,
      expectedActiveRevision: state.activeRevision,
      expectedInvalidationRevision: state.invalidationRevision,
      generationKey,
      kind: 'begin',
      rebuildVersion,
    },
    ports.context,
  );
  const begun: NonNullable<GroupBuild['begun']> = {
    expectedActiveRevision: state.activeRevision,
    expectedInvalidationRevision: state.invalidationRevision,
    generationKey,
    position: start.position,
    positionAtMs: start.positionAtMs,
    rebuildVersion,
    ...Option.match(start.incarnation, { onNone: () => ({}), onSome: (incarnation) => ({ incarnation }) }),
    ...Option.match(start.nextEdgeMs, { onNone: () => ({}), onSome: (nextEdgeMs) => ({ nextEdgeMs }) }),
  };
  const build: GroupBuild = { begun, digest: progress.digest, documentCount: 0, page: progress.nextPage, skipped: [] };
  yield* ports.leased(({ state: units }) => units.recordBuild(row.unitId, Option.some(build)));
  return build;
});

/** One owner page after `after`, and the key the next page continues after. */
const readOwnerPage = Effect.fnUntraced(function* readOwnerPage(
  owners: GroupOwnerReads,
  row: GroupUnitRow,
  after: Option.Option<string>,
) {
  const category = isCategoryGroup(row.groupKind);
  const page = { after, ids: Option.none<readonly string[]>() };
  const read: readonly GroupOwnerRow[] = category
    ? yield* owners.categoryDocuments(row.languageTag, page, pageSizeOf(row))
    : yield* owners.contentDocuments(yield* contentReadScopeOf(row), row.languageTag, page, pageSizeOf(row));
  const last = read.at(-1);
  if (last === undefined) {
    return { after, done: true, read };
  }
  const key = rowKey(last, category ? 'categoryId' : 'useKey');
  if (Option.isNone(key)) {
    return yield* groupUnavailable('An owner row names no key to continue after');
  }
  return { after: key, done: read.length < pageSizeOf(row), read };
});

/** Read the owner inventory after the checkpoint until one Core page is full or the inventory ends. */
const readNextRows = Effect.fn('CommerceSearch.readGroupRows')(function* readNextRows(
  owners: GroupOwnerReads,
  row: GroupUnitRow,
  cursor: Option.Option<string>,
) {
  const rows: GroupOwnerRow[] = [];
  const position = { after: cursor, done: false };
  yield* Effect.whileLoop({
    body: () => readOwnerPage(owners, row, position.after),
    step: ({ after, done, read }) => {
      rows.push(...read);
      position.after = after;
      position.done = done;
    },
    while: () => !position.done && rows.length + pageRowsOf(row) <= GROUP_STAGE_ROWS,
  });
  return { after: position.after, done: position.done, rows };
});

/** Stage one Core page of the next owner rows and record the checkpoint after it. */
const stagePage = Effect.fn('CommerceSearch.stageGroupPage')(function* stagePage(
  ports: GroupBuildPorts,
  row: GroupUnitRow,
  store: GroupUnitStore,
  build: GroupBuild & { readonly begun: NonNullable<GroupBuild['begun']> },
) {
  const { after, done, rows } = yield* ports.leased(({ owners }) =>
    readNextRows(owners, row, Option.fromNullishOr(build.cursor)),
  );
  const outcomes = rows.map((raw) => groupRowOutcome(row, store.binding, build.begun.rebuildVersion, raw));
  yield* logSkipped(row, outcomes);
  const documents: CoreSearchProjectionDocument[] = outcomes.flatMap((outcome) =>
    outcome.kind === 'document' ? [outcome.document] : [],
  );
  const skipped = outcomes.flatMap((outcome) => (outcome.kind === 'skipped' ? [outcome.resourceId] : []));
  const progress =
    documents.length === 0
      ? undefined
      : yield* store.projection.rebuildGeneration(
          {
            ...store.unit,
            documents,
            generationKey: build.begun.generationKey,
            kind: 'stage',
            page: build.page ?? 0,
          },
          ports.context,
        );
  const staged =
    progress === undefined
      ? { digest: build.digest ?? '', documentCount: build.documentCount ?? 0, page: build.page ?? 0 }
      : { digest: progress.digest, documentCount: progress.documentCount, page: progress.nextPage };
  const next: GroupBuild = {
    ...build,
    ...staged,
    ...Option.match(after, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) }),
    done,
    skipped: [...new Set([...(build.skipped ?? []), ...skipped])],
  };
  yield* ports.leased(({ state }) => state.recordBuild(row.unitId, Option.some(next)));
  return next;
});

/** Activate the staged generation with its complete traversal, then serve it from the start position. */
const activateBuild = Effect.fn('CommerceSearch.activateGroupBuild')(function* activateBuild(
  ports: GroupBuildPorts,
  row: GroupUnitRow,
  store: GroupUnitStore,
  build: GroupBuild & { readonly begun: NonNullable<GroupBuild['begun']> },
) {
  const { begun } = build;
  const skipped = build.skipped ?? [];
  const documentCount = build.documentCount ?? 0;
  const coverage: GroupTraversalCoverage = {
    documentCount,
    kind: 'GROUP_TRAVERSAL',
    position: begun.position,
    skipped,
    unitId: row.unitId,
  };
  const progress = yield* store.projection.rebuildGeneration(
    {
      ...store.unit,
      coverage,
      expectedActiveRevision: begun.expectedActiveRevision,
      expectedDigest: build.digest ?? '',
      expectedDocumentCount: documentCount,
      expectedInvalidationRevision: begun.expectedInvalidationRevision,
      generationKey: begun.generationKey,
      kind: 'activate',
    },
    ports.context,
  );
  yield* ports.leased(({ state }) =>
    state.serveUnit(
      row.unitId,
      {
        coreActiveRevision: progress.activeRevision,
        coreInvalidationRevision: begun.expectedInvalidationRevision,
        coveredAtMs: begun.positionAtMs,
        coveredPosition: begun.position,
        nextEdgeMs: Option.fromNullishOr(begun.nextEdgeMs),
      },
      Option.fromNullishOr(begun.incarnation),
      skipped.length,
    ),
  );
});

const begunBuild = (build: GroupBuild) =>
  build.begun === undefined ? Option.none() : Option.some({ ...build, begun: build.begun });

/** One step of a rebuild: begin, stage the next page, or activate; `served` once the unit serves. */
/** The unit one rebuild advances, with the delivery's ports and the unit's Core store. */
interface UnitJob {
  readonly ports: GroupBuildPorts;
  readonly row: GroupUnitRow;
  readonly store: GroupUnitStore;
}

const buildStep = Effect.fnUntraced(function* buildStep({ ports, row, store }: UnitJob, build: GroupBuild) {
  const begun = begunBuild(build);
  if (Option.isNone(begun)) {
    return { build: yield* beginBuild(ports, row, store), served: false };
  }
  if (begun.value.done === true) {
    yield* activateBuild(ports, row, store, begun.value);
    return { build, served: true };
  }
  return { build: yield* stagePage(ports, row, store, begun.value), served: false };
});

/** Advance one unit's rebuild, step after step, until it serves or the turn's deadline; true once it serves. */
const buildUnit = Effect.fn('CommerceSearch.buildGroupUnit')(function* buildUnit(
  { ports, row }: Pick<UnitJob, 'ports' | 'row'>,
  deadlineMs: number,
) {
  const store = yield* ports.storeFor(row);
  const job: UnitJob = { ports, row, store };
  const progress = { build: Option.getOrElse(row.build, (): GroupBuild => ({})), late: false, served: false };
  yield* Effect.whileLoop({
    body: () =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          now >= deadlineMs
            ? Effect.succeed({ build: progress.build, late: true, served: false })
            : buildStep(job, progress.build).pipe(Effect.map((next) => ({ ...next, late: false }))),
        ),
      ),
    step: (next) => {
      progress.build = next.build;
      progress.late = next.late;
      progress.served = next.served;
    },
    while: () => !progress.late && !progress.served,
  });
  return progress.served;
});

/** How one unit's build ended in a turn. */
const SERVED = 'SERVED';
const LATE = 'LATE';
const FAILED = 'FAILED';

/** A build Core refused (another generation took the unit, a fence moved) starts over at the next turn. */
const restartRefused = Effect.fnUntraced(function* restartRefused(
  ports: GroupBuildPorts,
  row: GroupUnitRow,
  failure: CoreSearchProjectionInvalid,
) {
  yield* Effect.logWarning('commerce-search.group-build-restarted').pipe(
    Effect.annotateLogs({ group: row.groupKind, reason: failure.reason, unitId: row.unitId }),
  );
  yield* ports.leased(({ state }) => state.recordBuild(row.unitId, Option.some({})));
  return FAILED;
});

/** An owner or Core outage keeps the checkpoint; the unit continues from it at a later turn. */
const keepCheckpoint = (row: GroupUnitRow, failure: Unavailable) =>
  Effect.logWarning('commerce-search.group-build-deferred').pipe(
    Effect.annotateLogs({ group: row.groupKind, reason: failure.reason, unitId: row.unitId }),
    Effect.as(FAILED),
  );

/** One unit's rebuild in this turn, unless the deadline already passed; false while it does not serve yet. */
const buildInTurn = Effect.fnUntraced(function* buildInTurn(
  { ports, row }: Pick<UnitJob, 'ports' | 'row'>,
  deadlineMs: number,
) {
  if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
    return LATE;
  }
  return yield* buildUnit({ ports, row }, deadlineMs).pipe(
    Effect.map((served) => (served ? SERVED : LATE)),
    Effect.catchTag('CoreSearchProjectionInvalid', (failure) => restartRefused(ports, row, failure)),
    Effect.catchTag('CoreSearchProjectionUnavailable', (failure) => keepCheckpoint(row, failure)),
  );
});

/**
 * The rebuild slot's group work after the Product lanes: request the units the configuration asks for, advance every
 * unit that needs a build, one after another, until each serves or the deadline, then point the serving slices at the
 * serving units and retire what nothing asks for or points at. `pending` only when the deadline cut a build short.
 */
export const buildGroupUnits = Effect.fn('CommerceSearch.buildGroupUnits')(function* buildGroupUnits(
  ports: GroupBuildPorts,
  input: {
    readonly deadlineMs: number;
    readonly desired: readonly DesiredGroupUnit[];
    /** The configuration generation `desired` was computed under; the pointers move only while it is active. */
    readonly generation: number;
  },
) {
  const before = yield* ports.leased(({ state }) => state.readUnits());
  yield* requestGroupUnits(ports, input.desired, before);
  const rows = yield* ports.leased(({ state }) => state.readUnits());
  const waiting = rows.filter((row) => row.state === 'REQUESTED' || Option.isSome(row.build));
  const finished = yield* Effect.forEach(waiting, (row) => buildInTurn({ ports, row }, input.deadlineMs), {
    concurrency: 1,
  });
  // Pointers move only to units that serve; then what nothing asks for or points at retires.
  yield* ports.leased(({ state }) => state.attachUnits(input.desired, input.generation));
  yield* ports.leased(({ state }) => state.retireUnits(input.desired));
  // Only a build the deadline cut short continues soon; a failed one waits for the seller's next wake.
  return { pending: finished.includes(LATE) };
});
