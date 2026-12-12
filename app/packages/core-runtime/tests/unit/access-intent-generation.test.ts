import { fileURLToPath } from 'node:url';

import { NodeFileSystem } from '@effect/platform-node';
import { Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ACCESS_INTENT_GENERATION_EXEMPT_TABLES,
  ACCESS_INTENT_GENERATION_TABLES,
  ACCESS_TABLE_INVENTORY,
} from '../../src/db/schema.ts';

/*
 * A memoized staff search admission is current exactly while its tenant's access intent generation is unchanged, so
 * every access intent table must advance it on every insert, update and delete. A table added to the access inventory
 * without its triggers (or without a reasoned exemption) fails here.
 */
const drizzleDirectory = fileURLToPath(new URL('../../drizzle/', import.meta.url));
const TRIGGER =
  /CREATE TRIGGER "[a-z_]+" AFTER (?<event>INSERT|UPDATE|DELETE) ON "core"\."(?<table>[a-z_]+)" REFERENCING (?<transition>NEW|OLD) TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core\.advance_access_intent_generation\(\);/gu;

const coreMigrations = Effect.gen(function* readCoreMigrations() {
  const fileSystem = yield* FileSystem.FileSystem;
  const folders = (yield* fileSystem.readDirectory(drizzleDirectory)).toSorted();
  const migrations = yield* Effect.forEach(
    folders,
    (folder) =>
      fileSystem.readFileString(`${drizzleDirectory}/${folder}/migration.sql`).pipe(Effect.orElseSucceed(() => '')),
    { concurrency: 4 },
  );
  return migrations.join('\n');
});

it.layer(NodeFileSystem.layer)('the access intent generation triggers', (suite) => {
  suite.effect(
    'every access intent table advances the generation on every write, and nothing else does',
    Effect.fnUntraced(function* everyIntentTable() {
      const sql = yield* coreMigrations;
      const triggers = [...sql.matchAll(TRIGGER)].map(({ groups }) => ({
        event: groups?.['event'] ?? '',
        table: groups?.['table'] ?? '',
        transition: groups?.['transition'] ?? '',
      }));
      const expected = ACCESS_INTENT_GENERATION_TABLES.flatMap((table) => [
        `${table}:DELETE:OLD`,
        `${table}:INSERT:NEW`,
        `${table}:UPDATE:NEW`,
      ]).toSorted();
      expect(
        triggers.map(({ event, table, transition }) => `${table}:${event}:${transition}`).toSorted(),
      ).toStrictEqual(expected);
      // Every exemption names an access table, and every access table is either an intent table or exempt.
      const inventory = new Set<string>(ACCESS_TABLE_INVENTORY);
      expect(Object.keys(ACCESS_INTENT_GENERATION_EXEMPT_TABLES).every((table) => inventory.has(table))).toBe(true);
      expect(ACCESS_INTENT_GENERATION_TABLES.length + Object.keys(ACCESS_INTENT_GENERATION_EXEMPT_TABLES).length).toBe(
        inventory.size,
      );
    }),
  );
});
