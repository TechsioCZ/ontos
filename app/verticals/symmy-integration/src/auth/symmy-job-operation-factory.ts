import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { readScopedAdmittedWorkload, readScopedGatewayPrincipalKind } from '@app/core-runtime/access/enforcement';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { Context, Effect } from 'effect';

import { symmyJobStoreFactory } from '../persistence/symmy-job-store.ts';
import { symmyRouteContextWorkloads } from '../../shared/domain/symmy-route-original-workloads.ts';
import { writeSymmyJobStaffEntry, writeSymmySyncAdmissionStaffEntry } from '../services/symmy-staff-index.service.ts';
import type { SymmyStaffIndexWriteFailure } from '../services/symmy-staff-index.service.ts';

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

/** What the admitting Actions also hold: the staff search entry of the record they admitted, written in their transaction. */
export interface SymmyAdmissionOperationServices extends SymmyJobOperationServices {
  readonly indexAdmission: (admissionId: string) => Effect.Effect<void, SymmyStaffIndexWriteFailure>;
  readonly indexJob: (jobId: string) => Effect.Effect<void, SymmyStaffIndexWriteFailure>;
}

/**
 * The admitting Actions' services: the job services and the writers composition binds to this transaction, so a job
 * or synchronous admission and its staff search entry commit or roll back together.
 */
export const symmyAdmissionOperationFactory = Effect.fn('SymmyAdmission.services')(function* admissionServices(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
): Effect.fn.Return<SymmyAdmissionOperationServices, never, CoreSearchStaffWriters> {
  const services = yield* symmyJobOperationFactory(transaction, scope);
  const writers = Context.make(CoreSearchStaffWriters, yield* CoreSearchStaffWriters);
  return {
    ...services,
    indexAdmission: (admissionId: string) =>
      writeSymmySyncAdmissionStaffEntry(transaction, scope, admissionId).pipe(
        Effect.asVoid,
        Effect.provideContext(writers),
      ),
    indexJob: (jobId: string) =>
      writeSymmyJobStaffEntry(transaction, scope, jobId).pipe(Effect.asVoid, Effect.provideContext(writers)),
  };
});
