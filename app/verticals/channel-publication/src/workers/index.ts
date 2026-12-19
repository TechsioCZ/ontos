import type { AnyOutboxWorkerRegistration } from '@app/core-runtime';

// <generated-outbox-worker-imports>
import { buildRevisionWorker } from './build-revision.worker.ts';
import { confirmWithdrawalWorker } from './confirm-withdrawal.worker.ts';
// </generated-outbox-worker-imports>

export const outboxWorkers = Object.freeze([
  // <generated-outbox-worker-registrations>
  buildRevisionWorker,
  confirmWithdrawalWorker,
  // </generated-outbox-worker-registrations>
]) satisfies readonly AnyOutboxWorkerRegistration[];
