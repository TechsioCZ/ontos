import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { PgClient } from '@effect/sql-pg';
import { Effect, Schema, Stream } from 'effect';
import { Statement } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';

import {
  discoveryInventorySealStatement,
  verifyDiscoveryInventorySeal,
} from '../integration/support/commerce-search-discovery-inventory-seal.mts';

const unexpected = () => Effect.die('Unexpected statement');
const offline = (rows: readonly { readonly verified: boolean | null }[]) =>
  Statement.make(
    Effect.succeed({
      execute: () => Effect.succeed(rows),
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
const tenantId = '00000000-0000-4000-8000-000000000002';
const basis = Schema.decodeUnknownEffect(CatalogSearchBasisSchema)({
  incarnation: '00000000-0000-4000-8000-000000000001',
  inventoryEpoch: '3',
  locale: 'cs-CZ',
  schemaVersion: '1',
  sourceEpoch: '7',
  tenantId,
});
const slice = {
  knownProductId: 'known',
  knownVariantId: 'original',
  languageTag: 'cs-CZ',
  legalEntityId: 'seller',
  marketId: 'cz',
  projectionRevision: 'lane:7:8:9',
  storefrontAppId: 'shop',
  tenantId,
};
const inventory = { inventoryProductId: 'added', inventoryVariantId: 'incoming' };

it.effect('pins the public generation and swaps exact ownership only after recovery', () =>
  Effect.gen(function* checkStatements() {
    const catalogBasis = yield* basis;
    const scope = [
      tenantId,
      'seller',
      'shop',
      'cz',
      'cs-CZ',
      'lane:7:8:9',
      yield* Schema.encodeEffect(Schema.fromJsonString(CatalogSearchBasisSchema))(catalogBasis),
    ];
    const input = { ...slice, admin: offline([]), catalogBasis };
    const original = [
      'QUARTZ-NEW-962',
      'known',
      `display/${tenantId}/commerce.catalog/commerce.catalog.variant/original`,
      '1/v/1/original',
      'QUARTZ-OLD-804',
    ];
    const [before, initial] = discoveryInventorySealStatement({ ...input, phase: 'before' }).compile();
    const [paused, held] = discoveryInventorySealStatement({ ...input, ...inventory, phase: 'paused' }).compile();
    const [recovered, current] = discoveryInventorySealStatement({
      ...input,
      ...inventory,
      phase: 'recovered',
    }).compile();
    expect(initial).toEqual(['known', ...original, ...scope]);
    expect(held).toEqual(['known', 'added', ...original, ...scope]);
    expect(current).toEqual([
      'known',
      'added',
      'QUARTZ-OLD-804',
      'added',
      `display/${tenantId}/commerce.catalog/commerce.catalog.variant/incoming`,
      '1/v/1/incoming',
      'QUARTZ-NEW-962',
      ...scope,
    ]);
    expect(paused).toContain('= array[]::text[]');
    expect(recovered).toBe(paused.replace('array[]::text[]', "array['public']"));
    for (const sql of [before, paused, recovered]) {
      const { stmts } = yield* Effect.tryPromise(() => parse(sql));
      expect(stmts).toHaveLength(1);
      expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
      expect(sql).toContain('p.generation_key = r.active_generation_key');
      expect(sql).toContain("r.staging_json->>'generationKey' = r.active_generation_key");
      expect(sql).toContain("r.staging_json->>'digest' = r.fingerprint");
      expect(sql).toContain('m.ordinal = c.member_ordinal');
      expect(sql).toContain(') = array[true] as verified');
    }
  }),
);

it.effect('accepts only a single verified serving scope', () =>
  Effect.gen(function* checkRows() {
    const catalogBasis = yield* basis;
    const verify = (admin: Statement.Constructor) =>
      verifyDiscoveryInventorySeal({ ...slice, admin, catalogBasis, phase: 'before' });
    const valid = { verified: true };
    yield* verify(offline([valid]));
    for (const rows of [[], [valid, valid], [{ verified: null }], [{ verified: false }]]) {
      expect((yield* Effect.flip(verify(offline(rows)))).message).toBe(
        rows.length === 1
          ? 'Discovery inventory seal before: product or SKU mismatch'
          : 'Discovery inventory seal before: missing or competing generation',
      );
    }
  }),
);
