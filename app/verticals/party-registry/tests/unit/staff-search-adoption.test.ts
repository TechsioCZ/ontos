import { loadModule, parseSync } from 'libpg-query';
import type { Node } from 'libpg-query';
import { column, predicates } from '../support/query-contract.ts';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding } from '@app/core-runtime';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import type { OperationalScope } from '@app/core-runtime/operations/context';
import {
  admitCoreSearchStaffRegistration,
  coreSearchStaffRegistrationFingerprint,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffAuthorizedUnit,
  CoreSearchStaffUnitRegistration,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import {
  OntosStaffSearchRegistrationSchema,
  projectOntosStaffSearchRegistrations,
} from '@app/core-runtime/modules/manifest';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';

import { PartyPersistenceUnavailable } from '../../shared/domain/identity-contracts.ts';
import { partyRelations } from '../../src/db/schema.ts';
import {
  PARTY_STAFF_INDEX_PAGE_SIZE,
  partyStaffIndexEntry,
  partyStaffIndexForTransaction,
  partyStaffIndexTitle,
  firstBuildPartyStaffIndex,
  UNNAMED_PARTY_TITLE,
} from '../../src/services/party-staff-index.service.ts';
import type { PartyStaffIndexTransaction } from '../../src/services/party-staff-index.service.ts';
import { partiesRead } from '../../src/search/parties.provider.ts';
import { partyStaffIndexUnit } from '../../src/search/party.staff-index.ts';
import { partyRegistryManifest } from '../../vertical.manifest.ts';

/*
 * The Party unit of the OntOS Search staff corpus, read from the real module manifest and written
 * through the real refresh and rebuild of Party Registry. The owner database below is a scripted
 * PostgreSQL client over an in-memory Party store: every statement the refresh and the rebuild
 * issue (merge chain, row lock, revision allocation, Party rows) is answered from that store, a
 * paused statement lets a live change commit in the middle of a rebuild page, and the staff writer
 * is Core's in-memory staff corpus (the oracle of the Core routines) bound to Party Registry. A
 * refresh runs on exactly the transaction of the owner change, so the entry changes with the facts.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityA = '33333333-3333-4333-8333-333333333333';
const legalEntityB = '33333333-3333-4333-8333-333333333334';
const partyNovak = '55555555-5555-4555-8555-555555555551';
const partyDvorak = '55555555-5555-4555-8555-555555555552';
const partyMerged = '55555555-5555-4555-8555-555555555553';
const STAFF_CONSUMER = 'ontos-search';
const NOVAK = 'Novák s.r.o.';
const DVORAK = 'Dvořák a syn';
const OLD_NAME = 'Novák obchod';
const REGISTRATION_NUMBER = '27082440';
const PUBLIC_EMAIL = 'info@novak.example';
/** One edit away from the domain of the public e-mail the earlier release indexed. */
const TYPO_EMAIL_DOMAIN = 'exampla';
/** A version the earlier release took from the database clock in microseconds. */
const LEGACY_CLOCK_VERSION = '1765238400000000';
const partyRegistryModuleId = 'party.registry';

const decodePrincipal = Schema.decodeSync(TrustedPrincipalContextSchema);
const isText = Schema.is(Schema.String);
const principal = {
  authBindingId: '44444444-4444-4444-8444-444444444441',
  authContextRef: 'better-auth-session:party-staff-search-test',
  authMethod: 'session',
  principalId: '44444444-4444-4444-8444-444444444444',
  tenantId,
} as const;
const correlationId = 'party-staff-search-test';
/** A Party Action runs tenant-wide or in one company (`legalEntityScope: 'optional'`). */
const tenantScope: OperationalScope = { ...decodePrincipal(principal), correlationId };
const companyScope = (legalEntityId: string): OperationalScope => ({
  ...decodePrincipal({ ...principal, legalEntityId }),
  correlationId,
});

/* The registrations ------------------------------------------------------------------------- */

/** The Party Registry registrations exactly as the deployment contract publishes them (the installed contract). */
const registrations = projectOntosStaffSearchRegistrations(partyRegistryManifest) ?? [];
const adoptionByType = Object.fromEntries(
  registrations.map((registration) => [registration.unit.resourceType, admitCoreSearchStaffRegistration(registration)]),
);
const installedPartyRegistration = registrations.find(
  ({ unit }) => unit.resourceType === partyStaffIndexUnit.resourceType,
);
if (installedPartyRegistration?.listRead === undefined) {
  throw new Error('The installed Party registration binds no governed LIST read');
}
const partyRegistration = installedPartyRegistration;
/** The field read group of Party Search that hides every Party name. */
const PARTY_NAME_GATE = 'party.registry.party-search-identity.read';
/**
 * The Party registration of the earlier release: it also indexed official identifiers and public
 * contacts as body text, so its served epochs may hold facts whose validity has since changed.
 */
const legacyPartyRegistration = Schema.decodeUnknownSync(OntosStaffSearchRegistrationSchema)({
  ...partyRegistration,
  fields: {
    body: ['official-identifier', 'public-contact'],
    identifiers: [],
    secondary: ['alias-name'],
    title: 'title',
  },
  listRead: {
    ...partyRegistration.listRead,
    fieldGates: ['alias-name', 'official-identifier', 'public-contact', 'title'].map((field) => ({
      field,
      gates: [PARTY_NAME_GATE],
    })),
  },
});

/* The staff corpus ---------------------------------------------------------------------------- */

const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'secondary', typo: true, weightClass: 'B' },
    { key: 'body', typo: false, weightClass: 'C' },
  ],
});
const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
const lexicalScopeInput = {
  actualLanguage: 'cs',
  consumer: STAFF_CONSUMER,
  consumerScope: 'staff-corpus',
  tenantId,
} as const;
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScopeInput);
const binding: CoreSearchStructuredBinding = {
  fingerprint: profileFingerprint,
  lexicalScope,
  profile,
  slicePin: coreSearchStableJson(lexicalScope),
};
const corpusInput = {
  moduleId: STAFF_CONSUMER,
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: STAFF_CONSUMER },
  resourceType: 'ontos-search.entry',
  tenantId,
} as const;
const corpusOf = (units: readonly CoreSearchStaffUnitRegistration[]) =>
  makeInMemoryCoreSearchStaffCorpus({
    binding,
    corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusInput),
    units,
  });
const makeCorpus = corpusOf(registrations);

const everyRow: ListAccessPredicate = { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] };
/** One Party LIST decision of a caller: tenant-wide (it admits the company-less entries) or of companies. */
const decision = (overrides: Partial<CoreSearchStaffAuthorizedUnit>): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [],
      predicate: everyRow,
      registrationFingerprint: coreSearchStaffRegistrationFingerprint(partyRegistration, profileFingerprint),
      tenantWide: true,
      unit: partyStaffIndexUnit,
      ...overrides,
    },
  ],
});
const tenantWideReader = decision({});
/** A caller the Party read admits only in companies, never tenant-wide: no Party entry is theirs. */
const companyOnlyReader = decision({ legalEntityIds: [legalEntityA, legalEntityB], tenantWide: false });
/** A caller denied the Party name field: the title and the name's weight class A are hidden. */
const nameDeniedReader = decision({ hiddenTitle: true, hiddenWeightClasses: ['A'] });

const pageRequest = (
  overrides: Partial<CoreSearchStructuredPageRequestInput>,
): CoreSearchStructuredPageRequestInput => ({
  binding: 'party-staff-search-test',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusInput,
  ...overrides,
});
const textQuery = (query: string) =>
  pageRequest({
    lexical: {
      query,
      request: {
        policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
        rules: [],
        scope: lexicalScopeInput,
        slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
      } satisfies LexicalRequestInput,
    },
  });
/** A text query with typo correction enabled, so a fact anywhere in the epoch could steer it. */
const typoQuery = (query: string) =>
  pageRequest({
    lexical: {
      query,
      request: {
        policy: {
          morphology: { kind: 'disabled' },
          prefix: false,
          synonyms: false,
          typo: { exceptions: [], kind: 'enabled', long: 2, medium: 1 },
        },
        rules: [],
        scope: lexicalScopeInput,
        slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
      } satisfies LexicalRequestInput,
    },
  });
/** The hits and the total of each page. */
const totals = (pages: readonly CoreSearchStructuredPage[]) => pages.map(({ hits, total }) => [hits, total]);
const hitIds = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);

/* The owner database -------------------------------------------------------------------------- */

interface StoredParty {
  archived: boolean;
  displayName: string | null;
  revision: bigint;
}
/**
 * An identifier or contact the owner holds with its validity interval. The staff index never reads
 * one: the store fails any statement that would.
 */
interface StoredTemporalFact {
  readonly partyId: string;
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly value: string;
}
/** A change run before the first statement `before` matches: a live write while a rebuild is paused. */
interface Pause {
  readonly before: (sql: string) => boolean;
  readonly run: Effect.Effect<unknown>;
}

/** The committed Party facts the scripted owner database answers from. */
const readsPrivateFacts = (node: Node | undefined): boolean => {
  if (node === undefined) {
    return false;
  }
  if ('RangeVar' in node) {
    return node.RangeVar.relname === 'party_official_identifiers' || node.RangeVar.relname === 'party_contact_points';
  }
  if ('JoinExpr' in node) {
    return readsPrivateFacts(node.JoinExpr.larg) || readsPrivateFacts(node.JoinExpr.rarg);
  }
  if ('SubLink' in node) {
    return readsPrivateFacts(node.SubLink.subselect);
  }
  if ('ResTarget' in node) {
    return readsPrivateFacts(node.ResTarget.val);
  }
  if ('BoolExpr' in node) {
    return node.BoolExpr.args?.some(readsPrivateFacts) === true;
  }
  if ('SelectStmt' in node) {
    return [
      node.SelectStmt.whereClause,
      ...(node.SelectStmt.fromClause ?? []),
      ...(node.SelectStmt.targetList ?? []),
    ].some(readsPrivateFacts);
  }
  return false;
};

const excludesAliases = (node: Node | undefined): boolean => {
  if (node === undefined || !('BoolExpr' in node)) {
    return false;
  }
  const { args, boolop } = node.BoolExpr;
  if (boolop === 'AND_EXPR') {
    return args?.some(excludesAliases) === true;
  }
  const predicate = args?.[0];
  if (
    boolop !== 'NOT_EXPR' ||
    predicate === undefined ||
    !('SubLink' in predicate) ||
    predicate.SubLink.subLinkType !== 'EXISTS_SUBLINK'
  ) {
    return false;
  }
  const subquery = predicate.SubLink.subselect;
  const source = subquery !== undefined && 'SelectStmt' in subquery ? subquery.SelectStmt.fromClause?.[0] : undefined;
  return source !== undefined && 'RangeVar' in source && source.RangeVar.relname === 'party_aliases';
};

const pageColumn = (target: Node) => {
  const expression = 'ResTarget' in target ? target.ResTarget.val : undefined;
  return column(expression !== undefined && 'TypeCast' in expression ? expression.TypeCast.arg : expression);
};

const ownerStatement = (sql: string) => {
  const stmt = parseSync(sql).stmts?.[0]?.stmt;
  const select = stmt !== undefined && 'SelectStmt' in stmt ? stmt.SelectStmt : undefined;
  const source = select?.fromClause?.[0];
  const table =
    source !== undefined && 'RangeVar' in source && source.RangeVar.schemaname === 'party'
      ? source.RangeVar.relname
      : undefined;
  if (readsPrivateFacts(stmt)) {
    throw new Error(`The staff index read an identifier or a contact: ${sql}`);
  }
  const updatesParty =
    stmt !== undefined &&
    'UpdateStmt' in stmt &&
    stmt.UpdateStmt.relation?.schemaname === 'party' &&
    stmt.UpdateStmt.relation.relname === 'parties';
  return { select, table, updatesParty };
};

const makeOwnerStore = () => {
  const parties = new Map<string, StoredParty>();
  const aliases = new Map<string, string>();
  const temporalFacts: StoredTemporalFact[] = [];
  const pageReads: (string | undefined)[][] = [];
  const pauses: Pause[] = [];
  const named = (params: readonly unknown[]): readonly string[] =>
    params.filter(isText).filter((param) => parties.has(param));
  const execute = (sql: string, params: readonly unknown[]): readonly object[] => {
    const { select, table, updatesParty } = ownerStatement(sql);
    if (updatesParty) {
      return named(params).map((partyId) => {
        const party = parties.get(partyId);
        const revision = party === undefined ? 0n : party.revision + 1n;
        if (party !== undefined) {
          party.revision = revision;
        }
        return { party_id: partyId, staff_entry_revision: String(revision) };
      });
    }
    if (table === 'parties' && select !== undefined && excludesAliases(select.whereClause)) {
      const [target] = named(params);
      const paged = select.limitCount !== undefined;
      if (paged) {
        expect(select.lockingClause ?? []).toEqual([]);
        pageReads.push((select.targetList ?? []).map(pageColumn));
      }
      return [...parties]
        .filter(
          ([partyId]) =>
            !aliases.has(partyId) && (paged ? target === undefined || partyId > target : partyId === target),
        )
        .toSorted(([left], [right]) => (left < right ? -1 : 1))
        .slice(0, PARTY_STAFF_INDEX_PAGE_SIZE)
        .map(([partyId, party]) => ({
          archived_at: party.archived ? '2026-12-01T00:00:00.000Z' : null,
          current_display_name: party.displayName,
          party_id: partyId,
          staff_entry_revision: String(party.revision),
        }));
    }
    if (table === 'party_aliases') {
      const target = aliases.get(String(params[1]));
      return target === undefined ? [] : [{ canonical_party_id: target }];
    }
    if (
      table === 'parties' &&
      select?.lockingClause?.some(
        (clause) => 'LockingClause' in clause && clause.LockingClause.strength === 'LCS_FORUPDATE',
      ) === true
    ) {
      return named(params).map((partyId) => ({ party_id: partyId }));
    }
    throw new Error(`Unexpected owner statement: ${sql}`);
  };
  /** The pause registered for `sql`, removed so that it runs once. */
  const takePause = (sql: string): Effect.Effect<unknown> => {
    const index = pauses.findIndex(({ before }) => before(sql));
    const [pause] = index === -1 ? [] : pauses.splice(index, 1);
    return pause?.run ?? Effect.void;
  };
  const putParty = (partyId: string, displayName: string | null, archived = false) => {
    parties.set(partyId, { archived, displayName, revision: parties.get(partyId)?.revision ?? 1n });
  };
  return { aliases, execute, parties, pauses, putParty, pageReads, takePause, temporalFacts };
};
type OwnerStore = ReturnType<typeof makeOwnerStore>;

/** A Party Registry business transaction over the store, installed for `scope`; a broken fixture is a defect. */
const ownerTransaction = (store: OwnerStore, scope: OperationalScope) =>
  Effect.gen(function* openOwnerTransaction() {
    yield* Effect.promise(() => loadModule());
    const client = yield* Layer.build(
      scriptedPgClientLayer(
        Effect.succeed(
          testSqlConnection((sql, params) =>
            store.takePause(sql).pipe(Effect.andThen(Effect.sync(() => store.execute(sql, params)))),
          ),
        ),
      ).pipe(Layer.provide(Reactivity.layer)),
    );
    const database = yield* makeWithDefaults({ relations: partyRelations }).pipe(Effect.provideContext(client));
    const transaction: PartyStaffIndexTransaction = {
      invoke: () => Effect.die('The Party staff index invokes no Core routine of its own'),
      scope: scope.legalEntityId === undefined ? { tenantId } : { legalEntityId: scope.legalEntityId, tenantId },
      select: database.select.bind(database),
      update: database.update.bind(database),
    };
    return transaction;
  }).pipe(Effect.scoped, Effect.orDie);

/**
 * The Party writers of the corpus. A change queued in `beforeBackfill` commits after a backfill page
 * read its snapshot and before that page's first entry is written: a live write racing a paused page.
 */
const staffWritersOf = (
  corpus: Effect.Success<typeof makeCorpus>,
  beforeBackfill: Effect.Effect<unknown>[],
): CoreSearchStaffWritersService => ({
  forTransaction: () => {
    const writer = corpus.writer(partyStaffIndexUnit.writerModuleKey);
    return Effect.succeed({
      ...writer,
      write: (input, scope) =>
        Effect.suspend(() =>
          input.kind === 'upsert' && input.rebuildEpoch !== undefined
            ? Effect.all(beforeBackfill.splice(0), { discard: true })
            : Effect.void,
        ).pipe(Effect.andThen(writer.write(input, scope))),
    });
  },
});

/** A world: the owner store, the staff corpus, a Party change refreshed in its transaction, and reads. */
const makeWorld = Effect.gen(function* makeWorld() {
  const store = makeOwnerStore();
  const corpus = yield* makeCorpus;
  const beforeBackfill: Effect.Effect<unknown>[] = [];
  const writers = staffWritersOf(corpus, beforeBackfill);
  /** One Party change: `change` mutates the facts, then the transaction refreshes the Party's entry. */
  const change = (scope: OperationalScope, partyId: string, apply: () => void) =>
    Effect.gen(function* partyChange() {
      apply();
      const transaction = yield* ownerTransaction(store, scope);
      const indexParty = yield* partyStaffIndexForTransaction(transaction, scope);
      yield* indexParty(partyId);
    }).pipe(Effect.provideService(CoreSearchStaffWriters, writers), Effect.orDie);
  const rebuild = firstBuildPartyStaffIndex<never, never>({
    companies: Effect.succeed([]),
    scope: tenantScope,
    transaction: (scope, use) =>
      ownerTransaction(store, scope).pipe(Effect.flatMap(use), Effect.provideService(CoreSearchStaffWriters, writers)),
  });
  const page = (query: string, authorization: CoreSearchStaffAuthorization, scope = tenantScope) =>
    corpus.queryPage(textQuery(query), authorization, scope).pipe(Effect.orDie);
  const search = (query: string, authorization: CoreSearchStaffAuthorization, scope = tenantScope) =>
    Effect.map(page(query, authorization, scope), hitIds);
  return { beforeBackfill, change, corpus, page, rebuild, search, store };
});

const seedNovak = (store: OwnerStore) => {
  store.putParty(partyNovak, NOVAK);
};

/** Before a rebuild page after the first: the first page is read and backfilled. */
const beforeLaterPage = (sql: string): boolean => {
  const stmt = parseSync(sql).stmts?.[0]?.stmt;
  if (stmt === undefined || !('SelectStmt' in stmt) || stmt.SelectStmt.limitCount === undefined) {
    return false;
  }
  return predicates(stmt.SelectStmt.whereClause).some((node) => {
    if (!('A_Expr' in node)) {
      return false;
    }
    const operator = node.A_Expr.name?.[0];
    return (
      column(node.A_Expr.lexpr) === 'party_id' &&
      operator !== undefined &&
      'String' in operator &&
      operator.String.sval === '>'
    );
  });
};

describe('Party Registry OntOS Search staff adoption', () => {
  it('registers every resource type: the Party indexed, every other one with nothing of its own to search', () => {
    expect(registrations.map(({ unit }) => unit.resourceType).toSorted()).toStrictEqual(
      partyRegistryManifest.publicSurface.resourceTypes.map(({ key }) => key).toSorted(),
    );
    expect(registrations.every(({ unit }) => unit.moduleId === 'party.registry')).toBe(true);
    expect(registrations.every(({ unit }) => unit.writerModuleKey === 'party.registry')).toBe(true);
    // Only the Party is indexed; every other resource type has nothing of its own to search (read exactly when it can be).
    expect(
      Object.entries(adoptionByType)
        .filter(([, { kind }]) => kind === 'indexed')
        .map(([resourceType]) => resourceType),
    ).toStrictEqual([partyStaffIndexUnit.resourceType]);
    expect(
      registrations
        .filter(({ unit }) => unit.resourceType !== partyStaffIndexUnit.resourceType)
        .every(({ declaration }) => !declaration.searchable),
    ).toBe(true);
  });

  it('declares the Party with the optional company scope of its LIST read and its name only', () => {
    expect(partyRegistration).toStrictEqual({
      declaration: {
        dimensions: ['legal-entity', 'record-key'],
        exactLookup: true,
        fieldGrantsInexpressible: false,
        legalEntityScope: 'optional',
        searchable: true,
      },
      fields: { body: [], identifiers: [], secondary: [], title: 'title' },
      // Bound to the owner's own Party Search read: its declaration, company scope and the name gate on its `title`.
      listRead: {
        accessDeclaration: partiesRead.descriptor.accessDeclaration,
        accessFieldGroups: partiesRead.descriptor.accessFieldGroups,
        fieldGates: [{ field: 'title', gates: [PARTY_NAME_GATE] }],
        readKey: 'party.registry.search.parties',
      },
      unit: partyStaffIndexUnit,
    });
    expect(partiesRead.descriptor.legalEntityScope).toBe(partyRegistration.declaration.legalEntityScope);
    expect(partiesRead.descriptor.accessFieldGroups?.map(({ key }) => key)).toStrictEqual([PARTY_NAME_GATE]);
  });

  it('maps a canonical Party to one company-less entry with its display name as the title text', () => {
    const source = { archived: false, displayName: NOVAK, partyId: partyNovak, revision: '7' };
    expect(partyStaffIndexEntry(source)).toStrictEqual({
      fields: { title: { grants: { display: true, match: true }, value: NOVAK } },
      listAccess: { recordKey: partyNovak },
      resourceId: partyNovak,
      title: NOVAK,
      version: '7',
    });
  });

  it('bounds the hit title without splitting a surrogate pair and names an unnamed Party', () => {
    const exact = 'a'.repeat(300);
    expect(partyStaffIndexTitle(exact)).toBe(exact);
    expect(partyStaffIndexTitle(`${exact}b`)).toBe(exact);
    expect(partyStaffIndexTitle(`${'a'.repeat(299)}\u{1F600}`)).toBe('a'.repeat(299));
    expect(partyStaffIndexTitle(null)).toBe(UNNAMED_PARTY_TITLE);
  });

  it.effect('rebuilds the unit from the owner and serves only canonical, unarchived Parties', () =>
    Effect.gen(function* rebuildFromOwner() {
      const world = yield* makeWorld;
      seedNovak(world.store);
      world.store.putParty(partyDvorak, DVORAK, true);
      world.store.putParty(partyMerged, OLD_NAME);
      world.store.aliases.set(partyMerged, partyNovak);
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([]);

      const served = yield* world.rebuild;
      expect(served.buildingEpoch).toBeUndefined();
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([partyNovak]);
      // The name of a merged Party is not staff text (Party Search never returns it); the archived Party is not served.
      expect(yield* world.search('obchod', tenantWideReader)).toStrictEqual([]);
      expect(yield* world.search('Dvořák', tenantWideReader)).toStrictEqual([]);
      // A backfill neither locks a page nor allocates a revision.
    }),
  );

  it.effect('writes every change in the transaction of the change: create, rename and archive', () =>
    Effect.gen(function* writeOnChange() {
      const world = yield* makeWorld;
      yield* world.rebuild;

      yield* world.change(companyScope(legalEntityA), partyNovak, () => seedNovak(world.store));
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([partyNovak]);

      yield* world.change(tenantScope, partyNovak, () => world.store.putParty(partyNovak, DVORAK));
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([]);
      expect(yield* world.search('Dvořák', tenantWideReader)).toStrictEqual([partyNovak]);

      yield* world.change(companyScope(legalEntityB), partyNovak, () => world.store.putParty(partyNovak, DVORAK, true));
      expect(yield* world.search('Dvořák', tenantWideReader)).toStrictEqual([]);

      // Each refresh locked the Party row before it allocated the revision and read the facts.
    }),
  );

  it.effect('never indexes an identifier or a contact on either side of its validity, live or rebuilt', () =>
    Effect.gen(function* temporalFactsStayOut() {
      const world = yield* makeWorld;
      seedNovak(world.store);
      // An identifier that starts tomorrow and a public e-mail whose scheduled end is tomorrow.
      world.store.temporalFacts.push(
        { partyId: partyNovak, validFrom: '2026-12-10T00:00:00.000Z', validTo: null, value: REGISTRATION_NUMBER },
        {
          partyId: partyNovak,
          validFrom: '2026-11-01T00:00:00.000Z',
          validTo: '2026-12-10T00:00:00.000Z',
          value: PUBLIC_EMAIL,
        },
      );
      const absent = Effect.forEach([REGISTRATION_NUMBER, PUBLIC_EMAIL], (value) =>
        world.search(value, tenantWideReader),
      );
      yield* world.rebuild;
      yield* world.change(tenantScope, partyNovak, () => world.store.putParty(partyNovak, NOVAK));
      // Before and after either boundary (no second write follows it), neither value is a staff match.
      expect(yield* absent).toStrictEqual([[], []]);
      yield* world.rebuild;
      expect(yield* absent).toStrictEqual([[], []]);
      // The authorized Party name stays searchable, and no owner statement read the facts.
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([partyNovak]);
    }),
  );

  it.effect('indexes no name of a merged Party, live or rebuilt, and finds its canonical Party by its own name', () =>
    Effect.gen(function* mergedNames() {
      const world = yield* makeWorld;
      seedNovak(world.store);
      world.store.putParty(partyMerged, OLD_NAME);
      world.store.putParty(partyDvorak, OLD_NAME);
      world.store.aliases.set(partyMerged, partyNovak);
      world.store.aliases.set(partyDvorak, partyNovak);
      yield* world.rebuild;
      expect(yield* world.search('obchod', tenantWideReader)).toStrictEqual([]);
      // Refreshing an alias tombstones it and replays the canonical entry at a new revision.
      yield* world.change(tenantScope, partyMerged, () => {});
      expect(yield* world.search('obchod', tenantWideReader)).toStrictEqual([]);
      const page = yield* world.page('Novák', tenantWideReader);
      expect(hitIds(page)).toStrictEqual([partyNovak]);
      expect(page.total).toBe(1);
    }),
  );

  it.effect('orders two serialized refreshes by the durable revision, one more than the stored one', () =>
    Effect.gen(function* serializedRevisions() {
      const world = yield* makeWorld;
      yield* world.rebuild;
      yield* world.change(tenantScope, partyNovak, () => seedNovak(world.store));
      yield* world.change(tenantScope, partyNovak, () => world.store.putParty(partyNovak, DVORAK));
      yield* world.change(tenantScope, partyNovak, () => world.store.putParty(partyNovak, OLD_NAME));
      // Each later refresh carries a larger revision; no statement reads the clock.
      expect(world.store.parties.get(partyNovak)?.revision).toBe(4n);
      expect(yield* world.search('obchod', tenantWideReader)).toStrictEqual([partyNovak]);
      expect(yield* world.search('Dvořák', tenantWideReader)).toStrictEqual([]);
    }),
  );

  it.effect('tombstones a merged Party and serves its target at their own revisions', () =>
    Effect.gen(function* mergeRevisions() {
      const world = yield* makeWorld;
      seedNovak(world.store);
      world.store.putParty(partyMerged, OLD_NAME);
      yield* world.rebuild;
      expect(yield* world.search('obchod', tenantWideReader)).toStrictEqual([partyMerged]);
      yield* world.change(tenantScope, partyMerged, () => world.store.aliases.set(partyMerged, partyNovak));
      // The merged Party is tombstoned; its target is replayed at its own new revision.
      expect(yield* world.search('obchod', tenantWideReader)).toStrictEqual([]);
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([partyNovak]);
      expect(world.store.parties.get(partyMerged)?.revision).toBe(2n);
      expect(world.store.parties.get(partyNovak)?.revision).toBe(2n);
    }),
  );

  it.effect('keeps the newest entry when a merge or an archive commits after a backfill page read its snapshot', () =>
    Effect.gen(function* pausedMerge() {
      const world = yield* makeWorld;
      seedNovak(world.store);
      world.store.putParty(partyMerged, OLD_NAME);
      world.store.putParty(partyDvorak, DVORAK);
      world.beforeBackfill.push(
        world.change(tenantScope, partyMerged, () => world.store.aliases.set(partyMerged, partyNovak)),
        world.change(tenantScope, partyDvorak, () => world.store.putParty(partyDvorak, DVORAK, true)),
      );
      yield* world.rebuild;
      expect(world.beforeBackfill).toHaveLength(0);
      // The page's stale upserts of the merged and the archived Party never replace their newer tombstones.
      expect(yield* world.search('obchod', tenantWideReader)).toStrictEqual([]);
      expect(yield* world.search('Dvořák', tenantWideReader)).toStrictEqual([]);
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([partyNovak]);
      // The page read its revisions and facts in one statement, without a lock.
      expect(world.store.pageReads).toEqual([
        expect.arrayContaining(['party_id', 'staff_entry_revision', 'archived_at', 'current_display_name']),
      ]);
    }),
  );

  it.effect('serves the live write that commits while a 200-Party backfill page is paused', () =>
    Effect.gen(function* pausedRename() {
      const world = yield* makeWorld;
      const partyIds = Array.from(
        { length: PARTY_STAFF_INDEX_PAGE_SIZE + 1 },
        (_, index) => `66666666-6666-4666-8666-${String(index).padStart(12, '0')}`,
      );
      for (const partyId of partyIds) {
        world.store.putParty(partyId, `Firma ${partyId.slice(-3)}`);
      }
      const renamed = partyIds[0] ?? partyNovak;
      world.store.pauses.push({
        before: beforeLaterPage,
        run: world.change(tenantScope, renamed, () => world.store.putParty(renamed, DVORAK)),
      });
      yield* world.rebuild;
      expect(yield* world.search('Dvořák', tenantWideReader)).toStrictEqual([renamed]);
      expect(yield* world.search('000', tenantWideReader)).toStrictEqual([]);
      expect(yield* world.search('200', tenantWideReader)).toStrictEqual([partyIds.at(-1)]);
    }),
  );

  it.effect('shows company-less Party entries only to a tenant-wide decision, in any company selection', () =>
    Effect.gen(function* partyVisibility() {
      const world = yield* makeWorld;
      seedNovak(world.store);
      yield* world.rebuild;
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([partyNovak]);
      expect(yield* world.search('Novák', tenantWideReader, companyScope(legalEntityA))).toStrictEqual([partyNovak]);
      expect(yield* world.search('Novák', companyOnlyReader)).toStrictEqual([]);
      expect(yield* world.search('Novák', companyOnlyReader, companyScope(legalEntityA))).toStrictEqual([]);
      // A denied name hides the name: the Party is neither found nor counted by it.
      const denied = yield* world.page('Novák', nameDeniedReader);
      expect([hitIds(denied), denied.total]).toStrictEqual([[], 0]);
    }),
  );

  it.effect('withdraws an epoch of the earlier registration before it serves, then rebuilds names only', () =>
    Effect.gen(function* upgradeWithdrawsLegacyEpoch() {
      const corpus = yield* corpusOf([legacyPartyRegistration]);
      const legacyWriter = corpus.writer(partyStaffIndexUnit.writerModuleKey);
      // The earlier release served an epoch with a clock version and the identifier and e-mail as body text.
      const opened = yield* legacyWriter.changeEpoch({ kind: 'begin', unit: partyStaffIndexUnit }, tenantScope);
      const legacyEpoch = opened.buildingEpoch ?? opened.servingEpoch;
      const legacyFact = (fact: string, role: string, text: string) => ({
        role,
        source: { fact, grants: { display: true, match: true }, revision: LEGACY_CLOCK_VERSION },
        text,
      });
      yield* legacyWriter.write(
        {
          columns: { listAccess: { recordKey: partyNovak, teamIds: [] }, unit: partyStaffIndexUnit },
          kind: 'upsert',
          rebuildEpoch: legacyEpoch,
          resourceId: partyNovak,
          structured: {
            codes: [],
            facets: [],
            fields: [
              legacyFact('title', 'title', NOVAK),
              legacyFact('official-identifier', 'body', REGISTRATION_NUMBER),
              legacyFact('public-contact', 'body', PUBLIC_EMAIL),
            ],
            members: [],
            metrics: [],
          },
          title: NOVAK,
          version: LEGACY_CLOCK_VERSION,
        },
        tenantScope,
      );
      yield* legacyWriter.changeEpoch(
        {
          expectedEpoch: opened.servingEpoch,
          kind: 'flip',
          nextEpoch: legacyEpoch,
          unit: partyStaffIndexUnit,
        },
        tenantScope,
      );
      const legacyReader = decision({
        registrationFingerprint: coreSearchStaffRegistrationFingerprint(legacyPartyRegistration, profileFingerprint),
      });
      const legacyPage = yield* corpus.queryPage(textQuery(REGISTRATION_NUMBER), legacyReader, tenantScope);
      expect(hitIds(legacyPage)).toStrictEqual([partyNovak]);

      // The upgrade reconciles the module with its installed registrations: the changed registration is a
      // new incarnation, so the earlier epoch and every fact of it go before anything is served.
      const rebuildWork = yield* corpus.provision({ moduleKey: partyRegistryModuleId, registrations });
      expect(rebuildWork).toStrictEqual([
        {
          incarnation: expect.any(String),
          registrationFingerprint: coreSearchStaffRegistrationFingerprint(partyRegistration, profileFingerprint),
          unit: partyStaffIndexUnit,
        },
      ]);
      const removedFacts = Effect.forEach(
        [textQuery(REGISTRATION_NUMBER), textQuery(PUBLIC_EMAIL), typoQuery(TYPO_EMAIL_DOMAIN), textQuery('Novák')],
        (request) => corpus.queryPage(request, tenantWideReader, tenantScope).pipe(Effect.orDie),
      );
      expect(totals(yield* removedFacts)).toStrictEqual([
        [[], 0],
        [[], 0],
        [[], 0],
        [[], 0],
      ]);

      // The rebuild under the installed registration starts the durable revisions at 1, never below a clock version.
      const store = makeOwnerStore();
      seedNovak(store);
      const writers: CoreSearchStaffWritersService = {
        forTransaction: () => Effect.succeed(corpus.writer(partyStaffIndexUnit.writerModuleKey)),
      };
      yield* firstBuildPartyStaffIndex<never, never>({
        companies: Effect.succeed([]),
        scope: tenantScope,
        transaction: (scope, use) =>
          ownerTransaction(store, scope).pipe(
            Effect.flatMap(use),
            Effect.provideService(CoreSearchStaffWriters, writers),
          ),
      });
      expect(totals(yield* removedFacts)).toStrictEqual([
        [[], 0],
        [[], 0],
        [[], 0],
        [
          [
            expect.objectContaining({
              document: expect.objectContaining({ ref: expect.objectContaining({ resourceId: partyNovak }) }),
            }),
          ],
          1,
        ],
      ]);
    }).pipe(Effect.orDie),
  );

  it.effect('fails the owner change with the not-provisioned refusal when Core has not provisioned the tenant', () =>
    Effect.gen(function* notProvisioned() {
      const store = makeOwnerStore();
      seedNovak(store);
      const transaction = yield* ownerTransaction(store, tenantScope);
      const refused: CoreSearchStaffWritersService = {
        forTransaction: () =>
          Effect.fail(
            new CoreSearchStaffNotProvisioned({
              code: 'core_search_staff_not_provisioned',
              reason: 'Core Search staff corpus is not provisioned',
            }),
          ),
      };
      const indexParty = yield* partyStaffIndexForTransaction(transaction, tenantScope).pipe(
        Effect.provideService(CoreSearchStaffWriters, refused),
      );
      const failure = yield* Effect.flip(indexParty(partyNovak));
      expect(Schema.is(PartyPersistenceUnavailable)(failure)).toBe(true);
    }),
  );
});
