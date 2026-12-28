import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { PrincipalIdSchema } from '@app/core-runtime/access/ids';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { coreSearchHitTitle } from '@app/core-runtime/search/structured/contracts';
import { Effect, Option } from 'effect';

import type { Task, TaskState, WorkState } from '../../shared/apis/records.ts';
import { WorkPersistenceUnavailable } from '../../shared/errors/work-persistence-unavailable.ts';
import {
  backfillTaskStaffIndexEntry,
  taskStaffIndexUnit,
  tombstoneTaskStaffIndexEntry,
  upsertTaskStaffIndexEntry,
} from '../search/task.staff-index.ts';
import type { TaskStaffIndexContradictoryGrants, TaskStaffIndexEntry } from '../search/task.staff-index.ts';
import { loadCompanyWorkState } from './company-work-state.ts';

/*
 * The Task unit (`work.tasks.task`) of the OntOS Search staff corpus. A Task is decided under its staff read
 * `work.tasks.task.read` in its company, by the grant's row selector: every Task, or the Tasks assigned to the caller.
 * So an entry carries the company, the Task id as its record key and the assignee as its `assigned` column. It shows
 * what that read opens: the title (title), the state and a storefront inquiry's subject, sender and product
 * (secondary), the description (body) and the Task id (exact code). A Task names its customer's Party: staff who may
 * see that Party's name find the Task by it, under Party Registry's own rules.
 * Every Work change saves the company's one Work row; the save writes the entry of each Task whose indexed facts it
 * changed, in the same transaction, versioned by the row's new revision. A hidden (archived) Task leaves the Task
 * lists, so its entry is tombstoned, and restoring it writes the entry again. Comments, history and projects change
 * no indexed fact and write nothing. A first build fills every company's Tasks.
 */

/** Every indexed fact is shown by the Task read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });

/** The state as the Task list names it. */
const STATE_TEXT = {
  CANCELLED: 'Zrušený',
  DONE: 'Dokončený',
  IN_PROGRESS: 'Rozpracovaný',
  NEW: 'Nový',
  WAITING: 'Čeká',
} as const satisfies Readonly<Record<TaskState, string>>;

const nonEmpty = (values: readonly (string | undefined)[]) =>
  values.flatMap((value) => (value === undefined || value.trim() === '' ? [] : [value.trim()]));

/** A storefront inquiry's subject, sender and product, as the Task shows them. */
const inquiryText = ({ storefrontInquiry: inquiry }: Task) =>
  inquiry === undefined
    ? undefined
    : nonEmpty([inquiry.subject, inquiry.name, inquiry.email, inquiry.productName]).join(' · ');

/** The longest first line of a Task's description its hit shows as context. */
const DESCRIPTION_CONTEXT_LENGTH = 70;

/** A calendar date as the Task list writes it: `2026-11-12` is `12. 11. 2026`. */
const dueDateText = (dueDate: string): string => {
  const [year, month, day] = dueDate.split('-');
  return year === undefined || month === undefined || day === undefined
    ? dueDate
    : `${Number(day)}. ${Number(month)}. ${year}`;
};

/**
 * The one line that tells Tasks of the same title apart in a hit: the first line of the description (which names the
 * customer, the invoice or the order the Task is about), the due date and the state. Every part is shown by the Task
 * read to every caller it admits, like the title.
 */
export const taskHitContext = (task: Task): string =>
  nonEmpty([
    task.description?.split('\n')[0]?.slice(0, DESCRIPTION_CONTEXT_LENGTH),
    task.dueDate === undefined ? undefined : `Termín ${dueDateText(task.dueDate)}`,
    STATE_TEXT[task.state],
  ]).join(' · ');

/** The staff entry of one Task of the company `legalEntityId`, at the Work row revision `revision`. */
export const taskStaffIndexEntry = (task: Task, legalEntityId: string, revision: number): TaskStaffIndexEntry => {
  const inquiry = inquiryText(task);
  const owner = task.ownerPrincipalRef;
  const entry: TaskStaffIndexEntry = {
    fields: {
      description: task.description === undefined ? undefined : shown(task.description),
      inquiry: inquiry === undefined ? undefined : shown(inquiry),
      state: shown(STATE_TEXT[task.state]),
      taskId: [shown(task.ref.resourceId)],
      title: shown(task.title),
    },
    legalEntityId,
    listAccess: {
      assigned:
        owner?.tenantId === task.ref.tenantId
          ? { _tag: 'Principal', principalId: PrincipalIdSchema.make(owner.principalId) }
          : undefined,
      recordKey: task.ref.resourceId,
    },
    resourceId: task.ref.resourceId,
    title: coreSearchHitTitle(task.title, taskHitContext(task)),
    version: String(revision),
  };
  // The customer's Party is related only when the Task names one.
  return task.partyId === undefined ? entry : { ...entry, related: { customer: task.partyId } };
};

/** A hidden (archived) Task is in no Task list: it is not searched. */
const searched = (task: Task) => task.archivedAt === undefined;

/** What a Task's entry is made of, so a save that changes none of it writes nothing. */
const indexedFacts = (task: Task) =>
  [
    searched(task) ? 'searched' : 'hidden',
    task.title,
    task.state,
    task.dueDate ?? '',
    task.description ?? '',
    inquiryText(task) ?? '',
    task.ownerPrincipalRef?.tenantId ?? '',
    task.ownerPrincipalRef?.principalId ?? '',
    task.partyId ?? '',
  ].join('\u001F');

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new WorkPersistenceUnavailable({
      code: 'work_persistence_unavailable',
      reason: 'Work could not be written to staff search',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

/** A refused staff write fails the Work change: the Work row and its entries commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | TaskStaffIndexContradictoryGrants) =>
  Effect.logWarning('A Task staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(failure.pipe(unavailable, Effect.fail)),
  );

/**
 * Writes, in the business transaction `transaction` that saved the company's Work row at `revision`, the entry of every
 * Task whose indexed facts the save changed from `before` to `after`: a searched Task is upserted, a hidden or removed
 * one tombstoned.
 */
export const writeTaskStaffEntries = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  change: { readonly after: WorkState; readonly before: WorkState; readonly revision: number },
): Effect.Effect<void, WorkPersistenceUnavailable, CoreSearchStaffWriters> => {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return Effect.fail(unavailable('A Task staff entry needs the company of its Work row'));
  }
  const version = String(change.revision);
  const previous = new Map(change.before.tasks.map((task) => [task.ref.resourceId, indexedFacts(task)]));
  const kept = new Set(change.after.tasks.map((task) => task.ref.resourceId));
  const writes = [
    ...change.after.tasks.flatMap((task) =>
      previous.get(task.ref.resourceId) === indexedFacts(task)
        ? []
        : [
            searched(task)
              ? upsertTaskStaffIndexEntry(taskStaffIndexEntry(task, legalEntityId, change.revision), scope)
              : tombstoneTaskStaffIndexEntry(task.ref.resourceId, version, legalEntityId, scope),
          ],
    ),
    ...change.before.tasks.flatMap((task) =>
      kept.has(task.ref.resourceId)
        ? []
        : [tombstoneTaskStaffIndexEntry(task.ref.resourceId, version, legalEntityId, scope)],
    ),
  ];
  return Effect.forEach(
    writes,
    (write) =>
      withStaffWriterOf(transaction, write).pipe(
        Effect.catchTags({
          CoreSearchProjectionInvalid: refused,
          CoreSearchProjectionUnavailable: refused,
          CoreSearchStaffNotProvisioned: refused,
          TaskStaffIndexContradictoryGrants: refused,
        }),
      ),
    { concurrency: 1, discard: true },
  );
};

/** One company Task of a first build, with the Work row revision it was read at. */
interface TaskStaffRow {
  readonly legalEntityId: string;
  readonly revision: number;
  readonly task: Task;
}

/** Tasks backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/** The searched Tasks of the company `transaction` is scoped to, after `afterTaskId` in Task id order. */
const taskPage = (transaction: ScopedTransactionExecutor, afterTaskId: string | undefined, limit: number) =>
  loadCompanyWorkState(transaction).pipe(
    Effect.map(
      Option.match({
        onNone: (): readonly TaskStaffRow[] => [],
        onSome: ({ legalEntityId, revision, state }) =>
          state.tasks
            .filter((task) => searched(task) && (afterTaskId === undefined || task.ref.resourceId > afterTaskId))
            .toSorted((left, right) => (left.ref.resourceId < right.ref.resourceId ? -1 : 1))
            .slice(0, limit)
            .map((task) => ({ legalEntityId, revision, task })),
      }),
    ),
    Effect.mapError(unavailable),
  );

/** The first build of the Task staff unit: every company's searched Tasks, read in that company's session. */
export const TaskStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: TaskStaffRow, rebuildEpoch, scope) =>
    backfillTaskStaffIndexEntry(taskStaffIndexEntry(row.task, row.legalEntityId, row.revision), rebuildEpoch, scope),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: taskPage,
  resourceId: (row) => row.task.ref.resourceId,
  unit: taskStaffIndexUnit,
});
