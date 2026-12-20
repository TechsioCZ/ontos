import { describe, expect, it } from 'effect-rstest';
import { Array as EffectArray, Option, Order, Schema } from 'effect';
import { readFileSync, readdirSync } from 'node:fs';
import { commerceSearchManifest } from '../../vertical.manifest.ts';

// D26 / H6 (#1709), H-QUERY-RETENTION A: no customer query, query history or hash of one is persisted.

const operations = readFileSync(new URL('../../docs/OPERATIONS.md', import.meta.url), 'utf-8');
const migrationRoot = new URL('../../drizzle/', import.meta.url);

const decodeSnapshot = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      ddl: Schema.Array(
        Schema.StructWithRest(
          Schema.Struct({
            entityType: Schema.optionalKey(Schema.String),
            name: Schema.optionalKey(Schema.String),
            schema: Schema.optionalKey(Schema.String),
          }),
          [Schema.Record(Schema.String, Schema.Unknown)],
        ),
      ),
    }),
  ),
);

/** The Core evidence mode of a Read; the public registration type does not expose it. */
const decodeReadEvidence = Schema.decodeUnknownOption(
  Schema.Struct({
    evidencePolicy: Schema.Struct({ captureMode: Schema.Literals(['hash_only', 'metadata_only', 'none']) }),
  }),
);

/** The tables the newest migration leaves in the database: what Search can actually persist. */
const migratedTables = () => {
  const latest = EffectArray.sort(readdirSync(migrationRoot), Order.String).at(-1);
  const { ddl } = decodeSnapshot(readFileSync(new URL(`${latest}/snapshot.json`, migrationRoot), 'utf-8'));
  return EffectArray.sort(
    ddl.filter(({ entityType }) => entityType === 'tables').map(({ name, schema }) => `${schema}.${name}`),
    Order.String,
  );
};

const documentedTables = () => {
  const start = operations.indexOf('\n## What Search stores\n');
  expect(start).toBeGreaterThan(-1);
  const end = operations.indexOf('\n## ', start + 1);
  return [...operations.slice(start, end).matchAll(/^\| `(?<table>commerce_search\.[a-z_]+)` *\|/gmu)].map(
    ({ groups }) => groups?.['table'],
  );
};

describe('Commerce Search query retention', () => {
  it('records no query hash for any read, and no evidence row for the reads that carry a query', () => {
    const reads = (commerceSearchManifest.publicSurface.operationContracts ?? []).flatMap(({ apiKey, registration }) =>
      Option.match(decodeReadEvidence(registration.descriptor), {
        onNone: () => [],
        onSome: ({ evidencePolicy }) => [[apiKey, evidencePolicy.captureMode] as const],
      }),
    );
    expect(
      EffectArray.sort(
        reads.map(([apiKey]) => apiKey),
        Order.String,
      ),
    ).toEqual(EffectArray.sort(Object.keys(commerceSearchManifest.publicSurface.api), Order.String));
    // `hash_only` is the Core mode that writes `query_hash`; the other modes write neither the input nor a hash of it.
    expect(reads.filter(([, captureMode]) => captureMode === 'hash_only')).toEqual([]);
    const captureModes = new Map(reads);
    // The four reads a shopper's question reaches, and staff's preview authorization, whose intent carries one.
    const queryReads = [
      'guest-preview',
      'staff-preview-authorize',
      'storefront-product-search',
      'storefront-search',
      'storefront-search-suggestions',
    ];
    expect(queryReads.map((apiKey) => [apiKey, captureModes.get(apiKey)])).toEqual(
      queryReads.map((apiKey) => [apiKey, 'none']),
    );
  });

  it('lists every migrated Commerce Search table, once, in the retention table of the operations doc', () => {
    const tables = migratedTables();
    expect(tables).toContain('commerce_search.gateway_assertion_redemptions');
    expect(tables.every((table) => table.startsWith('commerce_search.'))).toBe(true);
    const documented = documentedTables();
    expect(new Set(documented).size).toBe(documented.length);
    expect(
      EffectArray.sort(
        documented.filter((table) => table !== undefined),
        Order.String,
      ),
    ).toEqual(tables);
  });
});
