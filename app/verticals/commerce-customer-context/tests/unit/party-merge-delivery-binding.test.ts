import {
  OutboxPayloadSchema,
  outboxProducerModuleKey,
  outboxTopic,
} from '@app/party-registry/outbox/party-registry-party-merged-v1';
import type { OutboxPayloadJson } from '@app/party-registry/outbox/party-registry-party-merged-v1';
import { getVerticalRuntimeOutboxWorkers } from '@app/core-runtime';
import { expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { reconcilePartyMergeWorker } from '../../src/workers/reconcile-party-merge.worker.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const partyRef = (resourceId: string) =>
  ({
    moduleId: 'party.registry',
    resourceId,
    resourceType: 'party.registry.party',
    tenantId,
  }) as const;

// The payload shape Party Registry's own factory (`createPartyMergedPayload`) builds. Party's publisher
// is disabled, so this is the contract-level witness of what a delivery carries, not a live delivery.
const partyMergedPayload: OutboxPayloadJson = {
  absorbedPartyRefs: [partyRef('absorbed-party-1')],
  mergeId: 'merge-1',
  occurredAt: '2026-09-09T10:00:00.000Z',
  policyVersion: 'party-merge-policy-v1',
  survivorPartyRef: partyRef('survivor-party-1'),
  tenantId,
};

it('registers the Party merge consumer on the exact producer and topic Party Registry publishes', () => {
  const { descriptor } = reconcilePartyMergeWorker;
  expect(descriptor.producerModuleKey).toBe(outboxProducerModuleKey);
  expect(descriptor.topic).toBe(outboxTopic);
  expect(outboxProducerModuleKey).toBe('party.registry');
  expect(outboxTopic).toBe('party.registry.party-merged.v1');
  expect(descriptor.consumerModuleKey).toBe('commerce.customer-context');
  const registered = getVerticalRuntimeOutboxWorkers(commerceCustomerContextRegistration).filter(
    (worker) => worker.descriptor.workerKey === descriptor.workerKey,
  );
  expect(registered).toHaveLength(1);
  expect(registered[0]?.descriptor.topic).toBe(outboxTopic);
  expect(registered[0]?.descriptor.producerModuleKey).toBe(outboxProducerModuleKey);
});

it.effect('decodes the Party-built merge payload with the schema the consumer is registered with', () =>
  Effect.gen(function* decodesPartyPayload() {
    expect(reconcilePartyMergeWorker.descriptor.payloadSchema).toBe(OutboxPayloadSchema);
    const decoded = yield* Schema.decodeEffect(reconcilePartyMergeWorker.descriptor.payloadSchema, {
      onExcessProperty: 'error',
    })(partyMergedPayload);
    expect(decoded.mergeId).toBe('merge-1');
    expect(decoded.tenantId).toBe(tenantId);
  }),
);
