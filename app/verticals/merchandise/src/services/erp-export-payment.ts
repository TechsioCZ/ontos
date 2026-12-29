import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { comgateTransactionId } from '../../shared/domain/erp-export-payment.ts';

/** Match paymentAllowsErpExport before counting or paging. A missing gateway fact never confirms a card. */
export const paymentAllowsErpExportSql = (document: SQL): SQL => sql`(
  ${document} #>> '{payment,method}' is distinct from 'ONLINE_GATEWAY'
  or (
    ${document} #>> '{payment,status}' = 'PAID'
    and ${document} #>> '{payment,provider}' = 'COMGATE'
    and (${document} #>> '{payment,providerRef}') collate "C" ~ ${comgateTransactionId.source}
  ) is true
)`;
