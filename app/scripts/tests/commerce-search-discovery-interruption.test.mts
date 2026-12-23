import { randomUUID } from 'node:crypto';
import { PgClient } from '@effect/sql-pg';
import { Effect } from 'effect';
import { Statement } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';
import {
  checkDiscoveryWaiter,
  discoveryWaiter,
  discoveryLaneLock,
  discoveryLaneServing,
  discoveryCancel,
} from '../integration/support/commerce-search-discovery-barrier.mts';
import { runInterruption } from './support/commerce-search-discovery-interruption.spec.mts';

const waiter = { pid: 82, started: '2026-12-15 10:11:12.123456+00', successor: true };
it.effect(
  'accepts only a unique lane successor and revalidates the database, holder, PID and exact query start on cancellation',
  () =>
    Effect.gen(function* barrier() {
      const admin = Statement.make(Effect.die('Unexpected query'), PgClient.makeCompiler(), [], (values) => values);
      const holder = 42;
      const input = {
        admin,
        languageTag: 'cs-CZ',
        legalEntityId: randomUUID(),
        marketId: randomUUID(),
        projectionRevision: `${randomUUID()}:1:2:0`,
        storefrontAppId: randomUUID(),
        tenantId: randomUUID(),
      };
      const lane = [
        input.tenantId,
        input.legalEntityId,
        input.storefrontAppId,
        input.marketId,
        input.languageTag,
        input.projectionRevision,
      ];
      expect(discoveryLaneLock(input).compile()[0]).toContain('for share of l');
      expect(discoveryLaneServing(input).compile()[0]).not.toContain('for share');
      for (const [statement, expected] of [
        [discoveryLaneLock(input), lane],
        [discoveryLaneServing(input), lane],
        [discoveryWaiter(admin, holder), [holder]],
        [discoveryCancel(admin, holder, waiter), [holder, waiter.pid, waiter.started]],
      ] as const) {
        const [sql, args] = statement.compile();
        const { stmts } = yield* Effect.tryPromise(() => parse(sql));
        expect(stmts).toHaveLength(1);
        expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
        expect(args).toEqual(expected);
      }
      expect(yield* checkDiscoveryWaiter([])).toBeNull();
      expect(yield* checkDiscoveryWaiter([waiter])).toBe(waiter);
      for (const rows of [
        [waiter, waiter],
        [{ ...waiter, successor: false }],
        [{ ...waiter, pid: 0 }],
        [{ ...waiter, started: '' }],
      ]) {
        expect(yield* Effect.isFailure(checkDiscoveryWaiter(rows))).toBe(true);
      }
    }),
);
it.effect('requires service throughout a single in-place replacement, not just eventual recovery', () =>
  Effect.gen(function* interruption() {
    const revision = `${randomUUID()}:1:2:0`;
    yield* runInterruption(revision);
    for (const fault of ['skipped', 'early', 'late', 'wrong generation'] as const) {
      expect(yield* Effect.isFailure(runInterruption(revision, fault))).toBe(true);
    }
  }),
);
