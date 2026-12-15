import { Cause, Effect, Exit } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { readAuthorizedFacetManifest } from '../../src/search/structured/authorized-manifest.ts';
import { makeTestDatabase } from '../support/database.ts';

const binding = 'a'.repeat(64);
const first = '00000000-0000-4000-8000-000000000001';
const second = '00000000-0000-4000-8000-000000000002';
const scope = { profileFingerprint: binding, scopeId: '17', tenantId: '00000000-0000-4000-8000-000000000003' };
const term = (value: string) => ({ facet: 'color', payload: `private-${value}`, term: value });
const row = (id: string, ...values: string[]) => ({ dictionary: { binding, entries: values.map(term) }, entry_id: id });
const read = Effect.fnUntraced(function* read(ids: readonly string[] | undefined, rows: readonly object[]) {
  const database = yield* makeTestDatabase((statement, params) => {
    if (!statement.includes('search_index_entries')) {
      return Effect.succeed([]);
    }
    expect(statement).toContain("facets_json->'facetDictionary'");
    expect(statement).toContain('i.search_index_entry_id = approved.entry_id');
    expect(ids?.length).toBeGreaterThan(0);
    const quoted = ids?.map((id) => `"${id}"`).join(',');
    expect(params).toEqual([`{${quoted}}`, scope.tenantId, scope.scopeId]);
    return Effect.succeed(rows);
  });
  return yield* database.transaction((transaction) =>
    readAuthorizedFacetManifest(transaction, ids === undefined ? scope : { ...scope, approvedEntryIds: ids }, binding),
  );
});

describe('authorized facet manifest', () => {
  it.effect('recounts shared terms in canonical order from only approved rows', () =>
    Effect.gen(function* recount() {
      expect(yield* read([first, second], [row(second, 'red'), row(first, 'red', 'blue')])).toEqual({
        binding,
        kind: 'ready',
        rows: [
          { ...term('blue'), documents: 1 },
          { ...term('red'), documents: 2 },
        ],
      });
    }),
  );
  it.effect('distinguishes empty approval and empty vocabulary from absent or inconsistent dictionaries', () =>
    Effect.gen(function* empty() {
      const ready = { binding, kind: 'ready', rows: [] };
      expect(yield* read([], [])).toEqual(ready);
      expect(yield* read([first], [row(first)])).toEqual(ready);
      for (const dictionary of [
        null,
        { binding: 'b'.repeat(64), entries: [] },
        row(first, 'red', 'red').dictionary,
        { binding, entries: ['private'] },
      ]) {
        expect(yield* read([first], [{ dictionary, entry_id: first }])).toBeNull();
      }
    }),
  );
  it.effect('preserves the generation pin on byte overflow and rejects conflicting payloads', () =>
    Effect.gen(function* overflow() {
      const evidence = (payload: string) => ({
        dictionary: { binding, entries: [{ ...term('red'), payload }] },
        entry_id: first,
      });
      expect(yield* read([first], [evidence('x'.repeat(2 * 1024 * 1024))])).toEqual({ binding, kind: 'overflow' });
      expect(yield* read([first, second], [evidence('other'), row(second, 'red')])).toBeNull();
    }),
  );
  it.effect('fails privately for absent approval, duplicate, foreign or missing physical evidence', () =>
    Effect.gen(function* reject() {
      for (const attempt of [
        read(undefined, []),
        read([first, first], []),
        read([first], []),
        read([first], [row(second, 'red')]),
        read([first, second], [row(first, 'red'), row(first, 'red')]),
      ]) {
        const exit = yield* Effect.exit(attempt);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).not.toContain('private-red');
        }
      }
    }),
  );
});
