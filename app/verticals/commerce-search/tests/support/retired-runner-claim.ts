/**
 * The runner claim exactly as the Search release before the claim fence calls it: e370ba99fc, whose Commerce Search
 * is byte-identical to 0cda174960. Copied, never imported, so a later change of this module cannot move it.
 */
import { defineScopedRoutine } from '@app/core-runtime';
import { Schema } from 'effect';

/** e370ba99fc app/verticals/commerce-search/src/projection/run/routines.sql.ts:3-6, 8-18 and 165-169. */
export const retiredClaimRoutine = {
  name: 'commerce_search_claim_runner_lease',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'integer' },
  ],
  result: 'applied boolean',
  routineKey: 'projection.claim_runner_lease',
} as const;

/** e370ba99fc .../projection/run/run-state.ts:25-39, 41 and 162: the scoped definition and its row decoder. */
export const retiredClaimDefinition = defineScopedRoutine({
  name: retiredClaimRoutine.name,
  ownerModuleKey: 'commerce.search',
  parameters: retiredClaimRoutine.parameters,
  resultSchema: Schema.Struct({ applied: Schema.Literal(true) }),
  routineKey: retiredClaimRoutine.routineKey,
  schema: 'commerce_search',
});

/**
 * e370ba99fc .../projection/runner/store.ts:23-25: exactly one row is a granted lease. Not granted, the turn ends at
 * once (runner/run.ts:415-418 answers null, 438-440 Option.none(), 471-474 Effect.void) and the Outbox settles the
 * delivery as done: no retry, no failure, no deferral.
 */
export const retiredClaimGranted = (rows: readonly unknown[]) => rows.length === 1;
