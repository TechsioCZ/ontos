import { expect, it } from 'effect-rstest';

import { outboxWorkers } from '../../src/workers/index.ts';

it('uses the Core lease and redelivery policy for every Communications worker', () => {
  for (const { descriptor } of outboxWorkers) {
    expect(descriptor.leaseDurationMs, descriptor.workerKey).toBe(30_000);
    expect(descriptor.retryPolicy, descriptor.workerKey).toEqual({
      initialBackoffMs: 1000,
      maxAttempts: 5,
      maxBackoffMs: 60_000,
      multiplier: 2,
    });
  }
});

it('allows only handoff and reconciliation to defer for one call window', () => {
  const deferring = new Set<string>([
    'communications.core.prepare-message-handoff',
    'communications.core.reconcile-provider-evidence',
  ]);
  for (const { descriptor } of outboxWorkers) {
    expect(descriptor.maxDeferralMs, descriptor.workerKey).toBe(
      deferring.has(descriptor.workerKey) ? 30_000 : undefined,
    );
  }
});
