// Who an order bills and who receives its goods where: two labelled blocks, side by side from `md`, stacked below.
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { formatMoney, surfaceTileClassName } from '@app/admin-ui';
import { orderCurrency } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { OrderAddress } from '@app/merchandise-storefront-contracts/merchandise-model';
import { DateTime } from 'effect';
import type { ReactNode } from 'react';
import type { Order } from '../../../../../shared/apis/records.ts';
import type { CustomerDirectory } from './customers-directory.ts';
import { orderCustomerName, pendingFreight } from './order-eshop.ts';

const key = (path: string) => `merchandise.pages.orders.detail.${path}`;

const deliveryInstruction = (together: boolean) => key(together ? 'shipTogether' : 'partialDelivery');

interface PartyRow {
  readonly label: string;
  readonly value: string | undefined;
}

const addressLine = (address: OrderAddress): string =>
  [address.street, `${address.postalCode} ${address.city}`, address.country]
    .filter((part) => part !== undefined)
    .join(', ');

const sameAddress = (left: OrderAddress, right: OrderAddress): boolean =>
  addressLine(left).replaceAll(/\s+/gu, ' ').toLowerCase() ===
  addressLine(right).replaceAll(/\s+/gu, ' ').toLowerCase();

/** The shipping method with its gross price; seeded pickup orders of an imported catalog name the company's own point. */
const shippingLine = (order: Order, pickupBrand: string | undefined): string | undefined => {
  const { shipping } = order;
  if (shipping === undefined) {
    return undefined;
  }
  const label = pickupBrand === undefined ? shipping.label : shipping.label.replace('Kavárna Doma, Brno', pickupBrand);
  return `${label} · ${pendingFreight(order) ?? formatMoney(shipping.priceMinor, orderCurrency(order))}`;
};

const PartyBlock = ({
  badge,
  rows,
  title,
}: {
  readonly badge?: ReactNode;
  readonly rows: readonly PartyRow[];
  readonly title: string;
}) => (
  <section className={`${surfaceTileClassName} flex min-w-0 flex-col gap-100 p-150`}>
    <div className="flex flex-wrap items-center gap-100">
      <h3 className="font-semibold text-sm">{title}</h3>
      {badge}
    </div>
    <dl className="grid grid-cols-[auto_1fr] gap-x-150 gap-y-50 text-sm">
      {rows.flatMap((row) =>
        row.value === undefined || row.value === ''
          ? []
          : [
              <div className="contents" key={row.label}>
                <dt className="text-fg-secondary">{row.label}</dt>
                <dd className="min-w-0 wrap-anywhere">{row.value}</dd>
              </div>,
            ],
      )}
    </dl>
  </section>
);

const parcelWarning = (order: Order, details: string) => {
  if (order.shipping?.requiresReview !== true) {
    return '';
  }
  return order.shipping.method === 'TOPTRANS' ? 'Ověřte rozměry a hmotnost zásilky před předáním dopravci.' : details;
};

/**
 * Billing (the customer, company, IČO, DIČ, address, e-mail and phone) and delivery (the recipient, phone, address and
 * shipping). A delivery to the billing address says so.
 */
export const OrderParties = ({
  customers,
  order,
  pickupBrand,
}: {
  readonly customers: CustomerDirectory;
  readonly order: Order;
  readonly pickupBrand: string | undefined;
}) => {
  const { t } = useModernI18n();
  const { billingAddress, billingCompany, contact, deliveryAddress, deliveryRecipient } = order;
  const recipient =
    deliveryRecipient === undefined ? undefined : `${deliveryRecipient.firstName} ${deliveryRecipient.lastName}`;
  const shipping = shippingLine(order, pickupBrand);
  const hasDelivery = deliveryAddress !== undefined || recipient !== undefined || shipping !== undefined;
  return (
    // Side by side once the page or side panel is 36rem wide, whatever the viewport.
    <div className="@container">
      <div className="grid grid-cols-1 gap-150 @min-[36rem]:grid-cols-2">
        <PartyBlock
          rows={[
            {
              label: t(key('customer')),
              value: orderCustomerName(order, customers) ?? t('merchandise.pages.orders.customers.unknown'),
            },
            { label: t(key('company')), value: billingCompany?.name },
            { label: t(key('ico')), value: billingCompany?.ico },
            { label: t(key('dic')), value: billingCompany?.dic },
            {
              label: 'VIES',
              value:
                order.vies === undefined
                  ? undefined
                  : `${t(key(order.vies.status === 'VALID' ? 'viesValid' : 'viesUnavailable'))} · ${DateTime.formatIso(order.vies.checkedAt)}`,
            },
            { label: t(key('address')), value: billingAddress === undefined ? undefined : addressLine(billingAddress) },
            { label: t('merchandise.ui.email'), value: contact?.email },
            { label: t('merchandise.ui.phone'), value: contact?.phone },
          ]}
          title={t(key('billing'))}
        />
        {hasDelivery && (
          <PartyBlock
            badge={
              billingAddress !== undefined &&
              deliveryAddress !== undefined &&
              sameAddress(billingAddress, deliveryAddress) && (
                <Badge appearance="outline" severity="neutral" size="sm">
                  {t(key('sameAsBilling'))}
                </Badge>
              )
            }
            rows={[
              { label: t(key('recipient')), value: recipient },
              { label: t('merchandise.ui.phone'), value: deliveryRecipient?.phone },
              {
                label: t(key('address')),
                value: deliveryAddress === undefined ? undefined : addressLine(deliveryAddress),
              },
              { label: t('merchandise.ui.shipping'), value: shipping },
              {
                label: t(key('deliveryInstruction')),
                value: order.shipTogether === undefined ? undefined : t(deliveryInstruction(order.shipTogether)),
              },
              {
                label: t(key('parcelReview')),
                value: parcelWarning(order, t(key('parcelReviewDetails'))),
              },
            ]}
            title={t(key('delivery'))}
          />
        )}
      </div>
    </div>
  );
};
