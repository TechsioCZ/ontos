import { executeCreateCounterpartyAccessInvitation } from '@app/commerce-customer-context/api/create-counterparty-access-invitation-action/client';
import { executeCreateCounterpartyPurchasingProfile } from '@app/commerce-customer-context/api/create-counterparty-purchasing-profile-action/client';
import { executeApplyCommand } from '@app/work-tasks/clients/apply-command';
import { executeRecords } from '@app/work-tasks/clients/records';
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
import { createCustomer, ensureCustomerEmailContact } from '../../../../api/customers-client.ts';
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
  b2bRequestRows,
  isBeingApproved,
  isPendingB2bRequest,
  parseB2bRequest,
  searchB2bRequests,
  selectedPendingRequests,
} from './b2b-requests-model.ts';
import type { B2bRequestDetails, B2bRequestRow } from './b2b-requests-model.ts';

const tableKey = 'party-registry.pages.customers.table';
const profileRead = 'counterparty.profile.read';
const scope = { kind: 'counterparty' } as const;
const invitationReason = 'Schválení B2B registrace AKROS';
const permissions = [
  profileRead,
  'counterparty.purchase.prepare',
  'counterparty.purchase.submit',
  'counterparty.history.read_own',
  'counterparty.access.read',
] as const;

class B2bDecisionRefused extends Schema.TaggedError<B2bDecisionRefused>()('B2bDecisionRefused', {
  cause: Schema.optionalKey(Schema.Defect()),
  reason: Schema.String,
}) {}

type EditableCustomerInput = { -readonly [K in keyof CreateCustomerInput]: CreateCustomerInput[K] };
type EditableCustomerAddress = { -readonly [K in keyof CreateCustomerAddress]: CreateCustomerAddress[K] };

const correlation = Effect.all([Random.nextInt, Random.nextInt], { concurrency: 1 }).pipe(
  Effect.map(([a, b]) => `party-registry:b2b-request:${a}:${b}`),
);

const loadRecords = Effect.fn('B2bRequests.load')(function* loadRecords() {
  const id = yield* correlation;
  return yield* executeRecords({ includeArchived: true }, id);
});

/** Reads the request again, so one that somebody decided or is approving meanwhile is refused. */
const readPendingRequest = Effect.fn('B2bRequests.readPending')(function* readPendingRequest(
  requestId: B2bRequestRow['id'],
) {
  const records = yield* executeRecords({ includeArchived: true, resourceId: requestId }, yield* correlation);
  const task = records.items.find((item) => item.ref.resourceId === requestId);
  const lead = task === undefined ? null : parseB2bRequest(task);
  if (task === undefined || lead === null || !isPendingB2bRequest(task.state)) {
    return yield* new B2bDecisionRefused({ reason: 'notPending' });
  }
  if (isBeingApproved(task, yield* DateTime.now)) {
    return yield* new B2bDecisionRefused({ reason: 'inProgress' });
  }
  return { lead, revision: records.revision, task };
});

const changeState = Effect.fn('B2bRequests.changeState')(function* changeState(
  taskRef: Task['ref'],
  state: Task['state'],
  revision: number,
) {
  const id = yield* correlation;
  const changed = yield* executeApplyCommand(
    { command: { _tag: 'ChangeTaskState', state, taskRef }, expectedRevision: revision },
    id,
    { idempotencyKey: `${id}:state` },
  );
  if (!('revision' in changed)) {
    return yield* new B2bDecisionRefused({ reason: 'proposal' });
  }
  return changed.revision;
});

/**
 * Takes the request for this approval before anything is created for the applicant. All tasks share one revision, so a
 * conflict may come from an unrelated task: the request is read again and refused only when it was really decided.
 */
const claimRequest = Effect.fn('B2bRequests.claim')(
  function* claimRequest(requestId: B2bRequestRow['id']) {
    const { revision, task } = yield* readPendingRequest(requestId);
    // An abandoned approval is still IN_PROGRESS, which Work Tasks can only enter again from WAITING.
    const claimable = task.state === 'IN_PROGRESS' ? yield* changeState(task.ref, 'WAITING', revision) : revision;
    return yield* changeState(task.ref, 'IN_PROGRESS', claimable);
  },
  Effect.retry({
    times: 3,
    while: (error) =>
      Predicate.isTagged(error, 'ApplyCommandActionConflictProblem') && error.code === 'work_revision_conflict',
  }),
);

/** Gives a failed approval's request back, so it can be decided again at once. */
const releaseRequest = Effect.fn('B2bRequests.release')(function* releaseRequest(task: Task) {
  const records = yield* executeRecords({ includeArchived: true, resourceId: task.ref.resourceId }, yield* correlation);
  yield* changeState(task.ref, 'WAITING', records.revision);
});

const verifyCompany = Effect.fn('B2bRequests.verifyCompany')(function* verifyCompany(lead: B2bRequestDetails) {
  const ares = yield* lookupAres(lead.ico).pipe(
    Effect.mapError((cause) => new B2bDecisionRefused({ cause, reason: 'ares' })),
  );
  if (lead.dic !== undefined) {
    const vies = yield* lookupVies(lead.dic).pipe(
      Effect.mapError((cause) => new B2bDecisionRefused({ cause, reason: 'vies' })),
    );
    if (vies.status !== 'VALID') {
      return yield* new B2bDecisionRefused({ reason: 'vies' });
    }
  }
  return prefillFromAres(ares);
});

/** Everything an approval creates; it runs only on a request this approval has claimed. */
const onboardApplicant = Effect.fn('B2bRequests.onboard')(function* onboardApplicant(
  task: Task,
  lead: B2bRequestDetails,
  aresPrefill: Effect.Success<ReturnType<typeof verifyCompany>>,
  revision: number,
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
  const customer = yield* createCustomer(customerInput);
  const contact = yield* ensureCustomerEmailContact(customer.partyRef, lead.email, evidenceReference);
  const now = yield* DateTime.now;
  const profile = yield* executeCreateCounterpartyPurchasingProfile(
    {
      effectiveAt: DateTime.formatIso(now),
      subject: { counterpartyRef: customer.counterpartyRef, kind: 'COUNTERPARTY' },
      trigger: 'AUTHORIZED_ONBOARDING',
    },
    id,
    { idempotencyKey: `${id}:profile` },
  );
  if (!('state' in profile) || profile.state !== 'ACTIVE') {
    return yield* new B2bDecisionRefused({ reason: 'profile' });
  }
  const invitation = yield* executeCreateCounterpartyAccessInvitation(
    {
      counterpartyRef: customer.counterpartyRef,
      deliveryMethod: 'VERIFIED_CONTACT_POINT',
      deliveryReference: `${contact.contactPointRef.resourceId}:${contact.revision}`,
      intendedPermissions: [...permissions],
      reason: invitationReason,
      scope,
    },
    id,
    { idempotencyKey: `${id}:invite` },
  );
  if (invitation.outcome !== 'CREATED' && invitation.outcome !== 'ALREADY_PENDING') {
    return yield* new B2bDecisionRefused({ reason: 'invitation' });
  }
  const comment = yield* executeApplyCommand(
    {
      command: {
        _tag: 'AddTaskComment',
        taskRef: task.ref,
        text: `B2B účet schválen. Ověřeno ARES${lead.dic === undefined ? '' : ' a VIES'}; přístup byl pozván na ${lead.email}.`,
      },
      expectedRevision: revision,
    },
    id,
    { idempotencyKey: `${id}:comment` },
  );
  if (!('revision' in comment)) {
    return yield* new B2bDecisionRefused({ reason: 'proposal' });
  }
  return yield* changeState(task.ref, 'DONE', comment.revision);
});

const approveRequest = Effect.fn('B2bRequests.approve')(function* approveRequest(task: Task, lead: B2bRequestDetails) {
  const aresPrefill = yield* verifyCompany(lead);
  const revision = yield* claimRequest(task.ref.resourceId);
  return yield* onboardApplicant(task, lead, aresPrefill, revision).pipe(
    Effect.tapError(() => Effect.ignore(releaseRequest(task))),
  );
});

const rejectRequest = Effect.fn('B2bRequests.reject')(function* rejectRequest(
  task: Task,
  rejectionReason: string,
  revision: number,
) {
  const id = yield* correlation;
  const comment = yield* executeApplyCommand(
    {
      command: {
        _tag: 'AddTaskComment',
        taskRef: task.ref,
        text: `B2B účet zamítnut: ${rejectionReason}`,
      },
      expectedRevision: revision,
    },
    id,
    { idempotencyKey: `${id}:comment` },
  );
  if (!('revision' in comment)) {
    return yield* new B2bDecisionRefused({ reason: 'proposal' });
  }
  return yield* changeState(task.ref, 'CANCELLED', comment.revision);
});

type B2bDecision = { readonly kind: 'approve' } | { readonly kind: 'reject'; readonly reason: string };

/** Decides one request on a fresh read, so a request somebody decided meanwhile is refused and never decided twice. */
const decideRequest = Effect.fn('B2bRequests.decideOne')(function* decideRequest(
  requestId: B2bRequestRow['id'],
  decision: B2bDecision,
) {
  const { lead, revision, task } = yield* readPendingRequest(requestId);
  return yield* decision.kind === 'approve'
    ? approveRequest(task, lead)
    : rejectRequest(task, decision.reason, revision);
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
        Effect.andThen(decideRequest(request.id, decision)),
        Effect.match({
          onFailure: (error): B2bDecisionOutcome => ({
            decided: false,
            messageKey: Schema.is(B2bDecisionRefused)(error)
              ? `${key}.failed.${error.reason}`
              : `${key}.failed.generic`,
            request,
          }),
          onSuccess: (): B2bDecisionOutcome => ({
            decided: true,
            messageKey: decision.kind === 'approve' ? `${key}.approved` : `${key}.rejected`,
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
const statusCell = (info: CellContext<B2bRequestRow>) => <B2bRequestStatusBadge status={info.row.original.status} />;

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
      onSuccess: (records) => setLoad({ rows: b2bRequestRows(records.items), status: 'ready' }),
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
    browserRuntime.runFork(
      decideRequests(requests, decision, (request, done) =>
        setProgress({ activeId: request.id, done, total: requests.length }),
      ).pipe(
        Effect.tap((decided) => Effect.sync(() => setOutcomes(decided))),
        // Decisions stay locked until the table shows the saved states.
        Effect.andThen(refresh),
        Effect.ensuring(Effect.sync(() => setProgress(null))),
      ),
    );
  };
  const approve = (requests: readonly B2bRequestRow[]) => decide(requests, { kind: 'approve' });
  const openReject = (requests: readonly B2bRequestRow[]) => {
    setDetailId(null);
    setRejecting(requests);
  };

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
        canSelectRow={(row) => row.original.status === 'PENDING'}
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
        renderRowActions={({ original }) =>
          original.status === 'PENDING' ? (
            <B2bRequestActions
              busy={busy}
              loading={progress?.activeId === original.id}
              onApprove={() => approve([original])}
              onReject={() => openReject([original])}
            />
          ) : null
        }
        rowSelection={rowSelection}
        size="sm"
        stickyHeader
        striped
        tableLayout="fixed"
        translations={translations}
      />
      {detail !== undefined && (
        <B2bRequestDetail
          actions={
            detail.status === 'PENDING' ? (
              <B2bRequestActions
                busy={busy}
                loading={progress?.activeId === detail.id}
                onApprove={() => approve([detail])}
                onReject={() => openReject([detail])}
              />
            ) : undefined
          }
          onClose={() => setDetailId(null)}
          request={detail}
        />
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
