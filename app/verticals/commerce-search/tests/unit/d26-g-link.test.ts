import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'effect-rstest';

import { outboxWorkers } from '../../src/workers/index.ts';
import { runSearchProjectionWorkWorker } from '../../src/workers/run-search-projection-work.worker.ts';

const runnerKey = 'commerce.search.run-search-projection-work';
const workerSource = (file: string) => new URL(`../../src/workers/${file}`, import.meta.url);

it('registers exactly one projection runner and every observer only records a notice or wake', () => {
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

  const files = readdirSync(new URL('../../src/workers/', import.meta.url)).filter((name) =>
    name.endsWith('.worker.ts'),
  );
  const observerFiles = files.filter((name) => name.startsWith('observe-'));
  expect(observerKeys).toHaveLength(observerFiles.length);
  for (const file of observerFiles) {
    const source = readFileSync(workerSource(file), 'utf-8');
    expect(source, file).toMatch(/discovery(?:Notice|Wake)Worker\(/u);
    expect(source, file).not.toContain('defineOutboxWorker(');
    expect(source, file).not.toContain('runDiscoveryProjection');
  }

  const runner = readFileSync(workerSource('run-search-projection-work.worker.ts'), 'utf-8');
  expect(runner).toContain('runDiscoveryProjection');
  const notice = readFileSync(workerSource('discovery-notice.ts'), 'utf-8');
  expect(notice).toContain('recordDiscoveryNotice');
  expect(notice).not.toContain('runDiscoveryProjection');
  const wake = readFileSync(workerSource('discovery-wake.ts'), 'utf-8');
  expect(wake).toContain('recordDiscoveryWake');
  expect(wake).not.toContain('runDiscoveryProjection');
});
