import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { AnyPgColumn, SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { DateTime, Effect } from 'effect';
import type {
  ListAccessClause,
  ListAccessClauseGroup,
  ListAccessPredicate,
} from '@app/core-runtime/access/decision/list-access';

import type { CustomerListItem, CustomerListStats } from '../../shared/apis/customer-list.ts';
import { CUSTOMER_LIST_MAX_LIMIT } from '../../shared/apis/customer-list.ts';
import { CounterpartyPersistenceUnavailable } from '../../shared/domain/counterparty-errors.ts';
import type { PartyAliasResolutionError } from '../../shared/domain/merge-alias-resolution.ts';
import { resolvePartyAliases } from '../merge/party-alias-resolution.service.ts';
import {
  counterparties,
  counterpartyRolePeriods,
  parties,
  partyAliases,
  partyContactPoints,
  partyOfficialIdentifiers,
} from '../db/schema.ts';
import type { PartyTransaction } from '../db/types.ts';

type CustomerListTransaction = Pick<PartyTransaction, 'select'>;

export interface CustomerCounterpartyRow {
  readonly archivedAt: Date | null;
  readonly counterpartyId: string;
  readonly createdAt: Date;
  readonly partyId: string;
}

export interface CustomerPartyRow {
  readonly archivedAt: Date | null;
  readonly currentDisplayName: string | null;
  readonly partyId: string;
  readonly revision: number;
}

export interface CustomerIdentifierRow {
  readonly identifierTypeKey: string;
  readonly normalizedValue: string;
  readonly partyId: string;
}

export interface CustomerContactRow {
  readonly city: string | null;
  readonly contactPointType: string;
  readonly displayValue: string | null;
  readonly partyId: string;
}

export interface CustomerListScope {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

export type CustomerListStatus = 'ACTIVE' | 'ARCHIVED' | 'ALL';

export interface CustomerListQuery {
  readonly companyId?: string | undefined;
  /** When set, keeps only customers with (true) or without (false) a current IČO. */
  readonly hasCompanyId?: boolean | undefined;
  readonly limit: number;
  /** Zero-based row offset for the page; defaults to 0. */
  readonly offset?: number | undefined;
  readonly search?: string | undefined;
  readonly status: CustomerListStatus;
  /** Row-scoped list access predicate; applied in SQL before stats, counts and pagination. */
  readonly listAccess?: ListAccessPredicate | undefined;
}

export interface CustomerListResult {
  readonly items: readonly CustomerListItem[];
  readonly stats: CustomerListStats;
  readonly total: number;
}

const unavailable = (cause?: unknown) => {
  const error = new CounterpartyPersistenceUnavailable({
    code: 'counterparty_persistence_unavailable',
    reason: 'Customer list persistence is temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(error, 'cause', { configurable: true, value: cause });
  }
  return error;
};

const NEW_CUSTOMER_WINDOW_MS = 30 * 86_400_000;

/** Case- and diacritic-free folding, matching `party.fold_search_text` in PostgreSQL for Latin text. */
const foldSearchNeedle = (value: string): string =>
  value.normalize('NFD').replaceAll(/\p{M}/gu, '').toLocaleLowerCase('cs-CZ');

/** Escapes `%`, `_` and `\` so the trigram GIN index can serve the LIKE pattern without wildcard injection. */
const likePattern = (value: string): string =>
  `%${value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;

const containsFolded = (column: SQL | AnyPgColumn, foldedNeedle: string) =>
  sql<boolean>`party.fold_search_text(${column}) like ${likePattern(foldedNeedle)}`;

const PHONE_QUERY = /^[\d\s()+./-]+$/u;
const NON_DIGITS = /\D/gu;
/** Digits of a phone number without the Czech country prefix, so `777 642 318` finds `+420 777 642 318`. */
const phoneDigitsOf = (value: string): string =>
  value.replaceAll(NON_DIGITS, '').replace(/^(?:00)?420(?=\d{9}$)/u, '');

const phoneSearchNeedle = (search: string): string | undefined => {
  if (!PHONE_QUERY.test(search)) {
    return undefined;
  }
  const digits = phoneDigitsOf(search);
  return digits.length >= 3 ? digits : undefined;
};

const canonicalParty = alias(parties, 'customer_list_canonical_party');

const aliasJoin = and(
  eq(partyAliases.tenantId, counterparties.tenantId),
  eq(partyAliases.aliasPartyId, counterparties.partyId),
);
const canonicalPartyJoin = and(
  eq(canonicalParty.tenantId, counterparties.tenantId),
  sql`${canonicalParty.partyId} = coalesce(${partyAliases.canonicalPartyId}, ${counterparties.partyId})`,
);

/**
 * Current CUSTOMER role existence. An EXISTS predicate cannot multiply rows when overlapping role periods exist,
 * so counts, stats and page rows agree with each other even on inconsistent data.
 */
const currentCustomerRole = (scope: CustomerListScope, now: Date) =>
  sql<boolean>`exists (select 1 from ${counterpartyRolePeriods} where ${counterpartyRolePeriods.tenantId} = ${counterparties.tenantId} and ${counterpartyRolePeriods.legalEntityId} = ${counterparties.legalEntityId} and ${counterpartyRolePeriods.counterpartyId} = ${counterparties.counterpartyId} and ${counterpartyRolePeriods.roleType} = 'CUSTOMER' and ${counterpartyRolePeriods.state} = 'ACTIVE' and ${counterpartyRolePeriods.validFrom} <= ${now} and (${counterpartyRolePeriods.validTo} is null or ${counterpartyRolePeriods.validTo} > ${now}))`;

/**
 * Compiles the owner's list-access predicate to SQL against the customer projection (`recordKey` is the
 * counterparty id and the projection supplies no assignee, team, amount or entrustment). Empty groups or an
 * all-`AllInScope` predicate mean no restriction; any condition the projection cannot evaluate fails closed,
 * exactly like `evaluateListAccessPredicate` on the same projection. This runs before stats, counts and limits,
 * so restricted callers never see a total or page sized from rows they cannot access.
 */
const customerListAccessSql = (predicate: ListAccessPredicate | undefined): SQL | undefined => {
  if (predicate === undefined || predicate.groups.length === 0) {
    return undefined;
  }
  const clauseSql = (clause: ListAccessClause): SQL | true | false => {
    const conditions: SQL[] = [];
    for (const condition of clause.conditions) {
      switch (condition._tag) {
        case 'AllInScope':
          break;
        case 'RecordKeyIn':
          conditions.push(inArray(counterparties.counterpartyId, condition.recordKeys.map(String)));
          break;
        default:
          return false;
      }
    }
    if (conditions.length === 0) {
      return true;
    }
    return conditions.length === 1 ? conditions[0]! : and(...conditions)!;
  };
  const groupSql = (group: ListAccessClauseGroup): SQL | true | false => {
    const clauses = group.clauses.map(clauseSql);
    if (clauses.includes(true)) {
      return true;
    }
    const allowed = clauses.filter((clause): clause is SQL => clause !== false);
    if (allowed.length === 0) {
      return false;
    }
    return allowed.length === 1 ? allowed[0]! : or(...allowed)!;
  };
  const groups = predicate.groups.map(groupSql);
  if (groups.includes(false)) {
    return sql`false`;
  }
  const allowed = groups.filter((group): group is SQL => group !== true);
  if (allowed.length === 0) {
    return undefined;
  }
  return allowed.length === 1 ? allowed[0]! : and(...allowed)!;
};

const activeCustomer = () => and(isNull(counterparties.archivedAt), isNull(canonicalParty.archivedAt));
const activeCustomerSql = sql`${isNull(counterparties.archivedAt)} and ${isNull(canonicalParty.archivedAt)}`;
const archivedCustomer = () => or(isNotNull(counterparties.archivedAt), isNotNull(canonicalParty.archivedAt));
const archivedCustomerSql = sql`${isNotNull(counterparties.archivedAt)} or ${isNotNull(canonicalParty.archivedAt)}`;

/** Current IČO of the canonical Party, used for the B2B filter and exact company searches. */
const currentIcoExists = (now: Date) =>
  sql<boolean>`exists (select 1 from ${partyOfficialIdentifiers} where ${partyOfficialIdentifiers.tenantId} = ${canonicalParty.tenantId} and ${partyOfficialIdentifiers.partyId} = ${canonicalParty.partyId} and ${partyOfficialIdentifiers.identifierTypeKey} = 'ICO' and ${partyOfficialIdentifiers.state} = 'ACTIVE' and ${partyOfficialIdentifiers.isCurrent} = true and ${partyOfficialIdentifiers.validFrom} <= ${now} and (${partyOfficialIdentifiers.validTo} is null or ${partyOfficialIdentifiers.validTo} > ${now}))`;

const matchesCustomerSearch = (foldedNeedle: string, phoneNeedle: string | undefined, now: Date): SQL | undefined =>
  or(
    containsFolded(canonicalParty.currentDisplayName, foldedNeedle),
    sql<boolean>`exists (select 1 from ${partyOfficialIdentifiers} where ${partyOfficialIdentifiers.tenantId} = ${canonicalParty.tenantId} and ${partyOfficialIdentifiers.partyId} = ${canonicalParty.partyId} and ${partyOfficialIdentifiers.state} = 'ACTIVE' and ${partyOfficialIdentifiers.isCurrent} = true and ${partyOfficialIdentifiers.validFrom} <= ${now} and (${partyOfficialIdentifiers.validTo} is null or ${partyOfficialIdentifiers.validTo} > ${now}) and ${containsFolded(partyOfficialIdentifiers.normalizedValue, foldedNeedle)})`,
    sql<boolean>`exists (select 1 from ${partyContactPoints} where ${partyContactPoints.tenantId} = ${canonicalParty.tenantId} and ${partyContactPoints.partyId} = ${canonicalParty.partyId} and ${partyContactPoints.privacyClassification} <> 'PERSONAL' and ${partyContactPoints.state} = 'ACTIVE' and ${partyContactPoints.isCurrent} = true and ${partyContactPoints.validFrom} <= ${now} and (${partyContactPoints.validTo} is null or ${partyContactPoints.validTo} > ${now}) and (${containsFolded(partyContactPoints.displayValue, foldedNeedle)} or ${containsFolded(partyContactPoints.city, foldedNeedle)}${phoneNeedle === undefined ? sql`` : sql` or (${partyContactPoints.contactPointType} = 'PHONE' and party.phone_search_digits(${partyContactPoints.displayValue}) like ${likePattern(phoneNeedle)})`}))`,
  );

const statusCondition = (status: CustomerListStatus) =>
  status === 'ACTIVE' ? activeCustomer() : status === 'ARCHIVED' ? archivedCustomer() : undefined;

const firstByParty = <Row extends { readonly partyId: string }>(
  rows: readonly Row[],
  pick: (row: Row) => string | null,
): ReadonlyMap<string, string> => {
  const values = new Map<string, string>();
  for (const row of rows) {
    const value = pick(row);
    if (value !== null && value.trim().length > 0 && !values.has(row.partyId)) {
      values.set(row.partyId, value.trim());
    }
  }
  return values;
};

const partyRef = (tenantId: string, resourceId: string): CustomerListItem['partyRef'] => ({
  moduleId: 'party.registry',
  resourceId,
  resourceType: 'party.registry.party',
  tenantId,
});

const counterpartyRef = (tenantId: string, resourceId: string): CustomerListItem['counterpartyRef'] => ({
  moduleId: 'party.registry',
  resourceId,
  resourceType: 'party.registry.counterparty',
  tenantId,
});

/**
 * Pure projection of already-scoped rows into list items. A Counterparty whose canonical Party is
 * missing fails closed: the owner FK forbids it, so its absence means the read is inconsistent.
 */
export const assembleCustomerListItems = (
  tenantId: string,
  rows: readonly (CustomerCounterpartyRow & { readonly canonicalPartyId: string })[],
  partyRows: readonly CustomerPartyRow[],
  identifierRows: readonly CustomerIdentifierRow[],
  contactRows: readonly CustomerContactRow[],
): readonly CustomerListItem[] | undefined => {
  const partiesById = new Map(partyRows.map((row) => [row.partyId, row]));
  const icos = firstByParty(
    identifierRows.filter((row) => row.identifierTypeKey === 'ICO'),
    (row) => row.normalizedValue,
  );
  const vatIds = firstByParty(
    identifierRows.filter((row) => row.identifierTypeKey === 'CZ_DIC'),
    (row) => row.normalizedValue,
  );
  const emails = firstByParty(
    contactRows.filter((row) => row.contactPointType === 'EMAIL'),
    (row) => row.displayValue,
  );
  const phones = firstByParty(
    contactRows.filter((row) => row.contactPointType === 'PHONE'),
    (row) => row.displayValue,
  );
  const cities = firstByParty(
    contactRows.filter((row) => row.contactPointType === 'ADDRESS'),
    (row) => row.city,
  );
  const items: CustomerListItem[] = [];
  for (const row of rows) {
    const party = partiesById.get(row.canonicalPartyId);
    if (party === undefined) {
      return undefined;
    }
    items.push({
      city: cities.get(party.partyId) ?? null,
      companyId: icos.get(party.partyId) ?? null,
      counterpartyId: row.counterpartyId,
      counterpartyRef: counterpartyRef(tenantId, row.counterpartyId),
      createdAt: row.createdAt.toISOString(),
      displayName: party.currentDisplayName,
      email: emails.get(party.partyId) ?? null,
      partyId: party.partyId,
      partyRef: partyRef(tenantId, party.partyId),
      partyRevision: party.revision,
      phone: phones.get(party.partyId) ?? null,
      status: row.archivedAt === null && party.archivedAt === null ? 'ACTIVE' : 'ARCHIVED',
      vatId: vatIds.get(party.partyId) ?? null,
    });
  }
  return items;
};

const loadParties = (
  transaction: CustomerListTransaction,
  tenantId: string,
  partyIds: readonly string[],
): Effect.Effect<readonly CustomerPartyRow[], CounterpartyPersistenceUnavailable> =>
  transaction
    .select({
      archivedAt: parties.archivedAt,
      currentDisplayName: parties.currentDisplayName,
      partyId: parties.partyId,
      revision: parties.revision,
    })
    .from(parties)
    .where(and(eq(parties.tenantId, tenantId), inArray(parties.partyId, [...partyIds])))
    .pipe(Effect.mapError(unavailable));

const loadIdentifiers = (
  transaction: CustomerListTransaction,
  tenantId: string,
  partyIds: readonly string[],
  now: Date,
): Effect.Effect<readonly CustomerIdentifierRow[], CounterpartyPersistenceUnavailable> =>
  transaction
    .select({
      identifierTypeKey: partyOfficialIdentifiers.identifierTypeKey,
      normalizedValue: partyOfficialIdentifiers.normalizedValue,
      partyId: partyOfficialIdentifiers.partyId,
    })
    .from(partyOfficialIdentifiers)
    .where(
      and(
        eq(partyOfficialIdentifiers.tenantId, tenantId),
        inArray(partyOfficialIdentifiers.partyId, [...partyIds]),
        eq(partyOfficialIdentifiers.state, 'ACTIVE'),
        eq(partyOfficialIdentifiers.isCurrent, true),
        lte(partyOfficialIdentifiers.validFrom, now),
        or(isNull(partyOfficialIdentifiers.validTo), gt(partyOfficialIdentifiers.validTo, now)),
      ),
    )
    .orderBy(asc(partyOfficialIdentifiers.recordedAt), asc(partyOfficialIdentifiers.officialIdentifierId))
    .pipe(Effect.mapError(unavailable));

const loadContacts = (
  transaction: CustomerListTransaction,
  tenantId: string,
  partyIds: readonly string[],
  now: Date,
): Effect.Effect<readonly CustomerContactRow[], CounterpartyPersistenceUnavailable> =>
  transaction
    .select({
      city: partyContactPoints.city,
      contactPointType: partyContactPoints.contactPointType,
      displayValue: partyContactPoints.displayValue,
      partyId: partyContactPoints.partyId,
    })
    .from(partyContactPoints)
    .where(
      and(
        eq(partyContactPoints.tenantId, tenantId),
        inArray(partyContactPoints.partyId, [...partyIds]),
        ne(partyContactPoints.privacyClassification, 'PERSONAL'),
        eq(partyContactPoints.state, 'ACTIVE'),
        eq(partyContactPoints.isCurrent, true),
        lte(partyContactPoints.validFrom, now),
        or(isNull(partyContactPoints.validTo), gt(partyContactPoints.validTo, now)),
      ),
    )
    .orderBy(
      desc(partyContactPoints.preferred),
      asc(partyContactPoints.recordedAt),
      asc(partyContactPoints.contactPointId),
    )
    .pipe(Effect.mapError(unavailable));

/** Resolves Counterparty rows to their canonical Party and projects them as customer list items. */
const itemsOfCounterparties = Effect.fn('CustomerListPersistenceService.itemsOfCounterparties')(
  function* itemsOfCounterparties(
    transaction: CustomerListTransaction,
    tenantId: string,
    counterpartyRows: readonly CustomerCounterpartyRow[],
    now: Date,
    resolveCanonicalPartyIds: (
      partyIds: readonly string[],
    ) => Effect.Effect<ReadonlyMap<string, string>, PartyAliasResolutionError>,
  ) {
    if (counterpartyRows.length === 0) {
      return [];
    }
    // One set-based alias resolution for the whole page (was two queries per customer).
    const canonical = yield* resolveCanonicalPartyIds(counterpartyRows.map((row) => row.partyId)).pipe(
      Effect.mapError(unavailable),
    );
    const rows = counterpartyRows.flatMap((row) => {
      const canonicalPartyId = canonical.get(row.partyId);
      return canonicalPartyId === undefined ? [] : [{ ...row, canonicalPartyId }];
    });
    if (rows.length !== counterpartyRows.length) {
      return yield* unavailable();
    }
    const partyIds = [...new Set(rows.map(({ canonicalPartyId }) => canonicalPartyId))];
    // One transaction connection: the three reads stay sequential (concurrency 1).
    const [partyRows, identifierRows, contactRows] = yield* Effect.all(
      [
        loadParties(transaction, tenantId, partyIds),
        loadIdentifiers(transaction, tenantId, partyIds, now),
        loadContacts(transaction, tenantId, partyIds, now),
      ],
      { concurrency: 1 },
    );
    const items = assembleCustomerListItems(tenantId, rows, partyRows, identifierRows, contactRows);
    if (items === undefined) {
      return yield* unavailable();
    }
    return items;
  },
);

/** Find the canonical organization and its stored aliases before applying the list limit. */
const companyParties = Effect.fn('CustomerListPersistenceService.companyParties')(function* companyParties(
  transaction: CustomerListTransaction,
  tenantId: string,
  companyId: string,
  now: Date,
) {
  const rows = yield* transaction
    .select({ partyId: partyOfficialIdentifiers.partyId })
    .from(partyOfficialIdentifiers)
    .where(
      and(
        eq(partyOfficialIdentifiers.tenantId, tenantId),
        eq(partyOfficialIdentifiers.identifierTypeKey, 'ICO'),
        eq(partyOfficialIdentifiers.normalizedValue, companyId),
        eq(partyOfficialIdentifiers.state, 'ACTIVE'),
        eq(partyOfficialIdentifiers.isCurrent, true),
        lte(partyOfficialIdentifiers.validFrom, now),
        or(isNull(partyOfficialIdentifiers.validTo), gt(partyOfficialIdentifiers.validTo, now)),
      ),
    )
    .pipe(Effect.mapError(unavailable));
  const ids = new Set(rows.map(({ partyId }) => partyId));
  const expand = (
    seen: ReadonlySet<string>,
    frontier: readonly string[],
  ): Effect.Effect<readonly string[], CounterpartyPersistenceUnavailable> =>
    frontier.length === 0
      ? Effect.succeed([...seen])
      : transaction
          .select({ partyId: partyAliases.aliasPartyId })
          .from(partyAliases)
          .where(and(eq(partyAliases.tenantId, tenantId), inArray(partyAliases.canonicalPartyId, frontier)))
          .pipe(
            Effect.mapError(unavailable),
            Effect.flatMap((aliases) => {
              const next = aliases.map(({ partyId }) => partyId).filter((id) => !seen.has(id));
              return expand(new Set([...seen, ...next]), next);
            }),
          );
  return yield* expand(ids, [...ids]);
});

/**
 * Lists one bounded page of Counterparties of the trusted Legal Entity that hold a CUSTOMER role period
 * effective now, resolved to their canonical Party. Search and status filters run in PostgreSQL, ordered
 * deterministically by `(created_at, counterparty_id)`, so pages beyond row 500 are reachable without
 * loading the register. `total` counts every row matching the filter; `stats` always describes the whole
 * register. Contact Points classified PERSONAL never leave this read.
 */
export const listCustomerRecords = Effect.fn('CustomerListPersistenceService.listCustomerRecords')(
  function* listCustomers(
    transaction: CustomerListTransaction,
    scope: CustomerListScope,
    query: CustomerListQuery,
    resolveCanonicalPartyIds: (
      partyIds: readonly string[],
    ) => Effect.Effect<ReadonlyMap<string, string>, PartyAliasResolutionError> = (partyIds) =>
      resolvePartyAliases(transaction, scope.tenantId, partyIds),
  ): Effect.fn.Return<CustomerListResult, CounterpartyPersistenceUnavailable> {
    const now = yield* DateTime.nowAsDate;
    const limit = Math.min(Math.max(Math.trunc(query.limit), 1), CUSTOMER_LIST_MAX_LIMIT);
    const offset = Math.max(0, Math.trunc(query.offset ?? 0));
    const search = query.search?.trim() ?? '';
    const foldedNeedle = search.length === 0 ? undefined : foldSearchNeedle(search);
    const phoneNeedle = search.length === 0 ? undefined : phoneSearchNeedle(search);
    const matching =
      query.companyId === undefined
        ? undefined
        : yield* companyParties(transaction, scope.tenantId, query.companyId, now);
    if (matching !== undefined && matching.length === 0) {
      return {
        items: [],
        stats: { archived: 0, newLast30Days: 0, total: 0, withEmail: 0 },
        total: 0,
      };
    }

    const accessWhere = customerListAccessSql(query.listAccess);
    const scopeWhere = and(
      eq(counterparties.tenantId, scope.tenantId),
      eq(counterparties.legalEntityId, scope.legalEntityId),
      currentCustomerRole(scope, now),
      accessWhere,
    );

    // Whole-register tiles: independent of the current page, search and status filter, but not of list access.
    const threshold = new Date(now.getTime() - NEW_CUSTOMER_WINDOW_MS);
    const statsRows = yield* transaction
      .select({
        archived: sql<number>`count(*) filter (where ${archivedCustomerSql})::int`,
        newLast30Days: sql<number>`count(*) filter (where ${activeCustomerSql} and ${counterparties.createdAt} >= ${threshold})::int`,
        total: sql<number>`count(*)::int`,
        withEmail: sql<number>`count(*) filter (where ${activeCustomerSql} and exists (select 1 from ${partyContactPoints} where ${partyContactPoints.tenantId} = ${canonicalParty.tenantId} and ${partyContactPoints.partyId} = ${canonicalParty.partyId} and ${partyContactPoints.contactPointType} = 'EMAIL' and ${partyContactPoints.privacyClassification} <> 'PERSONAL' and ${partyContactPoints.state} = 'ACTIVE' and ${partyContactPoints.isCurrent} = true and ${partyContactPoints.validFrom} <= ${now} and (${partyContactPoints.validTo} is null or ${partyContactPoints.validTo} > ${now})))::int`,
      })
      .from(counterparties)
      .leftJoin(partyAliases, aliasJoin)
      .innerJoin(canonicalParty, canonicalPartyJoin)
      .where(scopeWhere)
      .pipe(Effect.mapError(unavailable));
    const statsRow = statsRows[0];
    const stats: CustomerListStats = {
      archived: Number(statsRow?.archived ?? 0),
      newLast30Days: Number(statsRow?.newLast30Days ?? 0),
      total: Number(statsRow?.total ?? 0),
      withEmail: Number(statsRow?.withEmail ?? 0),
    };

    const filteredWhere = and(
      scopeWhere,
      statusCondition(query.status),
      query.hasCompanyId === undefined
        ? undefined
        : query.hasCompanyId
          ? currentIcoExists(now)
          : sql`not (${currentIcoExists(now)})`,
      foldedNeedle === undefined ? undefined : matchesCustomerSearch(foldedNeedle, phoneNeedle, now),
      matching === undefined ? undefined : inArray(counterparties.partyId, [...matching]),
    );

    const totalRows = yield* transaction
      .select({ total: sql<number>`count(*)::int` })
      .from(counterparties)
      .leftJoin(partyAliases, aliasJoin)
      .innerJoin(canonicalParty, canonicalPartyJoin)
      .where(filteredWhere)
      .pipe(Effect.mapError(unavailable));
    const total = Number(totalRows[0]?.total ?? 0);
    if (total === 0 || offset >= total) {
      return { items: [], stats, total };
    }

    const joinedRows: readonly CustomerCounterpartyRow[] = yield* transaction
      .select({
        archivedAt: counterparties.archivedAt,
        counterpartyId: counterparties.counterpartyId,
        createdAt: counterparties.createdAt,
        partyId: counterparties.partyId,
      })
      .from(counterparties)
      .leftJoin(partyAliases, aliasJoin)
      .innerJoin(canonicalParty, canonicalPartyJoin)
      .where(filteredWhere)
      // `counterparty_id` breaks equal `created_at` ties (bulk imports share one timestamp) so page boundaries never overlap or skip.
      .orderBy(asc(counterparties.createdAt), asc(counterparties.counterpartyId))
      .limit(limit)
      .offset(offset)
      .pipe(Effect.mapError(unavailable));
    // Non-overlapping CUSTOMER periods admit one current period, but stay correct if that ever changes.
    const counterpartyRows = [...new Map(joinedRows.map((row) => [row.counterpartyId, row])).values()];
    const items = yield* itemsOfCounterparties(
      transaction,
      scope.tenantId,
      counterpartyRows,
      now,
      resolveCanonicalPartyIds,
    );
    return { items, stats, total };
  },
);

/**
 * The named Counterparties of the trusted Legal Entity, whatever role they hold and archived ones too, projected
 * exactly as the customer list projects a customer. A name that is not a Counterparty of this Legal Entity is absent.
 */
export const listCounterpartyIdentityRecords = Effect.fn('CustomerListPersistenceService.listCounterpartyIdentities')(
  function* listCounterpartyIdentities(
    transaction: CustomerListTransaction,
    scope: CustomerListScope,
    counterpartyIds: readonly string[],
    resolveCanonicalPartyIds: (
      partyIds: readonly string[],
    ) => Effect.Effect<ReadonlyMap<string, string>, PartyAliasResolutionError> = (partyIds) =>
      resolvePartyAliases(transaction, scope.tenantId, partyIds),
  ) {
    const ids = [...new Set(counterpartyIds)];
    if (ids.length === 0) {
      return [];
    }
    const now = yield* DateTime.nowAsDate;
    const counterpartyRows: readonly CustomerCounterpartyRow[] = yield* transaction
      .select({
        archivedAt: counterparties.archivedAt,
        counterpartyId: counterparties.counterpartyId,
        createdAt: counterparties.createdAt,
        partyId: counterparties.partyId,
      })
      .from(counterparties)
      .where(
        and(
          eq(counterparties.tenantId, scope.tenantId),
          eq(counterparties.legalEntityId, scope.legalEntityId),
          inArray(counterparties.counterpartyId, ids),
        ),
      )
      .orderBy(asc(counterparties.createdAt), asc(counterparties.counterpartyId))
      .pipe(Effect.mapError(unavailable));
    return yield* itemsOfCounterparties(transaction, scope.tenantId, counterpartyRows, now, resolveCanonicalPartyIds);
  },
);
