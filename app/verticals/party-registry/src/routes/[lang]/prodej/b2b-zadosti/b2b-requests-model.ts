import { matchesSearch } from '@app/admin-ui';
import type { HistoryEntry, Task, TaskState } from '@app/work-tasks/contracts/records';
import { DateTime, Predicate, Schema } from 'effect';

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

/**
 * An approval claims its request by moving it to IN_PROGRESS. Work Tasks records who did it in the same write, so that
 * history entry is the claim: its actor holds the request, and a later claim is a different entry.
 */
export const b2bRequestClaim = (task: Pick<Task, 'history' | 'state'>): HistoryEntry | undefined =>
  task.state === 'IN_PROGRESS'
    ? task.history?.findLast(({ changes }) =>
        changes.some(({ after, field }) => field === 'state' && after === 'IN_PROGRESS'),
      )
    : undefined;

export const isSameClaim = (left: HistoryEntry | undefined, right: HistoryEntry | undefined): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.actorPrincipalRef.principalId === right.actorPrincipalRef.principalId &&
      DateTime.Equivalence(left.at, right.at);

/** Who is processing a request. An IN_PROGRESS request without a recorded claim belongs to somebody else. */
export const B2bRequestHolderSchema = Schema.Literals(['ME', 'NOBODY', 'OTHER']);
export type B2bRequestHolder = typeof B2bRequestHolderSchema.Type;

export const b2bRequestHolder = (
  task: Pick<Task, 'history' | 'state'>,
  actor: HistoryEntry['actorPrincipalRef'],
): B2bRequestHolder => {
  if (task.state !== 'IN_PROGRESS') {
    return 'NOBODY';
  }
  return b2bRequestClaim(task)?.actorPrincipalRef.principalId === actor.principalId ? 'ME' : 'OTHER';
};

/**
 * The approval writes the first comment before it asks for the invitation, and the second only when the owner refused it.
 * In between, and after a lost answer, the applicant may already hold a valid invitation.
 */
export const approvalStartedComment =
  'Schválení zahájeno, vystavuje se pozvánka k firemnímu přístupu. Žádost lze už jen dokončit schválením.';
export const approvalRefusedComment = 'Pozvánka nebyla vystavena. Žádost lze znovu schválit, nebo zamítnout.';
export const approvalDonePrefix = 'B2B účet schválen.';

/** Whether an invitation may exist for this request, so it can only be completed and never rejected. */
export const isApprovalStarted = ({ comments = [] }: Pick<Task, 'comments'>): boolean => {
  const last = comments.findLast(
    ({ text }) =>
      text === approvalStartedComment || text === approvalRefusedComment || text.startsWith(approvalDonePrefix),
  );
  return last !== undefined && last.text !== approvalRefusedComment;
};

/** One B2B request as the table shows it. */
export interface B2bRequestRow extends B2bRequestDetails {
  readonly approvalStarted: boolean;
  readonly claim: HistoryEntry | undefined;
  readonly comments: NonNullable<Task['comments']>;
  readonly createdAt: Task['createdAt'];
  readonly holder: B2bRequestHolder;
  readonly id: Task['ref']['resourceId'];
  readonly status: B2bRequestStatus;
}

export const b2bRequestRows = (
  tasks: readonly Task[],
  actor: HistoryEntry['actorPrincipalRef'],
): readonly B2bRequestRow[] =>
  tasks.flatMap((task) => {
    const lead = parseB2bRequest(task);
    return lead === null
      ? []
      : [
          {
            ...lead,
            approvalStarted: isApprovalStarted(task),
            claim: b2bRequestClaim(task),
            comments: task.comments ?? [],
            createdAt: task.createdAt,
            holder: b2bRequestHolder(task, actor),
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

/** A pending request can be decided unless somebody else is processing it. */
export const canDecideB2bRequest = ({ holder, status }: Pick<B2bRequestRow, 'holder' | 'status'>): boolean =>
  status === 'PENDING' && holder !== 'OTHER';

/** The requests a bulk decision covers: selected ones this operator can decide, never a decided one. */
export const selectedPendingRequests = (
  rows: readonly B2bRequestRow[],
  selection: Readonly<Record<string, boolean>>,
): readonly B2bRequestRow[] => rows.filter((row) => canDecideB2bRequest(row) && selection[row.id] === true);

/** Whether an owner answered with this HTTP status. */
export const hasStatus = (cause: unknown, status: number): boolean =>
  Predicate.hasProperty(cause, 'status') && cause.status === status;

const hasCode = (cause: unknown, codes: readonly string[]): boolean =>
  Predicate.hasProperty(cause, 'code') && codes.some((code) => code === cause.code);

/** The owner's 503 answers given before it stored anything; any other one leaves the outcome open. */
const nothingStoredCodes = [
  'action_permission_check_failed',
  'counterparty_access_unavailable',
  'module_state_check_unavailable',
  'operation_context_unavailable',
];

/**
 * Which message explains a failed approval. Every reason but `invitation` is the owner's refusal, so no invitation was
 * issued; `invitation` means that nobody knows.
 */
export const approvalReason = (cause: unknown): string => {
  if (hasStatus(cause, 403)) {
    return 'approvalForbidden';
  }
  if (hasStatus(cause, 422)) {
    return 'invitationContact';
  }
  if (hasStatus(cause, 409) && hasCode(cause, ['invitation_revision_conflict'])) {
    return 'invitationConflict';
  }
  return hasStatus(cause, 503) && hasCode(cause, nothingStoredCodes) ? 'invitationUnavailable' : 'invitation';
};
