import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { readScopedAdmittedWorkload, readScopedGatewayPrincipalKind } from '@app/core-runtime/access/enforcement';
import { Effect } from 'effect';

import { symmyJobStoreFactory } from '../persistence/symmy-job-store.ts';
import { symmyRouteContextWorkloads } from '../../shared/domain/symmy-route-original-workloads.ts';

export interface SymmyJobOperationServices extends Effect.Success<ReturnType<typeof symmyJobStoreFactory>> {
  readonly readPrincipalKind: () => ReturnType<typeof readScopedGatewayPrincipalKind>;
  readonly readRouteWorkload: (
    routeKey: string,
  ) => Effect.Effect<boolean, Effect.Error<ReturnType<typeof readScopedAdmittedWorkload>>>;
}

/** The business store and exact current Core actor are both read inside this operation's scope. */
export const symmyJobOperationFactory = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
): Effect.Effect<SymmyJobOperationServices> =>
  symmyJobStoreFactory(transaction, scope).pipe(
    Effect.map((store) => ({
      ...store,
      readPrincipalKind: () => readScopedGatewayPrincipalKind(transaction, scope),
      readRouteWorkload: (routeKey: string) =>
        Effect.forEach(
          symmyRouteContextWorkloads(routeKey) ?? [],
          (workloadKey) => readScopedAdmittedWorkload(transaction, scope, workloadKey),
          { concurrency: 1 },
        ).pipe(Effect.map((selected) => selected.some(Boolean))),
    })),
  );
