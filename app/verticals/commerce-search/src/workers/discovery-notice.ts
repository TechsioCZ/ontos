import { defineOutboxWorker, defineTenantModuleEntrypoint } from '@app/core-runtime';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import type { Schema } from 'effect';

import { recordDiscoveryNotice } from '../projection/runner/notice.ts';

export const discoveryNoticeWorker = <Payload extends Schema.ConstraintDecoder<unknown>>(registration: {
  readonly payloadSchema: Payload;
  readonly producerModuleKey: string;
  readonly topic: string;
  readonly workerKey: string;
}) =>
  defineOutboxWorker(
    {
      ...registration,
      consumerModuleKey: 'commerce.search',
      entrypoint: defineTenantModuleEntrypoint({
        access: 'background',
        authorization: { kind: 'owner_local_background' },
        entrypointKey: registration.workerKey,
        moduleKey: 'commerce.search',
        role: 'worker',
      }),
      leaseDurationMs: 30_000,
      legalEntityScope: 'forbidden',
      retryPolicy: { initialBackoffMs: 1000, maxAttempts: 5, maxBackoffMs: 60_000, multiplier: 2 },
    },
    (_payload, context: OutboxWorkerHandlerContext) => recordDiscoveryNotice(context),
  );
