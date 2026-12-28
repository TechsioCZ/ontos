import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { PrincipalIdSchema } from '@app/core-runtime/access/ids';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Option } from 'effect';

import type { Employee, EmployeeRole, WorkforceState } from '../../shared/apis/records.ts';
import { WorkforcePersistenceUnavailable } from '../../shared/errors/workforce-persistence-unavailable.ts';
import {
  backfillEmployeeStaffIndexEntry,
  employeeStaffIndexUnit,
  tombstoneEmployeeStaffIndexEntry,
  upsertEmployeeStaffIndexEntry,
} from '../search/employee.staff-index.ts';
import type { EmployeeStaffIndexContradictoryGrants, EmployeeStaffIndexEntry } from '../search/employee.staff-index.ts';
import { loadCompanyWorkforceState } from './company-workforce-state.ts';

/*
 * The Employee unit (`demo.workforce.employee`) of the OntOS Search staff corpus. An employee is decided under its
 * staff read `demo.workforce.employee.read` in its company, by the grant's row selector: every employee, or only the
 * caller's own employee record. So an entry carries the company, the employee id as its record key and the linked
 * login as its `assigned` column. It shows what that read opens: the full name (title), the role and whether the
 * employee is inactive, the department (secondary), and the e-mail and phone (exact codes). Every employee command
 * saves the company's one Workforce row; the save writes the entry of each employee whose indexed facts it changed, in
 * the same transaction, versioned by the row's new revision. The employee list shows inactive employees, so their
 * entries stay. A first build fills every company's employees.
 */

/** Every indexed fact is shown by the employee read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });

/** The role as the employee list names it. */
const ROLE_TEXT = {
  ACCOUNTANT: 'Účetní',
  SALES_HEAD: 'Vedoucí obchodu',
  SALES_REP: 'Obchodník',
  SUPPORT: 'Podpora',
  WAREHOUSE: 'Skladník',
} as const satisfies Readonly<Record<EmployeeRole, string>>;

/** A phone as an exact code: its digits with the leading plus, without separators. */
const phoneCode = (phone: string) => phone.replaceAll(/[^\d+]/gu, '');

/** The staff entry of one employee of the company `legalEntityId`, at the Workforce row revision `revision`. */
export const employeeStaffIndexEntry = (
  employee: Employee,
  legalEntityId: string,
  revision: number,
): EmployeeStaffIndexEntry => ({
  fields: {
    department: shown(employee.department),
    email: [shown(employee.email.toLowerCase())],
    fullName: shown(employee.fullName),
    phone: employee.phone === undefined ? [] : [shown(phoneCode(employee.phone))],
    role: shown(employee.active ? ROLE_TEXT[employee.role] : `${ROLE_TEXT[employee.role]} · neaktivní`),
  },
  legalEntityId,
  listAccess: {
    assigned:
      employee.principalRef === undefined
        ? undefined
        : { _tag: 'Principal', principalId: PrincipalIdSchema.make(employee.principalRef.principalId) },
    recordKey: employee.id,
  },
  resourceId: employee.id,
  title: employee.fullName,
  version: String(revision),
});

/** What an employee's entry is made of, so a save that changes none of it writes nothing. */
const indexedFacts = (employee: Employee) =>
  [
    employee.active ? 'active' : 'inactive',
    employee.fullName,
    employee.role,
    employee.department,
    employee.email,
    employee.phone ?? '',
    employee.principalRef?.tenantId ?? '',
    employee.principalRef?.principalId ?? '',
  ].join('\u001F');

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new WorkforcePersistenceUnavailable({
      code: 'workforce_persistence_unavailable',
      reason: 'Workforce could not be written to staff search',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

/** A refused staff write fails the employee change: the Workforce row and its entries commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | EmployeeStaffIndexContradictoryGrants) =>
  Effect.logWarning('An employee staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(failure.pipe(unavailable, Effect.fail)),
  );

/**
 * Writes, in the business transaction `transaction` that saved the company's Workforce row at `revision`, the entry of
 * every employee whose indexed facts the save changed from `before` to `after`; an employee no longer listed is
 * tombstoned.
 */
export const writeEmployeeStaffEntries = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  change: { readonly after: WorkforceState; readonly before: WorkforceState; readonly revision: number },
): Effect.Effect<void, WorkforcePersistenceUnavailable, CoreSearchStaffWriters> => {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return Effect.fail(unavailable('An employee staff entry needs the company of its Workforce row'));
  }
  const previous = new Map(change.before.employees.map((employee) => [employee.id, indexedFacts(employee)]));
  const kept = new Set(change.after.employees.map((employee) => employee.id));
  const writes = [
    ...change.after.employees.flatMap((employee) =>
      previous.get(employee.id) === indexedFacts(employee)
        ? []
        : [upsertEmployeeStaffIndexEntry(employeeStaffIndexEntry(employee, legalEntityId, change.revision), scope)],
    ),
    ...change.before.employees.flatMap((employee) =>
      kept.has(employee.id)
        ? []
        : [tombstoneEmployeeStaffIndexEntry(employee.id, String(change.revision), legalEntityId, scope)],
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
          EmployeeStaffIndexContradictoryGrants: refused,
        }),
      ),
    { concurrency: 1, discard: true },
  );
};

/** One company employee of a first build, with the Workforce row revision it was read at. */
interface EmployeeStaffRow {
  readonly employee: Employee;
  readonly legalEntityId: string;
  readonly revision: number;
}

/** Employees backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/** The employees of the company `transaction` is scoped to, after `afterEmployeeId` in id order. */
const employeePage = (transaction: ScopedTransactionExecutor, afterEmployeeId: string | undefined, limit: number) =>
  loadCompanyWorkforceState(transaction).pipe(
    Effect.map(
      Option.match({
        onNone: (): readonly EmployeeStaffRow[] => [],
        onSome: ({ legalEntityId, revision, state }) =>
          state.employees
            .filter((employee) => afterEmployeeId === undefined || employee.id > afterEmployeeId)
            .toSorted((left, right) => (left.id < right.id ? -1 : 1))
            .slice(0, limit)
            .map((employee) => ({ employee, legalEntityId, revision })),
      }),
    ),
    Effect.mapError(unavailable),
  );

/** The first build of the Employee staff unit: every company's employees, read in that company's session. */
export const EmployeeStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: EmployeeStaffRow, rebuildEpoch, scope) =>
    backfillEmployeeStaffIndexEntry(
      employeeStaffIndexEntry(row.employee, row.legalEntityId, row.revision),
      rebuildEpoch,
      scope,
    ),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: employeePage,
  resourceId: (row) => row.employee.id,
  unit: employeeStaffIndexUnit,
});
