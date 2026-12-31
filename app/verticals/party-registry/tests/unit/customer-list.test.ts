import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { NodeServices } from '@effect/platform-node';
import { DateTime, Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { PrincipalIdSchema, RecordKeySchema } from '@app/core-runtime/access/ids';

import { CustomerListRequestSchema, CustomerListResponseSchema } from '../../shared/apis/customer-list.ts';
import {
  counterparties,
  counterpartyRolePeriods,
  parties,
  partyContactPoints,
  partyOfficialIdentifiers,
} from '../../src/db/schema.ts';
import {
  assembleCustomerListItems,
  listCustomerRecords,
} from '../../src/services/customer-list-persistence.service.ts';
import { customerListSelectHarness as harness } from '../support/customer-list-select-harness.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const counterpartyId = '30000000-0000-4000-8000-000000000001';
const aliasPartyId = '40000000-0000-4000-8000-000000000001';
const canonicalPartyId = '40000000-0000-4000-8000-000000000002';
const date = (instant: string): Date => DateTime.toDateUtc(DateTime.makeUnsafe(instant));

const idOf = (prefix: string, index: number) => `${prefix}-0000-4000-8000-${String(index).padStart(12, '0')}`;
const counterpartyRowOf = (index: number, createdAt = '2026-01-05T08:00:00.000Z') => ({
  archivedAt: null,
  counterpartyId: idOf('30000000', index),
  createdAt: date(createdAt),
  partyId: idOf('40000000', index),
});
const partyRowOf = (index: number) => ({
  archivedAt: null,
  currentDisplayName: `Customer ${index}`,
  partyId: idOf('40000000', index),
  revision: 1,
});
/** Page rows as the database answers them: each carries how many customers match the whole filter. */
const matched = (total: number, rows: readonly object[]) => rows.map((row) => ({ ...row, total }));
const statsRow = (overrides: Partial<Record<'archived' | 'newLast30Days' | 'total' | 'withEmail', number>> = {}) => ({
  archived: 0,
  newLast30Days: 0,
  total: 1,
  withEmail: 0,
  ...overrides,
});
const identityAliases = (partyIds: readonly string[]) =>
  Effect.succeed(new Map(partyIds.map((partyId) => [partyId, partyId])));

const counterpartyRow = {
  archivedAt: null,
  counterpartyId,
  createdAt: date('2026-01-05T08:00:00.000Z'),
  partyId: aliasPartyId,
};

const partyRow = {
  archivedAt: null,
  currentDisplayName: 'Strojírny Vysočina s.r.o.',
  partyId: canonicalPartyId,
  revision: 3,
};

const dialect = new PgDialect();
const sqlOf = (condition: Parameters<typeof dialect.sqlToQuery>[0]) => dialect.sqlToQuery(condition);
const conditionAt = (conditions: readonly Parameters<typeof dialect.sqlToQuery>[0][], index: number) => {
  const condition = conditions[index];
  if (condition === undefined) {
    throw new Error(`Missing SQL condition at index ${index}`);
  }
  return condition;
};
const recordKeyOf = (id: string) => Schema.decodeSync(RecordKeySchema)(id);
const principalIdOf = (id: string) => Schema.decodeSync(PrincipalIdSchema)(id);

const readScopeConditions = (tenant: string, legalEntity: string) =>
  Effect.gen(function* read() {
    const { conditions, transaction } = harness([[statsRow({ total: 1 })], []]);
    yield* listCustomerRecords(
      transaction,
      { legalEntityId: legalEntity, tenantId: tenant },
      { limit: 50, status: 'ACTIVE' },
      identityAliases,
    );
    return conditions.map((condition) => sqlOf(condition));
  });

const readSearchCondition = (search: string) =>
  Effect.gen(function* read() {
    const { conditions, transaction } = harness([[statsRow({ total: 0 })], []]);
    yield* listCustomerRecords(
      transaction,
      { legalEntityId, tenantId },
      { hasCompanyId: true, limit: 50, search, status: 'ARCHIVED' },
      identityAliases,
    );
    // The first condition is the whole-register stats scope; the second is the filtered list/count query.
    return sqlOf(conditionAt(conditions, 1));
  });

it('flattens identifiers and the first current channel of each type onto the canonical Party', () => {
  const items = assembleCustomerListItems(
    tenantId,
    [{ ...counterpartyRow, canonicalPartyId }],
    [partyRow],
    [
      { identifierTypeKey: 'CZ_DIC', normalizedValue: 'CZ27082440', partyId: canonicalPartyId },
      { identifierTypeKey: 'ICO', normalizedValue: '27082440', partyId: canonicalPartyId },
    ],
    [
      { city: null, contactPointType: 'EMAIL', displayValue: 'obchod@vysocina.cz', partyId: canonicalPartyId },
      { city: null, contactPointType: 'EMAIL', displayValue: 'fakturace@vysocina.cz', partyId: canonicalPartyId },
      { city: null, contactPointType: 'PHONE', displayValue: '+420 567 123 456', partyId: canonicalPartyId },
      { city: 'Jihlava', contactPointType: 'ADDRESS', displayValue: null, partyId: canonicalPartyId },
    ],
  );

  expect(items).toEqual([
    {
      city: 'Jihlava',
      companyId: '27082440',
      counterpartyId,
      counterpartyRef: {
        moduleId: 'party.registry',
        resourceId: counterpartyId,
        resourceType: 'party.registry.counterparty',
        tenantId,
      },
      createdAt: '2026-01-05T08:00:00.000Z',
      displayName: 'Strojírny Vysočina s.r.o.',
      email: 'obchod@vysocina.cz',
      partyId: canonicalPartyId,
      partyRef: {
        moduleId: 'party.registry',
        resourceId: canonicalPartyId,
        resourceType: 'party.registry.party',
        tenantId,
      },
      partyRevision: 3,
      phone: '+420 567 123 456',
      status: 'ACTIVE',
      vatId: 'CZ27082440',
    },
  ]);
  expect(Schema.is(CustomerListResponseSchema)({ items, stats: statsRow({ total: 1 }), total: 1 })).toBe(true);
});

it('marks a customer archived when either its Counterparty or canonical Party is archived', () => {
  const archivedAt = date('2026-02-01T00:00:00.000Z');
  const items = assembleCustomerListItems(
    tenantId,
    [{ ...counterpartyRow, archivedAt, canonicalPartyId }],
    [partyRow],
    [],
    [],
  );

  expect(items?.map(({ email, status }) => ({ email, status }))).toEqual([{ email: null, status: 'ARCHIVED' }]);
});

it('fails closed when a Counterparty has no canonical Party row', () => {
  expect(assembleCustomerListItems(tenantId, [{ ...counterpartyRow, canonicalPartyId }], [], [], [])).toBeUndefined();
});

it.effect('reads one scoped page, resolves aliases, and loads Party facts in one bounded pass', () =>
  Effect.gen(function* testListCustomers() {
    yield* DateTime.makeUnsafe('2026-10-05T00:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const { selectedTables, selectsLog, transaction } = harness([
      [statsRow({ total: 1 })],
      [counterpartyRow, counterpartyRow],
      [partyRow],
      [{ identifierTypeKey: 'ICO', normalizedValue: '27082440', partyId: canonicalPartyId }],
      [{ city: 'Jihlava', contactPointType: 'ADDRESS', displayValue: null, partyId: canonicalPartyId }],
    ]);

    const page = yield* listCustomerRecords(
      transaction,
      { legalEntityId, tenantId },
      { limit: 50, status: 'ACTIVE' },
      (partyIds) =>
        Effect.succeed(
          new Map(partyIds.map((partyId) => [partyId, partyId === aliasPartyId ? canonicalPartyId : partyId])),
        ),
    );

    expect([...new Set(selectedTables)].toSorted()).toEqual([
      'counterparties',
      'customer_list_canonical_party',
      'parties',
      'party_aliases',
      'party_contact_points',
      'party_official_identifiers',
    ]);
    expect(selectsLog).toHaveLength(5);
    expect(selectsLog[1]).toMatchObject({ limit: 50, ordered: true });
    expect(page.total).toBe(1);
    expect(page.stats).toEqual(statsRow({ total: 1 }));
    expect(
      page.items.map(({ city, companyId, counterpartyId: id, partyId }) => ({ city, companyId, id, partyId })),
    ).toEqual([{ city: 'Jihlava', companyId: '27082440', id: counterpartyId, partyId: canonicalPartyId }]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('keeps a page bounded and uses the requested offset past the first 500 rows', () =>
  Effect.gen(function* testDeepPage() {
    yield* DateTime.makeUnsafe('2026-10-05T00:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const { selectsLog, transaction } = harness([
      [statsRow({ total: 502 })],
      [counterpartyRowOf(500), counterpartyRowOf(501)],
      [partyRowOf(500), partyRowOf(501)],
      [],
      [],
    ]);

    const page = yield* listCustomerRecords(
      transaction,
      { legalEntityId, tenantId },
      { limit: 50, offset: 500, status: 'ACTIVE' },
      identityAliases,
    );

    expect(page.total).toBe(502);
    expect(page.items.map((item) => item.counterpartyId)).toEqual([
      counterpartyRowOf(500).counterpartyId,
      counterpartyRowOf(501).counterpartyId,
    ]);
    expect(selectsLog).toHaveLength(5);
    // Page 11 at 50 rows per page starts at row 500; the response stays bounded by the page size.
    expect(selectsLog[1]).toMatchObject({ limit: 50, offset: 500, ordered: true });
    expect(page.items.length).toBeLessThanOrEqual(50);
    expect(Schema.is(CustomerListResponseSchema)({ items: page.items, stats: page.stats, total: page.total })).toBe(
      true,
    );
  }).pipe(withStandInDatabaseClock),
);

it.effect('returns an empty page without loading Party facts when the filtered count is zero', () =>
  Effect.gen(function* testEmptyList() {
    const { selectedTables, selectsLog, transaction } = harness([[statsRow({ total: 0 })], []]);

    const page = yield* listCustomerRecords(
      transaction,
      { legalEntityId, tenantId },
      { limit: 10, status: 'ALL' },
      identityAliases,
    );

    expect(page).toEqual({ items: [], stats: statsRow({ total: 0 }), total: 0 });
    // The tiles already say that nobody matches.
    expect(selectsLog).toHaveLength(1);
    expect(selectedTables).not.toContain('party_official_identifiers');
    expect(selectedTables).not.toContain('party_contact_points');
  }).pipe(withStandInDatabaseClock),
);

it.effect('runs a constant number of set-based queries for a full 200-row page (no per-row queries)', () =>
  Effect.gen(function* testQueryCount() {
    const rows = Array.from({ length: 200 }, (_, index) => counterpartyRowOf(index));
    const partyRows = Array.from({ length: 200 }, (_, index) => partyRowOf(index));
    const { selectsLog, transaction } = harness([[statsRow({ total: 50_000 })], rows, partyRows, [], []]);

    const page = yield* listCustomerRecords(
      transaction,
      { legalEntityId, tenantId },
      { limit: 200, offset: 0, status: 'ACTIVE' },
      identityAliases,
    );

    expect(page.items).toHaveLength(200);
    expect(page.total).toBe(50_000);
    // stats + page rows + parties + identifiers + contacts: independent of the row count.
    expect(selectsLog).toHaveLength(5);
    expect(selectsLog[1]).toMatchObject({ limit: 200, ordered: true });
  }).pipe(withStandInDatabaseClock),
);

it.effect('takes the total of a status from the tiles instead of counting the register again', () =>
  Effect.gen(function* testCountedStatus() {
    const stats = statsRow({ archived: 2, total: 7 });
    for (const [status, total] of [
      ['ACTIVE', 5],
      ['ARCHIVED', 2],
      ['ALL', 7],
    ] as const) {
      const read = harness([[stats], [counterpartyRowOf(0)], [partyRowOf(0)], [], []]);
      const page = yield* listCustomerRecords(
        read.transaction,
        { legalEntityId, tenantId },
        { limit: 1, status },
        identityAliases,
      );
      // The page rows carry no count of their own.
      expect(page.total).toBe(total);
      expect(page.items).toHaveLength(1);
    }
    // Any other filter matches a part the tiles do not count, so the page counts it.
    for (const filter of [{ search: 'dvorak' }, { hasCompanyId: true }]) {
      const read = harness([[stats], matched(3, [counterpartyRowOf(0)]), [partyRowOf(0)], [], []]);
      const page = yield* listCustomerRecords(
        read.transaction,
        { legalEntityId, tenantId },
        { ...filter, limit: 1, status: 'ACTIVE' },
        identityAliases,
      );
      expect(page.total).toBe(3);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('still answers how many customers match for a page past the last one', () =>
  Effect.gen(function* testPastTheEnd() {
    const { selectsLog, transaction } = harness([[statsRow({ total: 3 })], matched(3, [counterpartyRowOf(0)])]);

    const page = yield* listCustomerRecords(
      transaction,
      { legalEntityId, tenantId },
      { limit: 50, offset: 100, search: 'dvorak', status: 'ACTIVE' },
      identityAliases,
    );

    expect(page).toEqual({ items: [], stats: statsRow({ total: 3 }), total: 3 });
    expect(selectsLog).toHaveLength(2);
  }).pipe(withStandInDatabaseClock),
);

it.effect('leaves the whole-register tiles uncounted and out of the answer only when asked to', () =>
  Effect.gen(function* testWithoutTiles() {
    const { selectsLog, transaction } = harness([matched(1, [counterpartyRowOf(0)]), [partyRowOf(0)], [], []]);
    const page = yield* listCustomerRecords(
      transaction,
      { legalEntityId, tenantId },
      { limit: 50, stats: false, status: 'ACTIVE' },
      identityAliases,
    );

    expect(page.items).toHaveLength(1);
    expect(page.total).toBe(1);
    expect(page).not.toHaveProperty('stats');
    // Page rows with their total, parties, identifiers and contacts.
    expect(selectsLog).toHaveLength(4);

    const absent = yield* listCustomerRecords(
      harness([[]]).transaction,
      { legalEntityId, tenantId },
      { companyId: '45274649', limit: 1, stats: false, status: 'ACTIVE' },
      identityAliases,
    );
    expect(absent).toEqual({ items: [], total: 0 });
  }).pipe(withStandInDatabaseClock),
);

it.effect('keeps tenant and legal-entity isolation in every query condition', () =>
  Effect.gen(function* testTenantIsolation() {
    yield* DateTime.makeUnsafe('2026-10-05T00:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const otherTenantId = '10000000-0000-4000-8000-000000000009';
    const otherLegalEntityId = '20000000-0000-4000-8000-000000000009';
    const [first, second] = yield* Effect.all([
      readScopeConditions(tenantId, legalEntityId),
      readScopeConditions(otherTenantId, otherLegalEntityId),
    ]);
    expect(first.length).toBeGreaterThanOrEqual(2);
    for (const query of first) {
      expect(query.sql).toContain('"counterparties"."tenant_id" = $');
      expect(query.sql).toContain('"counterparties"."legal_entity_id" = $');
      expect(query.params).toContain(tenantId);
      expect(query.params).toContain(legalEntityId);
      expect(query.params).not.toContain(otherTenantId);
    }
    for (const query of second) {
      expect(query.params).toContain(otherTenantId);
      expect(query.params).toContain(otherLegalEntityId);
      expect(query.params).not.toContain(tenantId);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('pushes status, text search, phone digits and B2B filters into the database query', () =>
  Effect.gen(function* testFilters() {
    yield* DateTime.makeUnsafe('2026-10-05T00:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const text = yield* readSearchCondition('Dvořák');
    expect(text.sql).toContain('"counterparties"."archived_at" is not null');
    expect(text.sql).toContain('"customer_list_canonical_party"."archived_at" is not null');
    expect(text.sql).toContain('party.fold_search_text(');
    expect(text.sql).toContain(' like $');
    expect(text.sql).toContain('exists (select 1 from "party"."party_official_identifiers"');
    expect(text.sql).toContain('exists (select 1 from "party"."party_contact_points"');
    expect(text.sql).not.toContain('party.phone_search_digits(');
    expect(text.params).toContain('%dvorak%');
    expect(text.params).not.toContain('%777642318%');

    const phone = yield* readSearchCondition('777 642 318');
    expect(phone.sql).toContain('party.phone_search_digits(');
    expect(phone.sql).toContain(' like $');
    expect(phone.params).toContain('%777642318%');
    // Wildcards typed by the user are escaped so the index sees a literal substring.
    const wildcard = yield* readSearchCondition('a%b_c');
    expect(wildcard.params).toContain(String.raw`%a\%b\_c%`);
  }).pipe(withStandInDatabaseClock),
);

it('validates the paged request while keeping legacy includeArchived/limit callers valid', () => {
  expect(Schema.is(CustomerListRequestSchema)({ includeArchived: true, limit: 500 })).toBe(true);
  expect(Schema.is(CustomerListRequestSchema)({ page: 11, limit: 50, search: 'dvorak', status: 'ARCHIVED' })).toBe(
    true,
  );
  expect(Schema.is(CustomerListRequestSchema)({ hasCompanyId: true, page: 1, status: 'ACTIVE' })).toBe(true);
  expect(Schema.is(CustomerListRequestSchema)({ limit: 501 })).toBe(false);
  expect(Schema.is(CustomerListRequestSchema)({ page: 0 })).toBe(false);
  expect(Schema.is(CustomerListRequestSchema)({ search: 'x'.repeat(201) })).toBe(false);
  // Older mocks and consumers only provide `items`; the new page metadata stays optional for them.
  expect(Schema.is(CustomerListResponseSchema)({ items: [] })).toBe(true);
});

it.layer(NodeServices.layer)('customer list schema and migration indexes', (suite) => {
  suite.effect('ships the customer-list query indexes in the schema and the Drizzle migration', () =>
    Effect.gen(function* schemaAndMigrationIndexes() {
      const counterpartyIndexes = getTableConfig(counterparties).indexes.map((index) => index.config.name);
      const roleIndexes = getTableConfig(counterpartyRolePeriods).indexes.map((index) => index.config.name);
      const identifierIndexes = getTableConfig(partyOfficialIdentifiers).indexes.map((index) => index.config.name);
      expect(counterpartyIndexes).toContain('party_counterparties_scope_created_idx');
      expect(roleIndexes).toContain('party_counterparty_role_periods_active_lookup_idx');
      expect(identifierIndexes).toContain('party_official_identifiers_current_value_idx');
      const migration = yield* (yield* FileSystem.FileSystem).readFileString(
        'drizzle/20261222122325_customer-list-pagination/migration.sql',
      );
      expect(migration).toContain('CREATE INDEX "party_counterparties_scope_created_idx"');
      expect(migration).toContain('CREATE INDEX "party_counterparty_role_periods_active_lookup_idx"');
      expect(migration).toContain('CREATE INDEX "party_official_identifiers_current_value_idx"');
      expect(migration).toContain('CREATE OR REPLACE FUNCTION party.fold_search_text');
      expect(migration).toContain('CREATE OR REPLACE FUNCTION party.phone_search_digits');
      for (const index of [
        'party_parties_display_name_trgm_idx',
        'party_official_identifiers_value_trgm_idx',
        'party_contact_points_display_value_trgm_idx',
        'party_contact_points_city_trgm_idx',
        'party_contact_points_phone_trgm_idx',
      ]) {
        expect(migration).toContain(`CREATE INDEX "${index}"`);
      }
      expect(getTableConfig(parties).indexes.map((index) => index.config.name)).toContain(
        'party_parties_display_name_trgm_idx',
      );
      expect(getTableConfig(partyContactPoints).indexes.map((index) => index.config.name)).toEqual(
        expect.arrayContaining([
          'party_contact_points_display_value_trgm_idx',
          'party_contact_points_city_trgm_idx',
          'party_contact_points_phone_trgm_idx',
        ]),
      );
    }),
  );
});

const lookup = (current: string) => {
  const { transaction } = harness([
    [{ partyId: canonicalPartyId }],
    [{ partyId: aliasPartyId }],
    [],
    [statsRow({ total: 1 })],
    matched(1, [counterpartyRow]),
    [partyRow],
    [{ identifierTypeKey: 'ICO', normalizedValue: current, partyId: canonicalPartyId }],
    [],
  ]);
  return listCustomerRecords(
    transaction,
    { legalEntityId, tenantId },
    { companyId: '27082440', limit: 1, status: 'ACTIVE' },
    () => Effect.succeed(new Map([[aliasPartyId, canonicalPartyId]])),
  );
};

it.effect('finds an imported customer by current IČO through its stored alias, and never returns a stale match', () =>
  Effect.gen(function* testCompanyLookup() {
    expect((yield* lookup('27082440')).items.map((row) => row.counterpartyId)).toEqual([counterpartyId]);
    const noMatch = harness([[]]);
    const empty = yield* listCustomerRecords(
      noMatch.transaction,
      { legalEntityId, tenantId },
      { companyId: '45274649', limit: 1, status: 'ACTIVE' },
      identityAliases,
    );
    expect(empty).toEqual({
      items: [],
      stats: { archived: 0, newLast30Days: 0, total: 0, withEmail: 0 },
      total: 0,
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('binds alias fan-out and company-filter IDs as one array parameter per set-based lookup', () =>
  Effect.gen(function* testCompanyAliasParameters() {
    const [firstPartyId, secondPartyId, firstAliasId] = [canonicalPartyId, partyRowOf(3).partyId, aliasPartyId];
    const { conditions, transaction } = harness([
      [{ partyId: firstPartyId }, { partyId: secondPartyId }],
      [{ partyId: firstAliasId }],
      [],
      [],
    ]);

    const page = yield* listCustomerRecords(
      transaction,
      { legalEntityId, tenantId },
      { companyId: '27082440', limit: 1, stats: false, status: 'ACTIVE' },
      identityAliases,
    );

    expect(page).toEqual({ items: [], total: 0 });
    expect(sqlOf(conditionAt(conditions, 1)).params).toEqual([tenantId, [firstPartyId, secondPartyId]]);
    expect(sqlOf(conditionAt(conditions, 2)).params).toEqual([tenantId, [firstAliasId]]);
    const pageQuery = sqlOf(conditionAt(conditions, 3));
    expect(pageQuery.params.at(-1)).toEqual([firstPartyId, secondPartyId, firstAliasId]);
    expect(pageQuery.params).toHaveLength(5);
  }).pipe(withStandInDatabaseClock),
);

const accessOf = (predicate: ListAccessPredicate) => predicate;

const readAccessCondition = (listAccess: ListAccessPredicate) =>
  Effect.gen(function* read() {
    const { conditions, transaction } = harness([[statsRow({ total: 1 })], []]);
    yield* listCustomerRecords(
      transaction,
      { legalEntityId, tenantId },
      { limit: 50, status: 'ACTIVE', listAccess },
      identityAliases,
    );
    return conditionAt(conditions, 1);
  });

it.effect('applies list-access RecordKeyIn in SQL before stats, count and page limits', () =>
  Effect.gen(function* restrictedListAccess() {
    yield* DateTime.makeUnsafe('2026-10-05T00:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const allowedId = counterpartyRowOf(7).counterpartyId;
    const { conditions, selectsLog, transaction } = harness([
      [statsRow({ total: 1 })],
      matched(1, [counterpartyRowOf(7)]),
      [partyRowOf(7)],
      [],
      [],
    ]);
    const page = yield* listCustomerRecords(
      transaction,
      { legalEntityId, tenantId },
      {
        limit: 50,
        offset: 0,
        status: 'ACTIVE',
        listAccess: accessOf({
          groups: [
            {
              clauses: [
                {
                  conditions: [
                    {
                      _tag: 'RecordKeyIn',
                      recordKeys: [recordKeyOf(allowedId)],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      },
      identityAliases,
    );
    expect(page.items.map((item) => item.counterpartyId)).toEqual([allowedId]);
    // Stats and count/page filters all carry the restriction, so a total or tile never includes hidden rows.
    expect(conditions.length).toBeGreaterThanOrEqual(2);
    for (const condition of conditions.slice(0, 2)) {
      const query = sqlOf(condition);
      expect(query.sql).toContain('"counterparties"."counterparty_id" in');
      expect(query.params).toContain(allowedId);
      expect(query.params).not.toContain(counterpartyRowOf(8).counterpartyId);
    }
    expect(selectsLog[1]).toMatchObject({ limit: 50, ordered: true });
  }).pipe(withStandInDatabaseClock),
);

it.effect('fails closed when list access names a condition the customer projection cannot evaluate', () =>
  Effect.gen(function* unsupportedAccess() {
    const { conditions, transaction } = harness([[statsRow({ total: 0 })], []]);
    const page = yield* listCustomerRecords(
      transaction,
      { legalEntityId, tenantId },
      {
        limit: 50,
        status: 'ACTIVE',
        listAccess: {
          groups: [
            {
              clauses: [
                {
                  conditions: [
                    { _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: principalIdOf(tenantId) } },
                  ],
                },
              ],
            },
          ],
        },
      },
      identityAliases,
    );
    expect(page).toEqual({
      items: [],
      stats: { archived: 0, newLast30Days: 0, total: 0, withEmail: 0 },
      total: 0,
    });
    for (const condition of conditions.slice(0, 2)) {
      expect(sqlOf(condition).sql).toMatch(/\bfalse\b/u);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('keeps an unrestricted all-in-scope clause open while narrowing an AND group', () =>
  Effect.gen(function* accessGroups() {
    const allowedId = counterpartyRowOf(9).counterpartyId;
    const unrestricted = yield* readAccessCondition({
      groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }],
    });
    expect(sqlOf(unrestricted).sql).not.toContain('"counterparties"."counterparty_id" in');

    const narrowed = yield* readAccessCondition({
      groups: [
        {
          clauses: [
            {
              conditions: [{ _tag: 'AllInScope' }, { _tag: 'RecordKeyIn', recordKeys: [recordKeyOf(allowedId)] }],
            },
            { conditions: [{ _tag: 'AllInScope' }] },
          ],
        },
      ],
    });
    // One AllInScope clause makes the whole group open, matching evaluateListAccessPredicate.
    expect(sqlOf(narrowed).sql).not.toContain('"counterparties"."counterparty_id" in');

    const openOrRestricted = yield* readAccessCondition({
      groups: [
        {
          clauses: [
            { conditions: [{ _tag: 'RecordKeyIn', recordKeys: [recordKeyOf(allowedId)] }] },
            { conditions: [{ _tag: 'AllInScope' }] },
          ],
        },
      ],
    });
    expect(sqlOf(openOrRestricted).sql).not.toContain('"counterparties"."counterparty_id" in');

    const restricted = yield* readAccessCondition({
      groups: [
        { clauses: [{ conditions: [{ _tag: 'RecordKeyIn', recordKeys: [recordKeyOf(allowedId)] }] }] },
        { clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] },
      ],
    });
    expect(sqlOf(restricted).sql).toContain('"counterparties"."counterparty_id" in');
  }).pipe(withStandInDatabaseClock),
);
