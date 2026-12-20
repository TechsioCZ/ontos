import { expect, it } from 'effect-rstest';

import { outboxWorkers } from '../../src/workers/index.ts';
import { runSearchProjectionWorkWorker } from '../../src/workers/run-search-projection-work.worker.ts';

const runnerKey = 'commerce.search.run-search-projection-work';

it('registers exactly one projection runner and distinct observer identities', () => {
  const runners = outboxWorkers.filter(({ descriptor }) => descriptor.workerKey === runnerKey);
  expect(runners).toEqual([runSearchProjectionWorkWorker]);
  expect(runSearchProjectionWorkWorker.descriptor).toMatchObject({
    consumerModuleKey: 'commerce.search',
    legalEntityScope: 'required',
    producerModuleKey: 'commerce.search',
    topic: 'commerce.search.projection-work-requested.v1',
    workerKey: runnerKey,
  });
  const observerKeys = outboxWorkers
    .filter(({ descriptor }) => descriptor.workerKey !== runnerKey)
    .map(({ descriptor }) => descriptor.workerKey);
  expect(observerKeys.every((key) => key.startsWith('commerce.search.observe-'))).toBe(true);
  expect(observerKeys.length).toBeGreaterThan(0);
  expect(new Set(observerKeys).size).toBe(observerKeys.length);
});
