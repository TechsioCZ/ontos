import { DetailList, SidePanel, formatDateTime } from '@app/admin-ui';
import { FormBuilder, FormReact, FormRoot, TextAreaField, useAtomValue } from '@app/core-runtime/ui/form';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import type { ReactNode } from 'react';
import { browserAtomRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import type { B2bRequestRow, B2bRequestStatus } from './b2b-requests-model.ts';

export const b2bRequestsKey = 'party-registry.pages.b2bRequests';
const key = b2bRequestsKey;

const statusTone = (status: B2bRequestStatus) =>
  Match.value(status).pipe(
    Match.when('APPROVED', () => 'success' as const),
    Match.when('REJECTED', () => 'danger' as const),
    Match.orElse(() => 'warning' as const),
  );

/** The state of a request and, while somebody is processing it, who that is. */
export const B2bRequestStatusBadge = ({ request }: { readonly request: B2bRequestRow }) => {
  const { t } = useModernI18n();
  const name = request.claim?.actorDisplayName;
  return (
    <>
      <Badge severity={statusTone(request.status)} size="sm">
        {t(`${key}.status.${request.status}`)}
      </Badge>
      {request.holder !== 'NOBODY' && (
        <span className="block truncate text-fg-secondary text-xs">
          {request.holder === 'OTHER' && name !== undefined
            ? t(`${key}.processedBy`, { name })
            : t(`${key}.holder.${request.holder}`)}
        </span>
      )}
    </>
  );
};

interface B2bRequestActionsProps {
  readonly busy: boolean;
  readonly loading: boolean;
  readonly onApprove: () => void;
  readonly onReject: () => void;
  readonly onRelease: () => void;
  readonly onTakeOver: () => void;
  readonly request: B2bRequestRow;
}

/**
 * The actions of exactly one pending request, in its row and in its detail. One that somebody else is processing can
 * only be taken over; the operator who holds it can decide it or give it back. One whose applicant may already be invited
 * is never rejected.
 */
export const B2bRequestActions = ({
  busy,
  loading,
  onApprove,
  onReject,
  onRelease,
  onTakeOver,
  request,
}: B2bRequestActionsProps) => {
  const { t } = useModernI18n();
  if (request.holder === 'OTHER') {
    return (
      <Button
        appearance="outline"
        disabled={busy}
        isLoading={loading}
        onClick={onTakeOver}
        severity="secondary"
        size="sm"
      >
        {t(`${key}.takeOver`)}
      </Button>
    );
  }
  return (
    <div className="flex gap-100">
      <Button disabled={busy} isLoading={loading} onClick={onApprove} severity="primary" size="sm">
        {t(`${key}.approve`)}
      </Button>
      {!request.approvalStarted && (
        <Button appearance="outline" disabled={busy} onClick={onReject} severity="secondary" size="sm">
          {t(`${key}.reject`)}
        </Button>
      )}
      {request.holder === 'ME' && (
        <Button appearance="outline" disabled={busy} onClick={onRelease} severity="secondary" size="sm">
          {t(`${key}.release`)}
        </Button>
      )}
    </div>
  );
};

interface B2bRequestDetailProps {
  readonly actions: ReactNode;
  readonly onClose: () => void;
  readonly request: B2bRequestRow;
}

export const B2bRequestDetail = ({ actions, onClose, request }: B2bRequestDetailProps) => {
  const { t } = useModernI18n();
  return (
    <SidePanel
      actions={actions}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
      peek
      resizeLabel={t('party-registry.sidePanel.resize')}
      size="md"
      title={request.companyName}
    >
      <div className="flex flex-col gap-200 py-200">
        <DetailList
          items={[
            { label: t(`${key}.fields.status`), value: <B2bRequestStatusBadge request={request} /> },
            { label: t(`${key}.fields.createdAt`), value: formatDateTime(request.createdAt.pipe(DateTime.formatIso)) },
            { label: t(`${key}.fields.ico`), value: request.ico },
            { label: t(`${key}.fields.dic`), value: request.dic ?? '—' },
            { label: t(`${key}.fields.contact`), value: request.contactName },
            { label: t(`${key}.fields.email`), value: request.email },
            { label: t(`${key}.fields.phone`), value: request.phone ?? '—' },
          ]}
        />
        {request.comments.length > 0 && (
          <ul aria-label={t(`${key}.comments`)} className="flex flex-col gap-100">
            {request.comments.map((comment) => (
              <li className="text-sm" key={comment.id}>
                <span className="block text-fg-secondary text-xs">
                  {formatDateTime(comment.createdAt.pipe(DateTime.formatIso))}
                </span>
                {comment.text}
              </li>
            ))}
          </ul>
        )}
      </div>
    </SidePanel>
  );
};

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

interface B2bRejectPanelProps {
  readonly onCancel: () => void;
  readonly onReject: (rejectionReason: string) => void;
  /** One request from its row or detail, or the whole selection; they all get the same reason. */
  readonly requests: readonly B2bRequestRow[];
}

export const B2bRejectPanel = ({ onCancel, onReject, requests }: B2bRejectPanelProps) => {
  const { t } = useModernI18n();
  const rejectionReason = Option.match(useAtomValue(rejectReasonForm.values), {
    onNone: () => '',
    onSome: (draft) => draft.reason.trim(),
  });
  return (
    <SidePanel
      actions={
        <>
          <Button appearance="outline" onClick={onCancel} severity="secondary" size="sm">
            {t(`${key}.cancel`)}
          </Button>
          <Button
            disabled={rejectionReason === ''}
            onClick={() => onReject(rejectionReason)}
            severity="primary"
            size="sm"
          >
            {t(`${key}.confirmReject`)}
          </Button>
        </>
      }
      description={requests.map((request) => request.companyName).join(', ')}
      onOpenChange={(open) => {
        if (!open) {
          onCancel();
        }
      }}
      open
      resizeLabel={t('party-registry.sidePanel.resize')}
      size="md"
      title={t(`${key}.rejectTitle`, { total: requests.length })}
    >
      <FormRoot
        className="flex flex-col gap-100 py-200"
        defaultValues={{ reason: '' }}
        form={rejectReasonForm}
        translateMessage={(message) => t(message)}
      >
        <rejectReasonForm.reason id="b2b-reject-reason" label={t(`${key}.rejectReason`)} required rows={3} />
      </FormRoot>
    </SidePanel>
  );
};
