import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { listCustomerRecords } from '../../src/services/customer-list-persistence.service.ts';
import { customerListSelectHarness } from '../support/customer-list-select-harness.ts';
import { openPartyBoundaryClients } from '../support/database-boundary.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const dialect = new PgDialect();

/** The LIKE pattern the customer list compares `party.fold_search_text(...)` with when a person types `search`. */
const searchPattern = Effect.fn('CustomerSearchFolding.searchPattern')(function* searchPattern(search: string) {
  const { conditions, transaction } = customerListSelectHarness([[], [{ total: 0 }]]);
  yield* listCustomerRecords(
    transaction,
    { legalEntityId: '20000000-0000-4000-8000-000000000001', tenantId: '10000000-0000-4000-8000-000000000001' },
    { limit: 1, search, status: 'ALL' },
  );
  const [, filter] = conditions;
  const pattern =
    filter === undefined
      ? undefined
      : dialect.sqlToQuery(filter).params.find((value) => Predicate.isString(value) && value.startsWith('%'));
  return String(pattern);
});

it.live('folds a stored value exactly as the typed search, for every character PostgreSQL knows', () =>
  Effect.gen(function* everyCharacter() {
    const { runtime } = yield* openPartyBoundaryClients({ runtimeMaxConnections: 1 });
    const [row] = yield* runtime<{ readonly folded: string; readonly original: string }>`
      select original, party.fold_search_text(original) as folded
      from (
        select string_agg(chr(code), ' ' order by code) as original
        from (select generate_series(33, 55295) as code union all select generate_series(57344, 1114111)) as codes
        where unicode_assigned(chr(code)) and chr(code) not in ('%', '_', '\\')
      ) as characters`;
    const original = row?.original.split(' ') ?? [];
    const stored = row?.folded.split(' ') ?? [];
    const typed = (yield* searchPattern(row?.original ?? '')).slice(1, -1).split(' ');
    expect(original.length).toBeGreaterThan(100_000);
    expect(stored).toHaveLength(original.length);
    expect(original.filter((_, index) => stored[index] !== typed[index])).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.live('finds a name typed without its accents or in the other case', () =>
  Effect.gen(function* realNames() {
    const { runtime } = yield* openPartyBoundaryClients({ runtimeMaxConnections: 1 });
    for (const [stored, search] of [
      ['Příbramská ŽELEZÁŘSTVÍ', 'pribramska zelezarstvi'],
      ['Ľubomír Kŕdeľ', 'lubomir krdel'],
      ['ŁÓDŹ Śródmieście', 'łodz srodmiescie'],
      ['MÜLLER Großhandel', 'muller großhandel'],
      ['Kővári Győző', 'KOVARI GYOZO'],
      ['Ștefan Brâncuși', 'stefan brancusi'],
      ['Nguyễn Thị Ánh Đào', 'nguyen thi anh đao'],
      ['İSTANBUL Şişli', 'istanbul sisli'],
      ['ΓΕΏΡΓΙΟΣ', 'γεωργιος'],
      ['Андрей Королёв', 'АНДРЕЙ КОРОЛЕВ'],
      // The same name stored with separate combining marks.
      ['Dvořák'.normalize('NFD'), 'dvořák'],
    ] as const) {
      const pattern = yield* searchPattern(search);
      const [row] = yield* runtime<{ readonly found: boolean }>`
        select party.fold_search_text(${stored}) like ${pattern} as found`;
      expect(row?.found, `${stored} by ${search}`).toBe(true);
    }
  }).pipe(withStandInDatabaseClock),
);
