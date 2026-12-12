import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { WorkStateSchema } from '../../shared/apis/records.ts';
import type { WorkState } from '../../shared/apis/records.ts';
import { workStates } from '../database/schema.ts';

/** The Work row of a company: its state and the revision every change of it advances. */
export interface CompanyWorkState {
  readonly legalEntityId: string;
  readonly revision: number;
  readonly state: WorkState;
}

/**
 * The Work row of the company `transaction` is scoped to, as stored: none while the company never saved Work. Row
 * security already narrows the table to that company; the filter names it again so a tenant-wide session reads none.
 */
export const loadCompanyWorkState = Effect.fn('Work.loadCompanyWorkState')(function* loadCompanyWorkState(
  transaction: ScopedTransactionExecutor,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return Option.none<CompanyWorkState>();
  }
  const [row] = yield* transaction
    .select({ revision: workStates.revision, state: workStates.state })
    .from(workStates)
    .where(and(eq(workStates.tenantId, tenantId), eq(workStates.legalEntityId, legalEntityId)))
    .limit(1);
  if (row === undefined) {
    return Option.none<CompanyWorkState>();
  }
  const state = yield* Schema.decodeUnknownEffect(WorkStateSchema)(row.state);
  return Option.some<CompanyWorkState>({ legalEntityId, revision: row.revision, state });
});
