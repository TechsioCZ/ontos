import { sql } from 'drizzle-orm';
import { Effect } from 'effect';

import type { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';

/** Child rows first, so one Tenant's native source Prices can be removed from a shared disposable database. */
const priceSourceTables = [
  'price_fee_action_result_receipts',
  'price_fee_action_invocation_claims',
  'price_source_assertion_deliveries',
  'price_source_assertions',
  'price_invocation_receipts',
  'price_schedule_acknowledgements',
  'price_schedule_heads',
  'price_schedule_entries',
  'price_schedule_revisions',
  'price_revisions',
  'quantity_tier_set_heads',
  'quantity_tier_set_revisions',
  'quantity_tier_set_roots',
  'price_candidate_set_heads',
  'price_candidate_set_revisions',
  'price_candidate_set_roots',
  'prices',
] as const;

export const deletePriceSourceRows = (admin: TestDatabaseFromClient<typeof coreRelations>, tenantId: string) =>
  admin.transaction((transaction) =>
    Effect.forEach(
      priceSourceTables,
      (table) =>
        transaction.execute(sql`delete from pricing.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid`),
      { concurrency: 1, discard: true },
    ),
  );
