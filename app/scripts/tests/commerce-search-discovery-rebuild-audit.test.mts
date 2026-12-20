import { computeActionRequestHash, computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { PgClient } from '@effect/sql-pg';
import { Effect } from 'effect';
import { Statement } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';

import {
  checkDiscoveryRebuildAuditRows,
  discoveryRebuildAuditStatement,
} from '../integration/support/commerce-search-discovery-rebuild-audit.mts';

it.effect('binds the generated REBUILD request and its exact result to one seller and API-key principal', () =>
  Effect.gen(function* checkStatement() {
    const admin = Statement.make(Effect.die('offline statement only'), PgClient.makeCompiler(), [], (rows) => rows);
    const [sql, parameters] = discoveryRebuildAuditStatement({
      admin,
      correlationId: 'correlation',
      idempotencyKey: 'retry',
      languageTag: 'cs-CZ',
      legalEntityId: 'seller',
      marketId: 'cz',
      requesterId: 'integration',
      requestId: 'invocation',
      storefrontAppId: 'shop',
      tenantId: 'tenant',
    }).compile();
    const { stmts } = yield* Effect.tryPromise(() => parse(sql));
    expect(stmts).toHaveLength(1);
    expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
    const actionKey = 'commerce.search.request-search-projection-work';
    expect(parameters).toEqual([
      'invocation',
      'tenant',
      'seller',
      'integration',
      'correlation',
      'retry',
      actionKey,
      'commerce.search.projection-work-requested.v1',
      'invocation',
      'seller',
      computeActionRequestHash({
        actionKey,
        normalizedPayload: { kind: 'REBUILD', languageTag: 'cs-CZ', marketId: 'cz', storefrontAppId: 'shop' },
        owningModuleKey: 'commerce.search',
        principal: { legalEntityId: 'seller', principalId: 'integration', tenantId: 'tenant' },
        schemaVersion: '1',
        target: {},
      }),
      computeCanonicalValueHash({ requestId: 'invocation' }),
      'REBUILD',
      'cs-CZ',
      'cz',
      'shop',
    ]);
  }),
);

it.effect('rejects absent, duplicate, competing, missing and misbound evidence at every link', () =>
  Effect.gen(function* checkRows() {
    const match = { binding: true, executed: true, invocation: true, published: true, queued: true, wake: true };
    yield* checkDiscoveryRebuildAuditRows([match]);
    yield* Effect.flip(checkDiscoveryRebuildAuditRows([]));
    yield* Effect.flip(checkDiscoveryRebuildAuditRows([match, match]));
    for (const key of Object.keys(match)) {
      for (const value of [false, null]) {
        const wrong = { ...match, [key]: value };
        for (const rows of [[wrong], [match, wrong], [wrong, match]]) {
          const error = yield* Effect.flip(checkDiscoveryRebuildAuditRows(rows));
          expect(error).toBeInstanceOf(Error);
        }
      }
    }
  }),
);
