import { NodeCrypto } from '@effect/platform-node';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import { orderInvoiceImportOperation } from '../../src/persistence/symmy-invoices-plan.ts';
import type { SymmyEffectAdapterInput } from '../../src/services/symmy-effect-adapters.service.ts';
import { SymmyOrderAdapters, SymmyOrderAdaptersLive } from '../../src/services/symmy-order-adapters.ts';

const tenantId = 'c407aada-ff28-40b6-a1fb-af5e711e4ebc';
const principalId = '843147ab-11ef-49da-9ef3-dc0a54f0cbd1';
const requestHash = 'a'.repeat(64);
const effect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  effectKey: 'order-invoice',
  itemId: '3b7625e5-509f-45e5-8175-049cb8614765',
  ref: {
    effectId: 'cd55d31b-29fa-4344-af9f-7321906bfa0a',
    mappingVersion: 'INTERNAL_C14',
    occurrence: {
      occurrenceId: 'invoice',
      record: {
        entityKind: 'INVOICE',
        issuerId: 'erp',
        route: { integrationRouteId: 'route', tenantId },
        sourceNamespace: 'erp',
        sourceRecordId: 'invoice:10:0000000001INV-1',
      },
    },
    operation: orderInvoiceImportOperation,
    routeRevision: 'v1',
  },
});
const input: SymmyEffectAdapterInput = {
  admission: {
    actionInvocationId: '11111111-1111-4111-8111-111111111111',
    compositionRevision: 'v1',
    sourceActionKey: 'integration.symmy.admit-symmy-sync',
    tenantId,
  },
  canExecuteNewEffects: true,
  dependencies: [],
  effect,
  originalExecutorPrincipalId: principalId,
  readOriginalActionInvocation: () => Effect.die('There is no hash to look up'),
  recordInvocationId: () => Effect.die('Recovery inspection cannot write'),
  recordOwnerReceipt: () => Effect.die('Recovery inspection cannot write'),
  recordOwnerRequest: () => Effect.die('Recovery inspection cannot write'),
  recordResolvedEffect: () => Effect.die('Recovery inspection cannot write'),
};

const invocation = (status: string) => () =>
  Effect.succeed(Option.some({ actionInvocationId: '22222222-2222-4222-8222-222222222222', status }));

it.effect('recovers an import by its original key and never repeats one that may not execute', () =>
  Effect.gen(function* recoversImport() {
    const { adapters } = yield* SymmyOrderAdapters;
    const adapter = Option.getOrThrow(Option.fromUndefinedOr(adapters[0]));
    expect(adapter.operation).toEqual(orderInvoiceImportOperation);
    expect(yield* adapter.recover(input)).toEqual({ status: 'retry_original_key' });
    const pinned = { ...input, originalAuthContextRef: 'context', originalRequestHash: requestHash };
    expect(yield* adapter.recover({ ...pinned, readOriginalActionInvocation: invocation('running') })).toEqual({
      status: 'retry_original_key',
    });
    // Without write authority a committed import cannot be asked what it did.
    expect(
      yield* adapter.recover({
        ...pinned,
        canExecuteNewEffects: false,
        readOriginalActionInvocation: invocation('succeeded'),
      }),
    ).toEqual({ status: 'unavailable' });
  }).pipe(Effect.provide(SymmyOrderAdaptersLive), Effect.provide(NodeCrypto.layer)),
);
