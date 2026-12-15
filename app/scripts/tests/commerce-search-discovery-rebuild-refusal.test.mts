import { PgClient } from '@effect/sql-pg';
import { Effect, Exit } from 'effect';
import { Statement } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';

import {
  checkDiscoveryRebuildRefusal,
  discoveryRebuildRefusalStatement,
} from '../integration/support/commerce-search-discovery-rebuild-refusal.mts';

it.effect('observes tenant-wide work independently of the refused invocation', () =>
  Effect.gen(function* parseObservation() {
    const admin = Statement.make(Effect.die('offline statement only'), PgClient.makeCompiler(), [], (rows) => rows);
    const [sql, parameters] = discoveryRebuildRefusalStatement({
      admin,
      correlationId: 'correlation',
      idempotencyKey: 'key',
      legalEntityId: 'seller',
      staffPrincipalId: 'staff',
      tenantId: 'tenant',
    }).compile();
    const { stmts } = yield* Effect.tryPromise(() => parse(sql));
    expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
    expect(parameters).toContain('correlation');
    expect(parameters).toContain('key');
    expect(parameters).toContain('staff');
    expect(sql).toContain("a.event_type = 'action.rejected'");
    expect(sql).toContain('left join core.audit_events');
    expect(sql).toContain("i.status = 'succeeded' or a.outcome = 'succeeded'");
    expect(sql).toContain('jsonb_build_array(selling_legal_entity_id, requested)');
  }),
);

it.effect('rejects equal-count replacements, another seller queue change, success and vacuous history', () =>
  Effect.gen(function* verifyRefusal() {
    const before = {
      denied: null,
      events: '{a,b}',
      messages: '{c,d}',
      queues: '{[seller,[]],[other,[]]}',
      seller_history: true,
      succeeded: false,
    };
    const after = { ...before, denied: true };
    yield* checkDiscoveryRebuildRefusal(before, after);
    yield* Effect.flip(checkDiscoveryRebuildRefusal(after, after));
    for (const change of [
      { denied: false },
      { denied: null },
      { events: '{a,e}' },
      { messages: '{c,f}' },
      { queues: '{[seller,[]],[other,[work]]}' },
      { succeeded: true },
      { seller_history: false },
    ]) {
      expect(Exit.isFailure(yield* Effect.exit(checkDiscoveryRebuildRefusal(before, { ...after, ...change })))).toBe(
        true,
      );
    }
    for (const change of [
      { events: '{}' },
      { messages: '{}' },
      { queues: '{}' },
      { seller_history: false },
      { succeeded: true },
    ]) {
      const invalid = { ...before, ...change };
      expect(Exit.isFailure(yield* Effect.exit(checkDiscoveryRebuildRefusal(invalid, { ...after, ...change })))).toBe(
        true,
      );
    }
  }),
);
