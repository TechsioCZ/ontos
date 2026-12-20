import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { PgClient } from '@effect/sql-pg';
import { Effect, Schema } from 'effect';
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
      const [, historical] = discoveryCodeStatement({
        ...owner,
        formerSku: 'LEGACY-CUP-7149',
        kind: 'sku',
      }).compile();

      expect(historical).toEqual([
        ...parameters.slice(0, 2),
        '1/v/1/variant',
        'sku',
        'historical',
        ...parameters.slice(5, -1),
        'LEGACY-CUP-7149',
      ]);

      const catalogBasis = yield* Schema.decodeUnknownEffect(CatalogSearchBasisSchema)({
        incarnation: '00000000-0000-4000-8000-000000000001',
        inventoryEpoch: '3',
        locale: 'cs-CZ',
        schemaVersion: '1',
        sourceEpoch: '7',
        tenantId: '00000000-0000-4000-8000-000000000002',
      });
      const [currentSql, current] = discoveryCodeStatement({ ...owner, catalogBasis, kind: 'currentSku' }).compile();
      expect((yield* Effect.tryPromise(() => parse(currentSql))).stmts).toHaveLength(1);

      expect(current).toEqual([
        ...historical.slice(0, 4),
        'current',
        ...parameters.slice(5, -1),
        'NATIVE-MUG-CS-001',
        yield* Schema.encodeEffect(Schema.fromJsonString(CatalogSearchBasisSchema))(catalogBasis),
      ]);
    }),
);

it.effect('rejects missing, wrong, unbound and duplicate ownership', () =>
  Effect.gen(function* checkOwnership() {
    const match = { attributed: true };
    const wrong = { attributed: false };
    yield* checkDiscoveryCodeRows([match]);
    for (const rows of [[], [wrong], [{ attributed: null }], [match, wrong], [match, match]]) {
      const error = yield* Effect.flip(checkDiscoveryCodeRows(rows));
      expect(error).toBeInstanceOf(Error);
    }
  }),
);
