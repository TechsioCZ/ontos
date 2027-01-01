import { matchesSearch } from '@app/admin-ui';
import type { Task, TaskState } from '@app/work-tasks/contracts/records';
import { DateTime, Duration, Schema } from 'effect';

export const b2bRequestTitlePrefix = 'Žádost o B2B účet: ';

export interface B2bRequestDetails {
  readonly companyName: string;
  readonly contactName: string;
  readonly dic?: string;
  readonly email: string;
  readonly ico: string;
  readonly phone?: string;
}

export const B2bRequestStatusSchema = Schema.Literals(['APPROVED', 'PENDING', 'REJECTED']);
export type B2bRequestStatus = typeof B2bRequestStatusSchema.Type;

const valueAfter = (line: string, label: string): string | undefined => {
  const prefix = `${label}:`;
  return line.startsWith(prefix) ? line.slice(prefix.length).trim() : undefined;
};

const optional = (value: string | undefined): string | undefined =>
  value === undefined || value === '' || value === 'neuvedeno' ? undefined : value;

interface RawLeadFields {
  companyName?: string | undefined;
  contactName?: string | undefined;
  dic?: string | undefined;
  email?: string | undefined;
  ico?: string | undefined;
  phone?: string | undefined;
}

const fieldsOf = (source: string): RawLeadFields => {
  const fields: RawLeadFields = {};
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    fields.companyName ??= valueAfter(line, 'Firma');
    fields.contactName ??= valueAfter(line, 'Kontaktní osoba');
    fields.dic ??= optional(valueAfter(line, 'DIČ'));
    fields.email ??= valueAfter(line, 'E-mail');
    const ico = valueAfter(line, 'IČO');
    if (ico !== undefined) {
      fields.ico = ico.replaceAll(/\s+/gu, '');
    }
    fields.phone ??= optional(valueAfter(line, 'Telefon'));
  }
  return fields;
};

const finishDetails = (
  companyName: string,
  contactName: string,
  email: string,
  ico: string,
  dic?: string,
  phone?: string,
): B2bRequestDetails => {
  const base: B2bRequestDetails = { companyName, contactName, email, ico };
  if (dic !== undefined && phone !== undefined) {
    return { ...base, dic, phone };
  }
  if (dic !== undefined) {
    return { ...base, dic };
  }
  if (phone !== undefined) {
    return { ...base, phone };
  }
  return base;
};

/**
 * Reads the lead text created by the storefront B2B registration. The inquiry message is the structured copy;
 * the task description is the same text with a heading, kept as a fallback for tasks without the inquiry block.
 */
export const parseB2bRequest = (
  task: Pick<Task, 'description' | 'storefrontInquiry' | 'title'>,
): B2bRequestDetails | null => {
  if (!task.title.startsWith(b2bRequestTitlePrefix)) {
    return null;
  }
  const fields = fieldsOf(task.storefrontInquiry?.message ?? task.description ?? '');
  const companyName =
    fields.companyName ??
    (task.title.length > b2bRequestTitlePrefix.length ? task.title.slice(b2bRequestTitlePrefix.length).trim() : '');
  const ico = fields.ico ?? '';
  const email = fields.email ?? '';
  if (companyName === '' || ico === '' || email === '') {
    return null;
  }
  return finishDetails(companyName, fields.contactName ?? email, email, ico, fields.dic, fields.phone);
};

export const b2bRequestStatus = (state: TaskState): B2bRequestStatus => {
  if (state === 'DONE') {
    return 'APPROVED';
  }
  if (state === 'CANCELLED') {
    return 'REJECTED';
  }
  return 'PENDING';
};

export const isPendingB2bRequest = (state: TaskState): boolean => b2bRequestStatus(state) === 'PENDING';

/** An approval takes seconds; after this long, one that never finished (a closed browser) can be decided again. */
const approvalClaimLifetime = Duration.minutes(2);

/** An approval claims its request by moving it to IN_PROGRESS. Nobody else may decide it while the claim is fresh. */
export const isBeingApproved = (task: Pick<Task, 'state' | 'updatedAt'>, now: DateTime.Utc): boolean =>
  task.state === 'IN_PROGRESS' && DateTime.isLessThan(now, DateTime.addDuration(task.updatedAt, approvalClaimLifetime));

/** One B2B request as the table shows it. */
export interface B2bRequestRow extends B2bRequestDetails {
  readonly comments: NonNullable<Task['comments']>;
  readonly createdAt: Task['createdAt'];
  readonly id: Task['ref']['resourceId'];
  readonly status: B2bRequestStatus;
}

export const b2bRequestRows = (tasks: readonly Task[]): readonly B2bRequestRow[] =>
  tasks.flatMap((task) => {
    const lead = parseB2bRequest(task);
    return lead === null
      ? []
      : [
          {
            ...lead,
            comments: task.comments ?? [],
            createdAt: task.createdAt,
            id: task.ref.resourceId,
            status: b2bRequestStatus(task.state),
          },
        ];
  });

const withoutSpaces = (value: string): string => value.replaceAll(/\s+/gu, '');

/** Searches company, IČO, e-mail and phone. Spaces inside IČO and phone numbers do not matter. */
export const searchB2bRequests = (rows: readonly B2bRequestRow[], query: string): readonly B2bRequestRow[] =>
  rows.filter(
    (row) =>
      [row.companyName, row.email].some((value) => matchesSearch(value, query)) ||
      [row.ico, row.phone ?? ''].some((value) => matchesSearch(withoutSpaces(value), withoutSpaces(query))),
  );

/** The requests a bulk decision covers: selected and still pending, never a decided one. */
export const selectedPendingRequests = (
  rows: readonly B2bRequestRow[],
  selection: Readonly<Record<string, boolean>>,
): readonly B2bRequestRow[] => rows.filter((row) => row.status === 'PENDING' && selection[row.id] === true);
