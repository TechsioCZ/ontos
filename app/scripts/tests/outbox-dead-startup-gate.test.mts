import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import type { DeadOutboxDelivery } from '../../packages/core-runtime/src/outbox/dead-delivery-resolution.ts';
import {
  startupDeadOutboxInventory,
  OutboxDeadStartupBlocked,
  withOutboxDeadStartupGate,
} from '../zerops/outbox-dead-startup-gate.mts';

const dead = {
  attemptsCount: 5,
  completionOriginalRevision: null,
  consumerModuleKey: 'commerce.market-catalog',
  lastError: 'not included in the startup diagnostic',
  outboxDeliveryId: '0b7f3c1e-2d4a-4f6b-8c9d-1e2f3a4b5c6d',
  outboxMessageId: 'ce579216-a027-48bb-a346-51b6ca7ee758',
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
  updatedAt: new Date('2026-11-02T16:33:45Z'),
  workerKey: 'commerce.market-catalog.rebuild-search',
};

it.effect('refuses an untracked dead delivery from any Tenant before invoking migrations or publication', () =>
  Effect.gen(function* deadStartup() {
    const calls: string[] = [];
    const failure = yield* Effect.flip(
      withOutboxDeadStartupGate(
        Effect.succeed([dead]),
        Effect.sync(() => calls.push('DDL and authority')),
      ),
    );
    expect(calls).toEqual([]);
    expect(Schema.is(OutboxDeadStartupBlocked)(failure)).toBe(true);
    expect(failure.inventoryUnavailable).toBe(false);
  }),
);
it.effect('classifies both tagged and untagged inventory failures as unavailable', () =>
  Effect.gen(function* unavailableSummary() {
    const tagged = yield* Effect.flip(
      withOutboxDeadStartupGate(
        Effect.fail({ _tag: 'OutboxDeliveryResolutionUnavailable', message: 'secret' }),
        Effect.void,
      ),
    );
    expect(tagged.inventoryUnavailable).toBe(true);
    const untagged = yield* Effect.flip(withOutboxDeadStartupGate(Effect.fail('secret database failure'), Effect.void));
    expect(untagged.inventoryUnavailable).toBe(true);
  }),
);
it.effect('fails closed when the native inventory cannot be read, without starting DDL', () =>
  Effect.gen(function* unavailableStartup() {
    let started = false;
    const failure = yield* Effect.flip(
      withOutboxDeadStartupGate(
        Effect.fail('secret database failure'),
        Effect.sync(() => {
          started = true;
        }),
      ),
    );
    expect(started).toBe(false);
    expect(failure.inventoryUnavailable).toBe(true);
  }),
);
it.effect('continues the original startup exactly once after a successful empty native inventory', () =>
  Effect.gen(function* emptyStartup() {
    const calls: string[] = [];
    const result = yield* withOutboxDeadStartupGate(
      Effect.sync(() => {
        calls.push('list');
        return [];
      }),
      Effect.sync(() => {
        calls.push('DDL', 'publish');
        return 'ready';
      }),
    );
    expect(result).toBe('ready');
    expect(calls).toEqual(['list', 'DDL', 'publish']);
  }),
);
it.effect('permits only proven first Core install, never an inventory or catalog error', () =>
  Effect.gen(function* firstCoreBootstrap() {
    let reads = 0;
    const list = Effect.sync(() => {
      reads += 1;
      return [dead];
    });
    expect(yield* startupDeadOutboxInventory(Effect.succeed(false), list)).toEqual([]);
    expect(reads).toBe(0);
    expect(yield* startupDeadOutboxInventory(Effect.succeed(true), list)).toEqual([dead]);
    expect(reads).toBe(1);
    const unavailable = { _tag: 'CatalogUnavailable' };
    const problem = yield* Effect.flip(startupDeadOutboxInventory(Effect.fail(unavailable), list));
    expect(problem).toBe(unavailable);
    expect(reads).toBe(1);
  }),
);

const refuse = <E,>(inventory: Effect.Effect<readonly DeadOutboxDelivery[], E>) =>
  withOutboxDeadStartupGate(inventory, Effect.die('unexpected DDL')).pipe(Effect.flip);

const deadImport = {
  ...dead,
  consumerModuleKey: 'integration.symmy',
  workerKey: 'integration.symmy.execute-symmy-job',
};

it.effect('settles only a demo import before the gate, then proves the entire inventory empty before DDL', () =>
  Effect.gen(function* demoSettlement() {
    const calls: string[] = [];
    const list = Effect.sync(() => {
      calls.push('list');
      return calls.includes('settle') ? [] : [deadImport];
    });
    const settle = Effect.sync(() => {
      calls.push('settle');
    });
    yield* withOutboxDeadStartupGate(
      startupDeadOutboxInventory(Effect.succeed(true), list, settle),
      Effect.sync(() => calls.push('DDL')),
    );
    expect(calls).toEqual(['list', 'settle', 'list', 'DDL']);
  }),
);

it.effect(
  'does not waive a refused import, a different consumer, a new blocker or an unreadable second inventory',
  () =>
    Effect.gen(function* demoSettlementRefused() {
      let attempts = 0;
      const settle = Effect.sync(() => {
        attempts += 1;
      });
      const exists = Effect.succeed(true);
      yield* refuse(startupDeadOutboxInventory(exists, Effect.succeed([deadImport])));
      for (const other of [
        dead,
        { ...dead, workerKey: deadImport.workerKey },
        { ...dead, consumerModuleKey: deadImport.consumerModuleKey },
      ]) {
        yield* refuse(startupDeadOutboxInventory(exists, Effect.succeed([other]), settle));
      }
      expect(attempts).toBe(0);
      yield* refuse(startupDeadOutboxInventory(exists, Effect.succeed([deadImport]), settle));
      const next = Effect.sync(() => (attempts === 1 ? [deadImport] : [dead]));
      yield* refuse(startupDeadOutboxInventory(exists, next, settle));
      const unreadable = Effect.suspend(() =>
        attempts === 2 ? Effect.succeed([deadImport]) : Effect.fail('unavailable'),
      );
      const failed = yield* refuse(startupDeadOutboxInventory(exists, unreadable, settle));
      expect(failed.inventoryUnavailable).toBe(true);
      expect(attempts).toBe(3);
    }),
);
