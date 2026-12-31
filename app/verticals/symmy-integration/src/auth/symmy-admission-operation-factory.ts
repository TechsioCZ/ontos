import { OperationContextUnavailable, preparedFactsChanged } from '@app/core-runtime';
import type {
  ActionServiceFactory,
  ActionTenantLockPreparation,
  OperationalScope,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { Context, Effect, Option } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { confirmSymmyJobAdmission, prepareSymmyJobAdmission } from '../persistence/symmy-job-store.ts';
import type { PreparedSymmyJobAdmission, SymmyJobAdmissionRequest } from '../persistence/symmy-job-store.ts';
import { writeSymmyJobStaffEntry, writeSymmySyncAdmissionStaffEntry } from '../services/symmy-staff-index.service.ts';
import type { SymmyStaffIndexWriteFailure } from '../services/symmy-staff-index.service.ts';
import { symmyJobOperationFactory } from './symmy-job-operation-factory.ts';
import type { SymmyJobOperationServices } from './symmy-job-operation-factory.ts';

type AdmissionRequirements = SecureRandom.SecureRandom | CoreSearchStaffWriters;

/** What the admitting Actions also hold: the staff search entry of the record they admitted, written in their transaction. */
export interface SymmyAdmissionOperationServices extends SymmyJobOperationServices {
  readonly indexAdmission: (admissionId: string) => Effect.Effect<void, SymmyStaffIndexWriteFailure>;
  readonly indexJob: (jobId: string) => Effect.Effect<void, SymmyStaffIndexWriteFailure>;
  /** The admission of this very payload, worked out before the Tenant lock and confirmed under it. */
  readonly prepared?: PreparedSymmyJobAdmission;
}

/**
 * The admitting Actions' services: the job services and the writers composition binds to this transaction, so a job
 * or synchronous admission and its staff search entry commit or roll back together.
 */
const symmyAdmissionOperationFactory = Effect.fn('SymmyAdmission.services')(function* admissionServices(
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

/** The services of the admitting Actions: they also require the staff writers the Action runtime provides. */
export const symmyAdmissionServices: ActionServiceFactory<SymmyAdmissionOperationServices, AdmissionRequirements> =
  symmyAdmissionOperationFactory;

const admissionUnavailable = (cause: unknown) =>
  Object.defineProperty(
    new OperationContextUnavailable({
      code: 'operation_context_unavailable',
      reason: 'The integration job could not be prepared',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

/** Plans the job before the Tenant lock; under it the services only confirm that its route is still the row it read. */
export const prepareSymmyJobAdmissionServices = (
  payload: SymmyJobAdmissionRequest,
): Effect.Effect<ActionServiceFactory<SymmyAdmissionOperationServices, AdmissionRequirements>> => {
  const beforeTenantLock: ActionTenantLockPreparation<SymmyAdmissionOperationServices, AdmissionRequirements> =
    Effect.fn('SymmyAdmission.prepareBeforeTenantLock')(function* prepareBeforeTenantLock(reader, scope) {
      const admission = yield* prepareSymmyJobAdmission(reader, scope, payload).pipe(
        Effect.mapError(admissionUnavailable),
      );
      if (Option.isNone(admission)) {
        return symmyAdmissionOperationFactory;
      }
      const prepared = admission.value;
      return Effect.fn('SymmyAdmission.confirmedServices')(function* confirmedServices(
        transaction: ScopedTransactionExecutor,
        lockedScope: OperationalScope,
      ) {
        if (!(yield* confirmSymmyJobAdmission(transaction, prepared).pipe(Effect.mapError(admissionUnavailable)))) {
          return yield* preparedFactsChanged();
        }
        return { ...(yield* symmyAdmissionOperationFactory(transaction, lockedScope)), prepared };
      });
    });
  return Effect.succeed(
    Object.assign(
      (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
        symmyAdmissionOperationFactory(transaction, scope),
      { beforeTenantLock },
    ),
  );
};
