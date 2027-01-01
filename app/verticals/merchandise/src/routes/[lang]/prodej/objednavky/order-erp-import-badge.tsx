import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { DateTime, Match, Option } from 'effect';
import type { StaffOrder } from '../../../../../shared/apis/records.ts';
import {
  erpWaitAge,
  erpWaitAgeText,
  orderErpOverdue,
  orderNotApprovedForErp,
  orderWaitsForErp,
} from './order-erp-import.ts';

const key = (path: string) => `merchandise.pages.orders.${path}`;

const notApprovedBadge = (label: string) => (
  <Badge appearance="outline" severity="neutral" size="sm">
    {label}
  </Badge>
);

/**
 * The list's ERP column: the document, a refusal, or waiting with its age once the company's integrator reports
 * imports. A wait longer than `ERP_IMPORT_OVERDUE_AFTER` reads as danger. An order the ERP export allowlist keeps back says
 * so instead of waiting.
 */
export const OrderErpImportBadge = ({
  erpReporting,
  order,
}: {
  readonly erpReporting: boolean;
  readonly order: StaffOrder;
}) => {
  const { t } = useModernI18n();
  if (orderNotApprovedForErp(order)) {
    return notApprovedBadge(t(key('erpImport.notApproved')));
  }
  // The age is as of this render: it moves when the list renders again (a reload, a filter, a page).
  const now = DateTime.nowUnsafe();
  const overdue = orderErpOverdue(order, erpReporting, now);
  return Option.match(Option.fromUndefinedOr(order.erpImport), {
    onNone: () =>
      orderWaitsForErp(order, erpReporting) ? (
        <Badge appearance={overdue ? 'solid' : 'outline'} severity={overdue ? 'danger' : 'neutral'} size="sm">
          {t(key('erpImport.waitingFor'), { age: erpWaitAgeText(erpWaitAge(order, now)) })}
        </Badge>
      ) : null,
    onSome: (report) =>
      Match.value(report).pipe(
        Match.tag('Imported', ({ documentNumber }) => (
          <Badge severity="success" size="sm">
            {t(key('erpImport.imported'), { documentNumber })}
          </Badge>
        )),
        Match.tag('Rejected', () => (
          <Badge severity="danger" size="sm">
            {t(key('erpImport.rejected'))}
          </Badge>
        )),
        Match.exhaustive,
      ),
  });
};
