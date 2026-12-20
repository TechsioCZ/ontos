import { asc, eq } from 'drizzle-orm';
import { Context, Duration, Effect, Layer, Schedule, Schema } from 'effect';
import type { SqlError } from 'effect/sql/SqlError';

import { TrustedPrincipalContextSchema } from '../../actions/principal-context.ts';
import type { CoreDatabaseExecutor } from '../../db/types.ts';
import { CoreDatabase } from '../../db/client.ts';
import { legalEntities, tenantModuleStates } from '../../db/schema.ts';
import { DatabaseIdentityEnrollmentContext } from '../../db/database-identities.ts';
import { installOperationalScope } from '../../db/scoped-transaction.ts';
import type { ScopedTransactionExecutor } from '../../db/scoped-transaction.ts';
import { moduleStateAllowsAccess } from '../../modules/module-state-access.ts';
import { TenantModuleStateSchema } from '../../modules/tenant-module-state-service.ts';
import type { OperationalScope } from '../../operations/context.ts';
import type { OperationContextUnavailable } from '../../operations/operation-context-unavailable.ts';
import type { CoreSearchProjectionUnavailableError } from '../projection.ts';
import { CoreSearchStaffWriters } from './contracts.ts';
import type { CoreSearchStaffUnitInput, CoreSearchStaffWriterTransaction } from './contracts.ts';
import type { CoreSearchStaffNotProvisioned } from './staff-not-provisioned.ts';
import { CoreSearchStaffWriter } from './staff-writer.ts';
import { forkBackgroundWork } from '../../runtime/background-work.ts';

/*
 * The first build of an owner's OntOS Search staff units (F-8). Core provisions a contributing
 * module's units when the module is activated, installed or its registration changes; a provisioned
 * unit serves nothing until its owner builds it. Each indexed owner runs this sweep in a process that
 * holds its own database identity: on every pass it reads, without a tenant scope, the tenants whose
 * module state admits reads, and asks its own first build for each. The build opens a building epoch
 * or resumes an interrupted build only for a unit that never served (`begin-first`), so a pass over built units
 * changes nothing and a unit provisioned later is built on the next pass. A failed build is logged and
 * retried on the next pass; it never stops the sweep.
 */

/** Seeded snapshots start at revision zero. Use the same positive sequence for backfills, edits and deletions. */
export const staffVersionFromZeroBasedRevision = (revision: number): string => String(revision + 1);

/** How long a sweep waits after a pass before it reads the tenants again. */
export const CORE_SEARCH_STAFF_FIRST_BUILD_INTERVAL = Duration.seconds(30);

/** The tenant-wide system scope an owner's first build of one tenant runs under. */
export const staffFirstBuildScope = Effect.fn('CoreSearchStaffFirstBuild.scope')(function* firstBuildScope(
  moduleKey: string,
  principalId: string,
  tenantId: string,
) {
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: `job:${moduleKey}.staff-search-first-build:run:${tenantId}`,
    authMethod: 'system',
    principalId,
    tenantId,
  });
  const scope: OperationalScope = { ...principal, correlationId: `${moduleKey}:staff-search-first-build:${tenantId}` };
  return scope;
});

/** What a first-build transaction itself fails with: the database, or the scope it could not install. */
export type StaffFirstBuildTransactionError = SqlError | OperationContextUnavailable;

/** What a first-build transaction requires: the owner process's own Core database and its enrolled identities. */
export type StaffFirstBuildTransactionRequirements = CoreDatabase | DatabaseIdentityEnrollmentContext;

/** Release scripts fence each short transaction; runtime owner sweeps run independently. */
export type GuardStaffTransaction = <A, E, R>(
  executor: CoreDatabaseExecutor,
  work: Effect.Effect<A, E, R>,
) => Effect.Effect<A, E | OperationContextUnavailable, R>;

export const StaffTransactionGuard = Context.Reference<GuardStaffTransaction>(
  '@app/core-runtime/search/StaffTransactionGuard',
  { defaultValue: () => (_executor, work) => work },
);

/** One short owner transaction of a first build in `scope`, on the process's own Core database identity. */
export const staffFirstBuildTransaction = Effect.fn('CoreSearchStaffFirstBuild.transaction')(
  function* firstBuildTransaction<Value, Failure, Requirements>(
    scope: OperationalScope,
    body: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
  ): Effect.fn.Return<
    Value,
    Failure | StaffFirstBuildTransactionError,
    Requirements | StaffFirstBuildTransactionRequirements
  > {
    const database = yield* CoreDatabase;
    const enrollment = yield* DatabaseIdentityEnrollmentContext;
    const guard = yield* StaffTransactionGuard;
    return yield* database.executor.transaction((transaction) =>
      guard(database.executor, installOperationalScope(transaction, scope, enrollment).pipe(Effect.flatMap(body))),
    );
  },
);

/** The tenants whose `moduleKey` state admits reads, read without a tenant scope. */
export const staffFirstBuildTenants = Effect.fn('CoreSearchStaffFirstBuild.tenants')(function* tenants(
  moduleKey: string,
) {
  const database = yield* CoreDatabase;
  const rows = yield* database.executor
    .select({ state: tenantModuleStates.state, tenantId: tenantModuleStates.tenantId })
    .from(tenantModuleStates)
    .where(eq(tenantModuleStates.moduleKey, moduleKey));
  return rows.flatMap(({ state, tenantId }) =>
    Schema.is(TenantModuleStateSchema)(state) && moduleStateAllowsAccess(state, 'read') ? [tenantId] : [],
  );
});

/** A failed first build is logged and left to the next pass. */
const logFailure =
  (message: string) =>
  <Failure>(failure: Failure) =>
    Effect.logWarning(message, failure);

/**
 * The sweep of one owner for the lifetime of the layer's scope: `build` runs once per tenant per pass,
 * one tenant at a time, and its failure is logged and left to the next pass.
 */
export const staffFirstBuildSweep = <Failure, Requirements>(
  moduleKey: string,
  build: (tenantId: string) => Effect.Effect<unknown, Failure, Requirements>,
) =>
  Layer.effectDiscard(
    staffFirstBuildTenants(moduleKey).pipe(
      Effect.flatMap((tenants) =>
        Effect.forEach(
          tenants,
          (tenantId) =>
            build(tenantId).pipe(
              Effect.matchEffect({
                onFailure: logFailure('OntOS Search staff first build failed'),
                onSuccess: () => Effect.void,
              }),
              // Without the owner and the tenant a failing build cannot be told from the others in the log.
              Effect.annotateLogs({ staffFirstBuildModule: moduleKey, staffFirstBuildTenant: tenantId }),
            ),
          { concurrency: 1, discard: true },
        ),
      ),
      Effect.matchEffect({
        onFailure: logFailure('OntOS Search staff first build pass failed'),
        onSuccess: () => Effect.void,
      }),
      Effect.repeat(Schedule.spaced(CORE_SEARCH_STAFF_FIRST_BUILD_INTERVAL)),
      forkBackgroundWork,
    ),
  );

/**
 * Runs a generated staff operation on the writer composition binds to `transaction` (`CoreSearchStaffWriters`), so its
 * write commits or rolls back with the owner's business transaction.
 */
export const withStaffWriterOf = <Value, Failure>(
  transaction: CoreSearchStaffWriterTransaction,
  operation: Effect.Effect<Value, Failure, CoreSearchStaffWriter>,
): Effect.Effect<
  Value,
  Failure | CoreSearchProjectionUnavailableError | CoreSearchStaffNotProvisioned,
  CoreSearchStaffWriters
> =>
  CoreSearchStaffWriters.pipe(
    Effect.flatMap((writers) => writers.forTransaction(transaction)),
    Effect.flatMap((writer) => operation.pipe(Effect.provideContext(Context.make(CoreSearchStaffWriter, writer)))),
  );

/**
 * How an owner builds one indexed unit for the first time: its system principal, how it reads one page of its records
 * after a resource id in resource id order inside a short tenant-wide transaction, and the generated backfill of one
 * record into the rebuild epoch.
 */
export interface StaffOwnerFirstBuild<Entry, ReadFailure, WriteFailure> {
  readonly backfill: (
    entry: Entry,
    rebuildEpoch: string,
    scope: OperationalScope,
  ) => Effect.Effect<unknown, WriteFailure, CoreSearchStaffWriter>;
  /**
   * The owner keeps its records per company and lets a session see only the selected company's records
   * (`required` units): each company's pages are read in that company's session and written into the
   * rebuild epoch from the tenant-wide session, which alone may backfill. Absent: one tenant-wide read.
   */
  readonly companyScoped?: boolean;
  readonly pageSize: number;
  /** The system principal the build runs as; it names no person. */
  readonly principalId: string;
  readonly readPage: (
    transaction: ScopedTransactionExecutor,
    afterResourceId: string | undefined,
    limit: number,
  ) => Effect.Effect<readonly Entry[], ReadFailure>;
  readonly resourceId: (entry: Entry) => string;
  readonly unit: CoreSearchStaffUnitInput;
}

/** One running first build of one tenant: the owner's build and its scope. */
interface StaffOwnerFirstBuildRun<Entry, ReadFailure, WriteFailure> {
  readonly build: StaffOwnerFirstBuild<Entry, ReadFailure, WriteFailure>;
  readonly scope: OperationalScope;
}

/** One short transaction of a first build running `operation` on the writer bound to it. */
const firstBuildStep = <Entry, ReadFailure, WriteFailure, Value, Failure>(
  run: StaffOwnerFirstBuildRun<Entry, ReadFailure, WriteFailure>,
  operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, CoreSearchStaffWriter>,
) => staffFirstBuildTransaction(run.scope, (transaction) => withStaffWriterOf(transaction, operation(transaction)));

/** Reads one page after `afterResourceId` and writes it into the rebuild epoch, in one transaction. */
const backfillPage = <Entry, ReadFailure, WriteFailure>(
  run: StaffOwnerFirstBuildRun<Entry, ReadFailure, WriteFailure>,
  rebuildEpoch: string,
  afterResourceId: string | undefined,
) =>
  firstBuildStep(run, (transaction) =>
    run.build.readPage(transaction, afterResourceId, run.build.pageSize).pipe(
      Effect.tap((page) =>
        Effect.forEach(page, (entry) => run.build.backfill(entry, rebuildEpoch, run.scope), {
          concurrency: 1,
          discard: true,
        }),
      ),
    ),
  );

/**
 * Reads one page of one company's records after `afterResourceId` in that company's session, then writes it into the
 * rebuild epoch from the tenant-wide session: two short transactions, as only the tenant-wide session backfills.
 */
const backfillCompanyPage = <Entry, ReadFailure, WriteFailure>(
  run: StaffOwnerFirstBuildRun<Entry, ReadFailure, WriteFailure>,
  rebuildEpoch: string,
  companyScope: OperationalScope,
  afterResourceId: string | undefined,
) =>
  staffFirstBuildTransaction(companyScope, (transaction) =>
    run.build.readPage(transaction, afterResourceId, run.build.pageSize),
  ).pipe(
    Effect.tap((page) =>
      page.length === 0
        ? Effect.void
        : firstBuildStep(run, () =>
            Effect.forEach(page, (entry) => run.build.backfill(entry, rebuildEpoch, run.scope), {
              concurrency: 1,
              discard: true,
            }),
          ),
    ),
  );

/** Backfills every record of one company from `afterResourceId` on, one page at a time. */
const backfillCompanyFrom = Effect.fn('CoreSearchStaffFirstBuild.backfillCompany')(function* backfillCompanyFrom<
  Entry,
  ReadFailure,
  WriteFailure,
>(
  run: StaffOwnerFirstBuildRun<Entry, ReadFailure, WriteFailure>,
  rebuildEpoch: string,
  companyScope: OperationalScope,
  afterResourceId?: string,
): Effect.fn.Return<
  void,
  | ReadFailure
  | WriteFailure
  | CoreSearchProjectionUnavailableError
  | CoreSearchStaffNotProvisioned
  | StaffFirstBuildTransactionError,
  StaffFirstBuildTransactionRequirements | CoreSearchStaffWriters
> {
  const page = yield* backfillCompanyPage(run, rebuildEpoch, companyScope, afterResourceId);
  const last = page.at(-1);
  if (page.length === run.build.pageSize && last !== undefined) {
    yield* backfillCompanyFrom(run, rebuildEpoch, companyScope, run.build.resourceId(last));
  }
});

/** The legal entities of the tenant of the tenant-wide first-build `scope`, in id order. */
export const staffFirstBuildCompanies = (scope: OperationalScope) =>
  staffFirstBuildTransaction(scope, (transaction) =>
    transaction
      .select({ legalEntityId: legalEntities.legalEntityId })
      .from(legalEntities)
      .where(eq(legalEntities.tenantId, scope.tenantId))
      .orderBy(asc(legalEntities.legalEntityId)),
  );

/** The tenant's legal entities, in id order, read in the tenant-wide session of the build. */
const tenantCompanies = <Entry, ReadFailure, WriteFailure>(
  run: StaffOwnerFirstBuildRun<Entry, ReadFailure, WriteFailure>,
) => staffFirstBuildCompanies(run.scope);

/** Backfills every company's records into the rebuild epoch, company by company. */
const backfillCompanies = <Entry, ReadFailure, WriteFailure>(
  run: StaffOwnerFirstBuildRun<Entry, ReadFailure, WriteFailure>,
  rebuildEpoch: string,
) =>
  tenantCompanies(run).pipe(
    Effect.flatMap((companies) =>
      Effect.forEach(
        companies,
        ({ legalEntityId }) => backfillCompanyFrom(run, rebuildEpoch, { ...run.scope, legalEntityId }),
        { concurrency: 1, discard: true },
      ),
    ),
  );

/** Backfills every record from `afterResourceId` on into the rebuild epoch, one page per short transaction. */
const backfillFrom = Effect.fn('CoreSearchStaffFirstBuild.backfill')(function* backfillFrom<
  Entry,
  ReadFailure,
  WriteFailure,
>(
  run: StaffOwnerFirstBuildRun<Entry, ReadFailure, WriteFailure>,
  rebuildEpoch: string,
  afterResourceId?: string,
): Effect.fn.Return<
  void,
  | ReadFailure
  | WriteFailure
  | CoreSearchProjectionUnavailableError
  | CoreSearchStaffNotProvisioned
  | StaffFirstBuildTransactionError,
  StaffFirstBuildTransactionRequirements | CoreSearchStaffWriters
> {
  const page = yield* backfillPage(run, rebuildEpoch, afterResourceId);
  const last = page.at(-1);
  if (page.length === run.build.pageSize && last !== undefined) {
    yield* backfillFrom(run, rebuildEpoch, run.build.resourceId(last));
  }
});

/**
 * The first build of one owner unit in one tenant: it opens a building epoch only while the unit never served
 * (`begin-first`), backfills every record page by page, each page in its own short transaction, and serves the built
 * epoch by compare-and-set. A unit that already served is left alone. A failed page leaves its building epoch
 * open, so the next sweep resumes that epoch and replays the backfill from the start.
 */
export const staffOwnerFirstBuild = Effect.fn('CoreSearchStaffFirstBuild.owner')(function* staffOwnerFirstBuild<
  Entry,
  ReadFailure,
  WriteFailure,
>(build: StaffOwnerFirstBuild<Entry, ReadFailure, WriteFailure>, tenantId: string) {
  const scope = yield* staffFirstBuildScope(build.unit.moduleId, build.principalId, tenantId);
  const run: StaffOwnerFirstBuildRun<Entry, ReadFailure, WriteFailure> = { build, scope };
  const { unit } = build;
  const opened = yield* firstBuildStep(run, () =>
    CoreSearchStaffWriter.pipe(Effect.flatMap((writer) => writer.changeEpoch({ kind: 'begin-first', unit }, scope))),
  );
  const { buildingEpoch, servingEpoch } = opened;
  if (buildingEpoch === undefined) {
    return opened;
  }
  yield* build.companyScoped === true ? backfillCompanies(run, buildingEpoch) : backfillFrom(run, buildingEpoch);
  return yield* firstBuildStep(run, () =>
    CoreSearchStaffWriter.pipe(
      Effect.flatMap((writer) =>
        writer.changeEpoch({ expectedEpoch: servingEpoch, kind: 'flip', nextEpoch: buildingEpoch, unit }, scope),
      ),
    ),
  );
});

/** The owner's sweep of the first build of one indexed unit for every tenant whose module state admits reads. */
export const staffOwnerFirstBuildSweep = <Entry, ReadFailure, WriteFailure>(
  build: StaffOwnerFirstBuild<Entry, ReadFailure, WriteFailure>,
) => staffFirstBuildSweep(build.unit.moduleId, (tenantId: string) => staffOwnerFirstBuild(build, tenantId));
