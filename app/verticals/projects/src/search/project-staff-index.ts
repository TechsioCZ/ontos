import type { OperationalScope } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWritersService,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { CoreSearchStructuredDocumentSchema } from '@app/core-runtime/search/structured/contracts';
import { and, asc, eq, gt } from 'drizzle-orm';
import { Context, Effect, Schema } from 'effect';

import { ProjectPersistenceUnavailable } from '../../shared/domain/project.ts';
import { projects } from '../db/schema.ts';
import type { ProjectsTransaction } from '../db/types.ts';

/*
 * The Project unit (`projects.project`) of the OntOS Search staff corpus (F-3, F-4, F-8).
 *
 * Visibility. A Project is a Tenant record: it never has a Legal Entity, and every staff caller
 * whose Core Access decision on `projects.core.project.read` admits the Tenant sees every Project of
 * it (the read declares no record selector and no field gate over the indexed text). The unit's
 * company scope is that read's `legalEntityScope`, `optional`, so every entry is written without a
 * Legal Entity and is visible exactly to a caller the LIST decision admits tenant-wide; its
 * list-access projection is the record key alone. Nothing a Project action changes alters that
 * visibility, and a Project is never deleted, so the unit has no tombstone.
 *
 * Content. The name is the title text (A) and the hit title, the prefix the exact identifier
 * `prefix`, the short text the secondary text (B); every value carries MATCH and DISPLAY. The owner
 * creatorship and ownership columns are authority metadata behind their own field gate and are not
 * indexed. The entry's version is the Project's owner revision, which grows with every change of the
 * row, so a later write always supersedes an earlier one.
 *
 * Writes. Creating a Project and updating its name or short text write its entry in the business
 * transaction of the change, through the staff writer Core binds to that very transaction, so the
 * corpus and the Project commit or roll back together. Moving, archiving and unarchiving change no
 * indexed value and no visibility and write nothing. A tenant whose corpus Core has not provisioned
 * refuses the change (`CoreSearchStaffNotProvisioned`), surfaced as unavailable persistence with
 * that reason; it is never skipped.
 *
 * Rebuild. `rebuildProjectStaffIndex` opens a new unit epoch, backfills every Project of the Tenant
 * from fresh owner reads in short tenant transactions and serves the epoch by compare-and-set.
 */

/** The staff search unit `projects.project`; Core admits only `projects.core` to write its entries. */
export const projectStaffIndexUnit = {
  moduleId: 'projects.core',
  resourceType: 'projects.project',
  writerModuleKey: 'projects.core',
} as const;

/** The exact identifier kind (and fact) of a Project prefix. */
const PREFIX = 'prefix';
/** The fact keys of the indexed texts: the owner's field slugs. */
const NAME_FACT = 'name';
const SHORT_TEXT_FACT = 'short-text';
/** The neutral staff profile's text roles (`ONTOS_SEARCH_ROLES`). */
const TITLE_ROLE = 'title';
const SECONDARY_ROLE = 'secondary';
/** Every indexed Project value is shown and matched for every caller who sees the Project. */
const GRANTED = { display: true, match: true } as const;
/** Core's bound of a hit title in UTF-16 code units. */
const HIT_TITLE_UNITS = 300;
/** The largest code point of the Basic Multilingual Plane; a larger one takes a surrogate pair. */
const LAST_SINGLE_UNIT_CODE_POINT = 0xff_ff;
/** The Projects one rebuild page reads and backfills in one tenant transaction. */
export const PROJECT_STAFF_INDEX_PAGE_SIZE = 200;

const PERSISTENCE_UNAVAILABLE = 'project_persistence_unavailable';
const NOT_PROVISIONED =
  'OntOS Search has not provisioned the Project staff index for this Tenant; activate Projects again';
const NOT_WRITTEN = 'The Project staff search entry was not written';

/** Whether Core can hold one text value: at most 16,000 UTF-16 units of representable text. */
const isTextValue = Schema.is(CoreSearchStructuredDocumentSchema.fields.fields.value.fields.text);
const isNotProvisioned = Schema.is(CoreSearchStaffNotProvisioned);

/** What resolving the staff writer of a transaction can fail with. */
type StaffWriterFailure = Effect.Error<ReturnType<CoreSearchStaffWritersService['forTransaction']>>;
type StaffUpsert = Extract<CoreSearchStaffEntryWriteInput, { readonly kind: 'upsert' }>;
type StaffFields = StaffUpsert['structured']['fields'];

/** The state of one Project its staff entry is derived from, read in the business transaction. */
export interface ProjectStaffState {
  readonly name: string;
  readonly prefix: string;
  readonly projectId: string;
  /** The owner revision of the Project row. */
  readonly revision: number;
  readonly shortText: string | null;
  readonly tenantId: string;
}

/** A staff write that failed fails the owner's change; a corpus Core has not provisioned says so. */
const staffWriteUnavailable = (failure: CoreSearchStaffWriteFailure): ProjectPersistenceUnavailable =>
  new ProjectPersistenceUnavailable({
    cause: failure,
    code: PERSISTENCE_UNAVAILABLE,
    reason: isNotProvisioned(failure) ? NOT_PROVISIONED : NOT_WRITTEN,
  });

const unavailable = <Cause>(reason: string, cause?: Cause): ProjectPersistenceUnavailable =>
  new ProjectPersistenceUnavailable(
    cause === undefined ? { code: PERSISTENCE_UNAVAILABLE, reason } : { cause, code: PERSISTENCE_UNAVAILABLE, reason },
  );

/**
 * The hit title of a Project: its name when it fits Core's hit title, otherwise the name's longest
 * prefix that fits and does not end inside a surrogate pair. The full name stays the title text.
 */
export const projectStaffIndexTitle = (name: string): string => {
  if (name.length <= HIT_TITLE_UNITS) {
    return name;
  }
  const straddling = (name.codePointAt(HIT_TITLE_UNITS - 1) ?? 0) > LAST_SINGLE_UNIT_CODE_POINT;
  return name.slice(0, straddling ? HIT_TITLE_UNITS - 1 : HIT_TITLE_UNITS);
};

/** One indexed text of the Project; an absent value or one longer than Core holds is not indexed. */
const text = (role: string, fact: string, value: string | null, revision: string): StaffFields =>
  value === null || !isTextValue(value) ? [] : [{ role, source: { fact, grants: GRANTED, revision }, text: value }];

/**
 * The staff entry of one Project at its owner revision: no Legal Entity (a Tenant record), the
 * record key as its only list-access column, the name, prefix and short text.
 */
export const projectStaffIndexUpsert = (state: ProjectStaffState): StaffUpsert => {
  const revision = String(state.revision);
  return {
    columns: { listAccess: { recordKey: state.projectId, teamIds: [] }, unit: projectStaffIndexUnit },
    kind: 'upsert',
    resourceId: state.projectId,
    structured: {
      codes: [
        {
          kind: PREFIX,
          source: { fact: PREFIX, grants: GRANTED, revision },
          state: 'current',
          target: state.projectId,
          value: state.prefix,
        },
      ],
      facets: [],
      fields: [
        ...text(TITLE_ROLE, NAME_FACT, state.name, revision),
        ...text(SECONDARY_ROLE, SHORT_TEXT_FACT, state.shortText, revision),
      ],
      members: [],
      metrics: [],
    },
    title: projectStaffIndexTitle(state.name),
    version: revision,
  };
};

const stateColumns = {
  name: projects.name,
  prefix: projects.prefix,
  projectId: projects.projectId,
  revision: projects.revision,
  shortText: projects.shortText,
  tenantId: projects.tenantId,
} as const;

const read = <Value, Failure>(statement: Effect.Effect<Value, Failure>) =>
  statement.pipe(Effect.mapError((cause) => unavailable('Project persistence is temporarily unavailable', cause)));

/** Where the staff entries of Projects are read from: the Project rows of one tenant transaction. */
export interface ProjectStaffSource {
  /** The next Projects of the Tenant after `after` in Project id order, at most `limit`. */
  readonly page: (
    after: string | undefined,
    limit: number,
  ) => Effect.Effect<readonly ProjectStaffState[], ProjectPersistenceUnavailable>;
  /** The current state of one Project of the Tenant; a Project that is not there is unavailable. */
  readonly state: (projectId: string) => Effect.Effect<ProjectStaffState, ProjectPersistenceUnavailable>;
}

/**
 * Reads Project state in the transaction's Tenant. Every statement names the Tenant and every row
 * is checked against it before it is projected: a row of another Tenant is unavailable, never a
 * foreign entry.
 */
export const projectStaffSourceForTransaction = (
  transaction: ProjectsTransaction,
  tenantId: string,
): ProjectStaffSource => {
  const inTenant = (rows: readonly ProjectStaffState[]): boolean => rows.every((row) => row.tenantId === tenantId);
  const page: ProjectStaffSource['page'] = Effect.fn('ProjectStaffSource.page')(function* page(after, limit) {
    const rows = yield* read(
      transaction
        .select(stateColumns)
        .from(projects)
        .where(and(eq(projects.tenantId, tenantId), after === undefined ? undefined : gt(projects.projectId, after)))
        .orderBy(asc(projects.projectId))
        .limit(limit),
    );
    return inTenant(rows) ? rows : yield* unavailable('The Project staff search source returned a foreign row');
  });
  const state: ProjectStaffSource['state'] = Effect.fn('ProjectStaffSource.state')(function* state(projectId) {
    const rows = yield* read(
      transaction
        .select(stateColumns)
        .from(projects)
        .where(and(eq(projects.tenantId, tenantId), eq(projects.projectId, projectId)))
        .limit(1),
    );
    const [row] = rows;
    return row !== undefined && inTenant(rows)
      ? row
      : yield* unavailable('The changed Project is not readable for its staff search entry');
  });
  return { page, state };
};

/** The owner business transaction of a Project change: its rows and the Core staff routines. */
export type ProjectStaffTransaction = ProjectsTransaction & CoreSearchStaffWriterTransaction;

/** What the staff writes of one owner transaction run on: its Project rows and its Core staff writer. */
export interface ProjectStaffWork {
  readonly source: ProjectStaffSource;
  /** The Core staff writer bound to the same transaction, resolved when an indexed fact changes. */
  readonly writer: Effect.Effect<CoreSearchStaffWriterService, StaffWriterFailure>;
}

/**
 * The staff work of one owner transaction: its Project rows in the transaction's Tenant and the
 * writer Core binds to that very transaction (`CoreSearchStaffWriters`).
 */
export const projectStaffWorkForTransaction = Effect.fn('ProjectStaffIndex.workForTransaction')(
  function* projectStaffWorkForTransaction(transaction: ProjectStaffTransaction) {
    const writers = yield* CoreSearchStaffWriters;
    const work: ProjectStaffWork = {
      source: projectStaffSourceForTransaction(transaction, transaction.scope.tenantId),
      writer: writers.forTransaction(transaction),
    };
    return work;
  },
);

/** Runs one staff write effect on the writer of the work's transaction; its failure fails the owner's change. */
const onWriterOf = <Value>(
  work: ProjectStaffWork,
  write: Effect.Effect<Value, CoreSearchStaffWriteFailure, CoreSearchStaffWriter>,
): Effect.Effect<Value, ProjectPersistenceUnavailable> =>
  work.writer.pipe(
    Effect.flatMap((writer) => write.pipe(Effect.provideContext(Context.make(CoreSearchStaffWriter, writer)))),
    Effect.mapError(staffWriteUnavailable),
  );

/** Writes the entry of one Project live, or into the rebuild epoch, on the writer of the current transaction. */
const upsertEntry = Effect.fn('ProjectStaffIndex.upsert')(function* upsertEntry(
  state: ProjectStaffState,
  scope: OperationalScope,
  rebuildEpoch?: string,
) {
  const writer = yield* CoreSearchStaffWriter;
  const upsert = projectStaffIndexUpsert(state);
  return yield* writer.write(rebuildEpoch === undefined ? upsert : { ...upsert, rebuildEpoch }, scope);
});

/** Opens a rebuild epoch of the unit, or serves `nextEpoch` by compare-and-set on `expectedEpoch`. */
const changeEpoch = Effect.fn('ProjectStaffIndex.changeEpoch')(function* changeEpoch(
  scope: OperationalScope,
  flip?: { readonly expectedEpoch: string; readonly nextEpoch: string },
) {
  const writer = yield* CoreSearchStaffWriter;
  return yield* writer.changeEpoch(
    flip === undefined
      ? { kind: 'begin', unit: projectStaffIndexUnit }
      : { ...flip, kind: 'flip', unit: projectStaffIndexUnit },
    scope,
  );
});

/**
 * A page bound to its request: at most `pageSize` rows, their Project ids strictly ascending after
 * `after`. Anything else refuses the whole page before any row is written.
 */
const boundPage = (
  rows: readonly ProjectStaffState[],
  after: string | undefined,
  pageSize: number,
): Effect.Effect<readonly ProjectStaffState[], ProjectPersistenceUnavailable> => {
  const ascending = rows.every((row, index) => {
    const previous = index === 0 ? after : rows[index - 1]?.projectId;
    return previous === undefined || previous < row.projectId;
  });
  return ascending && rows.length <= pageSize
    ? Effect.succeed(rows)
    : Effect.fail(unavailable('The Project staff search source returned a row outside its page'));
};

/** Writes the staff entry of changed Projects in the business transaction of the change. */
export interface ProjectStaffIndexer {
  /** Writes the entry of the Project from its state as this transaction left it. */
  readonly index: (projectId: string) => Effect.Effect<void, ProjectPersistenceUnavailable>;
}

/**
 * The indexer of one Project business transaction (`work`) under the change's `scope`. A staff
 * write that fails fails the owner's change, so the Project and its entry commit or roll back
 * together.
 */
export const projectStaffIndexer = (work: ProjectStaffWork, scope: OperationalScope): ProjectStaffIndexer => ({
  index: Effect.fn('ProjectStaffIndexer.index')(function* index(projectId) {
    const state = yield* work.source.state(projectId);
    yield* onWriterOf(work, upsertEntry(state, scope));
  }),
});

/** The indexer of a Project action's own business transaction. */
export const projectStaffIndexerForTransaction = Effect.fn('ProjectStaffIndex.indexerForTransaction')(
  function* projectStaffIndexerForTransaction(transaction: ProjectStaffTransaction, scope: OperationalScope) {
    return projectStaffIndexer(yield* projectStaffWorkForTransaction(transaction), scope);
  },
);

/**
 * Opens one short owner transaction under `scope` (Core's scope opener over the owner database),
 * runs `work` on its staff work (`projectStaffWorkForTransaction`) and commits only when `work`
 * succeeds.
 */
export type ProjectStaffIndexTransact<OpenError> = <Value, Failure, Requirements>(
  scope: OperationalScope,
  work: (work: ProjectStaffWork) => Effect.Effect<Value, Failure, Requirements>,
) => Effect.Effect<Value, Failure | OpenError, Requirements>;

/** What the host mounting the rebuild supplies: the tenant-wide scope and its transaction opener. */
export interface ProjectStaffIndexRebuildInput<OpenError> {
  readonly pageSize?: number | undefined;
  readonly scope: OperationalScope;
  readonly transact: ProjectStaffIndexTransact<OpenError>;
}

interface ProjectStaffBackfill<OpenError> {
  readonly buildingEpoch: string;
  readonly pageSize: number;
  readonly scope: OperationalScope;
  readonly transact: ProjectStaffIndexTransact<OpenError>;
}

/**
 * Backfills the Projects after `after` into the building epoch: one page in one short tenant
 * transaction, then the next page after its last Project, until a page comes back short.
 */
const backfillFrom = <OpenError>(
  backfill: ProjectStaffBackfill<OpenError>,
  after?: string,
): Effect.Effect<void, OpenError | ProjectPersistenceUnavailable> => {
  const { buildingEpoch, pageSize, scope, transact } = backfill;
  return transact(scope, (work) =>
    work.source.page(after, pageSize).pipe(
      Effect.flatMap((states) => boundPage(states, after, pageSize)),
      Effect.tap((states) =>
        Effect.forEach(states, (state) => onWriterOf(work, upsertEntry(state, scope, buildingEpoch)), {
          concurrency: 1,
          discard: true,
        }),
      ),
    ),
  ).pipe(
    Effect.flatMap((states) => {
      const last = states.at(-1);
      return states.length < pageSize || last === undefined ? Effect.void : backfillFrom(backfill, last.projectId);
    }),
  );
};

/**
 * Rebuilds the Project unit into a new unit epoch. `begin` commits in its own tenant transaction
 * first; from then on every Project change reaches the serving and the building epoch as a live
 * write, and Core never lets an older backfill replace it. Every Project of the Tenant is then read
 * page by page in Project id order, each page in its own short tenant transaction, and backfilled at
 * its own revision into the building epoch. After the last page a tenant transaction serves the
 * building epoch by compare-and-set on the serving one. Any failure, a row outside its page or a
 * lost compare-and-set leaves the serving epoch as it was.
 */
export const rebuildProjectStaffIndex = Effect.fn('ProjectStaffIndex.rebuild')(function* rebuildProjectStaffIndex<
  OpenError,
>(input: ProjectStaffIndexRebuildInput<OpenError>) {
  const { scope, transact } = input;
  const pageSize = input.pageSize ?? PROJECT_STAFF_INDEX_PAGE_SIZE;
  // Opening and serving an epoch affect the whole unit: a tenant-wide scope only.
  if (scope.legalEntityId !== undefined) {
    return yield* unavailable('The Project staff search rebuild needs a tenant-wide scope');
  }
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    return yield* unavailable('The Project staff search rebuild needs a positive page size');
  }
  const { buildingEpoch, servingEpoch } = yield* transact(scope, (work) => onWriterOf(work, changeEpoch(scope)));
  if (buildingEpoch === undefined) {
    return yield* unavailable('The Project staff search rebuild did not open an epoch');
  }
  yield* backfillFrom({ buildingEpoch, pageSize, scope, transact });
  return yield* transact(scope, (work) =>
    onWriterOf(work, changeEpoch(scope, { expectedEpoch: servingEpoch, nextEpoch: buildingEpoch })),
  );
});
