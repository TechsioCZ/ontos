import { OperationContextUnavailable, ReadHandlerUnavailable } from '@app/core-runtime';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { Effect } from 'effect';

import { crmRecordSelectorOf } from '../../shared/domain/access.ts';
import type { CrmGrants } from '../../shared/domain/access.ts';
import { finishCrmRecords, persistenceService } from '../services/persistence.service.ts';

type Services = Effect.Success<ReturnType<typeof persistenceService>>;

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'CRM records are unavailable' }),
    'cause',
    { configurable: false, enumerable: false, value: cause, writable: false },
  );

export const crmListServices: ReadServiceFactory<Services> = (transaction, scope) =>
  persistenceService(transaction, { scope }).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'CRM services are temporarily unavailable',
        }),
        'cause',
        { configurable: false, enumerable: false, value: cause, writable: false },
      ),
    ),
  );

/**
 * The CRM reach a list read's own row predicate stands for (`crmRecordSelectorOf`): all clients, the clients the
 * caller's salesperson owns, or none. The read only lists, so it decides no write and no reassignment.
 */
const listGrants = (listAccess: ListAccessPredicate | undefined, scope: OperationalScope): CrmGrants => {
  const readSelector = listAccess === undefined ? undefined : crmRecordSelectorOf(listAccess, scope.principalId);
  return readSelector === undefined ? { assign: false, write: false } : { assign: false, readSelector, write: false };
};

/** The records of the company's CRM document the caller's reach admits, exactly as the CRM records read projects them. */
export const listedCrmState = (
  listAccess: ListAccessPredicate | undefined,
  scope: OperationalScope,
  services: Services,
) => {
  const grants = listGrants(listAccess, scope);
  return services.loadRecords(grants).pipe(
    Effect.flatMap((loaded) => finishCrmRecords({}, loaded, grants, scope)),
    Effect.map(({ state }) => state),
    Effect.mapError(unavailable),
  );
};
