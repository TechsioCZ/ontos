import { PgClient } from '@effect/sql-pg';
import { Effect } from 'effect';
import { Statement } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';

import {
  discoveryHistorySnapshot,
  discoveryNoHistoryStatement,
} from '../integration/support/commerce-search-discovery-no-history.mts';

it.effect('checks storefront policies tenant-wide and checks client metadata across owners', () =>
  Effect.gen(function* parseObservation() {
    const admin = Statement.make(Effect.die('offline statement only'), PgClient.makeCompiler(), [], (rows) => rows);
    const [sql, parameters] = discoveryNoHistoryStatement({ admin, clientId: 'client', tenantId: 'tenant' }).compile();
    const { stmts } = yield* Effect.tryPromise(() => parse(sql));
    expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
    expect(parameters).toEqual(['client', 'tenant']);
    expect(sql).toContain("starts_with(evidence_policy_key, 'commerce.search.api.storefront-')");
    expect(sql).toContain('commerce.storefront-registry.api.resolve-storefront-client-binding.evidence.v1');
    for (const field of [
      'query_hash',
      'result_fingerprint_hash',
      'result_fingerprint_schema',
      'redaction_profile',
      'evidence_payload_json',
    ]) {
      expect(sql).toContain(`${field} is null`);
    }
  }),
);

it.effect('rejects vacuous controls, preexisting storefront evidence and missing fresh client admission', () =>
  Effect.gen(function* compareHistory() {
    const row = { bindings: 1, control: true, storefront: false, unsafe: false };
    const before = yield* discoveryHistorySnapshot([row]);
    yield* discoveryHistorySnapshot([{ ...row, bindings: 2 }], before);
    for (const rows of [
      [],
      [row, row],
      [{ ...row, control: false }],
      [{ ...row, storefront: true }],
      [{ ...row, bindings: 0 }],
      [{ ...row, unsafe: true }],
      [{ ...row, unsafe: null }],
      [{ ...row, storefront: null }],
    ]) {
      yield* Effect.flip(discoveryHistorySnapshot(rows));
      yield* Effect.flip(discoveryHistorySnapshot(rows, before));
    }
    yield* Effect.flip(discoveryHistorySnapshot([row], before));
  }),
);
