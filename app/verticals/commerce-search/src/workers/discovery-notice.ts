import { defineOutboxWorker } from '@app/core-runtime';
import type { OutboxWorkerDescriptor, OutboxWorkerHandlerContext } from '@app/core-runtime';
import type { Schema } from 'effect';

import { recordDiscoveryNotice } from '../projection/runner/notice.ts';

export const discoveryNoticeWorker = <Payload extends Schema.ConstraintDecoder<unknown>>(registration: {
  readonly entrypoint: OutboxWorkerDescriptor<Payload, 'commerce.search', string>['entrypoint'];
  readonly payloadSchema: Payload;
  readonly producerModuleKey: string;
  readonly topic: string;
  readonly workerKey: string;
}) =>
  defineOutboxWorker(
    {
      ...registration,
      consumerModuleKey: 'commerce.search',
      leaseDurationMs: 30_000,
      legalEntityScope: 'required',
      retryPolicy: { initialBackoffMs: 1000, maxAttempts: 5, maxBackoffMs: 60_000, multiplier: 2 },
    },
    (_payload, context: OutboxWorkerHandlerContext) => recordDiscoveryNotice(context),
  );
