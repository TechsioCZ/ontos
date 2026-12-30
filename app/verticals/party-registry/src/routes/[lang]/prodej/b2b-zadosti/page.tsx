import { executeCreateCounterpartyAccessInvitation } from '@app/commerce-customer-context/api/create-counterparty-access-invitation-action/client';
import { executeCreateCounterpartyPurchasingProfile } from '@app/commerce-customer-context/api/create-counterparty-purchasing-profile-action/client';
import { executeApplyCommand } from '@app/work-tasks/clients/apply-command';
import { executeRecords } from '@app/work-tasks/clients/records';
import type { RecordsResponse, Task } from '@app/work-tasks/contracts/records';
import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { DateTime, Effect, Match, Option, Random, Schema } from 'effect';
import { useCallback, useEffect, useState } from 'react';
import { FormBuilder, FormReact, FormRoot, TextAreaField, useAtomValue } from '@app/core-runtime/ui/form';
import { createCustomer, ensureCustomerEmailContact } from '../../../../api/customers-client.ts';
import type { CreateCustomerAddress, CreateCustomerInput } from '../../../../api/customers-client.ts';
import { partyRegistryI18nResources } from '../../../../i18n/resources.ts';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { prefillFromAres } from '../zakaznici/customers-model.ts';
import { lookupAres, lookupVies } from '../zakaznici/registry-lookups.ts';
import { b2bRequestStatus, isPendingB2bRequest, parseB2bRequest } from './b2b-requests-model.ts';
import type { B2bRequestDetails, B2bRequestStatus } from './b2b-requests-model.ts';

const key = 'party-registry.pages.b2bRequests';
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

const approveRequest = Effect.fn('B2bRequests.approve')(function* approveRequest(
  task: Task,
  lead: B2bRequestDetails,
  revision: number,
) {
  const id = yield* correlation;
  const ares = yield* lookupAres(lead.ico);
  const aresPrefill = prefillFromAres(ares);
  if (lead.dic !== undefined) {
    const vies = yield* lookupVies(lead.dic);
    if (vies.status !== 'VALID') {
      return yield* new B2bDecisionRefused({ reason: 'vies' });
    }
  }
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
      expiresAt: now.pipe(DateTime.add({ days: 7 }), DateTime.formatIso),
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
  return yield* executeApplyCommand(
    {
      command: { _tag: 'ChangeTaskState', state: 'DONE', taskRef: task.ref },
      expectedRevision: comment.revision,
    },
    id,
    { idempotencyKey: `${id}:state` },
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
  return yield* executeApplyCommand(
    {
      command: { _tag: 'ChangeTaskState', state: 'CANCELLED', taskRef: task.ref },
      expectedRevision: comment.revision,
    },
    id,
    { idempotencyKey: `${id}:state` },
  );
});

type LoadState =
  | { readonly status: 'loading' }
  | { readonly cause: unknown; readonly status: 'error' }
  | { readonly records: RecordsResponse; readonly status: 'ready' };

const statusTone = (status: B2bRequestStatus) =>
  Match.value(status).pipe(
    Match.when('APPROVED', () => 'success' as const),
    Match.when('REJECTED', () => 'danger' as const),
    Match.orElse(() => 'warning' as const),
  );

const rejectReasonForm = FormReact.make(
  FormBuilder.empty.addField(
    'reason',
    Schema.String.check(
      Schema.makeFilter((rejectionReason: string) => rejectionReason.trim() !== '' || `${key}.rejectReasonRequired`),
    ),
  ),
  {
    fields: { reason: TextAreaField },
    mode: { validation: 'onChange' },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);

const rejectReasonOf = (values: Option.Option<{ readonly reason: string }>) =>
  Option.match(values, { onNone: () => '', onSome: (draft) => draft.reason });

const RejectForm = ({
  busy,
  onCancel,
  onReject,
}: {
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onReject: (rejectionReason: string) => void;
}) => {
  const { t } = useModernI18n();
  const rejectionReason = rejectReasonOf(useAtomValue(rejectReasonForm.values));
  const trimmed = rejectionReason.trim();
  return (
    <FormRoot
      blocked={busy}
      className="flex flex-col gap-100"
      defaultValues={{ reason: '' }}
      form={rejectReasonForm}
      translateMessage={(message) => t(message)}
    >
      <rejectReasonForm.reason id="b2b-reject-reason" label={t(`${key}.rejectReason`)} required rows={3} />
      <div className="flex gap-100">
        <Button
          disabled={busy || trimmed === ''}
          isLoading={busy}
          onClick={() => {
            if (trimmed !== '') {
              onReject(trimmed);
            }
          }}
          severity="primary"
          type="button"
        >
          {busy ? t(`${key}.rejecting`) : t(`${key}.confirmReject`)}
        </Button>
        <Button disabled={busy} onClick={onCancel} severity="secondary" type="button">
          {t(`${key}.cancel`)}
        </Button>
      </div>
    </FormRoot>
  );
};

const B2bRequestsContent = () => {
  const { t } = useModernI18n();
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [rejecting, setRejecting] = useState<string | null>(null);

  const startLoad = useCallback(() => {
    browserRuntime.runFork(
      loadRecords().pipe(
        Effect.match({
          onFailure: (cause) => setLoad({ cause, status: 'error' }),
          onSuccess: (records) => setLoad({ records, status: 'ready' }),
        }),
      ),
    );
  }, []);

  useEffect(() => {
    startLoad();
  }, [startLoad]);

  const reload = () => {
    setLoad({ status: 'loading' });
    startLoad();
  };

  if (load.status === 'loading') {
    return <p>{t(`${key}.loading`)}</p>;
  }
  if (load.status === 'error') {
    return <p role="alert">{t(`${key}.loadError`)}</p>;
  }

  const requests = load.records.items.flatMap((task) => {
    const lead = parseB2bRequest(task);
    return lead === null ? [] : [{ lead, task }];
  });
  const { revision } = load.records;

  const runDecision = <E,>(busyId: string, effect: Effect.Effect<unknown, E>, successKey: string) => {
    setBusy(busyId);
    setNotice('');
    browserRuntime.runFork(
      effect.pipe(
        Effect.match({
          onFailure: (error) => {
            setBusy('');
            setNotice(Schema.is(B2bDecisionRefused)(error) ? `${key}.failed.${error.reason}` : `${key}.failed.generic`);
          },
          onSuccess: () => {
            setBusy('');
            setRejecting(null);
            setNotice(`${key}.${successKey}`);
            reload();
          },
        }),
      ),
    );
  };

  return (
    <section className="flex flex-col gap-300">
      <header className="flex flex-col gap-100">
        <h1 className="font-semibold text-2xl">{t(`${key}.title`)}</h1>
        <p>{t(`${key}.description`)}</p>
      </header>
      {notice !== '' && (
        <p aria-live="polite" role={notice.startsWith(`${key}.failed`) ? 'alert' : 'status'}>
          {t(notice)}
        </p>
      )}
      {requests.length === 0 && <p>{t(`${key}.empty`)}</p>}
      <div className="flex flex-col gap-200">
        {requests.map(({ lead, task }) => {
          const status = b2bRequestStatus(task.state);
          const pending = isPendingB2bRequest(task.state) && busy === '';
          return (
            <article className="flex flex-col gap-150 rounded-lg border p-200" key={task.ref.resourceId}>
              <div className="flex flex-wrap items-center justify-between gap-150">
                <h2 className="font-semibold text-lg">{lead.companyName}</h2>
                <Badge severity={statusTone(status)} size="sm">
                  {t(`${key}.status.${status}`)}
                </Badge>
              </div>
              <dl className="grid grid-cols-2 gap-100">
                <dt className="font-medium">{t(`${key}.fields.ico`)}</dt>
                <dd>{lead.ico}</dd>
                <dt className="font-medium">{t(`${key}.fields.dic`)}</dt>
                <dd>{lead.dic ?? '—'}</dd>
                <dt className="font-medium">{t(`${key}.fields.contact`)}</dt>
                <dd>{lead.contactName}</dd>
                <dt className="font-medium">{t(`${key}.fields.email`)}</dt>
                <dd>{lead.email}</dd>
                <dt className="font-medium">{t(`${key}.fields.phone`)}</dt>
                <dd>{lead.phone ?? '—'}</dd>
              </dl>
              {pending && rejecting !== task.ref.resourceId && (
                <div className="flex flex-wrap gap-100">
                  <Button
                    disabled={busy !== ''}
                    onClick={() => runDecision(task.ref.resourceId, approveRequest(task, lead, revision), 'approved')}
                    severity="primary"
                    type="button"
                  >
                    {busy === task.ref.resourceId ? t(`${key}.approving`) : t(`${key}.approve`)}
                  </Button>
                  <Button
                    disabled={busy !== ''}
                    onClick={() => {
                      setRejecting(task.ref.resourceId);
                      setNotice('');
                    }}
                    severity="secondary"
                    type="button"
                  >
                    {t(`${key}.reject`)}
                  </Button>
                </div>
              )}
              {pending && rejecting === task.ref.resourceId && (
                <RejectForm
                  busy={busy === task.ref.resourceId}
                  key={task.ref.resourceId}
                  onCancel={() => setRejecting(null)}
                  onReject={(rejectionReason) =>
                    runDecision(task.ref.resourceId, rejectRequest(task, rejectionReason, revision), 'rejected')
                  }
                />
              )}
              {task.comments !== undefined && task.comments.length > 0 && (
                <ul className="flex flex-col gap-50">
                  {task.comments.map((comment) => (
                    <li key={comment.id}>
                      <span>{comment.text}</span>
                    </li>
                  ))}
                </ul>
              )}
            </article>
          );
        })}
      </div>
    </section>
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
