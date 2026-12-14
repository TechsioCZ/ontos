import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { TaggingStateSchema } from '../../shared/apis/records.ts';
import type { TaggingState } from '../../shared/apis/records.ts';
import { taggingStates } from '../database/schema.ts';

/** The Tagging row of a company: its tags and assignments and the revision every change of them advances. */
export interface CompanyTaggingState {
  readonly legalEntityId: string;
  readonly revision: number;
  readonly state: TaggingState;
}

/**
 * The Tagging row of the company `transaction` is scoped to, as stored: none while the company never saved a tag.
 * Row security already narrows the table to that company; the filter names it again.
 */
export const loadCompanyTaggingState = Effect.fn('Tagging.loadCompanyState')(function* loadCompanyTaggingState(
  transaction: ScopedTransactionExecutor,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return Option.none<CompanyTaggingState>();
  }
  const [row] = yield* transaction
    .select({ revision: taggingStates.revision, state: taggingStates.state })
    .from(taggingStates)
    .where(and(eq(taggingStates.tenantId, tenantId), eq(taggingStates.legalEntityId, legalEntityId)))
    .limit(1);
  if (row === undefined) {
    return Option.none<CompanyTaggingState>();
  }
  const state = yield* Schema.decodeUnknownEffect(TaggingStateSchema)(row.state);
  return Option.some<CompanyTaggingState>({ legalEntityId, revision: row.revision, state });
});
