import { randomUUID } from 'node:crypto';
import { PgClient } from '@effect/sql-pg';
import { Effect, Stream } from 'effect';
import { Statement } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';

import {
  discoveryUnverifiedStatement,
  startDiscoveryUnverified,
} from '../integration/support/commerce-search-discovery-unverified.mts';
import { tenants } from './support/commerce-search-discovery-tenants.spec.mts';

const unexpected = () => Effect.die('Unexpected statement');
const offline = (read: () => readonly Record<string, string | boolean>[]) =>
  Statement.make(
    Effect.succeed({
      execute: () => Effect.sync(read),
      executeRaw: unexpected,
      executeStream: () => Stream.die('Unexpected stream'),
      executeUnprepared: unexpected,
      executeValues: unexpected,
      executeValuesUnprepared: unexpected,
    }),
    PgClient.makeCompiler(),
    [],
    (values) => values,
  );

const { second } = tenants;
const requestId = randomUUID();
const cs = {
  abandoned: true,
  attempts: 'attempts',
  closed: true,
  history: 'cs runs',
  language: 'cs-CZ',
  recovered: true,
  retired: true,
  runner: 'runner',
  slice: 'cs',
};
const en = { ...cs, history: 'en runs', language: 'en-US', slice: 'en' };

it.effect('reads both original revisions and the seller recovery history in one scoped SELECT', () =>
  Effect.gen(function* statement() {
    const [sql, params] = discoveryUnverifiedStatement({ admin: offline(() => []), requestId, second }).compile();
    const { stmts } = yield* Effect.tryPromise(() => parse(sql));
    expect(stmts).toHaveLength(1);
    expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
    expect(params).toEqual([
      requestId,
      second.storefrontAppId,
      second.marketId,
      second.projectionRevision,
      second.englishProjectionRevision,
      requestId,
      second.tenantId,
      second.legalEntityId,
    ]);
  }),
);

it.effect('requires both failed rebuilds and rejects work even if the seller returns to idle', () =>
  Effect.gen(function* compare() {
    let rows = [cs, en];
    let reads = 0;
    const input = {
      admin: offline(() => {
        reads += 1;
        return rows;
      }),
      requestId,
      second,
    };
    const verify = yield* startDiscoveryUnverified(input);
    expect(reads).toBe(1);
    yield* verify;
    expect(reads).toBe(2);
    for (const invalid of [
      [cs],
      [en, en],
      [cs, cs, en],
      ...['closed', 'retired', 'abandoned', 'recovered'].map((key) => [cs, { ...en, [key]: false }]),
    ]) {
      rows = invalid;
      yield* Effect.flip(startDiscoveryUnverified(input));
      yield* Effect.flip(verify);
    }
    for (const key of ['attempts', 'runner', 'slice', 'history']) {
      rows = [cs, en].map((item) => ({ ...item, [key]: 'changed' }));
      yield* Effect.flip(verify);
    }
  }),
);

it.effect('names the moved runner columns and history counts without values', () =>
  Effect.gen(function* drift() {
    let rows = [cs, en].map((item) => ({
      ...item,
      attempts: JSON.stringify([[1], [2]]),
      runner: JSON.stringify({ next_reconcile_at: 'a', notice_generation: '1', recovery_epoch: '1' }),
    }));
    const verify = yield* startDiscoveryUnverified({ admin: offline(() => rows), requestId, second });
    rows = [cs, en].map((item) => ({
      ...item,
      attempts: JSON.stringify([[1], [2], [3]]),
      runner: JSON.stringify({ next_reconcile_at: 'b', notice_generation: '2', recovery_epoch: '1' }),
    }));
    const error = yield* Effect.flip(verify);
    expect(error.message).toContain('cs-CZ.runner(next_reconcile_at,notice_generation)');
    expect(error.message).toContain('cs-CZ.attempts(2→3)');
    expect(error.message).not.toContain('recovery_epoch');
  }),
);
