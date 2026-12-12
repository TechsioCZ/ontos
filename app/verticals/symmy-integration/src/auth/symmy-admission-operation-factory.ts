import type { ActionServiceFactory, OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { Context, Effect } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { writeSymmyJobStaffEntry, writeSymmySyncAdmissionStaffEntry } from '../services/symmy-staff-index.service.ts';
import type { SymmyStaffIndexWriteFailure } from '../services/symmy-staff-index.service.ts';
import { symmyJobOperationFactory } from './symmy-job-operation-factory.ts';
import type { SymmyJobOperationServices } from './symmy-job-operation-factory.ts';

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

/** The services of the job-admitting Action: they also require the staff writers the Action runtime provides. */
export const symmyJobAdmissionServices: ActionServiceFactory<
  SymmyAdmissionOperationServices,
  SecureRandom.SecureRandom | CoreSearchStaffWriters
> = symmyAdmissionOperationFactory;
