import {
  AccessDeclarationSchema,
  AccessFieldGroupSchema,
  ReadHandlerUnavailable,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { StaffAccessFenceRefused } from '@app/core-runtime/search/foundation/staff-access-fence';
import type { StaffSearchEvidenceRow } from '@app/core-runtime/search/foundation/staff-access-fence';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { makeTestAccessDecision } from '@app/core-runtime/access/enforcement';
import type { AccessDecisionService, TestGateAnswer } from '@app/core-runtime/access/enforcement';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffUnitInput,
  CoreSearchStaffUnitRegistration,
} from '@app/core-runtime/search/foundation/contracts';
import { ontosSearchCorpusDeployment } from '@app/core-runtime/search/foundation/staff-corpus';
import type { CoreSearchStaffCorpusService } from '@app/core-runtime/search/foundation/staff-corpus-service';
import { compareCoreSearchText } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import type { InMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import type { TransactionAborted, TransactionFacts } from '@app/core-runtime/sdk';
import { Cause, DateTime, Deferred, Duration, Effect, Exit, Fiber, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { FOREIGN_UNIT, NO_LIST_READ, NO_REGISTRATION, ontosSearchAdoption } from '../../api/ontos-search/adoption.ts';
import {
  OntosSearchRequestRejected,
  ontosSearchReadResult,
  ontosSearchSuggestionsReadResult,
} from '../../api/ontos-search/contracts.ts';
import { NARROWER_FIELD_REASON, ontosSearchRelease } from '../../api/ontos-search/discovery.ts';
import type { OntosSearchAdmissionDependencies, OntosSearchOperation } from '../../api/ontos-search/discovery.ts';
import { runOntosSearch } from '../../api/ontos-search/module.ts';
import { ShellProviderUnavailableError } from '../../api/ontos-search/provider-contracts.ts';
import { ontosSearchFastPathOver } from '../../api/ontos-search/fast-path.ts';
import type { OntosSearchAccessFence, OntosSearchFastRequest } from '../../api/ontos-search/fast-path.ts';
import { makeOntosSearchAdmission, makeOntosSearchPages } from '../../api/ontos-search/service.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { OntosSearchResponseSchema } from '../../shared/browser-api.ts';
import type { OntosSearchGovernedResult, OntosSearchRequest, OntosSearchResponse } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { shellTestScope } from '../support/access-decision-double.ts';

/*
 * OntOS Search over the unified staff corpus with real fixtures: the installed catalog of a Party,
 * a Catalog, a Projects and a Communications module, each with its own staff search registration
 * slot, the in-memory Core staff corpus (the reference evaluator, provisioned from the same
 * registrations) and the scripted access gate. The recording ports count what one discovery
 * request asks: one module-state statement, one batched access decision, one Core page. These are
 * unit tests of the module's two phases over doubles; they are not production proof of the
 * governed read over PostgreSQL.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const firstEntity = '30000000-0000-4000-8000-000000000001';
const secondEntity = '30000000-0000-4000-8000-000000000002';
const me = '40000000-0000-4000-8000-000000000008';
const colleague = '40000000-0000-4000-8000-000000000009';
const scope = shellTestScope({ legalEntityId: firstEntity, principalId: me, tenantId });
const tenantWide = shellTestScope({ principalId: me, tenantId });
const operator = '40000000-0000-4000-8000-000000000010';
const otherTenant = '10000000-0000-4000-8000-000000000002';

/**
 * A connected agent (MCP) acting for `me` through an OAuth connection its operator granted `modules`, in the
 * selected company: the trusted principal the MCP record search asks the staff search as.
 */
const agentScope = (modules: 'all' | readonly string[], tenant: string = tenantId): OperationalScope => {
  const grantId = '60000000-0000-4000-8000-000000000001';
  return Object.freeze({
    ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId: '70000000-0000-4000-8000-000000000001',
      authContextRef: `oauth-grant:${grantId}`,
      authMethod: 'oauth_connection',
      connection: {
        agentConnection: { connectionId: '80000000-0000-4000-8000-000000000001', revision: 1 },
        clientId: 'https://agent.test/client',
        clientName: 'Agent',
        grantId,
        modules: modules === 'all' ? 'all' : modules.map((moduleId) => ({ access: 'read', moduleId })),
        writePolicy: 'read_only',
      },
      delegatedByPrincipalId: operator,
      legalEntityId: firstEntity,
      principalId: me,
      tenantId: tenant,
    }),
    correlationId: 'unit-correlation',
  });
};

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
const PARTY_IDENTITY = 'party.registry.party-search-identity.read';
const TITLE = 'title';
const SECONDARY = 'secondary';
const QUERY = 'kancelar';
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
/** A unit whose field grants the corpus cannot represent: exact lookup only, with its own list read. */
const EXACT_DECLARATION = { ...INDEXED_DECLARATION, exactLookup: true, fieldGrantsInexpressible: true } as const;

type Declaration = CoreSearchStaffUnitRegistration['declaration'];

const unitOf = (moduleId: string, resourceType: string): CoreSearchStaffUnitInput => ({
  moduleId,
  resourceType,
  writerModuleKey: moduleId,
});
const partyUnit = unitOf(PARTY, PARTY_TYPE);
const productUnit = unitOf(CATALOG, PRODUCT_TYPE);
const projectUnit = unitOf(PROJECTS, PROJECT_TYPE);
const contentUnit = unitOf(CONTENT, CONTENT_TYPE);

const STRICT = { onExcessProperty: 'error' } as const;

const listDeclaration = (key: string) =>
  Schema.decodeSync(
    AccessDeclarationSchema,
    STRICT,
  )({
    key,
    kind: 'read',
    modes: ['run'],
    placement: { group: 'staff-search', level: 'basic' },
    risk: 'routine',
    selectors: ['all'],
  });

/** The field read group that governs the Party name. */
const identityGroup = Schema.decodeSync(
  AccessFieldGroupSchema,
  STRICT,
)({
  fieldClass: 'party_identity',
  fields: ['name'],
  key: PARTY_IDENTITY,
  kind: 'field_read',
  modes: ['run'],
  placement: { group: 'staff-search', level: 'extended' },
  risk: 'sensitive',
  selectors: [],
});

/**
 * The owner registration of one unit: its declaration, its field mapping (the title `name`, the
 * secondary `place`, the identifier `code`) and, when the owner binds one, the governed list read
 * its records are listed under. `titleGates` names the field read groups of the title.
 */
const registrationOf = (
  unit: CoreSearchStaffUnitInput,
  listKey?: string,
  declaration: Declaration = INDEXED_DECLARATION,
  titleGates: readonly (typeof identityGroup)[] = [],
): CoreSearchStaffUnitRegistration => {
  const registration = {
    declaration,
    fields: { body: [], identifiers: ['code'], secondary: ['place'], title: 'name' },
    unit,
  };
  return listKey === undefined
    ? registration
    : {
        ...registration,
        listRead: {
          accessDeclaration: listDeclaration(listKey),
          accessFieldGroups: titleGates,
          fieldGates: [
            { field: 'name', gates: titleGates.map(({ key }) => key) },
            { field: 'place', gates: [] },
            { field: 'code', gates: [] },
          ],
          readKey: listKey,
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

/** The registration slot as the manifest serializes it next to the public surface of the module. */
const withStaffSearch = <Surface extends object>(
  surface: Surface,
  staffSearch: readonly CoreSearchStaffUnitRegistration[],
): Surface => ({ ...surface, staffSearch });

type Slots = ReadonlyMap<string, readonly CoreSearchStaffUnitRegistration[]>;

const registrations: Slots = new Map([
  [CATALOG, [registrationOf(productUnit, CATALOG_LIST)]],
  [PARTY, [registrationOf(partyUnit, PARTY_LIST)]],
  // Indexed by its declaration, but the registration binds no governed list read; and a foreign unit.
  [PROJECTS, [registrationOf(projectUnit), registrationOf(unitOf(PARTY, PARTY_TYPE), PARTY_LIST)]],
]);

interface InstalledModule {
  readonly moduleId: string;
  readonly resourceType: string;
}

const installedModules: readonly InstalledModule[] = [
  { moduleId: PARTY, resourceType: PARTY_TYPE },
  { moduleId: CATALOG, resourceType: PRODUCT_TYPE },
  { moduleId: PROJECTS, resourceType: PROJECT_TYPE },
  { moduleId: COMMUNICATIONS, resourceType: MESSAGE_TYPE },
];

/** An installed catalog, each module's registration slot carried beside its decoded public surface. */
const installedCatalogOf = (modules: readonly InstalledModule[], slots: Slots) =>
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
const contentModule = { moduleId: CONTENT, resourceType: CONTENT_TYPE };
const contentSlots: Slots = new Map([
  ...registrations,
  [CONTENT, [registrationOf(contentUnit, CONTENT_LIST, TENANT_SCOPED_DECLARATION)]],
]);
/** The catalog with a tenant-scoped Content module beside the others. */
const tenantScopedCatalog = installedCatalogOf([...installedModules, contentModule], contentSlots);

interface EntrySpec {
  readonly assigned?: string;
  readonly legalEntityId?: string;
  readonly place?: string;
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
  structured: {
    codes: [],
    facets: [],
    fields: [
      { role: TITLE, text: spec.title },
      ...(spec.place === undefined ? [] : [{ role: SECONDARY, text: spec.place }]),
    ],
    members: [],
    metrics: [],
  },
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

/**
 * The in-memory Core staff corpus provisioned from `slots` (Core registers only the admitted
 * registrations), every unit in `served` flipped to epoch 1 and every entry written by its owner.
 */
const corpusOf = (
  slots: Slots,
  served: readonly CoreSearchStaffUnitInput[],
  written: readonly EntrySpec[],
  extra: readonly { readonly write: CoreSearchStaffEntryWriteInput; readonly writer: string }[] = [],
  ownerVisible?: (sqlFunction: string, principalId: string) => ReadonlySet<string>,
) =>
  Effect.gen(function* makeStaffCorpus() {
    const { binding, corpus } = yield* ontosSearchCorpusDeployment(tenantId);
    const units = [...slots.values()].flat();
    const store = yield* makeInMemoryCoreSearchStaffCorpus(
      ownerVisible === undefined ? { binding, corpus, units } : { binding, corpus, ownerVisible, units },
    );
    // Each unit's rebuild epoch is the next token of Core's one epoch sequence; the flip serves it.
    yield* Effect.forEach(
      served,
      (unit) =>
        store
          .writer(unit.writerModuleKey)
          .changeEpoch({ kind: 'begin', unit }, tenantWide)
          .pipe(
            Effect.flatMap(({ buildingEpoch, servingEpoch }) =>
              store
                .writer(unit.writerModuleKey)
                .changeEpoch(
                  { expectedEpoch: servingEpoch, kind: 'flip', nextEpoch: buildingEpoch ?? '', unit },
                  tenantWide,
                ),
            ),
          ),
      { discard: true },
    );
    yield* Effect.forEach(written, (spec) => store.writer(spec.unit.writerModuleKey).write(writeOf(spec), tenantWide), {
      discard: true,
    });
    yield* Effect.forEach(extra, ({ write, writer }) => store.writer(writer).write(write, tenantWide), {
      discard: true,
    });
    return store;
  });

const staffCorpus = corpusOf(contentSlots, [partyUnit, productUnit, contentUnit], entries, [
  { write: tenantContent, writer: CONTENT },
]);

const condition = Schema.decodeSync(ListAccessConditionSchema, { onExcessProperty: 'error' });
const predicateOf = (input: typeof ListAccessConditionSchema.Encoded): ListAccessPredicate => ({
  groups: [{ clauses: [{ conditions: [condition(input)] }] }],
});
const assignedToMe = predicateOf({ _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: me } });
const inTeam = predicateOf({ _tag: 'TeamMemberOf', teamIds: ['50000000-0000-4000-8000-000000000001'] });

type ModuleStates = OntosSearchAdmissionDependencies['moduleStates'];

/** Every module the discovery asks about is active. */
const allActive: ModuleStates = {
  getTenantModuleStates: (_tenant: string, moduleIds: readonly string[]) =>
    Effect.succeed(moduleIds.map((moduleKey) => ({ moduleKey, state: 'active' as const }))),
};

/** Only the named modules are active; every other asked module is inactive. */
const onlyActive = (...active: readonly string[]): ModuleStates => {
  const activeModules = new Set(active);
  return {
    getTenantModuleStates: (_tenant: string, moduleIds: readonly string[]) =>
      Effect.succeed(
        moduleIds.map((moduleKey) => ({
          moduleKey,
          state: activeModules.has(moduleKey) ? ('active' as const) : ('inactive' as const),
        })),
      ),
  };
};

/** What a scenario replaces in the recording world: the gate, the catalog, the module states or Core's page. */
interface WorldOptions {
  readonly access?: Pick<AccessDecisionService, 'listMany'>;
  readonly catalog?: OntosSearchAdmissionDependencies['catalog'];
  readonly moduleStates?: ModuleStates;
  readonly queryReferencePage?: CoreSearchStaffCorpusService['queryReferencePage'];
}

/**
 * Recording ports: what one discovery asks of the database, the gate and Core. The admission and
 * the page run as the governed read runs them, one after the other; every module-state lookup and
 * access decision belongs to the admission, every Core page to the page phase.
 */
const recordingWorld = (
  store: InMemoryCoreSearchStaffCorpus,
  answers: Readonly<Record<string, TestGateAnswer>>,
  options: WorldOptions = {},
) => {
  const {
    catalog = installedCatalog,
    moduleStates = allActive,
    queryReferencePage = store.queryReferencePage,
  } = options;
  const counts = { accessDecisions: 0, moduleStateStatements: 0, pageStatements: 0 };
  const gate = makeTestAccessDecision({ answers });
  const { listMany } = options.access ?? gate;
  const access: Pick<AccessDecisionService, 'listMany'> = {
    listMany: (input) =>
      Effect.suspend(() => {
        counts.accessDecisions += 1;
        return listMany(input);
      }),
  };
  const corpus: Pick<CoreSearchStaffCorpusService, 'queryReferencePage'> = {
    queryReferencePage: (request, authorization, readScope) =>
      Effect.suspend(() => {
        counts.pageStatements += 1;
        return queryReferencePage(request, authorization, readScope);
      }),
  };
  const admission = makeOntosSearchAdmission({
    access,
    catalog,
    moduleStates: {
      getTenantModuleStates: (tenant, moduleIds) =>
        Effect.suspend(() => {
          counts.moduleStateStatements += 1;
          return moduleStates.getTenantModuleStates(tenant, moduleIds);
        }),
    },
    release: ontosSearchRelease,
  });
  const pages = makeOntosSearchPages({ forTenant: () => Effect.succeed(corpus) });
  const search = {
    search: (operation: OntosSearchOperation, request: OntosSearchRequest) =>
      admission
        .prepare(operation, request)
        .pipe(
          Effect.flatMap((admitted) =>
            admitted.kind === 'answered' ? Effect.succeed(admitted.response) : pages.page(admitted),
          ),
        ),
    suggest: (operation: OntosSearchOperation, query: string) =>
      admission
        .prepare(operation, { query })
        .pipe(
          Effect.flatMap((admitted) =>
            admitted.kind === 'answered' ? Effect.succeed({ suggestions: [] }) : pages.suggest(admitted),
          ),
        ),
  };
  return { admission, counts, gate, pages, search };
};

const hitIds = (results: readonly { readonly ref: { readonly resourceId: string } }[]) =>
  results.map(({ ref }) => ref.resourceId).toSorted(compareCoreSearchText);

/** The hits of a governed answer, a discovery page or a typeahead answer. */
const resultsOf = (result: OntosSearchGovernedResult) => ('results' in result ? result.results : result.suggestions);

/** The governed read's trusted operation time. */
const now = new Date('2026-12-01T10:00:00.000Z');

const discover = (world: ReturnType<typeof recordingWorld>, readScope: OperationalScope, query: string) =>
  world.search.search({ now, scope: readScope }, { query });

const refusalCode = (failure: OntosSearchRequestRejected | ShellProviderUnavailableError) =>
  Schema.is(OntosSearchRequestRejected)(failure) ? failure.code : 'not-refused';

const allowedLists = {
  [CATALOG_LIST]: { outcome: 'ALLOWED' },
  [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe },
} as const;

/** The answer as POST `/shell/search` carries it: the shared wire contract, through JSON. */
const WireResponse = Schema.fromJsonString(OntosSearchResponseSchema);
const overTheWire = (response: OntosSearchResponse) =>
  Schema.encodeEffect(WireResponse)(response).pipe(Effect.flatMap(Schema.decodeUnknownEffect(WireResponse)));

it.effect('staff search returns only caller-visible Party and Catalog hits in one decision and one page', () =>
  Effect.gen(function* staffSearchReturnsOnlyVisibleHits() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, {
      [CATALOG_LIST]: { outcome: 'ALLOWED' },
      [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe },
    });
    const response = yield* discover(world, scope, QUERY);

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
    // Units nobody's list access can establish visibility of are no coverage this caller lacks.
    expect(response.reports).toEqual([]);
    expect(response.partial).toBe(false);
    expect(ontosSearchReadResult(response).evidence).toEqual({ resultCount: 2 });
  }),
);

it.effect('an installed unit without staff visibility is neither matched nor reported to a caller', () =>
  Effect.gen(function* invisibleUnitIsNotReported() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, {
      [CATALOG_LIST]: { outcome: 'ALLOWED' },
      [PARTY_LIST]: { outcome: 'ALLOWED' },
    });
    const response = yield* discover(world, scope, 'kancelar projekt');

    expect(response.results).toEqual([]);
    expect(response.total).toBe(0);
    expect(response.reports).toEqual([]);
    expect(response.partial).toBe(false);
    // The installed catalog's classification keeps every state and reason.
    const catalog = yield* installedCatalog;
    const adoption = ontosSearchAdoption(catalog);
    expect(adoption.indexed.map(({ unitKey }) => unitKey)).toHaveLength(2);
    expect(
      adoption.reports.map(
        ({ moduleId, reason, resourceType, state }) => `${moduleId}|${resourceType ?? '-'}|${state}|${reason ?? '-'}`,
      ),
    ).toEqual([
      `${COMMUNICATIONS}|-|blocked|${NO_REGISTRATION}`,
      `${PROJECTS}|${PARTY_TYPE}|blocked|${FOREIGN_UNIT}`,
      `${PROJECTS}|${PROJECT_TYPE}|blocked|${NO_LIST_READ}`,
    ]);
    // None of them binds a list read of its own module: no caller can be shown it.
    expect(adoption.reports.every(({ visibility }) => visibility === undefined)).toBe(true);
  }),
);

it.effect('a caller predicate the unit cannot evaluate is reported, not widened', () =>
  Effect.gen(function* unsupportedPredicateIsReported() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, {
      [CATALOG_LIST]: { outcome: 'ALLOWED', predicate: inTeam },
      [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe },
    });
    const response = yield* discover(world, scope, QUERY);

    expect(hitIds(response.results)).toEqual(['party-mine']);
    expect(response.reports).toEqual([
      {
        moduleId: CATALOG,
        reason: 'the caller’s list access depends on team, which the unit does not project',
        resourceType: PRODUCT_TYPE,
        state: 'caller-unsupported',
      },
    ]);
    expect(response.partial).toBe(true);
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1 });
  }),
);

it.effect('without a selected company a company-required unit is neither asked, searched nor reported', () =>
  Effect.gen(function* tenantWideRequestNeedsCompany() {
    const store = yield* staffCorpus;
    // Core refuses a company-required list read without a company before it looks at any grant, so
    // no answer could establish that this caller sees a record of either unit: nothing is disclosed.
    const world = recordingWorld(store, allowedLists);
    const response = yield* discover(world, tenantWide, QUERY);

    expect(response).toEqual({ partial: false, reports: [], results: [], total: 0 });
    expect(world.gate.askedLists).toEqual([]);
    expect(world.counts).toEqual({ accessDecisions: 0, moduleStateStatements: 1, pageStatements: 0 });
  }),
);

it.effect('a blank query and a Party-only filter cost nothing', () =>
  Effect.gen(function* blankQueryCostsNothing() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, { [PARTY_LIST]: { outcome: 'ALLOWED' } });
    const blank = yield* discover(world, scope, '   ');
    // A blank first page discloses no coverage.
    expect(blank).toEqual({ partial: false, reports: [], results: [], total: 0 });
    const refused = yield* world.search.search({ now, scope }, { query: QUERY, role: 'CUSTOMER' }).pipe(Effect.flip);
    expect(refusalCode(refused)).toBe('filter');
    expect(world.counts).toEqual({ accessDecisions: 0, moduleStateStatements: 0, pageStatements: 0 });
  }),
);

it.effect('a tenant-scoped unit is searched under its tenant-wide decision, with or without a selected company', () =>
  Effect.gen(function* tenantScopedUnit() {
    const store = yield* staffCorpus;
    const tenantWorld = recordingWorld(
      store,
      { ...allowedLists, [CONTENT_LIST]: { outcome: 'ALLOWED' } },
      { catalog: tenantScopedCatalog },
    );
    const tenantResponse = yield* discover(tenantWorld, tenantWide, QUERY);
    expect(hitIds(tenantResponse.results)).toEqual(['content-tenant']);
    expect(tenantResponse.reports).toEqual([]);
    expect(tenantResponse.partial).toBe(false);
    // Only the Content list read is asked, in its own company scope: the tenant context.
    expect(
      tenantWorld.gate.askedLists.map(({ carrier, legalEntityScope }) => [
        carrier.accessDeclaration?.key,
        legalEntityScope,
      ]),
    ).toEqual([[CONTENT_LIST, 'forbidden']]);
    const companyWorld = recordingWorld(
      store,
      {
        [CATALOG_LIST]: { outcome: 'ALLOWED' },
        [CONTENT_LIST]: { outcome: 'ALLOWED' },
        [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe },
      },
      { catalog: tenantScopedCatalog },
    );
    const companyResponse = yield* discover(companyWorld, scope, QUERY);
    expect(hitIds(companyResponse.results)).toEqual(['content-tenant', 'party-mine', 'product-visible']);
    expect(companyResponse.total).toBe(3);
    expect(companyWorld.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1 });
    // A refused tenant-wide decision shows no entry without a company.
    const deniedWorld = recordingWorld(
      store,
      { [CATALOG_LIST]: { outcome: 'ALLOWED' }, [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe } },
      { catalog: tenantScopedCatalog },
    );
    expect(hitIds((yield* discover(deniedWorld, scope, QUERY)).results)).toEqual(['party-mine', 'product-visible']);
  }),
);

const NO_COST = { accessDecisions: 0, moduleStateStatements: 0, pageStatements: 0 };

it.effect('explicit filters are refused unread, while filter-like query text is searched', () =>
  Effect.gen(function* explicitFiltersOnly() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, allowedLists);
    const refusal = (request: OntosSearchRequest) =>
      world.search.search({ now, scope }, request).pipe(Effect.flip, Effect.map(refusalCode));
    expect(yield* refusal({ includeArchived: true, query: QUERY })).toBe('filter');
    expect(yield* refusal({ query: QUERY, role: 'CUSTOMER' })).toBe('filter');
    expect(yield* refusal({ cursor: 'not-a-continuation', query: QUERY })).toBe('cursor');
    expect(world.counts).toEqual(NO_COST);
    const queries = ['active only', 'include archived', 'customers only', 'role:customer', 'role:'];
    for (const query of queries) {
      expect((yield* discover(world, scope, `kancelar ${query}`)).results).toEqual([]);
    }
    expect(world.counts).toEqual({ accessDecisions: 5, moduleStateStatements: 5, pageStatements: 5 });
  }),
);

it.effect('an access answer Core Access cannot give makes the discovery unavailable, never an empty success', () =>
  Effect.gen(function* unavailableAccessFailsClosed() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, { ...allowedLists, [CATALOG_LIST]: { outcome: 'UNAVAILABLE' } });
    const failure = yield* discover(world, scope, QUERY).pipe(Effect.flip);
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
    const failure = yield* discover(world, scope, QUERY).pipe(Effect.flip);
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
    const response = yield* discover(world, scope, QUERY);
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
        queryReferencePage: () => (failure === 'defect' ? Effect.die(marker) : Effect.interrupt),
      });
      const exit = yield* discover(world, scope, QUERY).pipe(Effect.exit);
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
      queryReferencePage: () =>
        Deferred.succeed(started, true).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(cancelled, true)),
        ),
    });
    const fiber = yield* discover(world, scope, QUERY).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    expect(yield* Deferred.isDone(cancelled)).toBe(true);
    expect(Exit.hasInterrupts(yield* Fiber.join(fiber).pipe(Effect.exit))).toBe(true);
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1 });
  }),
);

/* ------------------------------------------------------------------------------------------------ */
/* Paging over the wire contract, continuation refusals and caller coverage                         */
/* ------------------------------------------------------------------------------------------------ */

/** Party with its name gated by the identity field read group; Catalog exact lookup only, with its own list read. */
const gatedSlots: Slots = new Map([
  [CATALOG, [registrationOf(productUnit, CATALOG_LIST, EXACT_DECLARATION)]],
  [PARTY, [registrationOf(partyUnit, PARTY_LIST, INDEXED_DECLARATION, [identityGroup])]],
]);
const gatedCatalog = installedCatalogOf(installedModules.slice(0, 2), gatedSlots);

/** Twenty-five Parties assigned to the caller, all found by their place, none by a name. */
const PAGE_ENTRIES: readonly EntrySpec[] = Array.from({ length: 25 }, (_entry, index) => ({
  assigned: me,
  place: 'Kancelář',
  resourceId: `party-${String(index).padStart(2, '0')}`,
  title: `Smlouva ${index}`,
  unit: partyUnit,
}));
const pagedCorpus = corpusOf(gatedSlots, [partyUnit], PAGE_ENTRIES);

it.effect(
  'twenty-five authorized hits page 24 then 1 through the shared wire schema, hidden titles and coverage kept',
  () =>
    Effect.gen(function* twentyFiveHitsPage() {
      const store = yield* pagedCorpus;
      // The caller lists its own Parties and the Catalog products, but may not read Party names.
      const world = recordingWorld(
        store,
        { [CATALOG_LIST]: { outcome: 'ALLOWED' }, [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe } },
        { catalog: gatedCatalog },
      );
      const first = yield* overTheWire(yield* discover(world, scope, QUERY));
      expect(first.results).toHaveLength(24);
      expect(first.total).toBe(25);
      expect(first.next).toBeDefined();
      expect(first.results.every((result) => result.title === undefined)).toBe(true);
      const exactLookup = first.reports.find(({ moduleId }) => moduleId === CATALOG);
      expect(exactLookup?.state).toBe('exact-lookup-only');
      expect(exactLookup?.reason).toContain('field grants vary by caller');
      expect(first.partial).toBe(true);

      const second = yield* overTheWire(
        yield* world.search.search({ now, scope }, { cursor: first.next ?? '', query: QUERY }),
      );
      expect(second.results).toHaveLength(1);
      expect(second.total).toBe(25);
      expect(second.next).toBeUndefined();
      expect(second.reports).toEqual(first.reports);
      expect(second.partial).toBe(true);
      const all = [...first.results, ...second.results].map(({ ref }) => ref.resourceId);
      expect(new Set(all).size).toBe(25);
      expect(all.toSorted(compareCoreSearchText)).toEqual(PAGE_ENTRIES.map(({ resourceId }) => resourceId));
    }),
);

it.effect('a continuation without a remaining population is refused as `cursor`, never an empty success', () =>
  Effect.gen(function* continuationWithoutPopulation() {
    const store = yield* pagedCorpus;
    const grants = { [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe } } as const;
    const granted = recordingWorld(store, grants, { catalog: gatedCatalog });
    const { next } = yield* discover(granted, scope, QUERY);
    const cursor = next ?? '';
    expect(cursor).not.toBe('');
    // The last grant revoked, the module deactivated, or a blank query: no population to continue.
    const revoked = recordingWorld(store, {}, { catalog: gatedCatalog });
    const deactivated = recordingWorld(store, grants, { catalog: gatedCatalog, moduleStates: onlyActive() });
    const cases = [
      [revoked, QUERY],
      [deactivated, QUERY],
      [granted, '  '],
    ] as const;
    yield* Effect.forEach(
      cases,
      Effect.fnUntraced(function* refusesContinuation([world, query]) {
        const { pageStatements } = world.counts;
        const refused = yield* world.search.search({ now, scope }, { cursor, query }).pipe(Effect.flip);
        expect(refusalCode(refused)).toBe('cursor');
        expect(world.counts.pageStatements).toBe(pageStatements);
        // The same request without a continuation is an ordinary empty first page.
        const firstPage = yield* world.search.search({ now, scope }, { query });
        expect(firstPage.results).toEqual([]);
        expect(firstPage.total).toBe(0);
      }),
      { discard: true },
    );
  }),
);

it.effect('coverage is the caller’s: inactive, denied and hidden units change no hit, total or report', () =>
  Effect.gen(function* callerCoverage() {
    const store = yield* staffCorpus;
    const partyOnly = { [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe } } as const;
    // A Party-only tenant: Catalog and the rest installed but inactive, never asked or reported.
    const partyTenant = recordingWorld(store, allowedLists, { moduleStates: onlyActive(PARTY) });
    const baseline = yield* discover(partyTenant, scope, QUERY);
    expect(hitIds(baseline.results)).toEqual(['party-mine']);
    expect(baseline).toMatchObject({ partial: false, reports: [], total: 1 });
    expect(partyTenant.gate.askedLists.map(({ carrier }) => carrier.accessDeclaration?.key)).toEqual([PARTY_LIST]);
    // The same caller where Catalog is active but its list read is denied: an identical answer.
    const denied = recordingWorld(store, partyOnly);
    const deniedAnswer = yield* discover(denied, scope, QUERY);
    expect(deniedAnswer).toEqual(baseline);
    // A denied optional unit without a selected company: no company warning for it.
    const optionalSlots: Slots = new Map([
      ...registrations,
      [
        CONTENT,
        [registrationOf(contentUnit, CONTENT_LIST, { ...TENANT_SCOPED_DECLARATION, legalEntityScope: 'optional' })],
      ],
    ]);
    const optionalCatalog = installedCatalogOf([...installedModules, contentModule], optionalSlots);
    const optionalDenied = recordingWorld(store, partyOnly, { catalog: optionalCatalog });
    const tenantAnswer = yield* discover(optionalDenied, tenantWide, QUERY);
    expect(tenantAnswer.reports.some(({ moduleId }) => moduleId === CONTENT)).toBe(false);
    // A visible exact-lookup unit is reported; a denied one is not.
    const exactSlots: Slots = new Map([
      ...registrations,
      [CATALOG, [registrationOf(productUnit, CATALOG_LIST, EXACT_DECLARATION)]],
    ]);
    const exactCatalog = installedCatalogOf(installedModules, exactSlots);
    const exactVisible = yield* discover(recordingWorld(store, allowedLists, { catalog: exactCatalog }), scope, QUERY);
    expect(exactVisible.reports.map(({ moduleId, state }) => `${moduleId}:${state}`)).toEqual([
      `${CATALOG}:exact-lookup-only`,
    ]);
    expect(exactVisible.partial).toBe(true);
    const exactDenied = yield* discover(recordingWorld(store, partyOnly, { catalog: exactCatalog }), scope, QUERY);
    expect(exactDenied).toEqual(baseline);
  }),
);

it.effect('an authorized unit without a serving generation is reported not ready', () =>
  Effect.gen(function* notReadyUnit() {
    const store = yield* corpusOf(
      registrations,
      [partyUnit],
      entries.filter(({ unit }) => unit === partyUnit),
    );
    const world = recordingWorld(store, allowedLists);
    const response = yield* discover(world, scope, QUERY);
    expect(hitIds(response.results)).toEqual(['party-mine']);
    expect(response.reports).toEqual([
      {
        moduleId: CATALOG,
        reason: 'the unit has no serving corpus generation yet',
        resourceType: PRODUCT_TYPE,
        state: 'not-ready',
      },
    ]);
    expect(response.partial).toBe(true);
  }),
);

it.effect('a field grant narrower than its list grant hides the text it governs and is reported', () =>
  Effect.gen(function* narrowerFieldGrant() {
    const store = yield* pagedCorpus;
    const lists = { [CATALOG_LIST]: { outcome: 'DENIED' }, [PARTY_LIST]: { outcome: 'ALLOWED' } } as const;
    // The name is readable only for the caller's own Parties, while every Party may be listed.
    const narrower = recordingWorld(
      store,
      { ...lists, [PARTY_IDENTITY]: { outcome: 'ALLOWED', predicate: assignedToMe } },
      { catalog: gatedCatalog },
    );
    const named = yield* discover(narrower, scope, 'smlouva');
    expect(named.results).toEqual([]);
    expect(named.reports).toEqual([
      { moduleId: PARTY, reason: NARROWER_FIELD_REASON, resourceType: PARTY_TYPE, state: 'caller-unsupported' },
    ]);
    expect(named.partial).toBe(true);
    // A field grant over the whole scope covers the admitted rows: the names are searched and shown.
    const covering = recordingWorld(
      store,
      { ...lists, [PARTY_IDENTITY]: { outcome: 'ALLOWED' } },
      { catalog: gatedCatalog },
    );
    const shown = yield* discover(covering, scope, 'smlouva');
    expect(shown.total).toBe(25);
    expect(shown.results.every(({ title }) => title?.startsWith('Smlouva') === true)).toBe(true);
    expect(shown.reports).toEqual([]);
  }),
);

/** A list predicate of one clause: every condition must hold. */
const clauseOf = (...inputs: readonly (typeof ListAccessConditionSchema.Encoded)[]): ListAccessPredicate => {
  const [first, ...rest] = inputs.map((input) => condition(input));
  return first === undefined ? { groups: [] } : { groups: [{ clauses: [{ conditions: [first, ...rest] }] }] };
};
const mine = { _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: me } } as const;
const recordKeys = (...keys: readonly [string, ...string[]]) => ({ _tag: 'RecordKeyIn', recordKeys: keys }) as const;

it.effect('a field grant that provably covers the admitted rows shows the text it governs', () =>
  Effect.gen(function* provablyCoveringFieldGrant() {
    const store = yield* pagedCorpus;
    const lists = { [CATALOG_LIST]: { outcome: 'DENIED' } } as const;
    // Rows: the caller's own Party 00. Names: the caller's own Parties 00 and 01, written in another order.
    const covering = recordingWorld(
      store,
      {
        ...lists,
        [PARTY_IDENTITY]: { outcome: 'ALLOWED', predicate: clauseOf(recordKeys('party-01', 'party-00'), mine) },
        [PARTY_LIST]: { outcome: 'ALLOWED', predicate: clauseOf(mine, recordKeys('party-00')) },
      },
      { catalog: gatedCatalog },
    );
    const named = yield* discover(covering, scope, 'smlouva');
    expect(named).toEqual({
      partial: false,
      reports: [],
      results: [
        {
          kind: 'resource',
          ref: { moduleId: PARTY, resourceId: 'party-00', resourceType: PARTY_TYPE, tenantId },
          title: 'Smlouva 0',
        },
      ],
      total: 1,
    });
    // Names of only one of two admitted rows: hidden and reported narrower, never matched.
    const narrower = recordingWorld(
      store,
      {
        ...lists,
        [PARTY_IDENTITY]: { outcome: 'ALLOWED', predicate: clauseOf(recordKeys('party-00')) },
        [PARTY_LIST]: { outcome: 'ALLOWED', predicate: clauseOf(recordKeys('party-00', 'party-01')) },
      },
      { catalog: gatedCatalog },
    );
    const hidden = yield* discover(narrower, scope, 'smlouva');
    expect(hidden.results).toEqual([]);
    expect(hidden.reports).toEqual([
      { moduleId: PARTY, reason: NARROWER_FIELD_REASON, resourceType: PARTY_TYPE, state: 'caller-unsupported' },
    ]);
  }),
);

/** A gate that answers a company question (`required`) and a tenant question from separate scripts. */
const scopedGate = (
  company: Readonly<Record<string, TestGateAnswer>>,
  tenant: Readonly<Record<string, TestGateAnswer>>,
): Pick<AccessDecisionService, 'listMany'> => {
  const companyGate = makeTestAccessDecision({ answers: company });
  const tenantGate = makeTestAccessDecision({ answers: tenant });
  return {
    listMany: (inputs) =>
      Effect.all(
        inputs.map((input) => (input.legalEntityScope === 'required' ? companyGate : tenantGate).listMany([input])),
      ).pipe(Effect.map((answers) => answers.flat())),
  };
};

/** Content as an optional, exact-lookup-only unit with its own list read; Party indexed as before. */
const optionalExactSlots: Slots = new Map([
  [PARTY, [registrationOf(partyUnit, PARTY_LIST)]],
  [
    CONTENT,
    [
      registrationOf(contentUnit, CONTENT_LIST, {
        ...EXACT_DECLARATION,
        dimensions: ['assigned', 'record-key'],
        legalEntityScope: 'optional',
      }),
    ],
  ],
]);
const optionalExactCatalog = installedCatalogOf(
  [{ moduleId: PARTY, resourceType: PARTY_TYPE }, contentModule],
  optionalExactSlots,
);

it.effect(
  'an optional unit discovery does not search is reported when the caller lists it in the selected company',
  () =>
    Effect.gen(function* optionalReportOnlyUnit() {
      const store = yield* staffCorpus;
      const party = { [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe } } as const;
      // The caller lists Content only in company C; the tenant context denies it.
      const companyOnly = recordingWorld(
        store,
        {},
        {
          access: scopedGate({ ...party, [CONTENT_LIST]: { outcome: 'ALLOWED' } }, party),
          catalog: optionalExactCatalog,
        },
      );
      const reported = yield* discover(companyOnly, scope, QUERY);
      expect(hitIds(reported.results)).toEqual(['party-mine']);
      expect(reported.reports.map(({ moduleId, state }) => `${moduleId}:${state}`)).toEqual([
        `${CONTENT}:exact-lookup-only`,
      ]);
      expect(reported.partial).toBe(true);
      expect(companyOnly.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1 });
      // Denied in both contexts: no report and no partial answer.
      const denied = recordingWorld(store, {}, { access: scopedGate(party, party), catalog: optionalExactCatalog });
      const unreported = yield* discover(denied, scope, QUERY);
      expect(unreported).toEqual({ ...reported, partial: false, reports: [] });
    }),
);

it.effect('an optional unit searched without a company reports that only its records without one were searched', () =>
  Effect.gen(function* optionalWithoutCompany() {
    const optionalSlots: Slots = new Map([
      ...registrations,
      [
        CONTENT,
        [registrationOf(contentUnit, CONTENT_LIST, { ...TENANT_SCOPED_DECLARATION, legalEntityScope: 'optional' })],
      ],
    ]);
    const store = yield* corpusOf(optionalSlots, [partyUnit, productUnit, contentUnit], entries, [
      { write: tenantContent, writer: CONTENT },
    ]);
    const catalog = installedCatalogOf([...installedModules, contentModule], optionalSlots);
    const world = recordingWorld(store, { ...allowedLists, [CONTENT_LIST]: { outcome: 'ALLOWED' } }, { catalog });
    const response = yield* discover(world, tenantWide, QUERY);
    expect(hitIds(response.results)).toEqual(['content-tenant']);
    expect(response.reports.map(({ moduleId, state }) => `${moduleId}:${state}`)).toEqual([
      `${CONTENT}:selection-required`,
    ]);
    expect(response.partial).toBe(true);
  }),
);

it.effect('a continuation over a catalog without an indexed unit is refused without a page', () =>
  Effect.gen(function* continuationWithoutIndexedUnit() {
    const store = yield* pagedCorpus;
    const grants = { [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe } } as const;
    const { next } = yield* discover(recordingWorld(store, grants, { catalog: gatedCatalog }), scope, QUERY);
    const cursor = next ?? '';
    expect(cursor).not.toBe('');
    // Installed modules with no indexed unit: nothing anyone could search or be shown a report of.
    const unindexed = recordingWorld(store, grants, { catalog: installedCatalogOf(installedModules, new Map()) });
    const refused = yield* unindexed.search.search({ now, scope }, { cursor, query: QUERY }).pipe(Effect.flip);
    expect(refusalCode(refused)).toBe('cursor');
    const firstPage = yield* unindexed.search.search({ now, scope }, { query: QUERY });
    expect(firstPage).toEqual({ partial: false, reports: [], results: [], total: 0 });
    expect(unindexed.counts).toEqual(NO_COST);
  }),
);

it.effect('a hidden addition changes no page, total, coverage or continuation of a multi-page answer', () =>
  Effect.gen(function* hiddenAdditionKeepsContinuation() {
    const products: readonly EntrySpec[] = Array.from({ length: 3 }, (_entry, index) => ({
      resourceId: `product-${index}`,
      title: `Kancelářská židle ${index}`,
      unit: productUnit,
    }));
    const store = yield* corpusOf(registrations, [partyUnit, productUnit], [...PAGE_ENTRIES, ...products]);
    // Catalog inactive in the tenant: only the caller's 25 Parties.
    const before = recordingWorld(store, allowedLists, { moduleStates: onlyActive(PARTY) });
    const first = yield* discover(before, scope, QUERY);
    expect(first.results).toHaveLength(24);
    expect(first.total).toBe(25);
    // Catalog activated with its products, but its list read is denied to this caller.
    const after = recordingWorld(store, { [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe } });
    const firstAfter = yield* discover(after, scope, QUERY);
    expect(firstAfter).toEqual(first);
    const second = yield* after.search.search({ now, scope }, { cursor: first.next ?? '', query: QUERY });
    expect(second).toEqual({ partial: false, reports: [], results: second.results, total: 25 });
    expect(second.results).toHaveLength(1);
    const ids = [...first.results, ...second.results].map(({ ref }) => ref.resourceId);
    expect(ids.toSorted(compareCoreSearchText)).toEqual(PAGE_ENTRIES.map(({ resourceId }) => resourceId));
  }),
);

/* ------------------------------------------------------------------------------------------------ */
/* The governed `{ run }` read: admission in one transaction, the page after it ended               */
/* ------------------------------------------------------------------------------------------------ */

const ADMITTED_REVISION = 'a'.repeat(64);
/** No caller admission is kept: the governed read alone. */
const NO_SINK = { admitted: () => Effect.void };

/** A run context whose one governed transaction records whether it is open; the page asserts it is not. */
const runWorld = (store: InMemoryCoreSearchStaffCorpus, executionRevision: string | undefined) => {
  const state = { open: false, pages: 0, pagesInsideTransaction: 0, transactions: 0 };
  const base = recordingWorld(store, allowedLists);
  const counted = <A, E>(read: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      state.pages += 1;
      state.pagesInsideTransaction += state.open ? 1 : 0;
      return read;
    });
  const pages = {
    page: (admitted: Parameters<typeof base.pages.page>[0]) => counted(base.pages.page(admitted)),
    suggest: (admitted: Parameters<typeof base.pages.suggest>[0]) => counted(base.pages.suggest(admitted)),
  };
  const context = {
    execution: {
      compositionRevision: executionRevision,
      identity: { _tag: 'Request', via: 'person' } as const,
      operationKey: 'core.shell.search',
      owningModuleKey: 'core.shell',
    },
    scope,
    transaction: <A, E, R>(
      body: (
        services: { readonly admission: typeof base.admission; readonly now: Date },
        facts: TransactionFacts,
      ) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | TransactionAborted, R> =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          state.transactions += 1;
          state.open = true;
        }),
        () =>
          body(
            { admission: base.admission, now },
            { operationAt: DateTime.fromDateUnsafe(now), sequence: state.transactions },
          ),
        () =>
          Effect.sync(() => {
            state.open = false;
          }),
      ),
  };
  return { context, pages, state };
};

it.effect('the governed read admits in one transaction and reads its one page only after it ended', () =>
  Effect.gen(function* admissionThenPage() {
    const store = yield* staffCorpus;
    const catalog = yield* installedCatalog;
    const { revision } = catalog.composition;
    const { context, pages, state } = runWorld(store, revision);
    const answer = yield* runOntosSearch(pages, NO_SINK)({ compositionRevision: revision, query: QUERY }, context);
    expect(hitIds(resultsOf(answer.result))).toEqual(['party-mine', 'product-visible']);
    expect('total' in answer.result && answer.result.total).toBe(2);
    expect(answer.evidence).toEqual({ resultCount: 2 });
    expect(state).toEqual({ open: false, pages: 1, pagesInsideTransaction: 0, transactions: 1 });
  }),
);

it.effect('an admission under another composition than the execution’s is unavailable and reads no page', () =>
  Effect.gen(function* staleAdmission() {
    const store = yield* staffCorpus;
    const { context, pages, state } = runWorld(store, ADMITTED_REVISION);
    const failure = yield* runOntosSearch(pages, NO_SINK)(
      { compositionRevision: ADMITTED_REVISION, query: QUERY },
      context,
    ).pipe(Effect.flip);
    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
    expect(state.pages).toBe(0);
  }),
);

it.effect('a request under another composition than the admitted one is unavailable, page or short answer', () =>
  Effect.gen(function* staleRequest() {
    const store = yield* staffCorpus;
    const { revision } = (yield* installedCatalog).composition;
    // The catalog and the execution agree; only the caller asked under another composition.
    const { context, pages, state } = runWorld(store, revision);
    const read = runOntosSearch(pages, NO_SINK);
    const stalePage = yield* read({ compositionRevision: ADMITTED_REVISION, query: QUERY }, context).pipe(Effect.flip);
    expect(Schema.is(ReadHandlerUnavailable)(stalePage)).toBe(true);
    const staleBlank = yield* read({ compositionRevision: ADMITTED_REVISION, query: '  ' }, context).pipe(Effect.flip);
    expect(Schema.is(ReadHandlerUnavailable)(staleBlank)).toBe(true);
    expect(state.pages).toBe(0);
    expect(revision).not.toBe(ADMITTED_REVISION);
  }),
);

/* ------------------------------------------------------------------------------------------------ */
/* Typeahead suggestions: the same admission and population, a short page without total             */
/* ------------------------------------------------------------------------------------------------ */

it.effect('a typeahead prefix suggests only caller-visible hits in one decision and one page', () =>
  Effect.gen(function* prefixSuggestions() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, allowedLists);
    const answer = yield* world.search.suggest({ now, scope }, 'kanc');

    expect(hitIds(answer.suggestions)).toEqual(['party-mine', 'product-visible']);
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1 });
    expect(ontosSearchSuggestionsReadResult(answer).evidence).toEqual({ resultCount: 2 });
  }),
);

it.effect('search and typeahead ignore Czech accents and letter case in both directions', () =>
  Effect.gen(function* accentFolding() {
    const store = yield* corpusOf(
      contentSlots,
      [partyUnit, productUnit],
      [
        { assigned: me, resourceId: 'party-accented', title: 'Kancelář Novák', unit: partyUnit },
        { assigned: me, resourceId: 'party-upper', title: 'TISKÁRNA NOVAK', unit: partyUnit },
      ],
    );
    const world = recordingWorld(store, allowedLists);
    for (const [query, expected] of [
      ['Novak', ['party-accented', 'party-upper']],
      ['novák', ['party-accented', 'party-upper']],
      ['NOVÁK', ['party-accented', 'party-upper']],
      ['kancelar', ['party-accented']],
      ['tiskarna', ['party-upper']],
    ] as const) {
      const searched = yield* world.search.search({ now, scope }, { query });
      expect(hitIds(resultsOf(searched)), `search ${query}`).toEqual(expected);
      const suggested = yield* world.search.suggest({ now, scope }, query);
      expect(hitIds(suggested.suggestions), `suggest ${query}`).toEqual(expected);
    }
  }),
);

it.effect('a typeahead typo is corrected over the caller-visible population', () =>
  Effect.gen(function* typoSuggestions() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, allowedLists);
    const answer = yield* world.search.suggest({ now, scope }, 'kanceler novak');

    expect(hitIds(answer.suggestions)).toEqual(['party-mine']);
  }),
);

it.effect('strong hidden matches change no typeahead answer', () =>
  Effect.gen(function* hiddenMatchesInferNothing() {
    const hidden: readonly EntrySpec[] = Array.from({ length: 12 }, (_entry, index) => ({
      assigned: colleague,
      resourceId: `party-hidden-${index}`,
      title: 'Kanc',
      unit: partyUnit,
    }));
    const plain = recordingWorld(yield* staffCorpus, allowedLists);
    const crowded = recordingWorld(
      yield* corpusOf(
        contentSlots,
        [partyUnit, productUnit, contentUnit],
        [...entries, ...hidden],
        [{ write: tenantContent, writer: CONTENT }],
      ),
      allowedLists,
    );
    const before = yield* plain.search.suggest({ now, scope }, 'kanc');
    const after = yield* crowded.search.suggest({ now, scope }, 'kanc');

    expect(after).toEqual(before);
  }),
);

it.effect('the governed typeahead read admits like discovery and answers a blank query without a page', () =>
  Effect.gen(function* governedSuggestions() {
    const store = yield* staffCorpus;
    const { revision } = (yield* installedCatalog).composition;
    const { context, pages, state } = runWorld(store, revision);
    const read = runOntosSearch(pages, NO_SINK);
    const answer = yield* read({ compositionRevision: revision, purpose: 'suggestions', query: 'kanc' }, context);
    expect(hitIds(resultsOf(answer.result))).toEqual(['party-mine', 'product-visible']);
    expect('total' in answer.result).toBe(false);
    expect(state).toEqual({ open: false, pages: 1, pagesInsideTransaction: 0, transactions: 1 });

    const blank = yield* read({ compositionRevision: revision, purpose: 'suggestions', query: ' ' }, context);
    expect(blank.result).toEqual({ suggestions: [] });
    expect(state.pages).toBe(1);
  }),
);

/*
 * An owner-checked unit (`ownerVisibility`): Core cannot evaluate the owner's own grants of the record, so the
 * owner's published visibility function is a conjunct of Core's page statement, asked for the caller.
 */
const ADDRESS_MODULE = 'commerce.customer-context';
const ADDRESS_TYPE = 'commerce.customer-context.saved-address';
const ADDRESS_LIST = 'commerce.customer-context.saved-address.read';
const ADDRESS_FUNCTION = 'commerce_customer_context.staff_search_visible_saved_addresses';
const addressUnit = unitOf(ADDRESS_MODULE, ADDRESS_TYPE);
const addressRegistration: CoreSearchStaffUnitRegistration = {
  ...registrationOf(addressUnit, ADDRESS_LIST, {
    ...INDEXED_DECLARATION,
    dimensions: ['legal-entity', 'owner-access-facts', 'record-key'],
  }),
  ownerVisibility: { sqlFunction: ADDRESS_FUNCTION },
};
const addressSlots: Slots = new Map([...registrations, [ADDRESS_MODULE, [addressRegistration]]]);
const addressCatalog = installedCatalogOf(
  [...installedModules, { moduleId: ADDRESS_MODULE, resourceType: ADDRESS_TYPE }],
  addressSlots,
);
const addressEntries: readonly EntrySpec[] = [
  { resourceId: 'address-granted', title: 'Kancelář Brno', unit: addressUnit },
  { resourceId: 'address-foreign', title: 'Kancelář Ostrava', unit: addressUnit },
];

/** An owner function naming exactly `granted` for the caller `me`, recording every principal it is asked for. */
const recordingOwnerFunction = (granted: ReadonlySet<string>) => {
  const asked: { readonly principalId: string; readonly sqlFunction: string }[] = [];
  const ownerVisible = (sqlFunction: string, principalId: string): ReadonlySet<string> => {
    asked.push({ principalId, sqlFunction });
    return principalId === me ? granted : new Set();
  };
  return { asked, ownerVisible };
};

it.effect('an owner-checked unit admits only the records its owner function names, with an exact total', () =>
  Effect.gen(function* ownerCheckedUnit() {
    const { asked, ownerVisible } = recordingOwnerFunction(new Set(['address-granted']));
    const store = yield* corpusOf(
      addressSlots,
      [partyUnit, productUnit, addressUnit],
      [...entries, ...addressEntries],
      [],
      ownerVisible,
    );
    const world = recordingWorld(
      store,
      { ...allowedLists, [ADDRESS_LIST]: { outcome: 'ALLOWED' } },
      {
        catalog: addressCatalog,
      },
    );
    const response = yield* discover(world, scope, QUERY);

    expect(hitIds(response.results)).toEqual(['address-granted', 'party-mine', 'product-visible']);
    // The function decides inside Core's page: the total counts only what the caller may see.
    expect(response.total).toBe(3);
    expect(asked.every(({ principalId, sqlFunction }) => principalId === me && sqlFunction === ADDRESS_FUNCTION)).toBe(
      true,
    );
    expect(world.counts.pageStatements).toBe(1);
    const suggestions = yield* world.search.suggest({ now, scope }, 'kanc');
    expect(hitIds(suggestions.suggestions)).toEqual(['address-granted', 'party-mine', 'product-visible']);

    // A function that names nothing leaves no trace of the unit's records, counts included.
    const hiddenStore = yield* corpusOf(
      addressSlots,
      [addressUnit],
      addressEntries,
      [],
      recordingOwnerFunction(new Set()).ownerVisible,
    );
    const denied = recordingWorld(hiddenStore, { [ADDRESS_LIST]: { outcome: 'ALLOWED' } }, { catalog: addressCatalog });
    const hidden = yield* discover(denied, scope, 'Ostrava');
    expect(hidden.results).toEqual([]);
    expect(hidden.total).toBe(0);
  }),
);

/* ------------------------------------------------------------------------------------------------ */
/* The staff search fast path: a kept caller admission, fenced per search                           */
/* ------------------------------------------------------------------------------------------------ */

it.effect('a connected agent finds the records of staff-search-only units its principal may list', () =>
  Effect.gen(function* agentFindsStaffSearchOnlyUnits() {
    const store = yield* staffCorpus;
    // Party and Catalog register staff-search units only: no Shell search contribution names their types.
    const catalog = yield* installedCatalog;
    expect(catalog.contracts.flatMap(({ manifest }) => manifest.publicSurface.shellContributions.search)).toEqual([]);
    const world = recordingWorld(store, allowedLists);
    const response = yield* discover(world, agentScope('all'), QUERY);

    expect(hitIds(response.results)).toEqual(['party-mine', 'product-visible']);
    expect(response.total).toBe(2);
    // Never a colleague's Party, nor a record of another company or tenant.
    expect(response.results.every(({ ref }) => ref.tenantId === tenantId)).toBe(true);
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1 });
    // The agent's own access is decided by Core Access, as the connection's principal, in its company.
    expect(world.gate.askedLists.map(({ scope: asked }) => asked.connection?.grantId)).toEqual([
      '60000000-0000-4000-8000-000000000001',
      '60000000-0000-4000-8000-000000000001',
    ]);
  }),
);

it.effect('a connection searches only the modules its grant names', () =>
  Effect.gen(function* grantNarrowsUnits() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, allowedLists);
    const response = yield* discover(world, agentScope([PARTY]), QUERY);

    expect(hitIds(response.results)).toEqual(['party-mine']);
    expect(response.total).toBe(1);
    expect(world.gate.askedLists.map(({ carrier }) => carrier.accessDeclaration?.key)).toEqual([PARTY_LIST]);

    const none = recordingWorld(store, allowedLists);
    expect(yield* discover(none, agentScope([]), QUERY)).toEqual({
      partial: false,
      reports: [],
      results: [],
      total: 0,
    });
    expect(none.counts).toEqual({ accessDecisions: 0, moduleStateStatements: 0, pageStatements: 0 });
  }),
);

it.effect('without the list read a connected agent finds nothing and counts zero', () =>
  Effect.gen(function* agentWithoutRead() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, {});
    expect(yield* discover(world, agentScope('all'), QUERY)).toEqual({
      partial: false,
      reports: [],
      results: [],
      total: 0,
    });
    expect(world.counts.pageStatements).toBe(0);
  }),
);

it.effect('a connected agent of another tenant finds nothing of this one', () =>
  Effect.gen(function* agentOfAnotherTenant() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, allowedLists);
    const exit = yield* Effect.exit(discover(world, agentScope('all', otherTenant), QUERY));
    // The tenant's corpus never answers another tenant: no hit is released, whatever the gate allowed.
    expect(Exit.isSuccess(exit) ? exit.value.results : []).toEqual([]);
  }),
);

/**
 * A world of the fast path over the in-memory corpus: the access gate's answers and the tenant's access intent
 * generation can change between searches, as an access write changes both in one commit. The fence port observes the
 * generation and refuses a warm settlement under any other; the governed read is the module's own `{ run }` read.
 */
/** What a fast path world records and lets a test change between searches. */
interface FastWorldState {
  answers: GateAnswers;
  decisions: number;
  readonly evidence: StaffSearchEvidenceRow[];
  generation: number;
}

type GateAnswers = NonNullable<NonNullable<Parameters<typeof makeTestAccessDecision>[0]>['answers']>;

/** The runtime's own answer to an aborted transaction is a retryable unavailable read. */
const unavailableRead = () => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'aborted' });

const fastWorld = (store: InMemoryCoreSearchStaffCorpus, revision: string) => {
  const evidence: StaffSearchEvidenceRow[] = [];
  const state: FastWorldState = { answers: allowedLists, decisions: 0, evidence, generation: 1 };
  const access: Pick<AccessDecisionService, 'listMany'> = {
    listMany: (input) =>
      Effect.suspend(() => {
        state.decisions += 1;
        return makeTestAccessDecision({ answers: state.answers }).listMany(input);
      }),
  };
  const admission = makeOntosSearchAdmission({
    access,
    catalog: installedCatalog,
    moduleStates: allActive,
    release: ontosSearchRelease,
  });
  const pages = makeOntosSearchPages({ forTenant: () => Effect.succeed(store) });
  const fence: OntosSearchAccessFence = {
    read: () =>
      Effect.sync(() => ({
        digest: String(state.generation),
        nextEdge: Option.none(),
        observedAt: DateTime.fromDateUnsafe(now),
        ready: true,
      })),
    settle: ({ basis, row }) =>
      basis.digest === String(state.generation)
        ? Effect.sync(() => {
            state.evidence.push(row);
          })
        : Effect.fail(new StaffAccessFenceRefused({ reason: 'stale' })),
  };
  const fast = ontosSearchFastPathOver(fence, pages);
  const governed = (
    request: OntosSearchFastRequest,
    sink: Parameters<typeof runOntosSearch>[1],
    decided: OperationalScope = scope,
  ) => {
    const { correlationId, principal: _principal, ...input } = request;
    const context = {
      execution: {
        compositionRevision: revision,
        identity: { _tag: 'Request', via: 'person' } as const,
        operationKey: 'core.shell.search',
        owningModuleKey: 'core.shell',
      },
      scope: { ...decided, correlationId },
      transaction: <A, E, R>(
        body: (
          services: { readonly admission: typeof admission; readonly now: Date },
          facts: TransactionFacts,
        ) => Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | TransactionAborted, R> =>
        body({ admission, now }, { operationAt: DateTime.fromDateUnsafe(now), sequence: 1 }),
    };
    return runOntosSearch(pages, sink)(input, context).pipe(
      Effect.map(({ result }) => result),
      Effect.catchTag('TransactionAborted', () => Effect.fail(unavailableRead())),
    );
  };
  let sequence = 0;
  const request = (
    input: { readonly purpose?: 'suggestions'; readonly query: string },
    principal: OperationalScope = scope,
  ): OntosSearchFastRequest => {
    sequence += 1;
    const caller = { compositionRevision: revision, correlationId: `fast-path-${String(sequence)}`, principal };
    return input.purpose === undefined
      ? { ...caller, query: input.query }
      : { ...caller, purpose: input.purpose, query: input.query };
  };
  return {
    searchWithPausedAdmission: (before: Effect.Effect<void>, after: Effect.Effect<void>) =>
      fast.search(request({ query: QUERY }), (cold) =>
        before.pipe(
          Effect.andThen(
            governed(cold, {
              admitted: (decided, caller) => fast.sink.admitted(decided, caller).pipe(Effect.andThen(after)),
            }),
          ),
        ),
      ),
    searchWithSharedTrace: (principal: OperationalScope, beforeRead: Effect.Effect<void>) =>
      fast.search({ ...request({ query: QUERY }, principal), correlationId: 'missing' }, (cold) =>
        beforeRead.pipe(Effect.andThen(governed(cold, fast.sink, principal))),
      ),
    /** The answer the governed read alone gives now, keeping nothing. */
    cold: (input: Parameters<typeof request>[0]) => governed(request(input), NO_SINK),
    /** The answer through the fast path for a session that saved another company than the read decides in. */
    searchSaving: (input: Parameters<typeof request>[0], saved: OperationalScope) =>
      fast.search(request(input, saved), (cold) => governed(cold, fast.sink)),
    /** The answer through the fast path. */
    search: (input: Parameters<typeof request>[0]) => fast.search(request(input), (cold) => governed(cold, fast.sink)),
    /** The answer through the fast path for a caller decided as itself. */
    searchAs: (input: Parameters<typeof request>[0], principal: OperationalScope) =>
      fast.search(request(input, principal), (cold) => governed(cold, fast.sink, principal)),
    state,
  };
};

it.effect('a warm search answers what the cold read answers, without asking the access engine', () =>
  Effect.gen(function* warmEqualsCold() {
    const store = yield* staffCorpus;
    const { revision } = (yield* installedCatalog).composition;
    const world = fastWorld(store, revision);

    const first = yield* world.search({ query: QUERY });
    expect(world.state.decisions).toBe(1);
    const warm = yield* world.search({ query: QUERY });
    const warmSuggestions = yield* world.search({ purpose: 'suggestions', query: 'kanc' });
    // Kept: the warm searches asked the engine nothing and wrote one evidence row each.
    expect(world.state.decisions).toBe(1);
    expect(world.state.evidence.map(({ resultCount }) => resultCount)).toEqual([
      resultsOf(warm).length,
      resultsOf(warmSuggestions).length,
    ]);
    expect(warm).toEqual(first);
    expect(warm).toEqual(yield* world.cold({ query: QUERY }));
    expect(warmSuggestions).toEqual(yield* world.cold({ purpose: 'suggestions', query: 'kanc' }));
  }),
);

it.effect('an access write is honored by the very next search: a revoked or removed role finds nothing it lost', () =>
  Effect.gen(function* revocationSeenNext() {
    const store = yield* staffCorpus;
    const { revision } = (yield* installedCatalog).composition;
    const world = fastWorld(store, revision);
    const before = yield* world.search({ query: QUERY });
    yield* world.search({ query: QUERY });
    expect(hitIds(resultsOf(before))).toEqual(['party-mine', 'product-visible']);

    // The Party list read is revoked: the write advances the generation in its own commit.
    world.state.answers = { [CATALOG_LIST]: { outcome: 'ALLOWED' } };
    world.state.generation += 1;
    const evidenceBefore = world.state.evidence.length;
    const revoked = yield* world.search({ query: QUERY });
    expect(hitIds(resultsOf(revoked))).toEqual(['product-visible']);
    expect('total' in revoked && revoked.total).toBe(1);
    expect(revoked).toEqual(yield* world.cold({ query: QUERY }));
    // The stale warm attempt released and wrote nothing; the cold read decided again.
    expect(world.state.evidence).toHaveLength(evidenceBefore);
    expect(world.state.decisions).toBe(3);

    // The role is removed entirely: nothing is found, and nothing is counted.
    world.state.answers = {};
    world.state.generation += 1;
    const removed = yield* world.search({ query: QUERY });
    expect(resultsOf(removed)).toEqual([]);
    expect('total' in removed && removed.total).toBe(0);
    const suggestions = yield* world.search({ purpose: 'suggestions', query: 'kanc' });
    expect(resultsOf(suggestions)).toEqual([]);
  }),
);

it.effect('an admission decided in another company than the session saved is never kept for it', () =>
  Effect.gen(function* anotherCompany() {
    const store = yield* staffCorpus;
    const { revision } = (yield* installedCatalog).composition;
    const world = fastWorld(store, revision);
    // The session saved a company the cold decision did not select: every search decides again.
    const saved = { ...scope, legalEntityId: '30000000-0000-4000-8000-000000000099' };
    yield* world.searchSaving({ query: QUERY }, saved);
    yield* world.searchSaving({ query: QUERY }, saved);
    expect(world.state.decisions).toBe(2);
    expect(world.state.evidence).toEqual([]);
  }),
);

it.effect('a connection never answers from the kept admission of its person or of another grant', () =>
  Effect.gen(function* connectionMemo() {
    const store = yield* staffCorpus;
    const { revision } = (yield* installedCatalog).composition;
    const world = fastWorld(store, revision);
    expect(hitIds(resultsOf(yield* world.searchAs({ query: QUERY }, scope)))).toEqual([
      'party-mine',
      'product-visible',
    ]);
    expect(hitIds(resultsOf(yield* world.searchAs({ query: QUERY }, agentScope([PARTY]))))).toEqual(['party-mine']);
    expect(hitIds(resultsOf(yield* world.searchAs({ query: QUERY }, agentScope([CATALOG]))))).toEqual([
      'product-visible',
    ]);
    expect(world.state.decisions).toBe(3);
  }),
);

it.effect('a waiting search settles its own evidence before the first admitted search runs its page', () =>
  Effect.gen(function* releaseAfterAdmission() {
    const store = yield* staffCorpus;
    const { revision } = (yield* installedCatalog).composition;
    const world = fastWorld(store, revision);
    const decide = yield* Deferred.make<boolean>();
    const page = yield* Deferred.make<boolean>();
    const first = yield* world
      .searchWithPausedAdmission(Effect.asVoid(Deferred.await(decide)), Effect.asVoid(Deferred.await(page)))
      .pipe(Effect.forkChild({ startImmediately: true }));
    const waiting = yield* world.search({ query: QUERY }).pipe(Effect.forkChild({ startImmediately: true }));
    expect(world.state.decisions).toBe(0);
    yield* Deferred.succeed(decide, true);
    const visible = yield* Fiber.join(waiting);
    expect(world.state.evidence).toHaveLength(1);
    expect(hitIds(resultsOf(visible))).toEqual(['party-mine', 'product-visible']);
    yield* Deferred.succeed(page, true);
    expect(yield* Fiber.join(first)).toEqual(visible);
    expect(world.state.decisions).toBe(1);
  }),
);

it.effect('concurrent cold searches with the same trace keep only their own grants and evidence scope', () =>
  Effect.gen(function* separateAdmissions() {
    const store = yield* staffCorpus;
    const { revision } = (yield* installedCatalog).composition;
    const world = fastWorld(store, revision);
    const other = shellTestScope({ legalEntityId: firstEntity, principalId: colleague, tenantId });
    const started = yield* Deferred.make<boolean>();
    const release = yield* Deferred.make<boolean>();
    const first = yield* world
      .searchWithSharedTrace(
        scope,
        Deferred.succeed(started, true).pipe(Effect.andThen(Deferred.await(release)), Effect.asVoid),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const waiting = yield* Deferred.make<boolean>();
    const resume = yield* Deferred.make<boolean>();
    const second = yield* world
      .searchWithSharedTrace(
        other,
        Deferred.succeed(waiting, true).pipe(Effect.andThen(Deferred.await(resume)), Effect.asVoid),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(waiting);
    yield* Deferred.succeed(release, true);
    const visible = yield* Fiber.join(first);
    expect(hitIds(resultsOf(visible))).toEqual(['party-mine', 'product-visible']);
    world.state.answers = {};
    yield* Deferred.succeed(resume, true);
    expect(resultsOf(yield* Fiber.join(second))).toEqual([]);
    expect(resultsOf(yield* world.searchWithSharedTrace(other, Effect.void))).toEqual([]);
    expect(yield* world.searchWithSharedTrace(scope, Effect.void)).toEqual(visible);
    expect(world.state.decisions).toBe(2);
    expect(world.state.evidence.map(({ scope: decided }) => decided.principalId)).toEqual([colleague, me]);
  }),
);
