import { trustedNow } from '@app/core-runtime';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { DateTime, Duration, Effect, Match } from 'effect';
import type {
  ListAccessClause,
  ListAccessClauseGroup,
  ListAccessPredicate,
} from '@app/core-runtime/access/decision/list-access';

import type {
  CustomerListItem,
  CustomerListStats,
  CustomerListStatusFilterSchema,
} from '../../shared/apis/customer-list.ts';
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

export type CustomerListStatus = typeof CustomerListStatusFilterSchema.Type;

export interface CustomerListQuery {
  readonly companyId?: string | undefined;
  /** When set, keeps only customers with (true) or without (false) a current IČO. */
  readonly hasCompanyId?: boolean | undefined;
  readonly limit: number;
  /** Zero-based row offset for the page; defaults to 0. */
  readonly offset?: number | undefined;
  readonly search?: string | undefined;
  /** `false` leaves the whole-register tiles uncounted. */
  readonly stats?: boolean | undefined;
  readonly status: CustomerListStatus;
  /** Row-scoped list access predicate; applied in SQL before stats, counts and pagination. */
  readonly listAccess?: ListAccessPredicate | undefined;
}

export interface CustomerListResult {
  readonly items: readonly CustomerListItem[];
  /** Absent only when the query asked for no tiles. */
  readonly stats?: CustomerListStats;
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

const NEW_CUSTOMER_WINDOW = Duration.days(30);

/** Case- and diacritic-free folding, matching `party.fold_search_text` in PostgreSQL for Latin text. */
const foldSearchNeedle = (value: string): string =>
  value.normalize('NFD').replaceAll(/\p{M}/gu, '').toLocaleLowerCase('cs-CZ');

/** Escapes `%`, `_` and `\` so the trigram GIN index can serve the LIKE pattern without wildcard injection. */
const likePattern = (value: string): string => {
  const escaped = value
    .replaceAll('\\', String.raw`\\`)
    .replaceAll('%', String.raw`\%`)
    .replaceAll('_', String.raw`\_`);
  return `%${escaped}%`;
};

const containsFolded = (column: SQL | AnyPgColumn, foldedNeedle: string) =>
  sql<boolean>`party.fold_search_text(${column}) like ${likePattern(foldedNeedle)}`;

const PHONE_QUERY = /^[\d\s()+./-]+$/u;
const NON_DIGITS = /\D/gu;
/** Digits of a phone number without the Czech country prefix, so `777 642 318` finds `+420 777 642 318`. */
const phoneDigitsOf = (value: string): string => value.replaceAll(NON_DIGITS, '').replace(/^(?:00)?420(?=\d{9}$)/u, '');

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

const accessClauseSql = (clause: ListAccessClause): SQL | true | false => {
  const conditions: SQL[] = [];
  for (const condition of clause.conditions) {
    const conditionSql = Match.value(condition).pipe(
      Match.tag('AllInScope', () => true as const),
      Match.tag('RecordKeyIn', ({ recordKeys }) => inArray(counterparties.counterpartyId, recordKeys.map(String))),
      Match.orElse(() => false as const),
    );
    if (conditionSql === false) {
      return false;
    }
    if (conditionSql !== true) {
      conditions.push(conditionSql);
    }
  }
  if (conditions.length === 0) {
    return true;
  }
  return and(...conditions) ?? false;
};

const accessGroupSql = (group: ListAccessClauseGroup): SQL | true | false => {
  const clauses = group.clauses.map(accessClauseSql);
  if (clauses.includes(true)) {
    return true;
  }
  const allowed = clauses.filter((clause): clause is SQL => clause !== false);
  if (allowed.length === 0) {
    return false;
  }
  return or(...allowed) ?? false;
};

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
  const groups = predicate.groups.map(accessGroupSql);
  if (groups.includes(false)) {
    return sql`false`;
  }
  const allowed = groups.filter((group): group is SQL => group !== true);
  if (allowed.length === 0) {
    return undefined;
  }
  return and(...allowed);
};

const activeCustomer = () => and(isNull(counterparties.archivedAt), isNull(canonicalParty.archivedAt));
const activeCustomerSql = sql`${isNull(counterparties.archivedAt)} and ${isNull(canonicalParty.archivedAt)}`;
const archivedCustomer = () => or(isNotNull(counterparties.archivedAt), isNotNull(canonicalParty.archivedAt));
const archivedCustomerSql = sql`${isNotNull(counterparties.archivedAt)} or ${isNotNull(canonicalParty.archivedAt)}`;

/** Current IČO of the canonical Party, used for the B2B filter and exact company searches. */
const currentIcoExists = (now: Date) =>
  sql<boolean>`exists (select 1 from ${partyOfficialIdentifiers} where ${partyOfficialIdentifiers.tenantId} = ${canonicalParty.tenantId} and ${partyOfficialIdentifiers.partyId} = ${canonicalParty.partyId} and ${partyOfficialIdentifiers.identifierTypeKey} = 'ICO' and ${partyOfficialIdentifiers.state} = 'ACTIVE' and ${partyOfficialIdentifiers.isCurrent} = true and ${partyOfficialIdentifiers.validFrom} <= ${now} and (${partyOfficialIdentifiers.validTo} is null or ${partyOfficialIdentifiers.validTo} > ${now}))`;

const matchesCustomerSearch = (foldedNeedle: string, phoneNeedle: string | undefined, now: Date): SQL | undefined => {
  const identifierMatch = sql<boolean>`exists (select 1 from ${partyOfficialIdentifiers} where ${partyOfficialIdentifiers.tenantId} = ${canonicalParty.tenantId} and ${partyOfficialIdentifiers.partyId} = ${canonicalParty.partyId} and ${partyOfficialIdentifiers.state} = 'ACTIVE' and ${partyOfficialIdentifiers.isCurrent} = true and ${partyOfficialIdentifiers.validFrom} <= ${now} and (${partyOfficialIdentifiers.validTo} is null or ${partyOfficialIdentifiers.validTo} > ${now}) and ${containsFolded(partyOfficialIdentifiers.normalizedValue, foldedNeedle)})`;
  const phoneMatch =
    phoneNeedle === undefined
      ? undefined
      : sql<boolean>`(${partyContactPoints.contactPointType} = 'PHONE' and party.phone_search_digits(${partyContactPoints.displayValue}) like ${likePattern(phoneNeedle)})`;
  const contactValueMatch =
    phoneMatch === undefined
      ? or(
          containsFolded(partyContactPoints.displayValue, foldedNeedle),
          containsFolded(partyContactPoints.city, foldedNeedle),
        )
      : or(
          containsFolded(partyContactPoints.displayValue, foldedNeedle),
          containsFolded(partyContactPoints.city, foldedNeedle),
          phoneMatch,
        );
  const contactMatch = sql<boolean>`exists (select 1 from ${partyContactPoints} where ${partyContactPoints.tenantId} = ${canonicalParty.tenantId} and ${partyContactPoints.partyId} = ${canonicalParty.partyId} and ${partyContactPoints.privacyClassification} <> 'PERSONAL' and ${partyContactPoints.state} = 'ACTIVE' and ${partyContactPoints.isCurrent} = true and ${partyContactPoints.validFrom} <= ${now} and (${partyContactPoints.validTo} is null or ${partyContactPoints.validTo} > ${now}) and (${contactValueMatch}))`;
  return or(containsFolded(canonicalParty.currentDisplayName, foldedNeedle), identifierMatch, contactMatch);
};

const statusCondition = (status: CustomerListStatus): SQL | undefined => {
  if (status === 'ACTIVE') {
    return activeCustomer();
  }
  if (status === 'ARCHIVED') {
    return archivedCustomer();
  }
  return undefined;
};

const hasCompanyIdCondition = (input: {
  readonly hasCompanyId: boolean | undefined;
  readonly now: Date;
}): SQL | undefined => {
  if (input.hasCompanyId === true) {
    return currentIcoExists(input.now);
  }
  if (input.hasCompanyId === false) {
    return sql`not (${currentIcoExists(input.now)})`;
  }
  return undefined;
};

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
        isNull(partyContactPoints.emailUsage),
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
          .where(
            and(
              eq(partyAliases.tenantId, tenantId),
              sql`${partyAliases.canonicalPartyId} = any(${sql.param(frontier)}::uuid[])`,
            ),
          )
          .pipe(
            Effect.mapError(unavailable),
            Effect.flatMap((aliases) => {
              const next = aliases.map(({ partyId }) => partyId).filter((id) => !seen.has(id));
              return expand(new Set([...seen, ...next]), next);
            }),
          );
  return yield* expand(ids, [...ids]);
});

interface CustomerListFilterInput {
  readonly foldedNeedle: string | undefined;
  readonly matching: readonly string[] | undefined;
  readonly now: Date;
  readonly phoneNeedle: string | undefined;
  readonly query: CustomerListQuery;
  readonly scopeWhere: SQL | undefined;
}

const customerListFilterWhere = (input: CustomerListFilterInput): SQL | undefined => {
  const conditions: SQL[] = [];
  if (input.scopeWhere !== undefined) {
    conditions.push(input.scopeWhere);
  }
  const status = statusCondition(input.query.status);
  if (status !== undefined) {
    conditions.push(status);
  }
  const hasCompanyId = hasCompanyIdCondition({ hasCompanyId: input.query.hasCompanyId, now: input.now });
  if (hasCompanyId !== undefined) {
    conditions.push(hasCompanyId);
  }
  if (input.foldedNeedle !== undefined) {
    const search = matchesCustomerSearch(input.foldedNeedle, input.phoneNeedle, input.now);
    if (search !== undefined) {
      conditions.push(search);
    }
  }
  if (input.matching !== undefined) {
    conditions.push(sql`${counterparties.partyId} = any(${sql.param([...input.matching])}::uuid[])`);
  }
  return and(...conditions);
};

const customerListStats = Effect.fn('CustomerListPersistenceService.stats')(function* stats(
  transaction: CustomerListTransaction,
  scopeWhere: SQL | undefined,
  threshold: Date,
  now: Date,
) {
  const rows = yield* transaction
    .select({
      archived: sql<number>`count(*) filter (where ${archivedCustomerSql})::int`,
      newLast30Days: sql<number>`count(*) filter (where ${activeCustomerSql} and ${counterparties.createdAt} >= ${threshold})::int`,
      total: sql<number>`count(*)::int`,
      withEmail: sql<number>`count(*) filter (where ${activeCustomerSql} and exists (select 1 from ${partyContactPoints} where ${partyContactPoints.tenantId} = ${canonicalParty.tenantId} and ${partyContactPoints.partyId} = ${canonicalParty.partyId} and ${partyContactPoints.contactPointType} = 'EMAIL' and ${partyContactPoints.emailUsage} is null and ${partyContactPoints.privacyClassification} <> 'PERSONAL' and ${partyContactPoints.state} = 'ACTIVE' and ${partyContactPoints.isCurrent} = true and ${partyContactPoints.validFrom} <= ${now} and (${partyContactPoints.validTo} is null or ${partyContactPoints.validTo} > ${now})))::int`,
    })
    .from(counterparties)
    .leftJoin(partyAliases, aliasJoin)
    .innerJoin(canonicalParty, canonicalPartyJoin)
    .where(scopeWhere)
    .pipe(Effect.mapError(unavailable));
  const [row] = rows;
  return {
    archived: row?.archived ?? 0,
    newLast30Days: row?.newLast30Days ?? 0,
    total: row?.total ?? 0,
    withEmail: row?.withEmail ?? 0,
  } satisfies CustomerListStats;
});

const PAGE_ORDER = [asc(counterparties.createdAt), asc(counterparties.counterpartyId)];

const customerPageRow = {
  archivedAt: counterparties.archivedAt,
  counterpartyId: counterparties.counterpartyId,
  createdAt: counterparties.createdAt,
  partyId: counterparties.partyId,
};

/**
 * One page of the matching customers together with how many match: PostgreSQL evaluates the filter, and so a costly
 * search, once for both. Even an offset beyond the last match must return the total.
 */
const matchingCustomers = Effect.fn('CustomerListPersistenceService.matchingCustomers')(function* matchingCustomers(
  transaction: CustomerListTransaction,
  where: SQL | undefined,
  limit: number,
  offset: number,
) {
  // Put skipped rows last instead of dropping them with OFFSET. On a short or empty page they
  // carry the total, but are trimmed before we load any Party facts. The first page needs no ranking.
  const ranking = sql.join(PAGE_ORDER, sql`, `);
  const pageOrder =
    offset === 0 ? PAGE_ORDER : [sql`row_number() over (order by ${ranking}) <= ${offset}`, ...PAGE_ORDER];
  const rows = yield* transaction
    .select({ ...customerPageRow, total: sql<number>`(count(*) over ())::int` })
    .from(counterparties)
    .leftJoin(partyAliases, aliasJoin)
    .innerJoin(canonicalParty, canonicalPartyJoin)
    .where(where)
    .orderBy(...pageOrder)
    .limit(limit)
    .pipe(Effect.mapError(unavailable));
  const total = rows[0]?.total ?? 0;
  return { rows: rows.slice(0, Math.max(0, total - offset)), total };
});

/**
 * One page of customers whose total the tiles already counted. Without a count over every match, PostgreSQL walks
 * `party_counterparties_scope_created_idx` and stops at the end of the page.
 */
const countedCustomers = Effect.fn('CustomerListPersistenceService.countedCustomers')(function* countedCustomers(
  transaction: CustomerListTransaction,
  where: SQL | undefined,
  limit: number,
  offset: number,
  total: number,
) {
  if (offset >= total) {
    return { rows: [], total };
  }
  const rows = yield* transaction
    .select(customerPageRow)
    .from(counterparties)
    .leftJoin(partyAliases, aliasJoin)
    .innerJoin(canonicalParty, canonicalPartyJoin)
    .where(where)
    .orderBy(...PAGE_ORDER)
    .limit(limit)
    .offset(offset)
    .pipe(Effect.mapError(unavailable));
  return { rows, total };
});

/** How many customers of one status the tiles counted. */
const statusTotal = (stats: CustomerListStats, status: CustomerListStatus): number =>
  Match.value(status).pipe(
    Match.when('ACTIVE', () => stats.total - stats.archived),
    Match.when('ARCHIVED', () => stats.archived),
    Match.when('ALL', () => stats.total),
    Match.exhaustive,
  );

/**
 * Lists one bounded page of Counterparties of the trusted Legal Entity that hold a CUSTOMER role period
 * effective now, resolved to their canonical Party. Search and status filters run in PostgreSQL, ordered
 * deterministically by `(created_at, counterparty_id)`, so pages beyond row 500 are reachable without
 * loading the register. `total` counts every row matching the filter; `stats` describes the whole register
 * and is left out for a query that wants no tiles. Contact Points classified PERSONAL never leave this read.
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
    const nowInstant = yield* trustedNow.pipe(Effect.orDie);
    const now = DateTime.toDateUtc(nowInstant);
    const limit = Math.min(Math.max(Math.trunc(query.limit), 1), CUSTOMER_LIST_MAX_LIMIT);
    const offset = Math.max(0, Math.trunc(query.offset ?? 0));
    const search = query.search?.trim() ?? '';
    let foldedNeedle: string | undefined;
    let phoneNeedle: string | undefined;
    if (search.length > 0) {
      foldedNeedle = foldSearchNeedle(search);
      phoneNeedle = phoneSearchNeedle(search);
    }
    let matching: readonly string[] | undefined;
    if (query.companyId !== undefined) {
      matching = yield* companyParties(transaction, scope.tenantId, query.companyId, now);
      if (matching.length === 0) {
        const none = { items: [], total: 0 };
        return query.stats === false
          ? none
          : { ...none, stats: { archived: 0, newLast30Days: 0, total: 0, withEmail: 0 } };
      }
    }

    const scopeWhere = and(
      eq(counterparties.tenantId, scope.tenantId),
      eq(counterparties.legalEntityId, scope.legalEntityId),
      currentCustomerRole(scope, now),
      customerListAccessSql(query.listAccess),
    );

    // Whole-register tiles: independent of the current page, search and status filter, but not of list access.
    const threshold = nowInstant.pipe(DateTime.subtractDuration(NEW_CUSTOMER_WINDOW), DateTime.toDateUtc);
    const stats = query.stats === false ? undefined : yield* customerListStats(transaction, scopeWhere, threshold, now);
    const filteredWhere = customerListFilterWhere({
      foldedNeedle,
      matching,
      now,
      phoneNeedle,
      query,
      scopeWhere,
    });

    // Only the status narrows the register: the tiles already counted it, so the page does not count again.
    const statusOnly = foldedNeedle === undefined && matching === undefined && query.hasCompanyId === undefined;
    const { rows: matchingRows, total } =
      statusOnly && stats !== undefined
        ? yield* countedCustomers(transaction, filteredWhere, limit, offset, statusTotal(stats, query.status))
        : yield* matchingCustomers(transaction, filteredWhere, limit, offset);
    // Non-overlapping CUSTOMER periods admit one current period, but stay correct if that ever changes.
    const counterpartyRows: readonly CustomerCounterpartyRow[] = [
      ...new Map(matchingRows.map((row) => [row.counterpartyId, row])).values(),
    ];
    const items = yield* itemsOfCounterparties(
      transaction,
      scope.tenantId,
      counterpartyRows,
      now,
      resolveCanonicalPartyIds,
    );
    return stats === undefined ? { items, total } : { items, stats, total };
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
    const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie));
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
