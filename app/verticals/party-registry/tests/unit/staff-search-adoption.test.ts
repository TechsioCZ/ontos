import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding } from '@app/core-runtime';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import type { OperationalScope } from '@app/core-runtime/operations/context';
import { admitCoreSearchStaffUnit, CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffAuthorizedUnit,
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
import { OntosStaffSearchRegistrationSchema } from '@app/core-runtime/modules/manifest';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';

import { PartyPersistenceUnavailable } from '../../shared/domain/identity-contracts.ts';
import { partyRelations } from '../../src/db/schema.ts';
import {
  partyStaffIndexForTransaction,
  partyStaffIndexTitle,
  partyStaffIndexWrite,
  rebuildPartyStaffIndex,
  UNNAMED_PARTY_TITLE,
} from '../../src/search/party-staff-index.ts';
import type { PartyStaffIndexTransaction } from '../../src/search/party-staff-index.ts';
import { partyStaffIndexUnit } from '../../src/search/party-staff-search-registration.ts';
import { partyRegistryManifest } from '../../vertical.manifest.ts';

/*
 * The Party unit of the OntOS Search staff corpus, read from the real module manifest and written
 * through the real refresh and rebuild of Party Registry. The owner database below is a scripted
 * PostgreSQL client over an in-memory Party store: every statement the refresh issues (merge chain,
 * row lock, clock, Party rows, current identifiers, current PUBLIC e-mail and phone contacts) is
 * answered from that store, and the staff writer is Core's in-memory staff corpus (the oracle of
 * the Core routines) bound to Party Registry. A refresh runs on exactly the transaction of the
 * owner change, so the entry changes with the facts.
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
const PRIVATE_EMAIL = 'jan@novak.example';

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

const registrations = Schema.decodeUnknownSync(
  Schema.Struct({ staffSearch: Schema.Array(OntosStaffSearchRegistrationSchema) }),
  { onExcessProperty: 'ignore' },
)(partyRegistryManifest.publicSurface).staffSearch;
const adoptionByType = Object.fromEntries(
  registrations.map(({ declaration, unit }) => [unit.resourceType, admitCoreSearchStaffUnit(declaration)]),
);
const partyRegistration = registrations.find(({ unit }) => unit.resourceType === partyStaffIndexUnit.resourceType);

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
const makeCorpus = makeInMemoryCoreSearchStaffCorpus({
  binding,
  corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusInput),
  units: registrations.map(({ declaration, unit }) => ({ declaration, unit })),
});

const everyRow: ListAccessPredicate = { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] };
/** One Party LIST decision of a caller: tenant-wide (it admits the company-less entries) or of companies. */
const decision = (overrides: Partial<CoreSearchStaffAuthorizedUnit>): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [],
      predicate: everyRow,
      tenantWide: true,
      unit: partyStaffIndexUnit,
      ...overrides,
    },
  ],
});
const tenantWideReader = decision({});
/** A caller the Party read admits only in companies, never tenant-wide: no Party entry is theirs. */
const companyOnlyReader = decision({ legalEntityIds: [legalEntityA, legalEntityB], tenantWide: false });
/** A caller denied the Party name field: the name, alias names, identifiers and contacts are hidden. */
const nameDeniedReader = decision({ hiddenTitle: true, hiddenWeightClasses: ['A', 'B', 'C'] });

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
const hitIds = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);

/* The owner database -------------------------------------------------------------------------- */

interface StoredParty {
  archived: boolean;
  displayName: string | null;
}
interface StoredContact {
  readonly partyId: string;
  privacy: 'BUSINESS_SENSITIVE' | 'PERSONAL' | 'PUBLIC';
  state: 'ACTIVE' | 'ENDED';
  readonly type: 'ADDRESS' | 'EMAIL' | 'PHONE';
  readonly value: string;
}
interface StoredIdentifier {
  readonly partyId: string;
  state: 'ACTIVE' | 'ENDED';
  readonly value: string;
}

/** The committed Party facts the scripted owner database answers from. */
const makeOwnerStore = () => {
  const parties = new Map<string, StoredParty>();
  const aliases = new Map<string, string>();
  const contacts: StoredContact[] = [];
  const identifiers: StoredIdentifier[] = [];
  const statements: string[] = [];
  let clock = 1_000_000;
  const named = (params: readonly unknown[]): readonly string[] =>
    params.filter(isText).filter((param) => parties.has(param));
  const execute = (sql: string, params: readonly unknown[]): readonly object[] => {
    statements.push(sql);
    if (sql.includes('party_staff_index_clock')) {
      clock += 1;
      return [{ version: String(clock) }];
    }
    if (sql.includes('not exists')) {
      const [after] = named(params);
      return [...parties.keys()]
        .filter((partyId) => !aliases.has(partyId) && (after === undefined || partyId > after))
        .toSorted()
        .map((partyId) => ({ party_id: partyId }));
    }
    if (sql.includes('from "party"."party_aliases"')) {
      if (sql.includes('"alias_party_id" = ')) {
        const target = aliases.get(String(params[1]));
        return target === undefined ? [] : [{ canonical_party_id: target }];
      }
      const frontier = new Set(params.map(String));
      return [...aliases]
        .filter(([, canonical]) => frontier.has(canonical))
        .map(([alias, canonical]) => ({ alias_party_id: alias, canonical_party_id: canonical }));
    }
    if (sql.includes('from "party"."parties"')) {
      if (sql.includes(' for update') || sql.includes(' for share')) {
        return named(params).map((partyId) => ({ party_id: partyId }));
      }
      return named(params).map((partyId) => ({
        archived_at: parties.get(partyId)?.archived === true ? '2026-12-01T00:00:00.000Z' : null,
        current_display_name: parties.get(partyId)?.displayName ?? null,
        party_id: partyId,
      }));
    }
    if (sql.includes('from "party"."party_official_identifiers"')) {
      const family = new Set(named(params));
      return identifiers
        .filter((identifier) => family.has(identifier.partyId) && identifier.state === 'ACTIVE')
        .map(({ partyId, value }) => ({ party_id: partyId, normalized_value: value }));
    }
    if (sql.includes('from "party"."party_contact_points"')) {
      const family = new Set(named(params));
      return contacts
        .filter(
          (contact) =>
            family.has(contact.partyId) &&
            contact.state === 'ACTIVE' &&
            contact.privacy === 'PUBLIC' &&
            contact.type !== 'ADDRESS',
        )
        .map(({ partyId, value }) => ({ party_id: partyId, normalized_value: value }));
    }
    throw new Error(`Unexpected owner statement: ${sql}`);
  };
  return { aliases, contacts, execute, identifiers, parties, statements };
};
type OwnerStore = ReturnType<typeof makeOwnerStore>;

/** A Party Registry business transaction over the store, installed for `scope`; a broken fixture is a defect. */
const ownerTransaction = (store: OwnerStore, scope: OperationalScope) =>
  Effect.gen(function* openOwnerTransaction() {
    const client = yield* Layer.build(
      scriptedPgClientLayer(
        Effect.succeed(testSqlConnection((sql, params) => Effect.sync(() => store.execute(sql, params)))),
      ).pipe(Layer.provide(Reactivity.layer)),
    );
    const database = yield* makeWithDefaults({ relations: partyRelations }).pipe(Effect.provideContext(client));
    const transaction: PartyStaffIndexTransaction = {
      invoke: () => Effect.die('The Party staff index invokes no Core routine of its own'),
      scope: scope.legalEntityId === undefined ? { tenantId } : { legalEntityId: scope.legalEntityId, tenantId },
      select: database.select.bind(database),
    };
    return transaction;
  }).pipe(Effect.scoped, Effect.orDie);

const staffWritersOf = (corpus: Effect.Success<typeof makeCorpus>): CoreSearchStaffWritersService => ({
  forTransaction: () => Effect.succeed(corpus.writer(partyStaffIndexUnit.writerModuleKey)),
});

/** A world: the owner store, the staff corpus, a Party change refreshed in its transaction, and reads. */
const makeWorld = Effect.gen(function* makeWorld() {
  const store = makeOwnerStore();
  const corpus = yield* makeCorpus;
  const writers = staffWritersOf(corpus);
  /** One Party change: `change` mutates the facts, then the transaction refreshes the Party's entry. */
  const change = (scope: OperationalScope, partyId: string, apply: () => void) =>
    Effect.gen(function* partyChange() {
      apply();
      const transaction = yield* ownerTransaction(store, scope);
      const indexParty = yield* partyStaffIndexForTransaction(transaction, scope);
      yield* indexParty(partyId);
    }).pipe(Effect.provideService(CoreSearchStaffWriters, writers));
  const rebuild = rebuildPartyStaffIndex<never, never>({
    scope: tenantScope,
    transaction: (scope, use) =>
      ownerTransaction(store, scope).pipe(Effect.flatMap(use), Effect.provideService(CoreSearchStaffWriters, writers)),
  });
  const search = (query: string, authorization: CoreSearchStaffAuthorization, scope = tenantScope) =>
    corpus.queryPage(textQuery(query), authorization, scope).pipe(Effect.map(hitIds), Effect.orDie);
  return { change, corpus, rebuild, search, store };
});

const seedNovak = (store: OwnerStore) => {
  store.parties.set(partyNovak, { archived: false, displayName: NOVAK });
  store.identifiers.push({ partyId: partyNovak, state: 'ACTIVE', value: REGISTRATION_NUMBER });
  store.contacts.push(
    { partyId: partyNovak, privacy: 'PUBLIC', state: 'ACTIVE', type: 'EMAIL', value: PUBLIC_EMAIL },
    { partyId: partyNovak, privacy: 'PERSONAL', state: 'ACTIVE', type: 'EMAIL', value: PRIVATE_EMAIL },
  );
};

describe('Party Registry OntOS Search staff adoption', () => {
  it('registers every resource type: the Party indexed, every other one with nothing of its own to search', () => {
    expect(registrations.map(({ unit }) => unit.resourceType).toSorted()).toStrictEqual(
      partyRegistryManifest.publicSurface.resourceTypes.map(({ key }) => key).toSorted(),
    );
    expect(registrations.every(({ unit }) => unit.moduleId === 'party.registry')).toBe(true);
    expect(registrations.every(({ unit }) => unit.writerModuleKey === 'party.registry')).toBe(true);
    expect(adoptionByType).toStrictEqual(
      Object.fromEntries(
        registrations.map(({ unit }) => [
          unit.resourceType,
          unit.resourceType === partyStaffIndexUnit.resourceType ? { kind: 'indexed' } : { kind: 'nothing-to-search' },
        ]),
      ),
    );
  });

  it('declares the Party with the optional company scope of its LIST read and one gate over all its text', () => {
    expect(partyRegistration).toStrictEqual({
      declaration: {
        dimensions: ['legal-entity', 'record-key'],
        exactLookup: true,
        fieldGrantsInexpressible: false,
        legalEntityScope: 'optional',
        searchable: true,
      },
      fields: {
        body: ['official-identifier', 'public-contact'],
        identifiers: [],
        secondary: ['alias-name'],
        title: 'display-name',
      },
      unit: partyStaffIndexUnit,
    });
  });

  it('maps a canonical Party with its aliases to one company-less entry and an archived one to a tombstone', () => {
    const source = {
      aliases: [{ displayName: OLD_NAME, identifiers: ['CZ12345678'], publicContacts: [] }],
      archived: false,
      displayName: NOVAK,
      identifiers: [REGISTRATION_NUMBER, REGISTRATION_NUMBER],
      partyId: partyNovak,
      publicContacts: [PUBLIC_EMAIL],
    };
    const grants = { display: true, match: true };
    expect(partyStaffIndexWrite(source, '7')).toStrictEqual({
      columns: { listAccess: { recordKey: partyNovak, teamIds: [] }, unit: partyStaffIndexUnit },
      kind: 'upsert',
      resourceId: partyNovak,
      structured: {
        codes: [],
        facets: [],
        fields: [
          { role: 'title', source: { fact: 'display-name', grants, revision: '7' }, text: NOVAK },
          { role: 'secondary', source: { fact: 'alias-name', grants, revision: '7' }, text: OLD_NAME },
          { role: 'body', source: { fact: 'official-identifier', grants, revision: '7' }, text: '27082440' },
          { role: 'body', source: { fact: 'official-identifier', grants, revision: '7' }, text: 'CZ12345678' },
          { role: 'body', source: { fact: 'public-contact', grants, revision: '7' }, text: PUBLIC_EMAIL },
        ],
        members: [],
        metrics: [],
      },
      title: NOVAK,
      version: '7',
    });
    expect(partyStaffIndexWrite({ ...source, archived: true }, '8')).toStrictEqual({
      kind: 'tombstone',
      resourceId: partyNovak,
      unit: partyStaffIndexUnit,
      version: '8',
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
      world.store.parties.set(partyDvorak, { archived: true, displayName: DVORAK });
      world.store.parties.set(partyMerged, { archived: false, displayName: OLD_NAME });
      world.store.aliases.set(partyMerged, partyNovak);
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([]);

      const served = yield* world.rebuild;
      expect(served.buildingEpoch).toBeUndefined();
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([partyNovak]);
      // The merged Party is found as its canonical Party; the archived Party is not served.
      expect(yield* world.search('obchod', tenantWideReader)).toStrictEqual([partyNovak]);
      expect(yield* world.search('Dvořák', tenantWideReader)).toStrictEqual([]);
      expect(yield* world.search(REGISTRATION_NUMBER, tenantWideReader)).toStrictEqual([partyNovak]);
      expect(world.store.statements.filter((sql) => sql.includes(' for share'))).toHaveLength(1);
    }),
  );

  it.effect('writes every change in the transaction of the change: create, rename, revoke and archive', () =>
    Effect.gen(function* writeOnChange() {
      const world = yield* makeWorld;
      yield* world.rebuild;

      yield* world.change(companyScope(legalEntityA), partyNovak, () => seedNovak(world.store));
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([partyNovak]);
      expect(yield* world.search(PUBLIC_EMAIL, tenantWideReader)).toStrictEqual([partyNovak]);
      // A personal contact never reaches the corpus.
      expect(yield* world.search(PRIVATE_EMAIL, tenantWideReader)).toStrictEqual([]);

      yield* world.change(tenantScope, partyNovak, () => {
        world.store.parties.set(partyNovak, { archived: false, displayName: DVORAK });
      });
      expect(yield* world.search('Novák', tenantWideReader)).toStrictEqual([]);
      expect(yield* world.search('Dvořák', tenantWideReader)).toStrictEqual([partyNovak]);

      // Revoking a public contact (it becomes personal) removes it in the same refresh.
      yield* world.change(companyScope(legalEntityB), partyNovak, () => {
        for (const contact of world.store.contacts) {
          contact.privacy = 'PERSONAL';
        }
      });
      expect(yield* world.search(PUBLIC_EMAIL, tenantWideReader)).toStrictEqual([]);
      expect(yield* world.search(REGISTRATION_NUMBER, tenantWideReader)).toStrictEqual([partyNovak]);

      // Ending the identifier removes it; archiving the Party removes the entry.
      yield* world.change(tenantScope, partyNovak, () => {
        for (const identifier of world.store.identifiers) {
          identifier.state = 'ENDED';
        }
      });
      expect(yield* world.search(REGISTRATION_NUMBER, tenantWideReader)).toStrictEqual([]);
      yield* world.change(tenantScope, partyNovak, () => {
        world.store.parties.set(partyNovak, { archived: true, displayName: DVORAK });
      });
      expect(yield* world.search('Dvořák', tenantWideReader)).toStrictEqual([]);

      // Each refresh locked the Party row before it read the facts and the version.
      const locks = world.store.statements.filter((sql) => sql.includes(' for update'));
      expect(locks).toHaveLength(5);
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
      // A denied name hides the name, the alias names, the identifiers and the public contacts alike.
      expect(yield* world.search('Novák', nameDeniedReader)).toStrictEqual([]);
      expect(yield* world.search(PUBLIC_EMAIL, nameDeniedReader)).toStrictEqual([]);
      expect(yield* world.search(REGISTRATION_NUMBER, nameDeniedReader)).toStrictEqual([]);
    }),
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
      expect(failure.reason).toContain('not provisioned');
    }),
  );
});
