import type { OperationalScope } from '@app/core-runtime';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { makeTestAccessDecision } from '@app/core-runtime/access/enforcement';
import type { AccessDecisionService, TestGateAnswer } from '@app/core-runtime/access/enforcement';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffUnitInput,
} from '@app/core-runtime/search/foundation/contracts';
import { ontosSearchCorpusDeployment } from '@app/core-runtime/search/foundation/staff-corpus';
import type { CoreSearchStaffCorpusService } from '@app/core-runtime/search/foundation/staff-corpus-service';
import { compareCoreSearchText } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import type { InMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { FOREIGN_UNIT, NO_LIST_READ, NO_REGISTRATION, ontosSearchAdoption } from '../../api/ontos-search/adoption.ts';
import {
  OntosSearchRequestRejected,
  OntosSearchResponseSchema,
  ontosSearchReadResult,
} from '../../api/ontos-search/contracts.ts';
import type { OntosSearchDependencies } from '../../api/ontos-search/discovery.ts';
import { ShellProviderUnavailableError } from '../../api/ontos-search/provider-contracts.ts';
import { makeOntosSearch } from '../../api/ontos-search/service.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { shellTestScope } from '../support/access-decision-double.ts';

/*
 * OntOS Search over the unified staff corpus with real fixtures: the installed catalog of a Party,
 * a Catalog, a Projects and a Communications module, each with its own staff search registration
 * slot, the in-memory Core staff corpus (the reference evaluator) and the scripted access gate. The
 * recording ports count what one discovery request costs: one module-state statement, one batched
 * access decision, one Core page.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const firstEntity = '30000000-0000-4000-8000-000000000001';
const secondEntity = '30000000-0000-4000-8000-000000000002';
const me = '40000000-0000-4000-8000-000000000008';
const colleague = '40000000-0000-4000-8000-000000000009';
const scope = shellTestScope({ legalEntityId: firstEntity, principalId: me, tenantId });
const tenantWide = shellTestScope({ principalId: me, tenantId });

const PARTY = 'party.registry';
const CATALOG = 'commerce.catalog';
const PROJECTS = 'projects.core';
const COMMUNICATIONS = 'communications.core';
const CONTENT = 'content.core';
const CONTENT_TYPE = 'content.core.content';
const CONTENT_LIST = 'content.core.content.search';
const PARTY_TYPE = 'party.registry.party';
const PRODUCT_TYPE = 'commerce.catalog.product';
const PROJECT_TYPE = 'projects.core.project';
const MESSAGE_TYPE = 'communications.core.message';
const PARTY_LIST = 'party.registry.party.search';
const CATALOG_LIST = 'commerce.catalog.product.search';
const TITLE = 'title';
const INDEXED_DECLARATION = {
  dimensions: ['assigned', 'legal-entity', 'record-key'],
  exactLookup: false,
  fieldGrantsInexpressible: false,
  legalEntityScope: 'required',
  searchable: true,
} as const;
/** A tenant-scoped unit (F-8): its staff LIST read forbids a company, so its entries name none. */
const TENANT_SCOPED_DECLARATION = {
  ...INDEXED_DECLARATION,
  dimensions: ['assigned', 'record-key'],
  legalEntityScope: 'forbidden',
} as const;

const unitOf = (moduleId: string, resourceType: string): CoreSearchStaffUnitInput => ({
  moduleId,
  resourceType,
  writerModuleKey: moduleId,
});
const partyUnit = unitOf(PARTY, PARTY_TYPE);
const productUnit = unitOf(CATALOG, PRODUCT_TYPE);
const projectUnit = unitOf(PROJECTS, PROJECT_TYPE);
const contentUnit = unitOf(CONTENT, CONTENT_TYPE);

const listDeclaration = (key: string) => ({
  key,
  kind: 'read' as const,
  modes: ['run'] as const,
  placement: { group: 'staff-search', level: 'basic' as const },
  risk: 'routine' as const,
  selectors: ['all'] as const,
});

/**
 * The owner registration of one unit: its declaration, its field mapping and, when the owner binds
 * one, the governed list read its records are listed under (every mapped field ungated).
 */
const registrationOf = (
  unit: CoreSearchStaffUnitInput,
  listKey?: string,
  declaration: typeof INDEXED_DECLARATION | typeof TENANT_SCOPED_DECLARATION = INDEXED_DECLARATION,
) => {
  const registration = {
    declaration,
    fields: { body: [], identifiers: ['code'], secondary: [], title: 'name' },
    unit,
  };
  return listKey === undefined
    ? registration
    : {
        ...registration,
        listRead: {
          accessDeclaration: listDeclaration(listKey),
          accessFieldGroups: [],
          fieldGates: [
            { field: 'name', gates: [] },
            { field: 'code', gates: [] },
          ],
        },
      };
};

/** One installed module with one resource type and nothing but its manifest identity. */
const contractOf = (input: { readonly moduleId: string; readonly resourceType: string }) => {
  const { moduleId, resourceType } = input;
  return {
    deployment: { appId: moduleId.replaceAll('.', '-'), buildMarker: 'test' },
    manifest: {
      activation: {
        defaultState: 'inactive',
        preservesHistoryWhenInactive: true,
        scope: 'tenant',
        supportedStates: ['inactive', 'active', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived'],
      },
      module: {
        description: `${moduleId} capability.`,
        displayName: moduleId,
        id: moduleId,
        implementedAs: 'ultramodern_microvertical',
        kind: 'business_module',
      },
      publicSurface: {
        actions: [],
        api: [],
        components: [],
        events: [],
        reports: [],
        resourceTypes: [
          {
            capabilities: {
              graphVisible: false,
              linkable: true,
              mediaAttachable: false,
              searchable: true,
              timelineVisible: false,
            },
            description: `${resourceType} records.`,
            key: resourceType,
            label: resourceType,
            owningModuleId: moduleId,
          },
        ],
        search: [],
        shellContributions: {
          mediaAttachments: [],
          navigation: [],
          pages: [],
          publicComponents: [],
          reports: [],
          resourceDetails: [],
          search: [],
          timelines: [],
        },
      },
    },
    runtime: { outboxSubscriptions: [] },
    schemaVersion: '2',
  };
};

type StaffRegistration = ReturnType<typeof registrationOf>;

/** The registration slot as the manifest serializes it next to the public surface of the module. */
const withStaffSearch = <Surface extends object>(
  surface: Surface,
  staffSearch: readonly StaffRegistration[],
): Surface => ({ ...surface, staffSearch });

const registrations = new Map<string, readonly StaffRegistration[]>([
  [CATALOG, [registrationOf(productUnit, CATALOG_LIST)]],
  [PARTY, [registrationOf(partyUnit, PARTY_LIST)]],
  // Indexed by its declaration, but the registration binds no governed list read; and a foreign unit.
  [PROJECTS, [registrationOf(projectUnit), registrationOf(unitOf(PARTY, PARTY_TYPE), PARTY_LIST)]],
]);

const installedModules = [
  { moduleId: PARTY, resourceType: PARTY_TYPE },
  { moduleId: CATALOG, resourceType: PRODUCT_TYPE },
  { moduleId: PROJECTS, resourceType: PROJECT_TYPE },
  { moduleId: COMMUNICATIONS, resourceType: MESSAGE_TYPE },
];

/** An installed catalog, each module's registration slot carried beside its decoded public surface. */
const installedCatalogOf = (
  modules: readonly { readonly moduleId: string; readonly resourceType: string }[],
  slots: ReadonlyMap<string, readonly StaffRegistration[]>,
) =>
  Effect.gen(function* loadInstalledCatalog() {
    const loaded = yield* makeInstalledModuleCatalogLoader(makeCompositionSnapshot(modules.map(contractOf)));
    return {
      ...loaded,
      contracts: loaded.contracts.map((contract) => {
        const staffSearch = slots.get(contract.manifest.module.id);
        return staffSearch === undefined
          ? contract
          : {
              ...contract,
              manifest: {
                ...contract.manifest,
                publicSurface: withStaffSearch(contract.manifest.publicSurface, staffSearch),
              },
            };
      }),
    };
  });
const installedCatalog = installedCatalogOf(installedModules, registrations);
/** The catalog with a tenant-scoped Content module beside the others. */
const tenantScopedCatalog = installedCatalogOf(
  [...installedModules, { moduleId: CONTENT, resourceType: CONTENT_TYPE }],
  new Map([...registrations, [CONTENT, [registrationOf(contentUnit, CONTENT_LIST, TENANT_SCOPED_DECLARATION)]]]),
);

interface EntrySpec {
  readonly assigned?: string;
  readonly legalEntityId?: string;
  readonly resourceId: string;
  readonly title: string;
  readonly unit: CoreSearchStaffUnitInput;
}

const writeOf = (spec: EntrySpec): CoreSearchStaffEntryWriteInput => ({
  columns: {
    legalEntityId: spec.legalEntityId ?? firstEntity,
    listAccess:
      spec.assigned === undefined
        ? { recordKey: spec.resourceId, teamIds: [] }
        : { assigned: { _tag: 'Principal', principalId: spec.assigned }, recordKey: spec.resourceId, teamIds: [] },
    unit: spec.unit,
  },
  kind: 'upsert',
  resourceId: spec.resourceId,
  structured: { codes: [], facets: [], fields: [{ role: TITLE, text: spec.title }], members: [], metrics: [] },
  title: spec.title,
  version: '1',
});

const entries: readonly EntrySpec[] = [
  { assigned: me, resourceId: 'party-mine', title: 'Kancelář Novák', unit: partyUnit },
  // The caller's Party predicate lists only records assigned to the caller.
  { assigned: colleague, resourceId: 'party-colleague', title: 'Kancelář Dvořák', unit: partyUnit },
  // Another legal entity than the selected one.
  {
    assigned: me,
    legalEntityId: secondEntity,
    resourceId: 'party-other-entity',
    title: 'Kancelář Svoboda',
    unit: partyUnit,
  },
  { resourceId: 'product-visible', title: 'Kancelářská židle', unit: productUnit },
  { legalEntityId: secondEntity, resourceId: 'product-other-entity', title: 'Kancelářský stůl', unit: productUnit },
  // Indexed in Core, but OntOS Search has no governed list read to authorize it with.
  { resourceId: 'project-blocked', title: 'Kancelář projekt', unit: projectUnit },
];

/** A record of the tenant-scoped Content unit: its entry names no company. */
const tenantContent: CoreSearchStaffEntryWriteInput = {
  columns: { listAccess: { recordKey: 'content-tenant', teamIds: [] }, unit: contentUnit },
  kind: 'upsert',
  resourceId: 'content-tenant',
  structured: { codes: [], facets: [], fields: [{ role: TITLE, text: 'Kancelář obsah' }], members: [], metrics: [] },
  title: 'Kancelář obsah',
  version: '1',
};

/** The in-memory Core staff corpus with every unit served at epoch 1 and every entry written by its owner. */
const staffCorpus = Effect.gen(function* makeStaffCorpus() {
  const { binding, corpus } = yield* ontosSearchCorpusDeployment(tenantId);
  const units = [partyUnit, productUnit, projectUnit, contentUnit];
  const store = yield* makeInMemoryCoreSearchStaffCorpus({
    binding,
    corpus,
    units: units.map((unit) => ({
      declaration: unit === contentUnit ? TENANT_SCOPED_DECLARATION : INDEXED_DECLARATION,
      unit,
    })),
  });
  yield* Effect.forEach(
    units,
    (unit) =>
      store
        .writer(unit.writerModuleKey)
        .changeEpoch({ kind: 'begin', unit }, tenantWide)
        .pipe(
          Effect.andThen(
            store
              .writer(unit.writerModuleKey)
              .changeEpoch({ expectedEpoch: '0', kind: 'flip', nextEpoch: '1', unit }, tenantWide),
          ),
        ),
    { discard: true },
  );
  yield* Effect.forEach(entries, (spec) => store.writer(spec.unit.writerModuleKey).write(writeOf(spec), tenantWide), {
    discard: true,
  });
  yield* store.writer(CONTENT).write(tenantContent, tenantWide);
  return store;
});

const condition = Schema.decodeSync(ListAccessConditionSchema, { onExcessProperty: 'error' });
const predicateOf = (input: typeof ListAccessConditionSchema.Encoded): ListAccessPredicate => ({
  groups: [{ clauses: [{ conditions: [condition(input)] }] }],
});
const assignedToMe = predicateOf({ _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: me } });
const inTeam = predicateOf({ _tag: 'TeamMemberOf', teamIds: ['50000000-0000-4000-8000-000000000001'] });

/** Every module the discovery asks about is active. */
const allActive: OntosSearchDependencies['moduleStates'] = {
  getTenantModuleStates: (_tenant: string, moduleIds: readonly string[]) =>
    Effect.succeed(moduleIds.map((moduleKey) => ({ moduleKey, state: 'active' as const }))),
};

/** What a scenario replaces in the recording world: the catalog, the module states or Core's page. */
interface WorldOptions {
  readonly catalog?: OntosSearchDependencies['catalog'];
  readonly moduleStates?: OntosSearchDependencies['moduleStates'];
  readonly queryPage?: CoreSearchStaffCorpusService['queryPage'];
}

/** Recording ports: what one discovery asks of the database, the gate and Core. */
const recordingWorld = (
  store: InMemoryCoreSearchStaffCorpus,
  answers: Readonly<Record<string, TestGateAnswer>>,
  options: WorldOptions = {},
) => {
  const { catalog = installedCatalog, moduleStates = allActive, queryPage = store.queryPage } = options;
  const counts = { accessDecisions: 0, moduleStateStatements: 0, pageStatements: 0 };
  const gate = makeTestAccessDecision({ answers });
  const access: Pick<AccessDecisionService, 'listMany'> = {
    listMany: (input) =>
      Effect.suspend(() => {
        counts.accessDecisions += 1;
        return gate.listMany(input);
      }),
  };
  const corpus: CoreSearchStaffCorpusService = {
    queryPage: (request, authorization, readScope) =>
      Effect.suspend(() => {
        counts.pageStatements += 1;
        return queryPage(request, authorization, readScope);
      }),
  };
  const search = makeOntosSearch({
    access,
    catalog,
    corpus: { forTenant: () => Effect.succeed(corpus) },
    moduleStates: {
      getTenantModuleStates: (tenant, moduleIds) =>
        Effect.suspend(() => {
          counts.moduleStateStatements += 1;
          return moduleStates.getTenantModuleStates(tenant, moduleIds);
        }),
    },
  });
  return { counts, gate, search };
};

const hitIds = (results: readonly { readonly ref: { readonly resourceId: string } }[]) =>
  results.map(({ ref }) => ref.resourceId).toSorted(compareCoreSearchText);

/** The governed read's trusted operation time. */
const now = new Date('2026-12-01T10:00:00.000Z');

const discover = (world: ReturnType<typeof recordingWorld>, readScope: OperationalScope, query: string) =>
  world.search.search({ now, scope: readScope }, { query });

it.effect('staff search returns only caller-visible Party and Catalog hits in one decision and one page', () =>
  Effect.gen(function* staffSearchReturnsOnlyVisibleHits() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, {
      [CATALOG_LIST]: { outcome: 'ALLOWED' },
      [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe },
    });
    const response = yield* discover(world, scope, 'kancelar');

    expect(hitIds(response.results)).toEqual(['party-mine', 'product-visible']);
    expect(response.total).toBe(2);
    expect(response.results.every(({ ref }) => ref.tenantId === tenantId)).toBe(true);
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1 });
    // The one batched decision asked every searchable unit's own list read, in the selected company.
    expect(
      world.gate.askedLists.map(({ carrier }) => carrier.accessDeclaration?.key ?? '').toSorted(compareCoreSearchText),
    ).toEqual([CATALOG_LIST, PARTY_LIST]);

    // The module's answer and the one metadata-only evidence fieldset its governed read settles.
    expect(Schema.is(OntosSearchResponseSchema)(response)).toBe(true);
    expect(response.results.map(({ title }) => title ?? '').toSorted(compareCoreSearchText)).toEqual([
      'Kancelář Novák',
      'Kancelářská židle',
    ]);
    expect(response.partial).toBe(true);
    expect(ontosSearchReadResult(response).evidence).toEqual({ resultCount: 2 });
  }),
);

it.effect('a non-indexed vertical is reported and partial, never matched as visible to everyone', () =>
  Effect.gen(function* nonIndexedVerticalIsReported() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, {
      [CATALOG_LIST]: { outcome: 'ALLOWED' },
      [PARTY_LIST]: { outcome: 'ALLOWED' },
    });
    const response = yield* discover(world, scope, 'kancelar projekt');

    // Core holds a matching Projects entry, but nothing authorizes it: no hit, no count.
    expect(response.results).toEqual([]);
    expect(response.total).toBe(0);
    expect(response.partial).toBe(true);
    expect(response.reports).toEqual([
      { moduleId: COMMUNICATIONS, reason: NO_REGISTRATION, state: 'blocked' },
      { moduleId: PROJECTS, reason: FOREIGN_UNIT, resourceType: PARTY_TYPE, state: 'blocked' },
      { moduleId: PROJECTS, reason: NO_LIST_READ, resourceType: PROJECT_TYPE, state: 'blocked' },
    ]);
    const catalog = yield* installedCatalog;
    expect(ontosSearchAdoption(catalog).indexed.map(({ unitKey }) => unitKey)).toHaveLength(2);
  }),
);

it.effect('a caller predicate the unit cannot evaluate is reported, not widened', () =>
  Effect.gen(function* unsupportedPredicateIsReported() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, {
      [CATALOG_LIST]: { outcome: 'ALLOWED', predicate: inTeam },
      [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe },
    });
    const response = yield* discover(world, scope, 'kancelar');

    expect(hitIds(response.results)).toEqual(['party-mine']);
    expect(response.reports).toContainEqual({
      moduleId: CATALOG,
      reason: 'the caller’s list access depends on team, which the unit does not project',
      resourceType: PRODUCT_TYPE,
      state: 'caller-unsupported',
    });
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1 });
  }),
);

it.effect('without a selected company no unit is searched and no page is read', () =>
  Effect.gen(function* tenantWideRequestNeedsCompany() {
    const store = yield* staffCorpus;
    // A company-required list read asked without a selected company: the gate's scope refusal.
    const needsCompany = { outcome: 'DENIED', reasons: ['deny.scope_mismatch'] } as const;
    const world = recordingWorld(store, { [CATALOG_LIST]: needsCompany, [PARTY_LIST]: needsCompany });
    const response = yield* discover(world, tenantWide, 'kancelar');

    expect(response.results).toEqual([]);
    expect(response.reports.filter(({ state }) => state === 'selection-required')).toHaveLength(2);
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 0 });
  }),
);

it.effect('a blank query and a Party-only filter cost nothing', () =>
  Effect.gen(function* blankQueryCostsNothing() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, { [PARTY_LIST]: { outcome: 'ALLOWED' } });
    const blank = yield* discover(world, scope, '   ');
    expect(blank.results).toEqual([]);
    const refused = yield* world.search
      .search({ now, scope }, { query: 'kancelar', role: 'CUSTOMER' })
      .pipe(Effect.flip);
    expect(Schema.is(OntosSearchRequestRejected)(refused) && refused.code === 'filter').toBe(true);
    expect(world.counts).toEqual({ accessDecisions: 0, moduleStateStatements: 0, pageStatements: 0 });
  }),
);

it.effect('a tenant-scoped unit is searched under its tenant-wide decision, with or without a selected company', () =>
  Effect.gen(function* tenantScopedUnit() {
    const store = yield* staffCorpus;
    const needsCompany = { outcome: 'DENIED', reasons: ['deny.scope_mismatch'] } as const;
    const tenantWorld = recordingWorld(
      store,
      { [CATALOG_LIST]: needsCompany, [CONTENT_LIST]: { outcome: 'ALLOWED' }, [PARTY_LIST]: needsCompany },
      { catalog: tenantScopedCatalog },
    );
    const tenantResponse = yield* discover(tenantWorld, tenantWide, 'kancelar');
    expect(hitIds(tenantResponse.results)).toEqual(['content-tenant']);
    expect(tenantResponse.reports.filter(({ state }) => state === 'selection-required')).toHaveLength(2);
    // The Content list read is asked in its own company scope: the tenant context.
    expect(
      tenantWorld.gate.askedLists.flatMap(({ carrier, legalEntityScope }) =>
        carrier.accessDeclaration?.key === CONTENT_LIST ? [legalEntityScope] : [],
      ),
    ).toEqual(['forbidden']);
    const companyWorld = recordingWorld(
      store,
      {
        [CATALOG_LIST]: { outcome: 'ALLOWED' },
        [CONTENT_LIST]: { outcome: 'ALLOWED' },
        [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe },
      },
      { catalog: tenantScopedCatalog },
    );
    const companyResponse = yield* discover(companyWorld, scope, 'kancelar');
    expect(hitIds(companyResponse.results)).toEqual(['content-tenant', 'party-mine', 'product-visible']);
    expect(companyResponse.total).toBe(3);
    expect(companyWorld.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1 });
    // A refused tenant-wide decision shows no entry without a company.
    const deniedWorld = recordingWorld(
      store,
      { [CATALOG_LIST]: { outcome: 'ALLOWED' }, [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe } },
      { catalog: tenantScopedCatalog },
    );
    expect(hitIds((yield* discover(deniedWorld, scope, 'kancelar')).results)).toEqual([
      'party-mine',
      'product-visible',
    ]);
  }),
);

const allowedLists = {
  [CATALOG_LIST]: { outcome: 'ALLOWED' },
  [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe },
} as const;

const NO_COST = { accessDecisions: 0, moduleStateStatements: 0, pageStatements: 0 };

it.effect('mandatory predicates in the query text are refused unread, ordinary mentions stay text', () =>
  Effect.gen(function* mandatoryPredicatesAreRefused() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, allowedLists);
    const refusal = (request: {
      readonly cursor?: string;
      readonly includeArchived?: boolean;
      readonly query: string;
    }) =>
      world.search.search({ now, scope }, request).pipe(
        Effect.flip,
        Effect.map((failure) => (Schema.is(OntosSearchRequestRejected)(failure) ? failure.code : failure._tag)),
      );
    // The unified corpus evaluates no role or archive predicate: a request that carries one is refused.
    expect(yield* refusal({ query: 'kancelar customers only' })).toBe('filter');
    expect(yield* refusal({ query: 'kancelar Role:customer' })).toBe('filter');
    expect(yield* refusal({ query: 'kancelar include archived' })).toBe('filter');
    // A predicate without one supported value, or two that contradict each other, is a conflict.
    expect(yield* refusal({ query: 'kancelar role:' })).toBe('conflict');
    expect(yield* refusal({ query: 'kancelar archived only' })).toBe('conflict');
    expect(yield* refusal({ includeArchived: true, query: 'kancelar exclude archived' })).toBe('conflict');
    // A continuation that is not Core's cursor of this request restarts from the first page.
    expect(yield* refusal({ cursor: 'not-a-continuation', query: 'kancelar' })).toBe('cursor');
    expect(world.counts).toEqual(NO_COST);
    // An ordinary mention of a role is searched as text.
    expect((yield* discover(world, scope, 'kancelar customers')).results).toEqual([]);
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1 });
  }),
);

it.effect('an access answer Core Access cannot give makes the discovery unavailable, never an empty success', () =>
  Effect.gen(function* unavailableAccessFailsClosed() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, { ...allowedLists, [CATALOG_LIST]: { outcome: 'UNAVAILABLE' } });
    const failure = yield* discover(world, scope, 'kancelar').pipe(Effect.flip);
    expect(Schema.is(ShellProviderUnavailableError)(failure)).toBe(true);
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 0 });
  }),
);

it.effect('an expired composition authority searches nothing despite granted list access', () =>
  Effect.gen(function* expiredCompositionSearchesNothing() {
    const store = yield* staffCorpus;
    const snapshot = yield* makeCompositionSnapshot(installedModules.map(contractOf), 1);
    yield* TestClock.adjust(Duration.millis(2));
    const world = recordingWorld(store, allowedLists, {
      catalog: makeInstalledModuleCatalogLoader(Effect.succeed(snapshot)),
    });
    const failure = yield* discover(world, scope, 'kancelar').pipe(Effect.flip);
    expect(Schema.is(ShellProviderUnavailableError)(failure)).toBe(true);
    expect(world.counts).toEqual(NO_COST);
  }),
);

it.effect('a module without a tenant state record is hidden, not an authorization uncertainty', () =>
  Effect.gen(function* missingModuleStateIsHidden() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, allowedLists, {
      moduleStates: { getTenantModuleStates: () => Effect.succeed([]) },
    });
    const response = yield* discover(world, scope, 'kancelar');
    expect(response.results).toEqual([]);
    expect(response.total).toBe(0);
    expect(world.counts).toEqual({ accessDecisions: 0, moduleStateStatements: 1, pageStatements: 0 });
  }),
);

for (const failure of ['defect', 'interruption'] as const) {
  it.effect(`a Core page ${failure} propagates instead of becoming an ordinary answer`, () =>
    Effect.gen(function* corePageFailurePropagates() {
      const store = yield* staffCorpus;
      const marker = new Error('Core page invariant failed');
      const world = recordingWorld(store, allowedLists, {
        queryPage: () => (failure === 'defect' ? Effect.die(marker) : Effect.interrupt),
      });
      const exit = yield* discover(world, scope, 'kancelar').pipe(Effect.exit);
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(failure === 'defect');
      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(failure === 'interruption');
    }),
  );
}

it.effect('interrupting a discovery cancels its in-flight Core page', () =>
  Effect.gen(function* interruptedDiscoveryCancelsThePage() {
    const store = yield* staffCorpus;
    const started = yield* Deferred.make<true>();
    const cancelled = yield* Deferred.make<true>();
    const world = recordingWorld(store, allowedLists, {
      queryPage: () =>
        Deferred.succeed(started, true).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(cancelled, true)),
        ),
    });
    const fiber = yield* discover(world, scope, 'kancelar').pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    expect(yield* Deferred.isDone(cancelled)).toBe(true);
    expect(Exit.hasInterrupts(yield* Fiber.join(fiber).pipe(Effect.exit))).toBe(true);
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1 });
  }),
);
