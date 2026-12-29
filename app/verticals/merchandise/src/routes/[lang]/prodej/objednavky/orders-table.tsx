import type { UseModernI18nReturn } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import type { ColumnDef, DataTableTranslations } from '@techsio/ui-kit/organisms/data-table';
import { formatDateTime, formatNumber, StatusBadge, dataTableRowLabels } from '@app/admin-ui';
import { DateTime } from 'effect';
import type { StaffOrder } from '../../../../../shared/apis/records.ts';
import { TagsCell } from '../../../../list-cells.tsx';
import { formatOrderTotal } from '../../../../list-format.ts';
import { orderCurrency } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { TagsOf } from '../../../../tags/subject-tags.ts';
import type { CustomerDirectory } from './customers-directory.ts';
import { orderCustomerName, pendingFreight } from './order-eshop.ts';
import { OrderErpImportBadge } from './order-erp-import-badge.tsx';

type Translate = UseModernI18nReturn['t'];

const key = (path: string) => `merchandise.pages.orders.${path}`;

/**
 * Order table columns: seven, fixed widths. The source opportunity lives in the detail dialog. A role that may not
 * read tags (`tagsOf` is `null`) gets six, without Štítky. A company whose ERP integrator reports imports gets ERP.
 */
export const ordersColumns = (
  t: Translate,
  customers: CustomerDirectory,
  tagsOf: TagsOf,
  erpReporting: boolean,
): ColumnDef<StaffOrder>[] => [
  {
    accessorKey: 'number',
    cell: (info) => <span className="whitespace-nowrap font-medium">{info.getValue<string>()}</span>,
    header: t(key('columns.number')),
    meta: { type: 'string', width: 140 },
  },
  {
    accessorFn: (order) => orderCustomerName(order, customers) ?? '',
    cell: (info) => {
      const name = info.getValue<string>();
      const storefront = info.row.original.channel === 'STOREFRONT';
      return (
        <span className="flex min-w-0 items-center gap-100">
          {name === '' ? (
            <span className="text-fg-secondary">{t(key('customers.unknown'))}</span>
          ) : (
            <span className="truncate">{name}</span>
          )}
          {storefront && (
            <Badge severity="warning" size="sm">
              E-shop DEMO
            </Badge>
          )}
          {info.row.original.market !== undefined && (
            <Badge appearance="outline" severity="neutral" size="sm">
              {info.row.original.market.marketCode}
            </Badge>
          )}
        </span>
      );
    },
    header: t(key('columns.customer')),
    id: 'customer',
    meta: { type: 'string', width: 280 },
  },
  {
    accessorFn: (order) => DateTime.formatIso(order.createdAt),
    cell: (info) => <span className="whitespace-nowrap tabular-nums">{formatDateTime(info.getValue<string>())}</span>,
    header: t(key('columns.createdAt')),
    id: 'createdAt',
    meta: { type: 'date', width: 150 },
  },
  {
    accessorFn: (order) => order.lines.length,
    cell: (info) => <span className="tabular-nums">{formatNumber(info.getValue<number>())}</span>,
    header: t(key('columns.lines')),
    id: 'lines',
    meta: { align: 'end', type: 'number', width: 80 },
  },
  {
    accessorKey: 'totalMinor',
    cell: (info) => {
      const order = info.row.original;
      const estimate = pendingFreight(order);
      const amount = formatOrderTotal(info.getValue<number>(), orderCurrency(order));
      return estimate === undefined ? (
        <span className="whitespace-nowrap tabular-nums">{amount}</span>
      ) : (
        <span className="flex flex-col items-end tabular-nums">
          <span>{amount} bez dopravy</span>
          <span className="text-fg-secondary text-xs">Doprava {estimate} · předběžně</span>
        </span>
      );
    },
    header: t(key('columns.total')),
    meta: { align: 'end', type: 'number', width: 140 },
  },
  {
    accessorKey: 'status',
    cell: (info) => (
      <span className="flex flex-col items-start gap-50 whitespace-nowrap">
        <StatusBadge kind="order" value={info.getValue<string>()} />
        {info.row.original.paymentsForReview !== undefined && (
          <Badge severity="warning" size="sm">
            {t(key('detail.checkPayment'))}
          </Badge>
        )}
        {info.row.original.paymentsAfterCancellation !== undefined && (
          <Badge severity="warning" size="sm">
            {t(key('detail.refundReview'))}
          </Badge>
        )}
      </span>
    ),
    header: t(key('columns.status')),
    meta: { type: 'string', width: 190 },
  },
  ...(erpReporting
    ? [
        {
          cell: (info) => (
            <span className="whitespace-nowrap">
              <OrderErpImportBadge erpReporting order={info.row.original} />
            </span>
          ),
          enableSorting: false,
          header: t(key('columns.erpImport')),
          id: 'erpImport',
          meta: { width: 170 },
        } satisfies ColumnDef<StaffOrder>,
      ]
    : []),
  ...(tagsOf === null
    ? []
    : [
        {
          cell: (info) => <TagsCell tags={tagsOf(info.row.original.id)} />,
          enableSorting: false,
          header: t(key('columns.tags')),
          id: 'tags',
          meta: { width: 190 },
        } satisfies ColumnDef<StaffOrder>,
      ]),
];

export const ordersTranslations = (t: Translate): DataTableTranslations => ({
  ...dataTableRowLabels,
  actionsLabel: t(key('table.actionsLabel')),
  clearSearchLabel: t(key('table.clearSearchLabel')),
  columnsLabel: t(key('table.columnsLabel')),
  editingLabel: t(key('table.editingLabel')),
  emptyDescription: t(key('table.emptyDescription')),
  emptyTitle: t(key('table.emptyTitle')),
  filtersLabel: t(key('table.filtersLabel')),
  loadingLabel: t(key('table.loadingLabel')),
  pageSizeLabel: t(key('table.pageSizeLabel')),
  rangeLabel: ({ end, start, total }) => t(key('table.range'), { end, start, total }),
  requiredLabel: t(key('table.requiredLabel')),
  searchButtonLabel: t(key('table.searchButtonLabel')),
  searchLabel: t(key('table.searchLabel')),
  searchPlaceholder: t(key('table.searchPlaceholder')),
  selectAllLabel: t(key('table.selectAllLabel')),
  selectionLabel: t(key('table.selectionLabel')),
});
