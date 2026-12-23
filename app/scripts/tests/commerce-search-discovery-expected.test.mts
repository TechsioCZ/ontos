import { readFileSync } from 'node:fs';

import { Clock, DateTime, Effect, Fiber, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { PersistenceFailure } from '../../packages/core-runtime/src/database/persistence-failure.ts';
import { runOutboxPollingLoop } from '../../packages/core-runtime/src/outbox/poller.ts';
import {
  discoveryExpectedFacts,
  lookupDiscoveryExpectedFacts,
} from '../integration/support/commerce-search-discovery-expected.mts';

import { decodeDiscoveryOwnerResponse } from '../integration/support/commerce-search-discovery-owner-facts.mts';
import {
  coversCatalogObservation,
  discoveryWorkerHealth,
  observeDiscoveryIdle,
} from '../integration/support/commerce-search-discovery-runner-cycle.mts';

describe('Discovery fixture oracle', () => {
  it('pins immutable expectations to a fixture ID and revision', () => {
    const revisions = discoveryExpectedFacts['guest-czech-mug'];
    const { 1: facts } = revisions;
    expect(Object.keys(discoveryExpectedFacts)).toEqual(['guest-czech-mug']);
    expect(Object.keys(revisions)).toEqual(['1']);
    expect(Object.isFrozen(discoveryExpectedFacts)).toBe(true);
    expect(Object.isFrozen(revisions)).toBe(true);
    expect(Object.isFrozen(facts)).toBe(true);
    expect(Object.isFrozen(facts.intent)).toBe(true);
    for (const question of [facts.title, facts.exactSku, facts.packageGtin]) {
      expect(Object.isFrozen(question)).toBe(true);
      expect(Object.isFrozen(question.visibleProducts)).toBe(true);
      expect(Object.isFrozen(question.codeMatches)).toBe(true);
    }
    expect(Object.isFrozen(facts.exactSku.codeMatches[0])).toBe(true);
    expect(Object.isFrozen(facts.exactSku.exactTarget)).toBe(true);
    expect(facts.intent).toStrictEqual({
      hiddenTitle: 'Horní hrnek - skrytý',
      languageTag: 'cs-CZ',
      permittedSku: 'NATIVE-MUG-CS-001',
      permittedTitle: 'Horní hrnek - viditelný',
    });
  });

  it('expects only the permitted Product and reserves the exact Variant and Current SKU reason for H1-03', () => {
    const {
      1: { exactSku, title },
    } = discoveryExpectedFacts['guest-czech-mug'];
    expect(exactSku).toStrictEqual({
      codeMatches: [{ code: 'SKU', historical: false, kind: 'code' }],
      exactTarget: { kind: 'variant', variantId: 'permittedVariant' },
      query: 'NATIVE-MUG-CS-001',
      visibleProducts: ['permitted'],
    });
    expect(title).toStrictEqual({ codeMatches: [], query: 'Horní hrnek', visibleProducts: ['permitted'] });
  });

  it('expects a Current packaging GTIN to identify only the permitted Product', () => {
    const {
      1: { packageGtin },
    } = discoveryExpectedFacts['guest-czech-mug'];
    expect(Object.isFrozen(packageGtin.codeMatches[0])).toBe(true);
    expect(packageGtin).toStrictEqual({
      codeMatches: [{ code: 'GTIN', historical: false, kind: 'code' }],
      query: '4006381333931',
      visibleProducts: ['permitted'],
    });
  });

  it('selects by the prepared identity without falling back to revision 1', () => {
    const fixture = { id: 'guest-czech-mug', revision: 1 };
    expect(lookupDiscoveryExpectedFacts(fixture)).toBe(discoveryExpectedFacts['guest-czech-mug'][1]);
    expect(lookupDiscoveryExpectedFacts({ ...fixture, revision: 2 })).toBeUndefined();
    expect(lookupDiscoveryExpectedFacts({ ...fixture, id: 'unknown' })).toBeUndefined();
  });

  it('does not import the system under test', () => {
    const source = readFileSync(
      new URL('../integration/support/commerce-search-discovery-expected.mts', import.meta.url),
      'utf-8',
    );
    expect(source).not.toMatch(/\b(?:import|require)\s*(?:[({*"']|\w)|\bfrom\s*["']/u);
  });
});

const pendingDelivery = {
  idle: false,
  lease_delivery_id: 'fixture-lease-holder',
  lease_settlement: 'failed',
  lease_status: 'pending',
  projection_revision: '00000000-0000-4000-8000-000000000005:1:3:0',
  request_settlement: 'completed',
  request_status: 'done',
};
const deferredDelivery = {
  ...pendingDelivery,
  idle: true,
  lease_settlement: 'deferred',
  projection_revision: '00000000-0000-4000-8000-000000000005:2:4:0',
};
const idleObservation = {
  deliveryId: deferredDelivery.lease_delivery_id,
  projectionRevision: deferredDelivery.projection_revision,
};

describe('native Discovery runner observation', () => {
  it('requires the serving Catalog edge to cover the entire observed millisecond', () => {
    const observedAtMs = DateTime.toEpochMillis(DateTime.makeUnsafe('2030-01-01T00:00:00.001Z'));
    // These are boundary-only cases: SQL checks identity, epochs and lane validity independently.
    expect(coversCatalogObservation(undefined, observedAtMs)).toBe(true);
    expect(coversCatalogObservation(null, observedAtMs)).toBe(false);
    expect(coversCatalogObservation('2030-01-01T00:00:00.000999Z', observedAtMs)).toBe(false);
    expect(coversCatalogObservation('2030-01-01T00:00:00.001000Z', observedAtMs)).toBe(false);
    expect(coversCatalogObservation('2030-01-01T00:00:00.001999Z', observedAtMs)).toBe(false);
    expect(coversCatalogObservation('2030-01-01T00:00:00.002000Z', observedAtMs)).toBe(true);
    expect(coversCatalogObservation('2030-01-01T00:00:00.002001Z', observedAtMs)).toBe(true);
  });

  it.effect('waits past 45 seconds for a fresh deferral within the configured budget', () =>
    Effect.gen(function* waitForFreshDeferral() {
      const start = yield* Clock.currentTimeMillis;
      const read = Clock.currentTimeMillis.pipe(
        Effect.map((now) => [now - start >= 46_000 ? deferredDelivery : pendingDelivery]),
      );
      const running = yield* observeDiscoveryIdle(read, 55_000).pipe(Effect.forkChild);
      yield* TestClock.adjust('46 seconds');
      expect(yield* Fiber.join(running)).toStrictEqual(idleObservation);
    }),
  );

  it.effect('continues polling after an infrastructure failure and observes the subsequent deferral', () =>
    Effect.gen(function* recoverPoll() {
      let polls = 0;
      const worker = yield* runOutboxPollingLoop(
        {
          admitComposition: Effect.succeed('a'.repeat(64)),
          config: { claimOwner: 'discovery-test', maxDeliveries: 1, pollIntervalMs: 100 },
          health: discoveryWorkerHealth,
          registrations: [],
          subscriptions: [],
        },
        () =>
          Effect.suspend(() => {
            polls += 1;
            return polls === 1
              ? Effect.fail(new PersistenceFailure({ cause: 'test driver', reason: 'transient failure' }))
              : Effect.succeed({
                  claimed: 1,
                  dead: 0,
                  deliveriesCreated: 0,
                  failed: 0,
                  messagesMatched: 0,
                  retried: 1,
                  succeeded: 0,
                });
          }),
      ).pipe(Effect.forkChild);
      const read = Effect.sync(() => [polls > 1 ? deferredDelivery : pendingDelivery]);
      const observer = yield* observeDiscoveryIdle(read, 500).pipe(Effect.forkChild);
      yield* TestClock.adjust('200 millis');
      expect(yield* Fiber.join(observer)).toStrictEqual(idleObservation);
      yield* Fiber.interrupt(worker);
    }),
  );

  it.effect('reports a bounded settlement at the configured deadline', () =>
    Effect.gen(function* observeDeadline() {
      const running = yield* observeDiscoveryIdle(Effect.succeed([pendingDelivery]), 500).pipe(
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust('500 millis');
      expect((yield* Fiber.join(running)).message).toBe(
        'Discovery runner deadline: request=done/completed, lease=pending/failed',
      );
    }),
  );

  it.effect('treats released as terminal and preserves the settled cause', () =>
    Effect.gen(function* observeRelease() {
      const error = yield* observeDiscoveryIdle(
        Effect.succeed([
          {
            ...pendingDelivery,
            lease_settlement: 'lease-expired',
            lease_status: 'pending',
            request_settlement: 'payload-rejected',
            request_status: 'released',
          },
        ]),
        500,
      ).pipe(Effect.flip);
      expect(error.message).toBe(
        'Discovery runner terminal: request=released/payload-rejected, lease=pending/lease-expired',
      );
    }),
  );

  it.effect('reports a terminal delivery without including arbitrary settlement text', () =>
    Effect.gen(function* observeTerminal() {
      const error = yield* observeDiscoveryIdle(
        Effect.succeed([
          {
            ...pendingDelivery,
            lease_settlement: 'private settlement text',
            lease_status: 'dead',
          },
        ]),
        500,
      ).pipe(Effect.flip);
      expect(error.message).toBe('Discovery runner terminal: request=done/completed, lease=dead/unobserved');
    }),
  );
});

describe('native Discovery Action diagnostics', () => {
  it.effect('reports only a declared Problem tag and code, or a bounded unknown category', () =>
    Effect.gen(function* redactProblem() {
      const declared = {
        _tag: 'AssignSkuActionConflictProblem',
        code: 'sku_action_conflict',
        detail: 'private action detail',
        status: 409,
        title: 'Conflict',
        type: 'about:blank',
      };
      const diagnose = (body: typeof declared) =>
        decodeDiscoveryOwnerResponse('assign-sku', Response.json(body, { status: 409 }), Schema.Unknown).pipe(
          Effect.flip,
        );
      expect((yield* diagnose(declared)).message).toBe(
        'Discovery fixture assign-sku: HTTP 409 (AssignSkuActionConflictProblem/sku_action_conflict)',
      );
      expect((yield* diagnose({ ...declared, code: 'private action code' })).message).toBe(
        'Discovery fixture assign-sku: HTTP 409 (unknown problem)',
      );
    }),
  );
});
