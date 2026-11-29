import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { pipe, DateTime, Effect, Option, Schema } from 'effect';
import { orderDateText, isOpenDuplicate } from '../../../../../shared/domain/imports.ts';
import type { ImportedOrder, PairingChange } from '../../../../../shared/domain/imports.ts';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';

// AREA: imports — owned by the crm-imports lane. Order detail side panel (state history, lines, pairing history,
// review decisions) and the manual pairing form (C03/C04). Every action is a governed CRM command.
import {
  DetailList,
  SidePanel,
  UnsavedChangesBoundary,
  formatDateTime,
  requiredLabelFor,
  surfaceTileClassName,
  useUnsavedChangesScope,
} from '@app/admin-ui';
import {
  EntryTextAreaField,
  FormBuilder,
  FormReact,
  FormRoot,
  useAtomSet,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import { PairingForm } from './pairing-form.tsx';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import { useState } from 'react';
import type { ReactNode } from 'react';

import type { CrmCommandInput } from '../../../../../shared/actions/apply-command.ts';
import type { RecordsResponse } from '../../../../../shared/apis/records.ts';

import type { CrmCommandSubmit } from '../../../../crm/records.ts';

import { orderStatusLabel, statusReviewReasonLabel } from '../../../../crm/order-status-presentation.ts';
import {
  NOT_PROVIDED,
  RESIZE_LABEL,
  clientLabel,
  useFormatAmount,
  orderDate,
  orderLineDisplayRows,
  orderQueueState,
  orderTitle,
  pairingMeta,
  pairingReason,
  principalLabel,
} from './order-model.ts';

type Submit = CrmCommandSubmit;

const pairingChangeLabel = (records: RecordsResponse, change: PairingChange) => {
  if (change.toClientId === undefined) {
    return `Zrušeno přiřazení k ${clientLabel(records, change.fromClientId) ?? '—'}`;
  }
  if (change.fromClientId === undefined) {
    return `Přiřazeno: ${clientLabel(records, change.toClientId) ?? '—'}`;
  }
  return `${clientLabel(records, change.fromClientId) ?? '—'} → ${clientLabel(records, change.toClientId) ?? '—'}`;
};

const useRunner = (submit: Submit) => {
  const toaster = useToast();
  return (command: CrmCommandInput, success: string, after?: () => void) => {
    browserRuntime.runFork(
      submit(command).pipe(
        Effect.tap((outcome) =>
          Effect.sync(() => {
            toaster.create(
              outcome.ok
                ? { title: success, type: 'success' }
                : { description: outcome.message, title: 'Uložení se nezdařilo', type: 'error' },
            );
            if (outcome.ok) {
              after?.();
            }
          }),
        ),
      ),
    );
  };
};

const Section = ({ children, title }: { readonly children: ReactNode; readonly title: string }) => (
  <section className="flex flex-col gap-150 border-border-primary border-t pt-200">
    <h3 className="font-semibold text-sm">{title}</h3>
    {children}
  </section>
);

/**
 * The reasons typed into the decision forms of one place on the order's panel, one entry per decision form (keyed by
 * its id). Nothing submits them: a decision's own button sends its command with the reason.
 */
const makeDecisionReasons = () =>
  FormReact.make(FormBuilder.empty.addField('reasons', Schema.Record(Schema.String, Schema.String)), {
    fields: { reasons: EntryTextAreaField },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  });

type DecisionReasons = ReturnType<typeof makeDecisionReasons>;

/** Status events under review (one decision per event), a suspected duplicate, and taking a pairing back. */
const statusDecisions = makeDecisionReasons();
const duplicateDecision = makeDecisionReasons();
const unpairDecision = makeDecisionReasons();

const noReasons: DecisionReasons['schema']['Encoded'] = { reasons: {} };

/** The form of the decision forms inside it. */
const DecisionReasonsRoot = ({ children, form }: { readonly children: ReactNode; readonly form: DecisionReasons }) => {
  const { t } = useModernI18n();
  return (
    <FormRoot
      className="contents"
      defaultValues={noReasons}
      form={form}
      translateMessage={(message) => t(message, { defaultValue: message })}
    >
      {children}
    </FormRoot>
  );
};

export const PairingStateBadge = ({ order }: { readonly order: ImportedOrder }) => {
  const meta = pairingMeta[orderQueueState(order)];
  return (
    <Badge severity={meta.variant} size="sm">
      {meta.label}
    </Badge>
  );
};

export const RawStatusBadge = ({ status }: { readonly status: string }) => (
  <Badge appearance="outline" severity="neutral" size="sm">
    {orderStatusLabel(status)}
  </Badge>
);

/** One decision with its reason; inside the `DecisionReasonsRoot` of `form`. */
const DecisionForm = ({
  actions,
  busy,
  form,
  id,
  intro,
}: {
  readonly actions: readonly { free?: boolean; label: string; primary?: boolean; run: (reason: string) => void }[];
  readonly busy: boolean;
  readonly form: DecisionReasons;
  readonly id: string;
  readonly intro: ReactNode;
}) => {
  const { language, t } = useModernI18n();
  const { reasons } = Option.getOrElse(useAtomValue(form.values), () => noReasons);
  const setValues = useAtomSet(form.setValues);
  const reason = reasons[id] ?? '';
  const setReason = (next: string) => setValues({ reasons: { ...reasons, [id]: next } });
  return (
    <div className="flex flex-col gap-150 rounded-lg bg-bg-light-warning-base p-150">
      <div className="text-sm">{intro}</div>
      <form.reasons
        autoComplete="off"
        entry={id}
        id={id}
        label={t('crm.ciWorkflow.decisionReason')}
        maxLength={2000}
        required
        requiredLabel={requiredLabelFor(language)}
        rows={2}
        size="sm"
      />
      <div className="flex flex-wrap justify-end gap-100">
        {actions.map((action) => (
          <Button
            appearance={action.primary === true ? 'solid' : 'outline'}
            disabled={action.free !== true && reason.trim().length < 3}
            isLoading={action.free !== true && busy}
            key={action.label}
            onClick={() => {
              action.run(reason.trim());
              setReason('');
            }}
            severity={action.primary === true ? 'primary' : 'secondary'}
            size="sm"
          >
            {action.label}
          </Button>
        ))}
      </div>
    </div>
  );
};

const StatusTimeline = ({
  busy,
  canDecide,
  order,
  records,
  run,
}: {
  readonly busy: boolean;
  readonly canDecide: boolean;
  readonly order: ImportedOrder;
  readonly records: RecordsResponse;
  readonly run: ReturnType<typeof useRunner>;
}) => {
  const batchName = (batchId: string) => records.state.imports.batches.find((batch) => batch.id === batchId)?.fileName;
  const events = order.statusHistory.map((event, index) => ({ event, index })).toReversed();
  return (
    <DecisionReasonsRoot form={statusDecisions}>
      <ol className="flex flex-col gap-100">
        {events.map(({ event, index }) => {
          const flagged = event.review === true;
          const open = flagged && event.resolution === undefined;
          const current =
            !flagged &&
            event.rawStatus === order.rawStatus &&
            (event.eventAt === undefined
              ? order.lastEventAt === undefined
              : order.lastEventAt !== undefined && DateTime.Equivalence(event.eventAt, order.lastEventAt));
          return (
            <li
              className={`flex flex-col gap-100 p-150 ${open ? 'rounded-lg bg-bg-light-warning-base' : surfaceTileClassName}`}
              key={`${event.batchId}-${String(index)}`}
            >
              <div className="flex flex-wrap items-center gap-100">
                <RawStatusBadge status={event.rawStatus} />
                <span className="font-medium text-sm">
                  {event.eventAt === undefined
                    ? 'čas události neposkytnut'
                    : pipe(event.eventAt, orderDateText, formatDateTime)}
                </span>
                {current && (
                  <Badge severity="success" size="sm">
                    Aktuální stav
                  </Badge>
                )}
                {open && (
                  <Badge severity="warning" size="sm">
                    Vyžaduje kontrolu
                  </Badge>
                )}
                {event.resolution !== undefined && (
                  <Badge severity={event.resolution.decision === 'applied' ? 'info' : 'neutral'} size="sm">
                    {event.resolution.decision === 'applied' ? 'Ručně použito' : 'Ručně ponecháno beze změny'}
                  </Badge>
                )}
              </div>
              <span className="text-fg-secondary text-xs">
                {[
                  `Importováno ${pipe(event.importedAt, orderDateText, formatDateTime)}`,
                  event.source,
                  batchName(event.batchId),
                  event.row === undefined ? undefined : `řádek ${String(event.row)}`,
                ]
                  .filter((part) => part !== undefined)
                  .join(' · ')}
              </span>
              {flagged && event.reviewReason !== undefined && (
                <span className="text-sm">{statusReviewReasonLabel(event.reviewReason)}</span>
              )}
              {event.resolution !== undefined && (
                <span className="text-fg-secondary text-xs">
                  {`Rozhodl(a) ${principalLabel(records, event.resolution.by)}, ${pipe(event.resolution.at, orderDateText, formatDateTime)}: ${event.resolution.reason}`}
                </span>
              )}
              {open && canDecide && (
                <DecisionForm
                  actions={[
                    {
                      label: 'Ponechat stávající stav',
                      run: (reason) => {
                        run(
                          {
                            _tag: 'ResolveOrderStatusEvent',
                            decision: 'dismiss',
                            eventIndex: index,
                            orderId: order.id,
                            reason,
                          },
                          'Rozhodnutí uloženo',
                        );
                      },
                    },
                    {
                      label: 'Použít jako aktuální stav',
                      primary: true,
                      run: (reason) => {
                        run(
                          {
                            _tag: 'ResolveOrderStatusEvent',
                            decision: 'apply',
                            eventIndex: index,
                            orderId: order.id,
                            reason,
                          },
                          'Stav aktualizován',
                        );
                      },
                    },
                  ]}
                  busy={busy}
                  form={statusDecisions}
                  id={`resolve-${order.id}-${String(index)}`}
                  intro="Starší nebo sporná zpráva nepřepsala novější stav. Rozhodněte ručně:"
                />
              )}
            </li>
          );
        })}
      </ol>
    </DecisionReasonsRoot>
  );
};

const LinesTable = ({ order }: { readonly order: ImportedOrder }) => {
  const formatAmount = useFormatAmount();
  if (order.lines === undefined || order.lines.length === 0) {
    return (
      <span className="text-fg-secondary text-sm">Položky neposkytnuty – zdroj je u této objednávky neposlal.</span>
    );
  }
  return (
    <table className="w-full text-sm">
      <thead className="text-fg-secondary text-xs">
        <tr>
          <th className="py-50 pr-100 text-left font-normal">SKU</th>
          <th className="py-50 pr-100 text-left font-normal">Název</th>
          <th className="py-50 pr-200 text-right font-normal">Množství</th>
          <th className="py-50 text-right font-normal">Částka</th>
        </tr>
      </thead>
      <tbody>
        {orderLineDisplayRows(order.lines).map(({ key, row: line }) => (
          <tr className="border-border-primary border-t" key={key}>
            <td className="py-50 pr-100 font-mono text-xs">{line.sku ?? '—'}</td>
            <td className="py-50 pr-100">{line.name}</td>
            <td className="py-50 pr-200 text-right tabular-nums">{line.quantity.replace('.', ',')}</td>
            <td className="py-50 text-right tabular-nums">{formatAmount(line.amount, order.currency)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};

/** Read-only detail of an imported order with its state history; decision forms for a full reader. */
const UnpairButton = ({
  busy,
  order,
  run,
}: {
  readonly busy: boolean;
  readonly order: ImportedOrder;
  readonly run: ReturnType<typeof useRunner>;
}) => {
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <Button appearance="ghost" onClick={() => setOpen(true)} severity="secondary" size="sm">
        Zrušit přiřazení
      </Button>
    );
  }
  return (
    <div className="w-full">
      <DecisionReasonsRoot form={unpairDecision}>
        <DecisionForm
          actions={[
            { free: true, label: 'Zpět', run: () => setOpen(false) },
            {
              label: 'Vrátit do fronty k napárování',
              primary: true,
              run: (reason) => {
                run({ _tag: 'UnpairOrder', orderId: order.id, reason }, 'Přiřazení zrušeno', () => setOpen(false));
              },
            },
          ]}
          busy={busy}
          form={unpairDecision}
          id={`unpair-${order.id}`}
          intro="Původní přiřazení zůstane v historii s vaším jménem a důvodem."
        />
      </DecisionReasonsRoot>
    </div>
  );
};

const renderOrderFacts = (
  order: ImportedOrder,
  records: RecordsResponse,
  formatAmount: ReturnType<typeof useFormatAmount>,
) => {
  const customer = [
    order.customerName,
    order.customerRegNo === undefined || order.customerRegNo === '' ? undefined : `IČO ${order.customerRegNo}`,
    order.customerEmail,
  ]
    .filter((part) => part !== undefined && part !== '')
    .join(' · ');
  return (
    <>
      <div className="flex flex-wrap items-center gap-100">
        <PairingStateBadge order={order} />
        <RawStatusBadge status={order.rawStatus} />
        {isOpenDuplicate(order) && (
          <Badge severity="warning" size="sm">
            Možná duplicita
          </Badge>
        )}
        {order.duplicateOf !== undefined && !isOpenDuplicate(order) && (
          <Badge appearance="outline" severity="neutral" size="sm">
            Potvrzená duplicita – mimo souhrny
          </Badge>
        )}
        <Badge appearance="outline" severity="neutral" size="sm">
          Importováno z CSV
        </Badge>
      </div>
      <DetailList
        items={[
          { label: 'Klient v CRM', value: clientLabel(records, order.clientId) ?? 'nenapárováno' },
          { label: 'Datum objednávky', value: orderDate(order) },
          { label: 'Částka', value: formatAmount(order.amount, order.currency) },
          { label: 'Stav ve zdroji', value: orderStatusLabel(order.rawStatus) },
          {
            label: 'Poslední událost ve zdroji',
            value:
              order.lastEventAt === undefined ? NOT_PROVIDED : pipe(order.lastEventAt, orderDateText, formatDateTime),
          },
          { label: 'Poprvé načteno do CRM', value: pipe(order.receivedAt, orderDateText, formatDateTime) },
          { label: 'Zákazník podle zdroje', value: customer === '' ? NOT_PROVIDED : customer },
          { label: 'Číslo objednávky', value: orderTitle(order) },
        ]}
      />
    </>
  );
};

export const OrderDetailPanel = ({
  busy,
  onClose,
  order,
  records,
  submit,
}: {
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly order: ImportedOrder | undefined;
  readonly records: RecordsResponse;
  readonly submit: Submit;
}) => {
  const { t } = useModernI18n();
  const formatAmount = useFormatAmount();
  const run = useRunner(submit);
  const [repairOpen, setRepairOpen] = useState(false);
  // The inline pairing form registers its unsaved-changes guard here, so Zavřít asks it first.
  const scope = useUnsavedChangesScope();
  const canDecide = records.viewer.writeAll;
  if (order === undefined) {
    return null;
  }
  const twin =
    order.duplicateOf === undefined
      ? undefined
      : records.state.imports.orders.find((entry) => entry.id === order.duplicateOf);
  const history = records.state.imports.pairingHistory.filter((change) => change.orderId === order.id).toReversed();

  return (
    <UnsavedChangesBoundary scope={scope}>
      <SidePanel
        actions={
          <Button appearance="outline" onClick={() => scope.request(onClose)} severity="secondary">
            Zavřít
          </Button>
        }
        description={order.source}
        onOpenChange={(open) => {
          if (!open) {
            setRepairOpen(false);
            onClose();
          }
        }}
        open
        resizeLabel={RESIZE_LABEL}
        size="lg"
        title={`Objednávka ${orderTitle(order)}`}
      >
        <div className="flex flex-col gap-250">
          {renderOrderFacts(order, records, formatAmount)}
          {order.duplicateOf !== undefined && (
            <Section title={t('crm.ciWorkflow.crossSourceDuplicate')}>
              <span className="text-sm">
                {order.reviewReason ?? 'Stejná objednávka z jiného zdroje.'}
                {twin === undefined ? null : ` Původní záznam: ${orderTitle(twin)} (${twin.source}).`}
              </span>
              {(order.decisions ?? []).map((decision) => (
                <span className="text-fg-secondary text-xs" key={DateTime.formatIso(decision.at)}>
                  {`${decision.decision === 'distinct' ? 'Samostatná objednávka' : 'Potvrzená duplicita'} – ${principalLabel(records, decision.by)}, ${pipe(decision.at, orderDateText, formatDateTime)}: ${decision.reason}`}
                </span>
              ))}
              {isOpenDuplicate(order) && canDecide && (
                <DecisionReasonsRoot form={duplicateDecision}>
                  <DecisionForm
                    actions={[
                      {
                        label: 'Jde o samostatnou objednávku',
                        run: (reason) => {
                          run(
                            { _tag: 'ResolveOrderDuplicate', decision: 'distinct', orderId: order.id, reason },
                            'Rozhodnutí uloženo',
                          );
                        },
                      },
                      {
                        label: 'Potvrdit duplicitu',
                        primary: true,
                        run: (reason) => {
                          run(
                            {
                              _tag: 'ResolveOrderDuplicate',
                              decision: 'confirmed_duplicate',
                              orderId: order.id,
                              reason,
                            },
                            'Duplicita potvrzena',
                          );
                        },
                      },
                    ]}
                    busy={busy}
                    form={duplicateDecision}
                    id={`duplicate-${order.id}`}
                    intro="Bez potvrzené korelace se objednávka nezapočítává do potvrzených souhrnů. Potvrzená duplicita zůstane mimo souhrny trvale."
                  />
                </DecisionReasonsRoot>
              )}
            </Section>
          )}
          {order.reviewReason !== undefined &&
            order.duplicateOf === undefined &&
            (order.decisions ?? []).length > 0 && (
              <Section title={t('crm.ciWorkflow.crossSourceDuplicate')}>
                {(order.decisions ?? []).map((decision) => (
                  <span className="text-fg-secondary text-xs" key={DateTime.formatIso(decision.at)}>
                    {`Samostatná objednávka – ${principalLabel(records, decision.by)}, ${pipe(decision.at, orderDateText, formatDateTime)}: ${decision.reason}`}
                  </span>
                ))}
              </Section>
            )}
          <Section title={`Historie stavů (${String(order.statusHistory.length)})`}>
            <StatusTimeline busy={busy} canDecide={canDecide} order={order} records={records} run={run} />
          </Section>
          <Section title={t('crm.ciWorkflow.items')}>
            <LinesTable order={order} />
          </Section>
          <Section title={t('crm.ciWorkflow.clientAssignment')}>
            {history.length === 0 ? (
              <span className="text-fg-secondary text-sm">Zatím bez přiřazení.</span>
            ) : (
              <ol className="flex flex-col gap-100">
                {history.map((change) => (
                  <li className="flex flex-col gap-50 text-sm" key={change.id}>
                    <span>
                      <span className="font-medium">{pairingChangeLabel(records, change)}</span>
                      {' · '}
                      {change.via === 'manual' ? 'ručně' : 'schválená vazba zákazníka'}
                    </span>
                    <span className="text-fg-secondary text-xs">
                      {`${principalLabel(records, change.by)}, ${pipe(change.at, orderDateText, formatDateTime)} – ${pairingReason(change)}`}
                    </span>
                  </li>
                ))}
              </ol>
            )}
            {canDecide && (
              <div className="flex flex-col gap-150">
                {order.clientId === undefined || repairOpen ? (
                  <PairingForm
                    onCancel={order.clientId === undefined ? onClose : () => setRepairOpen(false)}
                    onSaved={() => setRepairOpen(false)}
                    order={order}
                    records={records}
                    submit={submit}
                  />
                ) : (
                  <div className="flex flex-wrap gap-100">
                    <Button appearance="outline" onClick={() => setRepairOpen(true)} severity="secondary" size="sm">
                      Opravit přiřazení
                    </Button>
                    <UnpairButton busy={busy} order={order} run={run} />
                  </div>
                )}
              </div>
            )}
          </Section>
        </div>
      </SidePanel>
    </UnsavedChangesBoundary>
  );
};
