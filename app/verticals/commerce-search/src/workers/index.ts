import type { AnyOutboxWorkerRegistration } from '@app/core-runtime';

// <generated-outbox-worker-imports>
import { rebuildProductTitleProjectionWorkerWorker } from './rebuild-product-title-projection-worker.worker.ts';
import { runSearchProjectionWorkWorker } from './run-search-projection-work.worker.ts';
// </generated-outbox-worker-imports>

export const outboxWorkers = Object.freeze([
  // <generated-outbox-worker-registrations>
  rebuildProductTitleProjectionWorkerWorker,
  runSearchProjectionWorkWorker,
  // </generated-outbox-worker-registrations>
]) satisfies readonly AnyOutboxWorkerRegistration[];
