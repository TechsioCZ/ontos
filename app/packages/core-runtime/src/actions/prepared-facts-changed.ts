import { OperationContextUnavailable } from '../operations/errors.ts';

const PREPARED_FACTS_CHANGED_REASON = 'What the Action prepared changed before it held the Tenant lock';

/** How often one request prepares again after a concurrent write moved what it had prepared. */
export const PREPARED_FACTS_RESTARTS = 3;

/**
 * An owner's answer under the Tenant lock when a fact its `beforeTenantLock` preparation relied on moved meanwhile.
 * Nothing was written yet. Core starts the Action over; the last attempt answers this retryable 503.
 */
export const preparedFactsChanged = () =>
  new OperationContextUnavailable({ code: 'operation_context_unavailable', reason: PREPARED_FACTS_CHANGED_REASON });

export const isPreparedFactsChanged = (failure: OperationContextUnavailable): boolean =>
  failure.reason === PREPARED_FACTS_CHANGED_REASON;
