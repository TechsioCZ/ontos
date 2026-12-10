import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Option } from 'effect';

import { ProjectPersistenceUnavailable } from '../../shared/domain/project.ts';
import {
  backfillProjectStaffIndexEntry,
  projectStaffIndexUnit,
  tombstoneProjectStaffIndexEntry,
  upsertProjectStaffIndexEntry,
} from '../search/project.staff-index.ts';
import type { ProjectStaffIndexContradictoryGrants, ProjectStaffIndexEntry } from '../search/project.staff-index.ts';
import { findProjectListRow, listProjectPage } from './project-persistence.service.ts';
import type { ProjectListRow } from './project-persistence.service.ts';

/*
 * The Project unit (`projects.project`) of the OntOS Search staff corpus. A Project is listed under the staff LIST
 * read `projects.core.project.list`, which lists every Project of the Tenant to a caller allowed to list them, so an
 * entry carries no legal entity and only the Project id as its record key. It shows what that list shows: the name
 * (title and hit title), the short text (secondary) and the prefix (exact code). Creating and updating a Project
 * change them and write the entry in the same transaction. Archiving a Project tombstones its entry in the same
 * transaction (an archived Project is not searched) and unarchiving writes it again; the first build skips archived
 * Projects.
 * The entry's version is the Project's last change time, which grows with every change.
 */

/** Every indexed fact is shown in the Project list to every caller who may list the Project. */
const SHOWN = { display: true, match: true } as const;

/** A Project's entry version: its last change time, which grows with every change. */
const projectStaffVersion = (project: ProjectListRow): string => String(project.updatedAt.getTime());

/** The staff entry of one listed Project. */
export const projectStaffIndexEntry = (project: ProjectListRow): ProjectStaffIndexEntry => ({
  fields: {
    name: { grants: SHOWN, value: project.name },
    prefix: [{ grants: SHOWN, value: project.prefix }],
    shortText: project.shortText === null ? undefined : { grants: SHOWN, value: project.shortText },
  },
  listAccess: { recordKey: project.projectId },
  resourceId: project.projectId,
  title: project.name,
  version: projectStaffVersion(project),
});

const unavailable = () =>
  new ProjectPersistenceUnavailable({
    code: 'project_persistence_unavailable',
    reason: 'Project persistence is temporarily unavailable',
  });

/** A refused staff write fails the Project change: the Project and its entry commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | ProjectStaffIndexContradictoryGrants) =>
  Effect.logWarning('A Project staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(Effect.fail(unavailable())),
  );

/**
 * Writes the staff entry of the Project `projectId` in the business transaction `transaction`, from the Project as
 * that transaction left it, so the entry changes in the commit that changes the Project.
 */
export const writeProjectStaffEntry = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  projectId: string,
): Effect.Effect<void, ProjectPersistenceUnavailable, CoreSearchStaffWriters> =>
  findProjectListRow(transaction, scope.tenantId, projectId).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (project) =>
          withStaffWriterOf(
            transaction,
            project.lifecycleState === 'archived'
              ? tombstoneProjectStaffIndexEntry(project.projectId, projectStaffVersion(project), undefined, scope)
              : upsertProjectStaffIndexEntry(projectStaffIndexEntry(project), scope),
          ).pipe(
            Effect.asVoid,
            Effect.catchTags({
              CoreSearchProjectionInvalid: refused,
              CoreSearchProjectionUnavailable: refused,
              CoreSearchStaffNotProvisioned: refused,
              ProjectStaffIndexContradictoryGrants: refused,
            }),
          ),
      }),
    ),
  );

/** Projects backfilled per short Tenant transaction of the first build. */
const PROJECT_STAFF_BUILD_PAGE_SIZE = 200;

/** The first build of the Project unit in every Tenant Core provisioned it in. */
export const ProjectStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (project: ProjectListRow, rebuildEpoch, scope) =>
    project.lifecycleState === 'archived'
      ? Effect.void
      : backfillProjectStaffIndexEntry(projectStaffIndexEntry(project), rebuildEpoch, scope),
  pageSize: PROJECT_STAFF_BUILD_PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: (transaction, afterProjectId, limit) =>
    listProjectPage(transaction, transaction.scope.tenantId, afterProjectId, limit),
  resourceId: (project) => project.projectId,
  unit: projectStaffIndexUnit,
});
