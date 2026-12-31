import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { OutboxWorkerLegalEntityScopeFanout } from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { OutboxPayloadSchema } from '@app/pricing/outbox/commerce-pricing-base-prices-changed-v1';
import { Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { handleMarkChangedPrices } from '../../src/workers/mark-changed-prices.worker.ts';

const id = (last: number) => `11111111-1111-4111-8111-${String(last).padStart(12, '0')}`;
const context: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: id(1),
  compositionRevision: 'a'.repeat(64),
  deliveryId: id(2),
  domainEventId: id(3),
  messageId: id(4),
  producerModuleKey: 'commerce.pricing',
  tenantId: id(5),
  tenantSequenceNo: 1n,
  topic: 'commerce.pricing.base-prices-changed.v1',
  workerKey: 'integration.symmy.mark-changed-prices',
};

it.effect('offers a changed price to every company of the Tenant, and fails the delivery when one cannot take it', () =>
  Effect.gen(function* offerChange() {
    const change = yield* Schema.decodeUnknownEffect(OutboxPayloadSchema)({
      _tag: 'EVERY_PRODUCT',
      currentAt: ['2026-12-31T05:00:00.000Z'],
      tenantId: id(5),
    });
    const offered: { readonly input: readonly unknown[]; readonly legalEntityId: string }[] = [];
    let broken = false;
    const invokerOf = (legalEntityId: string): ScopedRoutineInvoker => ({
      invoke: (routine, input) => {
        offered.push({ input, legalEntityId });
        return Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([{ recorded: 1 }]).pipe(Effect.orDie);
      },
    });
    const handle = handleMarkChangedPrices(change, context).pipe(
      Effect.provideService(OutboxWorkerLegalEntityScopeFanout, {
        forEachScope: (_context, observe) =>
          broken
            ? Effect.die('the database is unavailable')
            : Effect.forEach(
                [id(6), id(7)],
                (legalEntityId) =>
                  observe({
                    completionPublisher: { publish: () => Effect.die('unused') },
                    legalEntityId,
                    routineInvoker: invokerOf(legalEntityId),
                    tenantId: id(5),
                  }),
                { concurrency: 1, discard: true },
              ),
      }),
    );
    yield* handle;
    expect(offered).toEqual([
      { input: [change], legalEntityId: id(6) },
      { input: [change], legalEntityId: id(7) },
    ]);
    // A failed delivery is tried again by the Outbox: nothing is taken for recorded.
    broken = true;
    expect(Exit.isFailure(yield* Effect.exit(handle))).toBe(true);
  }),
);
