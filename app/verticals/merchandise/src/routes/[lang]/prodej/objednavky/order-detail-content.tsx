import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import type { UseModernI18nReturn } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Link } from '@techsio/ui-kit/atoms/link';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Table } from '@techsio/ui-kit/organisms/table';
import { Dialog } from '@techsio/ui-kit/molecules/dialog';
import { DetailList, formatDateTime, formatMoney, SectionCard, StatusBadge, surfaceTileClassName } from '@app/admin-ui';
import { FormBuilder, FormReact, FormRoot, TextField, useAtomValue } from '@app/core-runtime/ui/form';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import { useState } from 'react';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import type { Order, ProductRecord, StaffOrder } from '../../../../../shared/apis/records.ts';
import { OrderErpImportedSchema, orderCurrency } from '@app/merchandise-storefront-contracts/merchandise-model';
import type {
  ErpImportRejectedLine,
  ErpImportRejectedLineCode,
  OrderErpDocument,
  OrderErpShipment,
  OrderErpState,
  OrderStatus,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  amountRuleOf,
  goodsGrossMinor,
  netOfGrossMinor,
  orderAmountsOf,
  orderLineGrossesMinor,
  orderLineNetMinor,
} from '../../../../../shared/domain/order-totals.ts';
import { pickupBranchesOf } from '../../../../../shared/domain/storefront-shipping.ts';
import type { CustomerDirectory } from './customers-directory.ts';
import { OrderEditForm } from './order-edit-form.tsx';
import { QUANTITY_FORMAT } from '../../../../form-number.ts';
import { useTaxLabels } from '../../provoz/produkty/product-tax-classification.ts';
import { OrderEmailDeliveries } from './order-email-deliveries.tsx';
import { OrderCustomerButton } from './order-customer-button.tsx';
import { ErpDocumentDownload } from './erp-document-download.tsx';
import {
  erpWaitAge,
  erpWaitAgeText,
  erpWaitSince,
  orderErpOverdue,
  orderWaitsForErp,
  refusalOfSku,
  refusedLinesOf,
} from './order-erp-import.ts';
import {
  historyActorLabel,
  historyKindKeys,
  isOrderEditable,
  isStorefrontOrder,
  pendingFreight,
  workflowIndex,
  workflowSteps,
} from './order-eshop.ts';
import { OrderParties } from './order-parties.tsx';
import { actionLabelKey, transitionsFrom } from './orders-model.ts';
import { removeDemoOrder } from './orders-records.ts';
import type { OrderDetailState } from './orders-records.ts';

type Translate = UseModernI18nReturn['t'];

/** A detail whose order and product records are loaded. */
export type ReadyOrderDetail = Extract<OrderDetailState, { readonly status: 'ready' }>;
/** A detail that is not ready yet: reading, gone, or failed. */
export type PendingOrderDetail = Extract<OrderDetailState, { readonly status: 'error' | 'loading' | 'not-found' }>;

/** Text of a detail that is not ready yet: reading, gone, or failed. */
const pendingDetailKeys = {
  error: 'merchandise.pages.orders.detail.failed',
  loading: 'merchandise.pages.orders.detail.loading',
  'not-found': 'merchandise.pages.orders.detail.notFound',
} as const satisfies Record<PendingOrderDetail['status'], string>;

const workflowColor = (active: boolean, done: boolean) => {
  if (active) {
    return 'border-transparent bg-bg-primary-base text-fg-reverse';
  }
  return done ? 'border-transparent bg-bg-success text-fg-reverse' : 'border-border-primary text-fg-secondary';
};

const orderSourceValue = (
  storefront: boolean,
  demo: boolean,
  brand: string | undefined,
  opportunityId: string | undefined,
  opportunityHref: string,
  t: Translate,
) => {
  if (storefront) {
    if (brand === undefined) {
      return t(
        demo
          ? 'merchandise.pages.orders.detail.storefrontSource'
          : 'merchandise.pages.orders.detail.storefrontSourceReal',
      );
    }
    return t(
      demo
        ? 'merchandise.pages.orders.detail.storefrontSourceBrand'
        : 'merchandise.pages.orders.detail.storefrontSourceBrandReal',
      { brand },
    );
  }
  return opportunityId === undefined ? (
    t('merchandise.pages.orders.source.manual')
  ) : (
    <Link href={opportunityHref}>{t('merchandise.pages.orders.source.opportunity')}</Link>
  );
};

/** Horizontal workflow: Nová → Zpracovává se → Připravená k předání → Předáno dopravci → Dokončená. */
const WorkflowSteps = ({ status }: { readonly status: OrderStatus }) => {
  const { t } = useModernI18n();
  const current = workflowIndex(status);
  if (status === 'CANCELLED') {
    return (
      <StatusText showIcon status="error">
        {t('merchandise.pages.orders.detail.cancelledNotice')}
      </StatusText>
    );
  }
  return (
    <ol aria-label={t('merchandise.ui.orderWorkflow')} className="grid grid-cols-5 gap-100">
      {workflowSteps.map((step, index) => {
        const done = index < current;
        const active = index === current;
        return (
          <li className="flex min-w-0 flex-col items-center gap-50 text-center" key={step.status}>
            <span
              aria-current={active ? 'step' : undefined}
              className={[
                'flex size-7 items-center justify-center rounded-full border font-semibold text-xs',
                workflowColor(active, done),
              ].join(' ')}
            >
              {done ? '✓' : index + 1}
            </span>
            <span
              className={`w-full text-xs leading-tight wrap-anywhere ${active ? 'font-semibold' : 'text-fg-secondary'}`}
            >
              {t(step.labelKey)}
            </span>
          </li>
        );
      })}
    </ol>
  );
};

const OrderHistory = ({
  currentPrincipalId,
  order,
}: {
  readonly currentPrincipalId: string | undefined;
  readonly order: Order;
}) => {
  const { t } = useModernI18n();
  const entries = (order.history ?? []).toReversed();
  if (entries.length === 0) {
    return <p className="text-fg-secondary text-sm">{t('merchandise.pages.orders.detail.historyEmpty')}</p>;
  }
  return (
    <ol className="flex flex-col gap-150">
      {entries.map((entry, index) => (
        <li
          className="flex flex-col gap-50 border-border-primary border-l-2 pl-200"
          key={`${DateTime.formatIso(entry.at)}-${index}`}
        >
          <div className="flex flex-wrap items-baseline gap-x-150 gap-y-50">
            <span className="font-semibold text-sm">{t(historyKindKeys[entry.kind])}</span>
            <span className="text-fg-secondary text-xs">
              {entry.at.pipe(DateTime.formatIso, formatDateTime)} · {historyActorLabel(entry, currentPrincipalId, t)}
            </span>
          </div>
          {entry.before !== undefined && entry.kind !== 'CREATED' ? (
            <div className="grid grid-cols-1 gap-50 text-sm sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-x-150">
              <span className="text-fg-secondary">{t('merchandise.pages.orders.detail.valueBefore')}</span>
              <span className="line-through decoration-1 opacity-70">{entry.before}</span>
              <span className="text-fg-secondary">{t('merchandise.pages.orders.detail.valueAfter')}</span>
              <span>{entry.after ?? '—'}</span>
            </div>
          ) : (
            entry.after !== undefined && <span className="text-sm">{entry.after}</span>
          )}
          {entry.reason !== undefined && (
            <span className="text-fg-secondary text-xs">
              {t('merchandise.pages.orders.detail.reason', { reason: entry.reason })}
            </span>
          )}
        </li>
      ))}
    </ol>
  );
};

/** The reason of a demo order's removal. The dialog's button sends it; the form itself is never submitted. */
const cleanupReasonForm = FormReact.make(FormBuilder.empty.addField('reason', Schema.String), {
  fields: { reason: TextField },
  onSubmit: () => Effect.void,
  runtime: browserAtomRuntime,
});

interface DemoOrderCleanupProps {
  readonly onRemoved: () => void;
  readonly order: Order;
  readonly revision: number;
}

/** The removal question: its reason comes from `cleanupReasonForm`, which it renders inside. */
const DemoOrderCleanupDialog = ({
  demo,
  onRemoved,
  open,
  order,
  revision,
  setOpen,
}: DemoOrderCleanupProps & {
  readonly demo: boolean;
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
}) => {
  const { t } = useModernI18n();
  const reason = Option.match(useAtomValue(cleanupReasonForm.values), {
    onNone: () => '',
    onSome: (values) => values.reason,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Effect.Error<ReturnType<typeof removeDemoOrder>> | null>(null);
  const remove = () => {
    if (busy || reason.trim().length < 5) {
      return;
    }
    setBusy(true);
    setError(null);
    void browserRuntime.runPromise(
      removeDemoOrder(order.id, reason.trim(), revision).pipe(
        Effect.match({
          onFailure: (cause) => {
            setBusy(false);
            setError(cause);
          },
          onSuccess: () => {
            setBusy(false);
            setOpen(false);
            onRemoved();
          },
        }),
      ),
    );
  };
  return (
    <Dialog
      actions={
        <div className="grid w-full gap-2">
          <Button appearance="outline" disabled={busy} onClick={() => setOpen(false)} severity="secondary" size="sm">
            {t('merchandise.pages.orders.detail.cleanup.keep')}
          </Button>
          <Button
            disabled={reason.trim().length < 5}
            isLoading={busy}
            loadingText={t('merchandise.pages.orders.detail.cleanup.busy')}
            onClick={remove}
            severity="danger"
            size="sm"
          >
            {demo
              ? t('merchandise.pages.orders.detail.cleanup.confirm')
              : t('merchandise.pages.orders.detail.cleanup.cancelled.confirm')}
          </Button>
        </div>
      }
      closeLabel={t('merchandise.pages.orders.detail.close')}
      customTrigger
      description={
        demo
          ? t('merchandise.pages.orders.detail.cleanup.description')
          : t('merchandise.pages.orders.detail.cleanup.cancelled.description')
      }
      onOpenChange={({ open: next }) => {
        if (!busy) {
          setOpen(next);
        }
      }}
      open={open}
      title={
        demo
          ? t('merchandise.pages.orders.detail.cleanup.title', { number: order.number })
          : t('merchandise.pages.orders.detail.cleanup.cancelled.title', { number: order.number })
      }
    >
      <cleanupReasonForm.reason
        id="demo-cleanup-reason"
        label={t('merchandise.ui.removalReason')}
        maxLength={500}
        name="reason"
      />
      {error && <StatusText status="error">{t('merchandise.pages.orders.detail.cleanup.failed')}</StatusText>}
    </Dialog>
  );
};

/** Demo-only soft removal, with an explicit reason and separate destructive confirmation. */
const DemoOrderCleanup = (props: DemoOrderCleanupProps) => {
  const { t } = useModernI18n();
  const [open, setOpen] = useState(false);
  // Same split as the server: DEMO wording only for a DEMO order from the e-shop.
  const demo = props.order.demo === true && isStorefrontOrder(props.order);
  return (
    <>
      <div>
        <Button appearance="outline" onClick={() => setOpen(true)} severity="danger" size="sm">
          {demo
            ? t('merchandise.pages.orders.detail.cleanup.open')
            : t('merchandise.pages.orders.detail.cleanup.cancelled.open')}
        </Button>
      </div>
      {/* The question renders in a portal; the form's own box takes no room in the detail. */}
      <FormRoot
        className="contents"
        defaultValues={{
          reason: demo
            ? t('merchandise.pages.orders.detail.cleanup.reasonDefault')
            : t('merchandise.pages.orders.detail.cleanup.cancelled.reasonDefault'),
        }}
        form={cleanupReasonForm}
        translateMessage={t}
      >
        <DemoOrderCleanupDialog {...props} demo={demo} open={open} setOpen={setOpen} />
      </FormRoot>
    </>
  );
};

/** Which order actions the panel and the page offer for this order in its current state. */
const orderDetailAffordances = (
  order: StaffOrder,
  customers: CustomerDirectory,
  canWrite: boolean,
  canEditOrders: boolean,
  canCleanupDemo: boolean,
  editing: boolean,
) => {
  const storefront = isStorefrontOrder(order);
  const transitions = canWrite && !editing ? transitionsFrom(order) : [];
  const forward = transitions.filter((status) => status !== 'CANCELLED').slice(0, 1);
  const cancel =
    transitions.includes('CANCELLED') ||
    (canWrite &&
      !editing &&
      order.demo === true &&
      storefront &&
      (order.status === 'SHIPPED' || order.status === 'DELIVERED'));
  return {
    cancel,
    forward,
    showCleanup:
      canCleanupDemo &&
      order.paymentsAfterCancellation === undefined &&
      order.paymentsForReview === undefined &&
      ((order.demo === true && storefront) || order.status === 'CANCELLED'),
    showCustomerConversion:
      canEditOrders &&
      storefront &&
      order.contact !== undefined &&
      customers.status === 'ready' &&
      !customers.entries.some((customer) => customer.partyId === order.partyId),
    showEdit: canEditOrders && isOrderEditable(order),
    storefront,
  };
};

/** Only an imported source catalog names its pickup point after the e-shop brand (as `shippingMethodFor` stores it). */
const pickupBrandOf = (products: readonly ProductRecord[], brand: string | undefined) =>
  products.some((product) => product.sourceGroupId !== undefined) ? brand : undefined;

const grossTotalLabel = (order: Order, t: Translate) =>
  order.shipping?.fromMinor === undefined
    ? t('merchandise.pages.orders.detail.grossTotal')
    : 'Mezisoučet s DPH bez dopravy';

/** Read-only header from the authorized list row, shown until the enriched detail lands. */
const renderOrderSummary = ({ order, t }: { readonly order: Order; readonly t: Translate }) => (
  <DetailList
    items={[
      {
        label: t('merchandise.pages.orders.detail.createdAt'),
        value: order.createdAt.pipe(DateTime.formatIso, formatDateTime),
      },
      {
        label: grossTotalLabel(order, t),
        value: <span className="tabular-nums">{formatMoney(order.totalMinor, orderCurrency(order))}</span>,
      },
    ]}
  />
);

const isImportedByErp = Schema.is(OrderErpImportedSchema);

const formatInstant = (value: DateTime.Utc) => value.pipe(DateTime.formatIso, formatDateTime);

const bookedPayment = (order: StaffOrder, t: Translate) => {
  if (order.paymentsAfterCancellation !== undefined) {
    return (
      <span className="flex flex-col gap-50">
        {order.paymentsAfterCancellation.map(({ currency, paidAt, providerRef, totalMinor }) => (
          <StatusText key={providerRef} showIcon status="warning">
            {t('merchandise.pages.orders.detail.refundPayment', {
              amount: formatMoney(totalMinor, currency),
              at: formatInstant(paidAt),
              reference: providerRef,
            })}
          </StatusText>
        ))}
      </span>
    );
  }
  if (order.payment === undefined) {
    return t(
      order.demo === true
        ? 'merchandise.pages.orders.detail.paymentNone'
        : 'merchandise.pages.orders.detail.paymentUnavailable',
    );
  }
  const summary = [
    order.payment.label,
    t(`merchandise.pages.orders.detail.paymentStatus.${order.payment.status ?? 'UNPAID'}`),
  ].join(' · ');
  const { erp, providerRef } = order.payment;
  return providerRef === undefined && erp === undefined ? (
    summary
  ) : (
    <span className="flex flex-col">
      <span>{summary}</span>
      {providerRef !== undefined && (
        <span className="text-fg-secondary text-xs wrap-anywhere">
          {t('merchandise.pages.orders.detail.paymentReference', { reference: providerRef })}
        </span>
      )}
      {erp !== undefined && (
        <span className="text-fg-secondary text-xs wrap-anywhere">
          {t('merchandise.pages.orders.detail.paymentErp', {
            documentNumber: erp.documentNumber,
            paid: formatMoney(erp.paidMinor, orderCurrency(order)),
            reportedAt: formatInstant(erp.paidAt ?? erp.reportedAt),
          })}
        </span>
      )}
    </span>
  );
};

const paymentValue = (order: StaffOrder, t: Translate) => {
  if (order.paymentsForReview === undefined) {
    return bookedPayment(order, t);
  }
  return (
    <span className="flex flex-col gap-50">
      {bookedPayment(order, t)}
      {order.paymentsForReview.map(({ currency, paidAt, providerRef, totalMinor }) => (
        <StatusText key={providerRef} showIcon status="warning">
          {t('merchandise.pages.orders.detail.reviewPayment', {
            amount: formatMoney(totalMinor, currency),
            at: formatInstant(paidAt),
            reference: providerRef,
          })}
        </StatusText>
      ))}
    </span>
  );
};

/** A waiting order: since when and how long, as danger once it waits longer than the integrator's pulls should take. */
const erpWaitingValue = (order: Order, erpReporting: boolean, now: DateTime.Utc, t: Translate) => {
  const values = {
    age: erpWaitAgeText(erpWaitAge(order, now)),
    waitingSince: formatInstant(erpWaitSince(order)),
  };
  return orderErpOverdue(order, erpReporting, now) ? (
    <StatusText showIcon status="error">
      {t('merchandise.pages.orders.erpImport.overdueDetail', values)}
    </StatusText>
  ) : (
    t('merchandise.pages.orders.erpImport.waitingDetail', values)
  );
};

/** The ERP integrator's last report: the document, the refusal with its reason and since when, or waiting. */
const erpImportValue = (order: Order, erpReporting: boolean, now: DateTime.Utc, t: Translate) =>
  Option.match(Option.fromUndefinedOr(order.erpImport), {
    onNone: () =>
      orderWaitsForErp(order, erpReporting) ? Option.some(erpWaitingValue(order, erpReporting, now, t)) : Option.none(),
    onSome: (report) =>
      Option.some(
        Match.value(report).pipe(
          Match.tag('Imported', ({ documentNumber, reportedAt }) =>
            t('merchandise.pages.orders.erpImport.importedDetail', {
              documentNumber,
              reportedAt: formatInstant(reportedAt),
            }),
          ),
          Match.tag('Rejected', ({ reason, rejectedSince }) => (
            <StatusText showIcon status="error">
              {t('merchandise.pages.orders.erpImport.rejectedDetail', {
                reason,
                rejectedSince: formatInstant(rejectedSince),
              })}
            </StatusText>
          )),
          Match.exhaustive,
        ),
      ),
  });

const erpImportField = (order: Order, erpReporting: boolean, now: DateTime.Utc, t: Translate) =>
  Option.match(erpImportValue(order, erpReporting, now, t), {
    onNone: () => [],
    onSome: (value) => [{ label: t('merchandise.pages.orders.detail.erpImport'), value }],
  });

/** One ERP document: kind and number, then its dates and amounts as far as the ERP reported them. */
const erpDocumentText = (order: Order, document: OrderErpDocument, t: Translate): string =>
  [
    [t(`merchandise.pages.orders.detail.erpDocumentKind.${document.kind}`), document.number].join(' '),
    ...(document.issuedAt === undefined
      ? []
      : [t('merchandise.pages.orders.detail.erpDocumentIssued', { issuedAt: formatInstant(document.issuedAt) })]),
    ...(document.dueAt === undefined
      ? []
      : [t('merchandise.pages.orders.detail.erpDocumentDue', { dueAt: formatInstant(document.dueAt) })]),
    ...(document.totalMinor === undefined
      ? []
      : [
          t('merchandise.pages.orders.detail.erpDocumentTotal', {
            total: formatMoney(document.totalMinor, orderCurrency(order)),
          }),
        ]),
    ...(document.paidMinor === undefined
      ? []
      : [
          t('merchandise.pages.orders.detail.erpDocumentPaid', {
            paid: formatMoney(document.paidMinor, orderCurrency(order)),
          }),
        ]),
    ...(document.variableSymbol === undefined
      ? []
      : [
          t('merchandise.pages.orders.detail.erpDocumentVariableSymbol', {
            variableSymbol: document.variableSymbol,
          }),
        ]),
  ].join(' · ');

/** One parcel: carrier, tracking number (linked when the ERP gave a link), the ERP's package state and when it left. */
const ErpShipmentLine = ({ shipment, t }: { readonly shipment: OrderErpShipment; readonly t: Translate }) => {
  const facts = [
    ...(shipment.carrier === undefined ? [] : [shipment.carrier]),
    ...(shipment.packageState === undefined ? [] : [shipment.packageState]),
    ...(shipment.shippedAt === undefined
      ? []
      : [t('merchandise.pages.orders.detail.shipmentShipped', { shippedAt: formatInstant(shipment.shippedAt) })]),
  ];
  return (
    <span className="flex flex-wrap items-baseline gap-x-100">
      {shipment.trackingNumber !== undefined && <span className="font-medium">{shipment.trackingNumber}</span>}
      {facts.length > 0 && <span>{facts.join(' · ')}</span>}
      {shipment.trackingUrl !== undefined && (
        <Link href={shipment.trackingUrl} rel="noopener noreferrer" target="_blank">
          {t('merchandise.pages.orders.detail.shipmentTrack')}
        </Link>
      )}
    </span>
  );
};

/** A parcel is told apart by its tracking number, carrier, state and hand-over time. */
const erpShipmentKey = (shipment: OrderErpShipment): string =>
  [
    shipment.trackingNumber ?? '',
    shipment.carrier ?? '',
    shipment.packageState ?? '',
    shipment.shippedAt === undefined ? '' : DateTime.formatIso(shipment.shippedAt),
  ].join('|');

/** What the ERP last reported about the imported order: its own state, its documents and its parcels. */
const erpStateFields = (order: Order, erpState: OrderErpState | undefined, t: Translate) => {
  if (erpState === undefined) {
    return [];
  }
  const observedAt = formatInstant(erpState.observedAt);
  return [
    {
      label: t('merchandise.pages.orders.detail.erpState'),
      value:
        erpState.abraStatus === undefined
          ? t('merchandise.pages.orders.detail.erpStateNoStatus', { observedAt })
          : t('merchandise.pages.orders.detail.erpStateValue', { observedAt, status: erpState.abraStatus }),
    },
    ...(erpState.documents === undefined || erpState.documents.length === 0
      ? []
      : [
          {
            label: t('merchandise.pages.orders.detail.erpDocuments'),
            value: (
              <ul className="flex flex-col gap-50">
                {erpState.documents.map((document) => (
                  <li className="flex flex-wrap items-center gap-100" key={`${document.kind}|${document.number}`}>
                    <span>{erpDocumentText(order, document, t)}</span>
                    <ErpDocumentDownload document={document} orderId={order.id} />
                  </li>
                ))}
              </ul>
            ),
          },
        ]),
    ...(erpState.shipments === undefined || erpState.shipments.length === 0
      ? []
      : [
          {
            label: t('merchandise.pages.orders.detail.shipments'),
            value: (
              <ul className="flex flex-col gap-50">
                {erpState.shipments.map((shipment) => (
                  <li key={erpShipmentKey(shipment)}>
                    <ErpShipmentLine shipment={shipment} t={t} />
                  </li>
                ))}
              </ul>
            ),
          },
        ]),
  ];
};

/** The order's own facts below its parties: market, payment, note, source and dates. */
const renderOrderFields = ({
  brand,
  erpReporting,
  now,
  opportunityHref,
  order,
  storefront,
  t,
}: {
  readonly brand: string | undefined;
  readonly erpReporting: boolean;
  readonly now: DateTime.Utc;
  readonly opportunityHref: string;
  readonly order: Order;
  readonly storefront: boolean;
  readonly t: Translate;
}) => (
  <DetailList
    items={[
      ...(order.market === undefined
        ? []
        : [
            {
              label: t('merchandise.pages.orders.detail.market'),
              value: (
                <span className="flex flex-wrap items-center gap-100">
                  <Badge appearance="outline" severity="neutral" size="sm">
                    {order.market.marketCode}
                  </Badge>
                  <span>{order.market.currency}</span>
                </span>
              ),
            },
          ]),
      ...(storefront ? [{ label: t('merchandise.pages.orders.detail.payment'), value: paymentValue(order, t) }] : []),
      ...(order.placedByStaff === undefined
        ? []
        : [
            {
              label: t('merchandise.pages.orders.detail.placedByStaff'),
              value: t(
                `merchandise.pages.orders.detail.${order.placedByStaff.testOrders ? 'placedByStaffTest' : 'placedByStaffValue'}`,
                { name: order.placedByStaff.staffName },
              ),
            },
          ]),
      ...(order.note === undefined || order.note === ''
        ? []
        : [{ label: t('merchandise.pages.orders.detail.note'), value: order.note }]),
      ...erpImportField(order, erpReporting, now, t),
      ...erpStateFields(order, order.erpState, t),
      {
        label: t('merchandise.pages.orders.detail.source'),
        value: orderSourceValue(storefront, order.demo === true, brand, order.opportunityId, opportunityHref, t),
      },
      {
        label: t('merchandise.pages.orders.detail.createdAt'),
        value: order.createdAt.pipe(DateTime.formatIso, formatDateTime),
      },
      {
        label: t('merchandise.pages.orders.detail.updatedAt'),
        value: order.updatedAt.pipe(DateTime.formatIso, formatDateTime),
      },
    ]}
  />
);

/** Body of a detail that is not ready: the list row's summary while the enriched detail lands, or the state text. */
export const OrderPendingBody = ({
  customers,
  detail,
}: {
  readonly customers: CustomerDirectory;
  readonly detail: PendingOrderDetail;
}) => {
  const { t } = useModernI18n();
  const summary = detail.status === 'loading' ? detail.summary : undefined;
  if (summary === undefined) {
    return (
      <div className="py-200">
        <StatusText showIcon={detail.status !== 'loading'} status={detail.status === 'loading' ? 'default' : 'error'}>
          {t(pendingDetailKeys[detail.status])}
        </StatusText>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-200 py-200">
      <div className="flex flex-wrap items-center gap-100">
        <StatusBadge kind="order" value={summary.order.status} />
        {isStorefrontOrder(summary.order) && (
          <Badge severity="info" size="sm">
            {t('merchandise.ui.storefrontBadge')}
          </Badge>
        )}
        {summary.order.demo === true && (
          <Badge severity="warning" size="sm">
            {t('merchandise.ui.demoBadge')}
          </Badge>
        )}
      </div>
      <OrderParties customers={customers} order={summary.order} pickupBrand={undefined} />
      {renderOrderSummary({ order: summary.order, t })}
      <StatusText showIcon status="default">
        {t(pendingDetailKeys.loading)}
      </StatusText>
    </div>
  );
};

interface OrderDetailActionsProps {
  readonly busy: boolean;
  readonly canCleanupDemo: boolean;
  readonly canEditOrders: boolean;
  readonly canWrite: boolean;
  readonly customers: CustomerDirectory;
  readonly editing: boolean;
  readonly onClose: () => void;
  readonly onStatus: (order: Order, status: OrderStatus) => void;
  readonly order: Order;
}

/**
 * The footer actions of an order: close, cancel and the next status. The edit form brings its own (back to the
 * detail and the Save button), so an order being edited has none here.
 */
export const OrderDetailActions = ({
  busy,
  canCleanupDemo,
  canEditOrders,
  canWrite,
  customers,
  editing,
  onClose,
  onStatus,
  order,
}: OrderDetailActionsProps) => {
  const { t } = useModernI18n();
  const { cancel, forward } = orderDetailAffordances(
    order,
    customers,
    canWrite,
    canEditOrders,
    canCleanupDemo,
    editing,
  );
  const label = (status: OrderStatus) => {
    const labelKey = actionLabelKey(status);
    return labelKey === null ? status : t(labelKey);
  };
  if (editing) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center justify-end gap-100">
      <Button appearance="outline" onClick={onClose} severity="secondary" size="sm">
        {t('merchandise.pages.orders.detail.close')}
      </Button>
      {cancel && (
        <Button
          appearance="outline"
          className="shrink-0 whitespace-nowrap"
          disabled={busy}
          onClick={() => onStatus(order, 'CANCELLED')}
          severity="danger"
          size="sm"
        >
          {label('CANCELLED')}
        </Button>
      )}
      {forward.map((status, index) => (
        <Button
          className="whitespace-nowrap"
          isLoading={busy && index === 0}
          key={status}
          loadingText={t('merchandise.pages.orders.create.submitting')}
          onClick={() => onStatus(order, status)}
          size="sm"
          {...(index === 0
            ? { severity: 'primary' as const }
            : { appearance: 'outline' as const, severity: 'secondary' as const })}
        >
          {label(status)}
        </Button>
      ))}
    </div>
  );
};

const moneyValue = (order: Order, minor: number, emphasis = false) => (
  <span className={emphasis ? 'font-semibold tabular-nums' : 'tabular-nums'}>
    {formatMoney(minor, orderCurrency(order))}
  </span>
);

/**
 * A net-first order's recap as the ERP document has it: goods net, shipping net, fee, then VAT once per rate over all
 * of them. The rows come from the stored lines; when the stored totals were reached differently, only those show.
 */
const netFirstAmountItems = (order: Order, t: Translate) => {
  const amounts = orderAmountsOf(
    order.shipping?.fromMinor === undefined ? order : { lines: order.lines, payment: order.payment },
  );
  const byRate = new Map<number, { netMinor: number; vatMinor: number }>();
  for (const row of amounts.vatSummary) {
    const current = byRate.get(row.vatRate) ?? { netMinor: 0, vatMinor: 0 };
    byRate.set(row.vatRate, { netMinor: current.netMinor + row.netMinor, vatMinor: current.vatMinor + row.vatMinor });
  }
  const matchesStored =
    amounts.vatMinor === order.totalVatMinor && amounts.netMinor === order.totalMinor - order.totalVatMinor;
  const goodsNet = order.lines.reduce((total, line) => total + orderLineNetMinor(line), 0);
  return [
    { label: t('merchandise.pages.orders.detail.goodsNet'), value: moneyValue(order, goodsNet) },
    ...(order.shipping === undefined || order.shipping.fromMinor !== undefined
      ? []
      : [
          {
            label: t('merchandise.pages.orders.detail.shippingNet'),
            value: (
              <span className="flex flex-col items-start">
                {moneyValue(order, netOfGrossMinor(order.shipping.priceMinor, order.shipping.vatRate))}
                <span className="text-fg-secondary text-xs">
                  {t('merchandise.pages.orders.detail.shippingTariff', {
                    gross: formatMoney(order.shipping.priceMinor, orderCurrency(order)),
                  })}
                </span>
              </span>
            ),
          },
        ]),
    ...(order.payment === undefined || order.payment.priceMinor === 0
      ? []
      : [
          {
            label: t('merchandise.pages.orders.detail.paymentFee'),
            value: moneyValue(order, order.payment.priceMinor),
          },
        ]),
    ...(matchesStored
      ? [...byRate.entries()]
          .toSorted(([left], [right]) => left - right)
          .flatMap(([rate, row]) => [
            {
              label: t('merchandise.pages.orders.detail.vatRateBase', { rate }),
              value: moneyValue(order, row.netMinor),
            },
            {
              label: t('merchandise.pages.orders.detail.vatRateAmount', { rate }),
              value: moneyValue(order, row.vatMinor),
            },
          ])
      : []),
  ];
};

/** An order stored by an earlier rule keeps the gross amounts it was sold at. */
const storedAmountItems = (order: Order, t: Translate) => [
  ...(order.shipping === undefined
    ? []
    : [
        { label: t('merchandise.pages.orders.detail.goodsGross'), value: moneyValue(order, goodsGrossMinor(order)) },
        {
          label: t('merchandise.pages.orders.detail.shippingGross'),
          value: pendingFreight(order) ?? moneyValue(order, order.shipping.priceMinor),
        },
      ]),
  ...(order.payment === undefined || order.payment.priceMinor === 0
    ? []
    : [
        {
          label: t('merchandise.pages.orders.detail.paymentGross'),
          value: moneyValue(order, order.payment.priceMinor),
        },
      ]),
];

/** The order's recap, ending with its stored totals. */
const orderTotalsItems = (order: Order, t: Translate) => {
  const estimate = pendingFreight(order);
  const netFirst = amountRuleOf(order) === 'NET_FIRST';
  return [
    ...(netFirst ? netFirstAmountItems(order, t) : storedAmountItems(order, t)),
    {
      label: estimate === undefined ? t('merchandise.pages.orders.detail.netTotal') : 'Mezisoučet bez DPH a dopravy',
      value: moneyValue(order, order.totalMinor - order.totalVatMinor),
    },
    { label: t('merchandise.pages.orders.detail.vatTotal'), value: moneyValue(order, order.totalVatMinor) },
    { label: grossTotalLabel(order, t), value: moneyValue(order, order.totalMinor, true) },
    ...(netFirst && estimate !== undefined
      ? [{ label: t('merchandise.pages.orders.detail.shippingGross'), value: `${estimate} · předběžně` }]
      : []),
  ];
};

export interface OrderDetailContentProps {
  /** The company's e-shop brand (`storefrontBrandOf`); names e-shop orders and personal pickup. */
  readonly brand?: string | undefined;
  readonly busy: boolean;
  readonly canCleanupDemo: boolean;
  readonly canEditOrders: boolean;
  readonly canWrite: boolean;
  readonly currentPrincipalId: string | undefined;
  readonly customers: CustomerDirectory;
  /** The open order with its line products and whether it took goods from stock (quantity edits then move stock). */
  readonly detail: ReadyOrderDetail;
  /**
   * The host's footer for the edit form's actions (the side panel's footer); `null` until it is on screen. Left out,
   * the edit form shows them in its own footer.
   */
  readonly editActionsSlot?: HTMLElement | null | undefined;
  readonly editing: boolean;
  /** The company's ERP integrator reports order imports, so an unreported order waits. */
  readonly erpReporting: boolean;
  readonly onClose: () => void;
  readonly onEdited: (message: string) => void;
  readonly onEditingChange: (editing: boolean) => void;
  readonly revision: number;
}

const refusedLineLabelKey = {
  OTHER: 'merchandise.pages.orders.erpImport.lineCodes.other',
  PRICE_MISMATCH: 'merchandise.pages.orders.erpImport.lineCodes.priceMismatch',
  QUANTITY_NOT_MULTIPLE: 'merchandise.pages.orders.erpImport.lineCodes.quantityNotMultiple',
  UNKNOWN_ITEM: 'merchandise.pages.orders.erpImport.lineCodes.unknownItem',
} as const satisfies Record<ErpImportRejectedLineCode, string>;

/** One refused line as staff read it: its code in words, then the ERP's own detail. */
const refusedLineText = (refusal: ErpImportRejectedLine, t: Translate) => {
  const label = t(refusedLineLabelKey[refusal.code]);
  return refusal.detail === undefined ? label : `${label}: ${refusal.detail}`;
};

/** What staff do next: the quantity step when the ERP named the multiple, otherwise the generic step. */
const refusalHintText = (order: Order, refused: readonly ErpImportRejectedLine[], t: Translate) => {
  const quantity = refused.find((line) => line.code === 'QUANTITY_NOT_MULTIPLE' && line.requiredMultiple !== undefined);
  if (quantity === undefined) {
    return t('merchandise.pages.orders.erpImport.hintGeneric');
  }
  const unit = order.lines.find((line) => line.sku === quantity.sku)?.unit ?? 'ks';
  return t('merchandise.pages.orders.erpImport.hintQuantity', { multiple: `${quantity.requiredMultiple} ${unit}` });
};

/** One order: workflow, customer, delivery, lines, totals and audited history; editable until the hand-over. */
export const OrderDetailContent = ({
  brand,
  busy,
  canCleanupDemo,
  canEditOrders,
  canWrite,
  currentPrincipalId,
  customers,
  detail,
  editActionsSlot,
  editing,
  erpReporting,
  onClose,
  onEdited,
  onEditingChange,
  revision,
}: OrderDetailContentProps) => {
  const { language, t } = useModernI18n();
  const taxLabels = useTaxLabels();
  const now = DateTime.nowUnsafe();
  const { movesStock: orderMovesStock, order, products, vat } = detail;
  const pickupBrand = pickupBrandOf(products, brand);
  const { showCleanup, showCustomerConversion, showEdit, storefront } = orderDetailAffordances(
    order,
    customers,
    canWrite,
    canEditOrders,
    canCleanupDemo,
    editing,
  );
  const opportunitySearch =
    order.opportunityId === undefined ? '' : `?opportunityId=${encodeURIComponent(order.opportunityId)}`;
  const opportunityHref = `/${language}/prodej/prilezitosti${opportunitySearch}`;
  const gross = order.pricesIncludeVat === true;
  // Net first: each line's net plus its share of the order's VAT, so the lines, shipping and fee add up to the total.
  const lineGrosses = orderLineGrossesMinor(order);
  // Staff who could edit this order otherwise learn why they cannot: the ERP holds it now.
  const importedByErp = isImportedByErp(order.erpImport) ? order.erpImport : undefined;
  const refusedLines = refusedLinesOf(order);
  const editLockedByErp =
    canEditOrders && !editing && isOrderEditable({ status: order.status }) ? importedByErp : undefined;

  if (editing) {
    return (
      <div className="py-200">
        <OrderEditForm
          actionsSlot={editActionsSlot}
          movesStock={orderMovesStock}
          onCancel={() => onEditingChange(false)}
          onSaved={(message) => {
            onEditingChange(false);
            onEdited(message);
          }}
          order={order}
          pickupBranches={pickupBranchesOf(brand)}
          pickupBrand={pickupBrand}
          products={products}
          revision={revision}
          vat={vat}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-250 py-200">
      <div className="flex flex-wrap items-center gap-100">
        <StatusBadge kind="order" value={order.status} />
        {storefront && (
          <Badge severity="info" size="sm">
            {t('merchandise.ui.storefrontBadge')}
          </Badge>
        )}
        {order.demo === true && (
          <Badge severity="warning" size="sm">
            {t('merchandise.ui.demoBadge')}
          </Badge>
        )}
        {editLockedByErp !== undefined && (
          <span className="ml-auto">
            <StatusText showIcon status="default">
              {t('merchandise.pages.orders.erpImport.editLocked', { documentNumber: editLockedByErp.documentNumber })}
            </StatusText>
          </span>
        )}
        {showEdit && (
          <span className="ml-auto">
            <Button
              appearance="outline"
              disabled={busy}
              icon="icon-[mdi--pencil-outline]"
              onClick={() => onEditingChange(true)}
              severity="secondary"
              size="sm"
            >
              {t('merchandise.pages.orders.detail.editOrder')}
            </Button>
          </span>
        )}
      </div>
      {order.demo === true && (
        <p className={`${surfaceTileClassName} p-150 text-fg-secondary text-sm`}>
          <span className="font-semibold text-fg-primary">{t('merchandise.pages.orders.detail.demoPrefix')} </span>
          {t('merchandise.pages.orders.detail.demoNotice')} {t('merchandise.pages.orders.detail.demoStatusNotice')}
        </p>
      )}
      {showCleanup && (
        <DemoOrderCleanup
          onRemoved={() => {
            onClose();
            onEdited(
              order.demo === true && storefront
                ? t('merchandise.pages.orders.detail.cleanup.removed')
                : t('merchandise.pages.orders.detail.cleanup.cancelled.removed'),
            );
          }}
          order={order}
          revision={revision}
        />
      )}
      {showCustomerConversion && (
        <OrderCustomerButton
          key={order.id}
          onConverted={() => {
            customers.reload();
            onEdited(t('merchandise.pages.orders.detail.conversion.converted'));
          }}
          order={order}
          revision={revision}
        />
      )}
      <WorkflowSteps status={order.status} />
      {order.shipping?.fromMinor !== undefined && order.status !== 'CANCELLED' && (
        <StatusText showIcon status="warning">
          Dopravné TOPTRANS je předběžné. Objednávku lze potvrdit a expedovat až po dohodě se zákazníkem a uložení
          konečného dopravného.
        </StatusText>
      )}
      <OrderParties customers={customers} order={order} pickupBrand={pickupBrand} />
      {renderOrderFields({ brand, erpReporting, now, opportunityHref, order, storefront, t })}
      <SectionCard flush title={t('merchandise.pages.orders.detail.lines')}>
        <Table appearance="line" size="sm">
          <Table.Header>
            <Table.Row>
              <Table.ColumnHeader>{t('merchandise.pages.orders.detail.lineName')}</Table.ColumnHeader>
              <Table.ColumnHeader align="end">{t('merchandise.pages.orders.detail.lineQuantity')}</Table.ColumnHeader>
              <Table.ColumnHeader align="end">
                <span className="whitespace-nowrap">
                  {gross
                    ? t('merchandise.pages.orders.detail.unitPriceGross')
                    : t('merchandise.pages.orders.detail.unitPriceNet')}
                </span>
              </Table.ColumnHeader>
              <Table.ColumnHeader align="end">{t('merchandise.pages.orders.detail.lineVat')}</Table.ColumnHeader>
              <Table.ColumnHeader align="end">{t('merchandise.pages.orders.detail.lineTotal')}</Table.ColumnHeader>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {order.lines.map((line, index) => {
              const refusal = refusalOfSku(refusedLines, line.sku);
              const suffix = line.unit === undefined ? '' : ` ${line.unit}`;
              const quantity = (amount: number) => `${amount.toLocaleString(language, QUANTITY_FORMAT)}${suffix}`;
              const availability = line.availabilityAtOrder;
              return (
                <Table.Row
                  className={refusal === undefined ? undefined : 'bg-danger-light'}
                  data-erp-refused={refusal === undefined ? undefined : refusal.code}
                  key={`${line.productId}|${line.variantId ?? ''}`}
                >
                  <Table.Cell>
                    <div className="flex min-w-0 flex-col">
                      <span className="font-medium">{line.productName}</span>
                      <span className="text-fg-secondary text-xs">
                        {line.variantName === undefined ? line.sku : `${line.variantName} · ${line.sku}`}
                      </span>
                      {availability !== undefined && (
                        <span className="text-fg-secondary text-xs tabular-nums">
                          {t('merchandise.pages.orders.detail.availabilityAtOrder', {
                            backordered: quantity(availability.backordered),
                            inStock: quantity(availability.inStock),
                            total: quantity(availability.inStock + availability.backordered),
                          })}
                        </span>
                      )}
                      {line.cut !== undefined && (
                        <span className="text-fg-secondary text-xs">
                          {line.cut.pieceCount} × {line.cut.cutLengthMm} mm
                        </span>
                      )}
                      {line.customerGroupPrice !== undefined && (
                        <span className="text-fg-secondary text-xs" data-customer-group-price="">
                          {t('merchandise.pages.orders.detail.customerGroupPrice', {
                            price: formatMoney(line.customerGroupPrice.netMinor, orderCurrency(order)),
                          })}
                        </span>
                      )}
                      {refusal !== undefined && (
                        <span data-erp-refusal="">
                          <StatusText showIcon status="error">
                            {refusedLineText(refusal, t)}
                          </StatusText>
                        </span>
                      )}
                    </div>
                  </Table.Cell>
                  <Table.Cell align="end" className="whitespace-nowrap tabular-nums">
                    {quantity(line.quantity)}
                  </Table.Cell>
                  <Table.Cell align="end" className="whitespace-nowrap tabular-nums">
                    {formatMoney(line.unitPriceMinor, orderCurrency(order))}
                  </Table.Cell>
                  <Table.Cell align="end" className="whitespace-nowrap tabular-nums">
                    {taxLabels.line(line.taxClassificationCode, line.vatRate)}
                  </Table.Cell>
                  <Table.Cell align="end" className="whitespace-nowrap tabular-nums">
                    {formatMoney(lineGrosses[index] ?? 0, orderCurrency(order))}
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </Table.Body>
        </Table>
        {refusedLines.length > 0 && (
          <div className="p-200">
            <StatusText showIcon status="error">
              {refusalHintText(order, refusedLines, t)}
            </StatusText>
          </div>
        )}
      </SectionCard>
      <DetailList items={orderTotalsItems(order, t)} />
      {storefront && <OrderEmailDeliveries orderCreatedAt={DateTime.formatIso(order.createdAt)} orderId={order.id} />}
      <SectionCard title={t('merchandise.ui.changeHistory')}>
        <OrderHistory currentPrincipalId={currentPrincipalId} order={order} />
      </SectionCard>
    </div>
  );
};
