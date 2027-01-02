import { executeApproveB2bRegistration } from '@app/commerce-customer-context/api/approve-b2b-registration-action/client';
import { executeCreateCounterpartyPurchasingProfile } from '@app/commerce-customer-context/api/create-counterparty-purchasing-profile-action/client';
import { executeApplyCommand } from '@app/work-tasks/clients/apply-command';
import { executeRecords } from '@app/work-tasks/clients/records';
import type { ApplyCommandPayload } from '@app/work-tasks/contracts/apply-command';
import type { Task } from '@app/work-tasks/contracts/records';
import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime';
import {
  BulkActionBar,
  EmptyState,
  PageHeader,
  dataTableRowLabels,
  formatDate,
  paginationTranslations,
} from '@app/admin-ui';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { DataTable } from '@techsio/ui-kit/organisms/data-table';
import type { CellContext, ColumnDef, DataTableTranslations, Row } from '@techsio/ui-kit/organisms/data-table';
import { DateTime, Effect, Option, Predicate, Random, Schema } from 'effect';
import { useEffect, useEffectEvent, useState } from 'react';
import { FormBuilder, FormReact, FormRoot, TextField, useAtomSet, useAtomValue } from '@app/core-runtime/ui/form';
import {
  CustomerCreateAmbiguous,
  createCustomer,
  ensureCustomerEmailContact,
} from '../../../../api/customers-client.ts';
import type { CreateCustomerAddress, CreateCustomerInput } from '../../../../api/customers-client.ts';
import { partyRegistryI18nResources } from '../../../../i18n/resources.ts';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { prefillFromAres } from '../zakaznici/customers-model.ts';
import { lookupAres, lookupVies } from '../zakaznici/registry-lookups.ts';
import {
  B2bRejectPanel,
  B2bRequestActions,
  B2bRequestDetail,
  B2bRequestStatusBadge,
  b2bRequestsKey as key,
} from './b2b-request-panels.tsx';
import {
  approvalDonePrefix,
  approvalReason,
  approvalRefusedComment,
  approvalStartedComment,
  b2bRequestClaim,
  b2bRequestHolder,
  b2bRequestRows,
  canDecideB2bRequest,
  hasStatus,
  isApprovalStarted,
  isPendingB2bRequest,
  isSameClaim,
  parseB2bRequest,
  searchB2bRequests,
  selectedPendingRequests,
} from './b2b-requests-model.ts';
import type { B2bRequestDetails, B2bRequestRow } from './b2b-requests-model.ts';

const tableKey = 'party-registry.pages.customers.table';

class B2bDecisionRefused extends Schema.TaggedError<B2bDecisionRefused>()('B2bDecisionRefused', {
  cause: Schema.optionalKey(Schema.Defect()),
  reason: Schema.String,
}) {}

/** Every step names its own failure, so the operator reads what stopped the decision and never a general refusal. */
const refusedAs =
  (reasonOf: (cause: unknown) => string) =>
  <A, E, R>(step: Effect.Effect<A, E, R>) =>
    Effect.mapError(step, (cause) => new B2bDecisionRefused({ cause, reason: reasonOf(cause) }));

/** A malformed IČO (400 or refused before the call) and one ARES does not know need a correction, not another try. */
const aresReason = (cause: unknown) =>
  Schema.isSchemaError(cause) || hasStatus(cause, 400) || hasStatus(cause, 404) ? 'aresNotFound' : 'ares';

const companyReason = (step: 'contact' | 'customer' | 'profile') => (cause: unknown) => {
  if (Schema.is(CustomerCreateAmbiguous)(cause)) {
    return 'customerAmbiguous';
  }
  return hasStatus(cause, 403) ? 'companyForbidden' : step;
};

type EditableCustomerInput = { -readonly [K in keyof CreateCustomerInput]: CreateCustomerInput[K] };
type EditableCustomerAddress = { -readonly [K in keyof CreateCustomerAddress]: CreateCustomerAddress[K] };

const correlation = Effect.all([Random.nextInt, Random.nextInt], { concurrency: 1 }).pipe(
  Effect.map(([a, b]) => `party-registry:b2b-request:${a}:${b}`),
);

const loadRecords = Effect.fn('B2bRequests.load')(function* loadRecords() {
  const id = yield* correlation;
  return yield* executeRecords({ includeArchived: true }, id);
});

const readTask = Effect.fn('B2bRequests.readTask')(function* readTask(requestId: B2bRequestRow['id']) {
  const { actorPrincipalRef, items, revision } = yield* executeRecords(
    { includeArchived: true, resourceId: requestId },
    yield* correlation,
  );
  return { actor: actorPrincipalRef, revision, task: items.find((item) => item.ref.resourceId === requestId) };
});

/** Reads the request again, so one that somebody decided meanwhile is refused. */
const readPendingRequest = Effect.fn('B2bRequests.readPending')(function* readPendingRequest(
  requestId: B2bRequestRow['id'],
) {
  const { actor, revision, task } = yield* readTask(requestId);
  const lead = task === undefined ? null : parseB2bRequest(task);
  if (task === undefined || lead === null || !isPendingB2bRequest(task.state)) {
    return yield* new B2bDecisionRefused({ reason: 'notPending' });
  }
  return { holder: b2bRequestHolder(task, actor), lead, revision, task };
});

const applyWork = Effect.fn('B2bRequests.applyWork')(function* applyWork(
  command: ApplyCommandPayload['command'],
  expectedRevision: number,
) {
  const id = yield* correlation;
  const applied = yield* executeApplyCommand({ command, expectedRevision }, id, { idempotencyKey: `${id}:command` });
  if (!('revision' in applied)) {
    return yield* new B2bDecisionRefused({ reason: 'proposal' });
  }
  return applied;
});

/** All tasks share one revision, so a conflict may come from an unrelated task: the request is read and checked again. */
const isWorkConflict = <E,>(error: E): boolean =>
  Predicate.isTagged(error, 'ApplyCommandActionConflictProblem') &&
  Predicate.hasProperty(error, 'code') &&
  error.code === 'work_revision_conflict';

/**
 * Takes the request for this operator. One that somebody else holds is refused, unless the operator takes over exactly
 * the claim the page shows. Every call makes a new claim, so an older approval of the same request stops, whoever runs it.
 */
const claimRequest = Effect.fn('B2bRequests.claim')(
  function* claimRequest(requestId: B2bRequestRow['id'], takeOver?: Pick<B2bRequestRow, 'claim'>) {
    const { holder, revision, task } = yield* readPendingRequest(requestId);
    if (holder === 'OTHER' && (takeOver === undefined || !isSameClaim(b2bRequestClaim(task), takeOver.claim))) {
      return yield* new B2bDecisionRefused({ reason: 'inProgress' });
    }
    // Work Tasks enters IN_PROGRESS again only from WAITING.
    const free =
      task.state === 'IN_PROGRESS'
        ? yield* applyWork({ _tag: 'ChangeTaskState', state: 'WAITING', taskRef: task.ref }, revision)
        : { revision };
    const claimed = yield* applyWork(
      { _tag: 'ChangeTaskState', state: 'IN_PROGRESS', taskRef: task.ref },
      free.revision,
    );
    return claimed.task === undefined ? undefined : b2bRequestClaim(claimed.task);
  },
  Effect.retry({ times: 3, while: isWorkConflict }),
);

/** Reads the request again and refuses to go on once `claim` no longer holds it. */
const readClaimed = Effect.fn('B2bRequests.readClaimed')(function* readClaimed(
  requestId: B2bRequestRow['id'],
  claim: B2bRequestRow['claim'],
) {
  const { revision, task } = yield* readTask(requestId);
  if (task === undefined || claim === undefined || !isSameClaim(b2bRequestClaim(task), claim)) {
    return yield* new B2bDecisionRefused({ reason: 'claimLost' });
  }
  return { revision, task };
});

/** Writes to the request only while `claim` still holds it. */
const writeClaimed = Effect.fn('B2bRequests.writeClaimed')(
  function* writeClaimed(
    claim: B2bRequestRow['claim'],
    command: Extract<ApplyCommandPayload['command'], { readonly _tag: 'AddTaskComment' | 'ChangeTaskState' }>,
  ) {
    const { revision } = yield* readClaimed(command.taskRef.resourceId, claim);
    return yield* applyWork(command, revision);
  },
  Effect.retry({ times: 3, while: isWorkConflict }),
);

/** Gives the request back, so anybody can decide it again at once. */
const releaseRequest = (taskRef: Task['ref'], claim: B2bRequestRow['claim']) =>
  writeClaimed(claim, { _tag: 'ChangeTaskState', state: 'WAITING', taskRef });

const verifyCompany = Effect.fn('B2bRequests.verifyCompany')(function* verifyCompany(lead: B2bRequestDetails) {
  const ares = yield* lookupAres(lead.ico).pipe(refusedAs(aresReason));
  if (lead.dic !== undefined) {
    const vies = yield* lookupVies(lead.dic).pipe(refusedAs(() => 'viesUnavailable'));
    if (vies.status !== 'VALID') {
      return yield* new B2bDecisionRefused({ reason: vies.status === 'INVALID' ? 'vies' : 'viesUnavailable' });
    }
  }
  return prefillFromAres(ares);
});

/**
 * Approves the registration with its owner, which invites the applicant on the approval's own right: the operator needs
 * none on the company. The key belongs to the request, so a repeated approval gets the first answer; the owner also
 * keeps one pending invitation per contact, whoever asks.
 */
const inviteApplicant = Effect.fn('B2bRequests.invite')(function* inviteApplicant(
  requestId: B2bRequestRow['id'],
  counterpartyRef: Effect.Success<ReturnType<typeof createCustomer>>['counterpartyRef'],
  deliveryReference: string,
) {
  const id = yield* correlation;
  const approve = (idempotencyKey: string) =>
    executeApproveB2bRegistration({ counterpartyRef, deliveryReference, requestReference: requestId }, id, {
      idempotencyKey,
    });
  return yield* approve(`b2b-request:${requestId}:approve:${deliveryReference}`).pipe(
    Effect.catchTags({
      // Sent by an earlier approval whose saved answer is gone.
      ApproveB2bRegistrationActionAlreadyCommittedProblem: () => Effect.void,
      // Core closes a key for good when it refuses the permission; nothing was sent and the permission may be granted now.
      ApproveB2bRegistrationActionConflictProblem: () => approve(`${id}:approve`),
    }),
    refusedAs(approvalReason),
  );
});

/** Everything an approval creates; it runs only on a request this approval has claimed and is safe to repeat. */
const onboardApplicant = Effect.fn('B2bRequests.onboard')(function* onboardApplicant(
  task: Task,
  lead: B2bRequestDetails,
  aresPrefill: Effect.Success<ReturnType<typeof verifyCompany>>,
  claim: B2bRequestRow['claim'],
) {
  const id = yield* correlation;
  const evidenceReference = `B2B žádost ${task.ref.resourceId}`;
  const customerInput: EditableCustomerInput = {
    companyId: lead.ico,
    displayName: lead.companyName,
    email: lead.email,
    evidenceReference,
    partyType: 'ORGANIZATION',
  };
  if (aresPrefill.city !== undefined || aresPrefill.postalCode !== undefined || aresPrefill.street !== undefined) {
    const address: EditableCustomerAddress = { countryCode: 'CZ' };
    if (aresPrefill.city !== undefined) {
      address.city = aresPrefill.city;
    }
    if (aresPrefill.postalCode !== undefined) {
      address.postalCode = aresPrefill.postalCode;
    }
    if (aresPrefill.street !== undefined) {
      address.street = aresPrefill.street;
    }
    customerInput.address = address;
  }
  if (lead.phone !== undefined) {
    customerInput.phone = lead.phone;
  }
  if (lead.dic !== undefined) {
    customerInput.vatId = lead.dic;
  }
  const customer = yield* createCustomer(customerInput).pipe(refusedAs(companyReason('customer')));
  const contact = yield* ensureCustomerEmailContact(customer.partyRef, lead.email, evidenceReference).pipe(
    refusedAs(companyReason('contact')),
  );
  const now = yield* DateTime.now;
  const profile = yield* executeCreateCounterpartyPurchasingProfile(
    {
      effectiveAt: DateTime.formatIso(now),
      subject: { counterpartyRef: customer.counterpartyRef, kind: 'COUNTERPARTY' },
      trigger: 'AUTHORIZED_ONBOARDING',
    },
    id,
    { idempotencyKey: `${id}:profile` },
  ).pipe(refusedAs(companyReason('profile')));
  if (!('state' in profile) || profile.state !== 'ACTIVE') {
    return yield* new B2bDecisionRefused({ reason: 'profile' });
  }
  const { ref: taskRef } = task;
  // Nobody who lost the request may still invite its applicant, and from here on nobody may reject it either.
  const startedEarlier = isApprovalStarted((yield* readClaimed(taskRef.resourceId, claim)).task);
  if (!startedEarlier) {
    yield* writeClaimed(claim, { _tag: 'AddTaskComment', taskRef, text: approvalStartedComment });
  }
  return yield* inviteApplicant(
    taskRef.resourceId,
    customer.counterpartyRef,
    `${contact.contactPointRef.resourceId}:${contact.revision}`,
  ).pipe(
    // A refusal says nothing about an earlier attempt whose answer was lost, so only this one's own start is undone.
    Effect.tapError(({ reason }) =>
      startedEarlier || reason === 'invitation'
        ? Effect.void
        : Effect.ignore(writeClaimed(claim, { _tag: 'AddTaskComment', taskRef, text: approvalRefusedComment })),
    ),
  );
});

/** The applicant is invited by now, so a failed write tells the operator to complete the request. */
const completing = <A, E, R>(write: Effect.Effect<A, E, R>) =>
  Effect.mapError(write, (cause) =>
    Schema.is(B2bDecisionRefused)(cause) ? cause : new B2bDecisionRefused({ cause, reason: 'completion' }),
  );

/** Finishes a claimed approval. Its comment follows the invitation, so a request that has it is already onboarded. */
const finishApproval = Effect.fn('B2bRequests.finishApproval')(function* finishApproval(
  taskRef: Task['ref'],
  lead: B2bRequestDetails,
  aresPrefill: Effect.Success<ReturnType<typeof verifyCompany>>,
  claim: B2bRequestRow['claim'],
) {
  const { task } = yield* readClaimed(taskRef.resourceId, claim);
  const text = `${approvalDonePrefix} Ověřeno ARES${lead.dic === undefined ? '' : ' a VIES'}; přístup byl pozván na ${lead.email}.`;
  if (task.comments?.some((comment) => comment.text === text) !== true) {
    yield* onboardApplicant(task, lead, aresPrefill, claim);
    yield* writeClaimed(claim, { _tag: 'AddTaskComment', taskRef, text }).pipe(completing);
  }
  yield* writeClaimed(claim, { _tag: 'ChangeTaskState', state: 'DONE', taskRef }).pipe(completing);
});

const approveRequest = Effect.fn('B2bRequests.approve')(function* approveRequest(
  taskRef: Task['ref'],
  lead: B2bRequestDetails,
) {
  const aresPrefill = yield* verifyCompany(lead);
  const claim = yield* claimRequest(taskRef.resourceId);
  yield* finishApproval(taskRef, lead, aresPrefill, claim).pipe(
    Effect.onError(() => Effect.ignore(releaseRequest(taskRef, claim))),
  );
});

const rejectRequest = Effect.fn('B2bRequests.reject')(function* rejectRequest(
  taskRef: Task['ref'],
  rejectionReason: string,
  revision: number,
) {
  const comment = yield* applyWork(
    { _tag: 'AddTaskComment', taskRef, text: `B2B účet zamítnut: ${rejectionReason}` },
    revision,
  );
  yield* applyWork({ _tag: 'ChangeTaskState', state: 'CANCELLED', taskRef }, comment.revision);
});

type B2bDecision =
  | { readonly kind: 'approve' | 'release' | 'takeOver' }
  | { readonly kind: 'reject'; readonly reason: string };

const successKeys = {
  approve: `${key}.approved`,
  reject: `${key}.rejected`,
  release: `${key}.released`,
  takeOver: `${key}.takenOver`,
} as const satisfies Record<B2bDecision['kind'], string>;

/** Decides one request on a fresh read, so a request somebody decided or holds is refused and never decided twice. */
const decideRequest = Effect.fn('B2bRequests.decideOne')(function* decideRequest(
  request: B2bRequestRow,
  decision: B2bDecision,
) {
  if (decision.kind === 'takeOver') {
    return yield* claimRequest(request.id, request);
  }
  const { holder, lead, revision, task } = yield* readPendingRequest(request.id);
  if (holder === 'OTHER') {
    return yield* new B2bDecisionRefused({ reason: 'inProgress' });
  }
  if (decision.kind === 'reject') {
    if (isApprovalStarted(task)) {
      return yield* new B2bDecisionRefused({ reason: 'approvalStarted' });
    }
    return yield* rejectRequest(task.ref, decision.reason, revision);
  }
  return yield* decision.kind === 'release' ? releaseRequest(task.ref, request.claim) : approveRequest(task.ref, lead);
});

interface B2bDecisionOutcome {
  readonly decided: boolean;
  readonly messageKey: string;
  readonly request: B2bRequestRow;
}

/**
 * Decides the given requests one at a time, because all of them share one Work Tasks revision. A refused request
 * keeps its own reason and the rest continue.
 */
const decideRequests = (
  requests: readonly B2bRequestRow[],
  decision: B2bDecision,
  onStart: (request: B2bRequestRow, index: number) => void,
) =>
  Effect.forEach(
    requests,
    (request, index) =>
      Effect.sync(() => onStart(request, index)).pipe(
        Effect.andThen(decideRequest(request, decision)),
        Effect.match({
          // Every step of an approval names its failure; what is left is Work Tasks refusing to read or save the request.
          onFailure: (error): B2bDecisionOutcome => ({
            decided: false,
            messageKey: `${key}.failed.${Schema.is(B2bDecisionRefused)(error) ? error.reason : 'request'}`,
            request,
          }),
          onSuccess: (): B2bDecisionOutcome => ({
            decided: true,
            messageKey: successKeys[decision.kind],
            request,
          }),
        }),
      ),
    { concurrency: 1 },
  );

type LoadState =
  | { readonly status: 'loading' }
  | { readonly cause: unknown; readonly status: 'error' }
  | { readonly rows: readonly B2bRequestRow[]; readonly status: 'ready' };

/** Row selection as the ui-kit DataTable types it: selected row ids only. */
type Selection = Record<string, true>;
const noSelection: Selection = {};

/** The row-selection column stays first, ahead of the pinned company. */
const pinning = { end: [], start: ['__select', 'companyName'] };

const collator = new Intl.Collator('cs', { numeric: true });
const czechSort = (left: Row<B2bRequestRow>, right: Row<B2bRequestRow>, columnId: string) =>
  collator.compare(
    left.getValue<string | undefined>(columnId) ?? '',
    right.getValue<string | undefined>(columnId) ?? '',
  );

const companyCell = (info: CellContext<B2bRequestRow>) => (
  <span className="block truncate font-medium">{info.row.original.companyName}</span>
);
const textCell = (info: CellContext<B2bRequestRow>) => (
  <span className="block truncate">{info.getValue<string | undefined>() ?? '—'}</span>
);
const dateCell = (info: CellContext<B2bRequestRow>) => formatDate(info.getValue<string>());
const statusCell = (info: CellContext<B2bRequestRow>) => <B2bRequestStatusBadge request={info.row.original} />;

/** The search only filters the loaded rows; it is never submitted. */
const searchForm = FormReact.make(FormBuilder.empty.addField('search', Schema.String), {
  fields: { search: TextField },
  onSubmit: () => Effect.void,
  runtime: browserAtomRuntime,
});

interface Progress {
  readonly activeId: string;
  readonly done: number;
  readonly total: number;
}

const B2bRequestsContent = () => {
  const { t } = useModernI18n();
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [progress, setProgress] = useState<Progress | null>(null);
  const [outcomes, setOutcomes] = useState<readonly B2bDecisionOutcome[]>([]);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<readonly B2bRequestRow[]>([]);
  const search = Option.match(useAtomValue(searchForm.values), { onNone: () => '', onSome: (draft) => draft.search });
  const setSearch = useAtomSet(searchForm.setValues);
  const [selection, setSelection] = useState(noSelection);
  const [selectionSearch, setSelectionSearch] = useState(search);
  // A new search shows other rows, so it drops the selection for good: going back to the old search never revives it.
  if (selectionSearch !== search) {
    setSelectionSearch(search);
    setSelection(noSelection);
  }

  const refresh = loadRecords().pipe(
    Effect.match({
      onFailure: (cause) => setLoad({ cause, status: 'error' }),
      onSuccess: (records) =>
        setLoad({ rows: b2bRequestRows(records.items, records.actorPrincipalRef), status: 'ready' }),
    }),
  );
  const startLoad = useEffectEvent(() => {
    browserRuntime.runFork(refresh);
  });
  useEffect(() => startLoad(), []);

  const busy = progress !== null;
  const rows = load.status === 'ready' ? load.rows : [];
  const visibleRows = searchB2bRequests(rows, search);
  const selected = selectedPendingRequests(visibleRows, selection);
  const rowSelection: Selection = Object.fromEntries(selected.map((row) => [row.id, true] as const));
  const detail = rows.find((row) => row.id === detailId);

  const decide = (requests: readonly B2bRequestRow[], decision: B2bDecision) => {
    setDetailId(null);
    setRejecting([]);
    setOutcomes([]);
    // A run that broke before it answered still tells the operator to check what became of the requests.
    const interrupted = requests.map((request) => ({ decided: false, messageKey: `${key}.failed.generic`, request }));
    const settled = (decided: readonly B2bDecisionOutcome[]) => (decided.length > 0 ? decided : interrupted);
    browserRuntime.runFork(
      decideRequests(requests, decision, (request, done) =>
        setProgress({ activeId: request.id, done, total: requests.length }),
      ).pipe(
        Effect.tap((decided) => Effect.sync(() => setOutcomes(decided))),
        // Decisions stay locked until the table shows the saved states.
        Effect.andThen(refresh),
        Effect.ensuring(
          Effect.sync(() => {
            setProgress(null);
            setOutcomes(settled);
          }),
        ),
      ),
    );
  };
  const approve = (requests: readonly B2bRequestRow[]) => decide(requests, { kind: 'approve' });
  const openReject = (requests: readonly B2bRequestRow[]) => {
    setDetailId(null);
    setRejecting(requests);
  };

  const requestActions = (request: B2bRequestRow) =>
    request.status === 'PENDING' ? (
      <B2bRequestActions
        busy={busy}
        loading={progress?.activeId === request.id}
        onApprove={() => approve([request])}
        onReject={() => openReject([request])}
        onRelease={() => decide([request], { kind: 'release' })}
        onTakeOver={() => decide([request], { kind: 'takeOver' })}
        request={request}
      />
    ) : null;

  const columns: ColumnDef<B2bRequestRow>[] = [
    {
      accessorKey: 'companyName',
      cell: companyCell,
      header: t(`${key}.fields.company`),
      meta: { width: 200 },
      sortFn: czechSort,
    },
    { accessorKey: 'ico', cell: textCell, header: t(`${key}.fields.ico`), meta: { width: 100 }, sortFn: czechSort },
    {
      accessorKey: 'contactName',
      cell: textCell,
      header: t(`${key}.fields.contact`),
      meta: { width: 150 },
      sortFn: czechSort,
    },
    { accessorKey: 'email', cell: textCell, header: t(`${key}.fields.email`), meta: { width: 200 }, sortFn: czechSort },
    { accessorKey: 'phone', cell: textCell, header: t(`${key}.fields.phone`), meta: { width: 140 }, sortFn: czechSort },
    {
      accessorFn: (row) => row.createdAt.pipe(DateTime.formatIso),
      cell: dateCell,
      header: t(`${key}.fields.createdAt`),
      id: 'createdAt',
      meta: { type: 'date', width: 110 },
      sortFn: czechSort,
    },
    {
      accessorFn: (row) => t(`${key}.status.${row.status}`),
      cell: statusCell,
      header: t(`${key}.fields.status`),
      id: 'status',
      meta: { width: 140 },
      sortFn: czechSort,
    },
  ];

  const translations: DataTableTranslations = {
    ...dataTableRowLabels,
    actionsLabel: t(`${key}.actions`),
    loadingLabel: t(`${key}.loading`),
    pageSizeLabel: t(`${tableKey}.pageSizeLabel`),
    rangeLabel: ({ end, start, total }) => t(`${tableKey}.rangeLabel`, { end, start, total }),
    selectAllLabel: t(`${tableKey}.selectAllLabel`),
    selectionLabel: t(`${tableKey}.selectionLabel`),
  };

  const renderEmpty = () => {
    if (load.status === 'error') {
      return (
        <EmptyState
          action={
            <Button
              appearance="outline"
              onClick={() => {
                setLoad({ status: 'loading' });
                browserRuntime.runFork(refresh);
              }}
              severity="secondary"
              size="sm"
            >
              {t(`${key}.retry`)}
            </Button>
          }
          title={t(`${key}.loadError`)}
        />
      );
    }
    return rows.length === 0 ? (
      <EmptyState title={t(`${key}.empty`)} />
    ) : (
      <EmptyState
        action={
          <Button appearance="outline" onClick={() => setSearch({ search: '' })} severity="secondary" size="sm">
            {t(`${key}.clearSearch`)}
          </Button>
        }
        title={t(`${key}.noResults`)}
      />
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-250">
      <PageHeader description={t(`${key}.description`)} title={t(`${key}.title`)} />
      <FormRoot
        className="w-64"
        defaultValues={{ search: '' }}
        form={searchForm}
        translateMessage={(message) => t(message)}
      >
        <searchForm.search
          id="b2b-requests-search"
          label={<span className="sr-only">{t(`${tableKey}.searchLabel`)}</span>}
          placeholder={t(`${key}.searchPlaceholder`)}
          size="sm"
          type="search"
        />
      </FormRoot>
      <BulkActionBar onClear={() => setSelection(noSelection)} selectedCount={selected.length}>
        <Button disabled={busy} onClick={() => approve(selected)} severity="primary" size="sm">
          {t(`${key}.approveSelected`)}
        </Button>
        <Button
          appearance="outline"
          disabled={busy}
          onClick={() => openReject(selected)}
          severity="secondary"
          size="sm"
        >
          {t(`${key}.rejectSelected`)}
        </Button>
      </BulkActionBar>
      <div aria-live="polite" className="flex flex-col gap-100 empty:hidden">
        {progress !== null && (
          <p className="text-sm">{t(`${key}.progress`, { current: progress.done + 1, total: progress.total })}</p>
        )}
        {outcomes.length > 0 && (
          <ul aria-label={t(`${key}.results`)} className="flex flex-col gap-50">
            {outcomes.map(({ decided, messageKey, request }) => (
              <li key={request.id}>
                <StatusText showIcon status={decided ? 'success' : 'error'}>
                  {request.companyName} ({t(`${key}.fields.ico`)} {request.ico}): {t(messageKey)}
                </StatusText>
              </li>
            ))}
          </ul>
        )}
      </div>
      <DataTable
        canSelectRow={(row) => canDecideB2bRequest(row.original)}
        columnPinning={pinning}
        columns={columns}
        data={[...visibleRows]}
        enableColumnPinning
        enablePagination
        enableRowSelection
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.original.companyName}
        loading={load.status === 'loading'}
        loadingRowCount={12}
        maxHeight="calc(100dvh - 15rem)"
        onRowClick={(row) => setDetailId(row.original.id)}
        onRowSelectionChange={setSelection}
        pageSizeOptions={[50, 100, 200]}
        paginationProps={{ translations: paginationTranslations }}
        renderEmpty={renderEmpty}
        renderRowActions={({ original }) => requestActions(original)}
        rowSelection={rowSelection}
        size="sm"
        stickyHeader
        striped
        tableLayout="fixed"
        translations={translations}
      />
      {detail !== undefined && (
        <B2bRequestDetail actions={requestActions(detail)} onClose={() => setDetailId(null)} request={detail} />
      )}
      {rejecting.length > 0 && (
        <B2bRejectPanel
          onCancel={() => setRejecting([])}
          onReject={(reason) => decide(rejecting, { kind: 'reject', reason })}
          requests={rejecting}
        />
      )}
    </div>
  );
};

export const B2bRequestsPage = () => (
  <FederatedI18nBoundary
    defaultNamespace="party-registry"
    fallbackLanguage="en"
    resources={partyRegistryI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <B2bRequestsContent />
  </FederatedI18nBoundary>
);

export default B2bRequestsPage;
