import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Match, Option } from 'effect';
import type { Order } from '../../../../../shared/apis/records.ts';
import { orderWaitsForErp } from './order-erp-import.ts';

const key = (path: string) => `merchandise.pages.orders.${path}`;

/** The list's ERP column: the document, a refusal, or waiting once the company's integrator reports imports. */
export const OrderErpImportBadge = ({
  erpReporting,
  order,
}: {
  readonly erpReporting: boolean;
  readonly order: Order;
}) => {
  const { t } = useModernI18n();
  return Option.match(Option.fromUndefinedOr(order.erpImport), {
    onNone: () =>
      orderWaitsForErp(order, erpReporting) ? (
        <Badge appearance="outline" severity="neutral" size="sm">
          {t(key('erpImport.waiting'))}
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
