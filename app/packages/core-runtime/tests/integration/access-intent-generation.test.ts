import { NodeServices } from '@effect/platform-node';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { testDatabaseClients } from '../support/database.ts';
import {
  ACCESS_INTENT_GENERATION_EXEMPT_TABLES,
  ACCESS_INTENT_GENERATION_TABLES,
  ACCESS_TABLE_INVENTORY,
} from '../../src/db/schema.ts';

it.layer(NodeServices.layer)('the access intent generation triggers', (suite) => {
  suite.effect('every intent table advances its generation on each write', () =>
    Effect.scoped(
      Effect.gen(function* installedTriggers() {
        const { admin } = yield* testDatabaseClients;
        const triggers = yield* admin<{ readonly event: number; readonly name: string; readonly transition: string }>`
        select c.relname as name, t.tgtype::integer as event,
               coalesce(t.tgnewtable, t.tgoldtable)::text as transition
          from pg_trigger t join pg_class c on c.oid = t.tgrelid
         where c.relnamespace = 'core'::regnamespace and t.tgenabled in ('O','A')
           and t.tgfoid = 'core.advance_access_intent_generation()'::regprocedure
           and (t.tgnewtable is null) <> (t.tgoldtable is null)`;
        // PostgreSQL's statement-level AFTER trigger flags: INSERT=4, DELETE=8, UPDATE=16.
        const expected = ACCESS_INTENT_GENERATION_TABLES.flatMap((name) =>
          [4, 8, 16].map((event) => ({ event, name, transition: 'written_rows' })),
        );
        expect(triggers).toHaveLength(expected.length);
        expect(triggers).toEqual(expect.arrayContaining(expected));
        // Every exemption names an access table, and every access table is either an intent table or exempt.
        const inventory = new Set<string>(ACCESS_TABLE_INVENTORY);
        expect(Object.keys(ACCESS_INTENT_GENERATION_EXEMPT_TABLES).every((table) => inventory.has(table))).toBe(true);
        expect(
          ACCESS_INTENT_GENERATION_TABLES.length + Object.keys(ACCESS_INTENT_GENERATION_EXEMPT_TABLES).length,
        ).toBe(inventory.size);
      }),
    ),
  );
});
