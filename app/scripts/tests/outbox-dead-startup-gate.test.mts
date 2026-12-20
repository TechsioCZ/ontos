import { readFileSync } from 'node:fs';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  startupDeadOutboxInventory,
  OutboxDeadStartupBlocked,
  withOutboxDeadStartupGate,
} from '../zerops/outbox-dead-startup-gate.mts';

const OTHER_TENANT = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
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
    expect(failure.reason).toContain(dead.outboxMessageId);
    expect(failure.reason).toContain(dead.workerKey);
    expect(failure.reason).not.toContain(dead.lastError);
  }),
);
it.effect('summarizes dead deliveries for the log by count and Tenant id, never by message id or worker key', () =>
  Effect.gen(function* deadSummary() {
    const other = { ...dead, outboxMessageId: '510a39db-7124-4bda-8e18-b26fb8c1c982', tenantId: OTHER_TENANT };
    const failure = yield* Effect.flip(withOutboxDeadStartupGate(Effect.succeed([dead, other, dead]), Effect.void));
    expect(failure.inventoryUnavailable).toBe(false);
    expect(failure.summary).toBe(`3 dead Outbox deliveries listed in Tenants ${OTHER_TENANT}, ${dead.tenantId}`);
    expect(failure.summary).not.toContain(dead.outboxMessageId);
    expect(failure.summary).not.toContain(dead.workerKey);
  }),
);
it.effect('names the class of a failed inventory read, never its message', () =>
  Effect.gen(function* unavailableSummary() {
    const tagged = yield* Effect.flip(
      withOutboxDeadStartupGate(
        Effect.fail({ _tag: 'OutboxDeliveryResolutionUnavailable', message: 'secret' }),
        Effect.void,
      ),
    );
    expect(tagged.inventoryUnavailable).toBe(true);
    expect(tagged.summary).toBe('the dead Outbox inventory could not be read (OutboxDeliveryResolutionUnavailable)');
    const untagged = yield* Effect.flip(withOutboxDeadStartupGate(Effect.fail('secret database failure'), Effect.void));
    expect(untagged.summary).toBe('the dead Outbox inventory could not be read (an untagged failure)');
    expect(untagged.summary).not.toContain('secret');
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
    expect(failure.reason).toContain('were not started');
    expect(failure.reason).not.toContain('secret');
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
it('wires the unfiltered native gate before the real migrator and publication, without weakening the drain', () => {
  const source = readFileSync(new URL('../zerops/app-host.mts', import.meta.url), 'utf-8');
  const startup = source.slice(source.indexOf('const startup = Effect.gen(function* startupSequence()'));
  const gate = startup.indexOf('withOutboxDeadStartupGate(');
  // The gate owns the unfiltered all-tenant native inventory, never a filtered or drained subset of it.
  expect(startup).toContain(
    'startupDeadOutboxInventory(coreSchemaExists, listDeadOutboxDeliveries(database.executor, { limit: 10 }))',
  );
  expect(gate).toBeGreaterThan(0);
  // Its failure stops this startup through the host failure, so the gate can never be ignored.
  const gateCall = startup.slice(gate, gate + 400);
  expect(gateCall).toContain('Effect.mapError');
  expect(gateCall).not.toContain('Effect.ignore');
  // Every step that can change authority follows the proof: owner DDL, the release drain and its
  // verification, and the publication that admits this release.
  expect(gate).toBeLessThan(startup.indexOf("runChild('migrator'"));
  expect(gate).toBeLessThan(startup.indexOf('observeOwners(units, publicOrigin)'));
  expect(gate).toBeLessThan(startup.indexOf('verifyReleaseAccessIntent(releaseSnapshot)'));
  expect(gate).toBeLessThan(startup.indexOf('publishSnapshot(releaseSnapshot)'));
});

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
    const problem = yield* Effect.flip(startupDeadOutboxInventory(Effect.fail('catalog unavailable'), list));
    expect(problem).toBe('catalog unavailable');
    expect(reads).toBe(1);
  }),
);
