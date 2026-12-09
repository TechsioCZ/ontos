import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  DeliveryStateReadInputSchema,
  deliveryStatePageOf,
  deliveryStateOf,
  deliveryStateRead,
} from '../../src/generated-reads/delivery-state.ts';
import { ReadHandlerUnavailable } from '../../src/reads/errors.ts';
import {
  OUTBOX_DELIVERY_STATE_MAX_SUBJECTS,
  OutboxDeliveryFactSchema,
  OutboxDeliveryStateRequestSchema,
  coreOperations,
} from '../../src/sdk/core-operations.ts';

/*
 * The delivery-state Read (#1660, #1672): the published contract carries no module, no payload and no error text; the
 * stored status maps onto the published states at the transaction time; a page is bounded and says when more exist.
 */

const at = (iso: string) => DateTime.toDateUtc(DateTime.makeUnsafe(iso));
const now = at('2026-12-05T10:00:00.000Z');
const earlier = at('2026-12-05T09:00:00.000Z');
const later = at('2026-12-05T11:00:00.000Z');

it('publishes a request without a module and a fact without payload, topic data or error text', () => {
  expect(Object.keys(OutboxDeliveryStateRequestSchema.fields).toSorted()).toEqual([
    'cursor',
    'limit',
    'states',
    'subjectResourceIds',
    'subjectResourceType',
  ]);
  expect(Object.keys(OutboxDeliveryFactSchema.fields).toSorted()).toEqual([
    'attemptsCount',
    'enqueuedAt',
    'nextAttemptAt',
    'outboxDeliveryId',
    'outboxMessageId',
    'state',
    'stateSince',
    'subjectResourceId',
    'topic',
    'workerKey',
  ]);
  expect(coreOperations.outboxDeliveryState.provider).toEqual({
    entrypointKey: 'core.outbox.api.delivery-state',
    moduleId: 'core.outbox',
    schemaVersion: '1',
  });
  // no capability: the calling module's own entrypoint is the gate, and the Read is tenant-wide (#1660, #1672)
  expect(deliveryStateRead.descriptor).not.toHaveProperty('accessDeclaration');
  expect(deliveryStateRead.descriptor.entrypoint.authorization).toEqual({ kind: 'authenticated_principal' });
  expect(deliveryStateRead.descriptor.legalEntityScope).toBe('forbidden');
  expect(deliveryStateRead.descriptor.resultSchema).toBe(coreOperations.outboxDeliveryState.response);
});

it('refuses more subjects than one Read may name, an unknown state and a page over the bound', () => {
  const decode = Schema.decodeUnknownSync(OutboxDeliveryStateRequestSchema);
  const subjectResourceType = 'communications.core.message-intent';
  expect(decode({ subjectResourceIds: ['a'], subjectResourceType })).toEqual({
    subjectResourceIds: ['a'],
    subjectResourceType,
  });
  const tooMany = Array.from({ length: OUTBOX_DELIVERY_STATE_MAX_SUBJECTS + 1 }, (_, index) => `id-${String(index)}`);
  expect(() => decode({ subjectResourceIds: tooMany, subjectResourceType })).toThrow();
  expect(() => decode({ states: ['FAILED'], subjectResourceType })).toThrow();
  expect(() => decode({ limit: 101, subjectResourceType })).toThrow();
  expect(() => decode({ subjectResourceIds: ['a'], subjectResourceType: 'Not a type' })).toThrow();
});

it('refuses a request that names no subject: there is no unindexed backlog form (T4-3)', () => {
  const decode = Schema.decodeUnknownSync(OutboxDeliveryStateRequestSchema);
  const subjectResourceType = 'communications.core.message-intent';
  expect(() => decode({ subjectResourceType })).toThrow();
  expect(() => decode({ limit: 10, states: ['DEAD'], subjectResourceType })).toThrow();
  expect(() => decode({ subjectResourceIds: [], subjectResourceType })).toThrow();
});

it('reads no request without the module Core bound to it, and never takes the module from the request', () => {
  const decode = Schema.decodeUnknownSync(DeliveryStateReadInputSchema);
  const request = { subjectResourceIds: ['intent-1'], subjectResourceType: 'communications.core.message-intent' };
  expect(() => decode(request)).toThrow();
  expect(() => decode({ consumerModuleKey: 'Not A Module', request })).toThrow();
  expect(
    decode({ consumerModuleKey: 'communications.core', request: { ...request, consumerModuleKey: 'x.y' } }),
  ).toEqual({ consumerModuleKey: 'communications.core', request });
});

it('maps every stored status onto the published states at the transaction time', () => {
  const [past, present, future] = [earlier, now, later].map((date) => DateTime.fromDateUnsafe(date));
  const tick = DateTime.fromDateUnsafe(now);
  expect(deliveryStateOf('pending', past ?? tick, tick)).toBe('WAITING');
  expect(deliveryStateOf('pending', present ?? tick, tick)).toBe('WAITING');
  expect(deliveryStateOf('pending', future ?? tick, tick)).toBe('DEFERRED');
  expect(deliveryStateOf('processing', past ?? tick, tick)).toBe('IN_PROGRESS');
  expect(deliveryStateOf('dead', past ?? tick, tick)).toBe('DEAD');
  expect(deliveryStateOf('done', past ?? tick, tick)).toBe('COMPLETED');
  expect(deliveryStateOf('released', past ?? tick, tick)).toBe('RELEASED');
});

const row = (id: string, status: string, availableAt: Date) => ({
  attemptsCount: 3,
  availableAt,
  enqueuedAt: earlier,
  now,
  outboxDeliveryId: id,
  outboxMessageId: '00000000-0000-4000-8000-0000000000aa',
  stateSince: now,
  status,
  subjectResourceId: 'intent-1',
  topic: 'communications.core.message-intent-prepared.v1',
  workerKey: 'communications.core.request-message-handoff',
});

it.effect(
  'answers at most the page, the next attempt only while it waits, and a cursor only when more matched',
  Effect.fn(function* pages() {
    const first = '00000000-0000-4000-8000-000000000001';
    const second = '00000000-0000-4000-8000-000000000002';
    const page = yield* deliveryStatePageOf([row(first, 'pending', later), row(second, 'dead', earlier)], 1);
    expect(page.deliveries).toHaveLength(1);
    expect(page.deliveries[0]).toMatchObject({
      attemptsCount: 3,
      nextAttemptAt: DateTime.fromDateUnsafe(later),
      state: 'DEFERRED',
    });
    expect(page.nextCursor).toEqual({ enqueuedAt: DateTime.fromDateUnsafe(earlier), outboxDeliveryId: first });
    const last = yield* deliveryStatePageOf([row(second, 'dead', earlier)], 1);
    expect(last.nextCursor).toBeUndefined();
    expect(last.deliveries[0]?.state).toBe('DEAD');
    expect(last.deliveries[0]).not.toHaveProperty('nextAttemptAt');
    const broken = yield* Effect.flip(deliveryStatePageOf([row(first, 'archived', earlier)], 1));
    expect(Schema.is(ReadHandlerUnavailable)(broken)).toBe(true);
  }),
);
