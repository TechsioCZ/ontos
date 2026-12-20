import { PgClient } from '@effect/sql-pg';
import { Effect, Stream } from 'effect';
import { Statement } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';
import { discoveryHiddenMutationStatement } from '../integration/support/commerce-search-discovery-hidden-mutation.mts';

const unexpected = () => Effect.die('Unexpected statement');
const admin = Statement.make(
  Effect.succeed({
    execute: unexpected,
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
const input = {
  admin,
  catalog: { hidden: 'hidden', hiddenVariant: 'hidden-variant', permitted: 'known', permittedVariant: 'known-variant' },
  languageTag: 'cs-CZ',
  legalEntityId: 'seller',
  marketId: 'market',
  projectionRevision: 'revision',
  storefrontAppId: 'store',
  tenantId: 'tenant',
};
it.effect('pins both reads to the live public slice and independently checks the new owner pair', () =>
  Effect.gen(function* inspect() {
    const [before, initial] = discoveryHiddenMutationStatement(input).compile();
    const [after, values] = discoveryHiddenMutationStatement(input, {
      productId: 'new-product',
      variantId: 'new-variant',
    }).compile();
    for (const sql of [before, after]) {
      const { stmts } = yield* Effect.tryPromise(() => parse(sql));
      expect(stmts).toHaveLength(1);
      expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
    }

    expect(initial).toContain(input.tenantId);
    expect(values).toContain(input.tenantId);
    expect(values).toContain('display/tenant/commerce.catalog/commerce.catalog.variant/new-variant');
    expect(values.filter((value) => value === 'new-product')).toHaveLength(3);
  }),
);
