import { expect, it } from 'effect-rstest';

import { OUTBOX_WORKER_GENERATED_DEFAULTS } from '../../src/portal-auth/communications/outbox-worker-defaults.ts';

it('bounds portal redelivery with a positive lease and capped exponential backoff', () => {
  const { leaseDurationMs, retryPolicy } = OUTBOX_WORKER_GENERATED_DEFAULTS;
  expect(leaseDurationMs).toBeGreaterThan(0);
  expect(Number.isSafeInteger(retryPolicy.maxAttempts)).toBe(true);
  expect(retryPolicy.maxAttempts).toBeGreaterThan(0);
  expect(retryPolicy.initialBackoffMs).toBeGreaterThan(0);
  expect(retryPolicy.maxBackoffMs).toBeGreaterThanOrEqual(retryPolicy.initialBackoffMs);
  expect(retryPolicy.multiplier).toBeGreaterThan(1);
});
