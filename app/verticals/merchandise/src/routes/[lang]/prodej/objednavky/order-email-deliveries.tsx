import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
// E-mails sent to the storefront customer for one order (demo e-mail dispatcher, Shell API).
import { formatDateTime, SectionCard } from '@app/admin-ui';
import { listEmailDeliveries } from '@app/email-dispatch/receipt-client';
import { DateTime, Effect, Option, Schedule } from 'effect';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { useEffect, useState } from 'react';
import { deliveryLabel, emailEventLabels, emailStatusVariant } from './order-email-labels.ts';
import type { EmailDeliveryView } from './order-email-labels.ts';

type OrderEmailState =
  | { readonly kind: 'loading' }
  | { readonly cause: Effect.Error<ReturnType<typeof listEmailDeliveries>>; readonly kind: 'unavailable' }
  | {
      readonly deliveries: readonly EmailDeliveryView[];
      readonly kind: 'ready';
      /** When this company's order e-mails started; null: its orders get no e-mails. */
      readonly orderEmailsSince: string | null;
    };

const useOrderEmailDeliveries = (orderId: string): OrderEmailState => {
  const [state, setState] = useState<OrderEmailState>({ kind: 'loading' });
  useEffect(() => {
    const load = listEmailDeliveries({ source: 'akros-order', subjectId: orderId }).pipe(
      Effect.match({
        onFailure: (cause): OrderEmailState => ({ cause, kind: 'unavailable' }),
        onSuccess: ({ deliveries, orderEmailsSince }): OrderEmailState => ({
          deliveries: deliveries.map((delivery) => ({
            ...delivery,
            createdAt: DateTime.formatIso(delivery.createdAt),
            eventAt: DateTime.formatIso(delivery.eventAt),
            eventLabel: Option.getOrNull(delivery.eventLabel),
            reason: Option.getOrNull(delivery.reason),
            sentAt: delivery.sentAt.pipe(Option.map(DateTime.formatIso), Option.getOrNull),
          })),
          kind: 'ready',
          orderEmailsSince: orderEmailsSince.pipe(Option.map(DateTime.formatIso), Option.getOrNull),
        }),
      }),
      Effect.map(setState),
    );
    // Fork each read at the existing four-second cadence; a slow read does not delay the next tick.
    // The enclosing scope interrupts all pending reads when the order changes or this panel unmounts.
    const fiber = Effect.forkScoped(load).pipe(Effect.repeat(Schedule.fixed('4 seconds')), Effect.scoped, (input) =>
      browserRuntime.runFork(input),
    );
    return () => {
      fiber.interruptUnsafe();
    };
  }, [orderId]);
  return state;
};

/** Why the order has no e-mail: none sent yet, its company sends none, or it predates its company's order e-mails. */
const noDeliveryKey = (orderEmailsSince: string | null, orderCreatedAt: string) => {
  if (orderEmailsSince === null) {
    return 'merchandise.pages.orders.detail.emails.notSent';
  }
  return DateTime.toEpochMillis(DateTime.makeUnsafe(orderCreatedAt)) <
    DateTime.toEpochMillis(DateTime.makeUnsafe(orderEmailsSince))
    ? 'merchandise.pages.orders.detail.emails.beforeStart'
    : 'merchandise.pages.orders.detail.emails.noneYet';
};

export const OrderEmailDeliveries = ({
  orderCreatedAt,
  orderId,
}: {
  readonly orderCreatedAt: string;
  readonly orderId: string;
}) => {
  const { t } = useModernI18n();
  const state = useOrderEmailDeliveries(orderId);
  return (
    <SectionCard title={t('merchandise.ui.customerEmails')}>
      {state.kind === 'loading' && (
        <p className="text-fg-secondary text-sm">{t('merchandise.pages.orders.detail.emails.loading')}</p>
      )}
      {state.kind === 'unavailable' && (
        <p className="text-fg-secondary text-sm">{t('merchandise.pages.orders.detail.emails.unavailable')}</p>
      )}
      {state.kind === 'ready' && state.deliveries.length === 0 && (
        <p className="text-fg-secondary text-sm">
          {t(noDeliveryKey(state.orderEmailsSince, orderCreatedAt), {
            since: state.orderEmailsSince === null ? '' : formatDateTime(state.orderEmailsSince),
          })}
        </p>
      )}
      {state.kind === 'ready' && state.deliveries.length > 0 && (
        <ul className="flex flex-col divide-y divide-border-primary text-sm">
          {state.deliveries.map((delivery) => (
            <li className="flex flex-wrap items-center gap-150 py-100" key={delivery.event}>
              <span className="font-medium">{delivery.eventLabel ?? emailEventLabels[delivery.event]}</span>
              <Badge severity={emailStatusVariant[delivery.status]} size="sm">
                {deliveryLabel(delivery, (iso) => formatDateTime(iso))}
              </Badge>
              {delivery.reason !== null && (
                <span className="text-fg-secondary">
                  {t(`merchandise.pages.orders.detail.emails.reason.${delivery.reason}`)}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
};
