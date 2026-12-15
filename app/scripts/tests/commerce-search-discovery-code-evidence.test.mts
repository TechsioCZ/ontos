import { PgClient } from '@effect/sql-pg';
import { Effect } from 'effect';
import { Statement } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';

import {
  checkDiscoveryCodeRows,
  discoveryCodeStatement,
} from '../integration/support/commerce-search-discovery-code-evidence.mts';

it.effect(
  'checks package and original Variant targets in the pinned public generation without filtering competing owners',
  () =>
    Effect.gen(function* checkStatement() {
      const admin = Statement.make(Effect.die('offline statement only'), PgClient.makeCompiler(), [], (rows) => rows);
      const owner = {
        admin,
        languageTag: 'cs-CZ',
        legalEntityId: 'seller',
        marketId: 'cz',
        productId: 'product',
        projectionRevision: 'lane:7:8:9',
        storefrontAppId: 'shop',
        tenantId: 'tenant',
        variantId: 'variant',
      };
      const [sql, parameters] = discoveryCodeStatement({
        ...owner,
        contentRevision: 17,
        gtin: '00012345600012',
        kind: 'gtin',
        packageDefinitionId: 'definition',
      }).compile();
      const { stmts } = yield* Effect.tryPromise(() => parse(sql));
      expect(stmts).toHaveLength(1);
      expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
      expect(parameters).toEqual([
        'product',
        'display/tenant/commerce.catalog/commerce.catalog.variant/variant',
        '1/l/1/definition/17',
        'gtin',
        'current',
        'tenant',
        'seller',
        'shop',
        'cz',
        'cs-CZ',
        'lane:7:8:9',
        '00012345600012',
      ]);
      const [historicalSql, historical] = discoveryCodeStatement({
        ...owner,
        formerSku: 'LEGACY-CUP-7149',
        kind: 'sku',
      }).compile();
      expect(historicalSql).toBe(sql);
      expect(historical).toEqual([
        ...parameters.slice(0, 2),
        '1/v/1/variant',
        'sku',
        'historical',
        ...parameters.slice(5, -1),
        'LEGACY-CUP-7149',
      ]);
      expect(sql).toContain('select e.resource_id = $1 and m.member_key = $2 and c.target = $3');
      expect(sql).toContain('and c.code_kind = $4 and c.state = $5 as attributed');
      expect(sql).toContain('l.lane_id = s.serving_lane_id');
      expect(sql).toContain("l.state = 'SERVING'");
      expect(sql).toContain("(l.successor->>'sealRevision')::bigint <= l.seal_revision");
      expect(sql).toContain(
        'r.active_revision = l.core_active_revision and r.invalidation_revision = l.core_invalidation_revision',
      );
      expect(sql).toContain('p.generation_key = r.active_generation_key');
      expect(sql).toContain("p.corpus_kind = 'public'");
      expect(sql).toContain('m.ordinal = c.member_ordinal');
      expect(sql).toContain('and c.code_value = $12');
    }),
);

it.effect('rejects missing, wrong, unbound and duplicate ownership with bounded diagnostics', () =>
  Effect.gen(function* checkOwnership() {
    const match = { attributed: true };
    const wrong = { attributed: false };
    yield* checkDiscoveryCodeRows([match]);
    for (const rows of [[], [wrong], [{ attributed: null }], [match, wrong], [match, match]]) {
      const error = yield* Effect.flip(checkDiscoveryCodeRows(rows));
      expect(error.message).toBe('Discovery did not prove unique serving code attribution');
    }
  }),
);
