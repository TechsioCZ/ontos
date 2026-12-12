import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { WorkforceStateSchema } from '../../shared/apis/records.ts';
import type { WorkforceState } from '../../shared/apis/records.ts';
import { workforceStates } from '../database/schema.ts';

/** The Workforce row of a company: its employees and the revision every change of them advances. */
export interface CompanyWorkforceState {
  readonly legalEntityId: string;
  readonly revision: number;
  readonly state: WorkforceState;
}

/**
 * The Workforce row of the company `transaction` is scoped to, as stored: none while the company never saved an
 * employee. Row security already narrows the table to that company; the filter names it again.
 */
export const loadCompanyWorkforceState = Effect.fn('Workforce.loadCompanyState')(function* loadCompanyWorkforceState(
  transaction: ScopedTransactionExecutor,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return Option.none<CompanyWorkforceState>();
  }
  const [row] = yield* transaction
    .select({ revision: workforceStates.revision, state: workforceStates.state })
    .from(workforceStates)
    .where(and(eq(workforceStates.tenantId, tenantId), eq(workforceStates.legalEntityId, legalEntityId)))
    .limit(1);
  if (row === undefined) {
    return Option.none<CompanyWorkforceState>();
  }
  const state = yield* Schema.decodeUnknownEffect(WorkforceStateSchema)(row.state);
  return Option.some<CompanyWorkforceState>({ legalEntityId, revision: row.revision, state });
});
