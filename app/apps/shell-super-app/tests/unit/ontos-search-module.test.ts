import {
  AccessDeclarationSchema,
  AccessFieldGroupSchema,
  AccessKeySchema,
  ReadHandlerUnavailable,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { StaffAccessFenceRefused } from '@app/core-runtime/search/foundation/staff-access-fence';
import type { StaffSearchEvidenceRow } from '@app/core-runtime/search/foundation/staff-access-fence';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { CapabilityKeySchema } from '@app/core-runtime/access/ids';
import {
  accessDecisionUnavailable,
  unknownReleasedFieldPaths,
  governedFieldGroups,
  otherReadGates,
  makeTestAccessDecision,
} from '@app/core-runtime/access/enforcement';
import type {
  AccessDecisionService,
  OtherReadGates,
  ReleasedSearchGates,
  ReleasedSearchPathsService,
  ReleasedSearchUnit,
  ReleasedSearchUnitGates,
  TestGateAnswer,
} from '@app/core-runtime/access/enforcement';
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
import { Cause, DateTime, Deferred, Duration, Effect, Exit, Fiber, Logger, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import {
  FOREIGN_UNIT,
  NO_LIST_READ,
  NO_REGISTRATION,
  UNKNOWN_FIELD_PATHS,
  UNISOLATED_FIELD_GATES,
  UNKNOWN_LIST_READ,
  UNRECORDED_SEARCH_ALIASES,
  ontosSearchAdoption,
} from '../../api/ontos-search/adoption.ts';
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
import {
  STAFF_SEARCH_TIMING_MESSAGE,
  StaffSearchMemoKeptSchema,
  StaffSearchMemoSchema,
  StaffSearchMissReasonSchema,
  StaffSearchOperationSchema,
  StaffSearchOutcomeSchema,
  StaffSearchPhaseSchema,
  withStaffSearchTiming,
} from '../../api/ontos-search/staff-timing.ts';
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

/**
 * The release seam of a scenario; without releases of its own, no other read ever gated anything. A
 * scenario may replace the page read itself, to answer what a broken one would.
 */
type ReleaseDouble = Pick<ReleasedSearchPathsService, 'governed'> &
  Partial<Pick<ReleasedSearchPathsService, 'gatesOf' | 'otherReadGates'>>;

const NO_OTHER_READS: OtherReadGates = { everyField: false, paths: [] };

const currentFieldPaths: ReleaseDouble = {
  governed: (_parent, groups) => Effect.succeed(groups),
  otherReadGates: () => Effect.succeed(NO_OTHER_READS),
};

/** What a world counted of the release history: one per statement the production seam would send. */
interface ReleaseCounts {
  releaseReads: number;
}

/** The other-read gates of a scenario's double, or the none its absent answer stands for. */
const otherReadsOf = (double: ReleaseDouble) => double.otherReadGates ?? (() => Effect.succeed(NO_OTHER_READS));

/** A unit's own governed read: its groups, or the refusal of a publication whose paths cannot be read. */
const governedOrUnknown = (double: ReleaseDouble, { groups, unit }: ReleasedSearchUnit) =>
  double.governed(unit.parentKey, groups).pipe(
    Effect.map((governed) => ({ governed, kind: 'governed' as const })),
    Effect.catchIf(
      (error) => error.unknownFieldMapping === true,
      (refusal) => Effect.succeed({ kind: 'unknown' as const, refusal }),
    ),
  );

/**
 * The page read over a scenario's own per-unit answers, as the production seam reads: ONE statement of
 * the page's own gates, then ONE of the other reads of the units whose own history could be read. Any
 * other failure refuses the whole page; a unit the read was not asked about is refused, never open.
 */
const pageOfReleases = (counts: ReleaseCounts, double: ReleaseDouble) =>
  Effect.fnUntraced(function* readPage(units: readonly ReleasedSearchUnit[]) {
    counts.releaseReads += units.length === 0 ? 0 : 1;
    const own = yield* Effect.forEach(
      units,
      (asked) => governedOrUnknown(double, asked).pipe(Effect.map((answer) => [asked, answer] as const)),
      { concurrency: 1 },
    );
    const known = own.flatMap(([asked, answer]) =>
      answer.kind === 'governed' ? [[asked, answer.governed] as const] : [],
    );
    counts.releaseReads += known.length === 0 ? 0 : 1;
    const gates = new Map(
      yield* Effect.forEach(
        known,
        ([asked, governed]) =>
          otherReadsOf(double)(asked.unit).pipe(
            Effect.map((otherReads): readonly [ReleasedSearchUnit, ReleasedSearchUnitGates] => [
              asked,
              { governed, otherReads },
            ]),
          ),
        { concurrency: 1 },
      ),
    );
    const unknown = new Map(
      own.flatMap(([asked, answer]) => (answer.kind === 'unknown' ? [[asked, answer.refusal] as const] : [])),
    );
    const answerOf: ReleasedSearchGates = (asked) => {
      const answer = gates.get(asked);
      return answer === undefined
        ? Effect.fail(unknown.get(asked) ?? accessDecisionUnavailable('The page read was not asked about this unit'))
        : Effect.succeed(answer);
    };
    return answerOf;
  });

/** The release seam over a scenario's own per-unit answers, counting the statements the production seam sends. */
const releaseSeam = (
  counts: ReleaseCounts,
  doubleOf: () => ReleaseDouble = () => currentFieldPaths,
): ReleasedSearchPathsService => ({
  gatesOf: (units, transaction) =>
    Effect.suspend(() => {
      const double = doubleOf();
      return double.gatesOf === undefined ? pageOfReleases(counts, double)(units) : double.gatesOf(units, transaction);
    }),
  governed: (parent, groups, transaction) =>
    Effect.suspend(() => {
      counts.releaseReads += 1;
      return doubleOf().governed(parent, groups, transaction);
    }),
  otherReadGates: (unit, _transaction) =>
    Effect.suspend(() => {
      counts.releaseReads += 1;
      return otherReadsOf(doubleOf())(unit);
    }),
});

/** What a scenario replaces in the recording world: the gate, the catalog, the module states or Core's page. */
interface WorldOptions {
  readonly access?: Pick<AccessDecisionService, 'listMany'>;
  readonly catalog?: OntosSearchAdmissionDependencies['catalog'];
  readonly moduleStates?: ModuleStates;
  readonly queryReferencePage?: CoreSearchStaffCorpusService['queryReferencePage'];
  readonly releasedFieldPaths?: ReleaseDouble;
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
  const counts = { accessDecisions: 0, moduleStateStatements: 0, pageStatements: 0, releaseReads: 0 };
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
    releasedFieldPaths: releaseSeam(counts, () => options.releasedFieldPaths ?? currentFieldPaths),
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
    expect(world.counts).toEqual({
      accessDecisions: 1,
      moduleStateStatements: 1,
      pageStatements: 1,
      // ONE statement pair for the page's release history, whatever the unit count.
      releaseReads: 2,
    });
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

it.effect('one admission reads the release history once for its whole page, never once per unit', () =>
  Effect.gen(function* oneReleaseReadPerPage() {
    const store = yield* staffCorpus;
    const unitsAsked = (world: ReturnType<typeof recordingWorld>) =>
      new Set(world.gate.askedLists.map(({ carrier }) => carrier.accessDeclaration?.key ?? '')).size;
    const twoUnits = recordingWorld(store, allowedLists);
    yield* discover(twoUnits, scope, QUERY);
    const threeUnits = recordingWorld(store, allowedLists, { catalog: tenantScopedCatalog });
    yield* discover(threeUnits, scope, QUERY);
    // The second catalog indexes one more unit, and asks the gate about more distinct list reads.
    expect(unitsAsked(threeUnits)).toBeGreaterThan(unitsAsked(twoUnits));
    // Yet each admission reads the release history in the same TWO statements: own gates, other reads.
    expect([twoUnits.counts.releaseReads, threeUnits.counts.releaseReads]).toEqual([2, 2]);
    expect(twoUnits.counts).toEqual({
      accessDecisions: 1,
      moduleStateStatements: 1,
      pageStatements: 1,
      releaseReads: 2,
    });
    expect(threeUnits.counts).toEqual({
      accessDecisions: 1,
      moduleStateStatements: 1,
      pageStatements: 1,
      releaseReads: 2,
    });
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
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1, releaseReads: 2 });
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
    expect(world.counts).toEqual({ accessDecisions: 0, moduleStateStatements: 1, pageStatements: 0, releaseReads: 2 });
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
    expect(world.counts).toEqual({ accessDecisions: 0, moduleStateStatements: 0, pageStatements: 0, releaseReads: 0 });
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
    expect(companyWorld.counts).toEqual({
      accessDecisions: 1,
      moduleStateStatements: 1,
      pageStatements: 1,
      releaseReads: 2,
    });
    // A refused tenant-wide decision shows no entry without a company.
    const deniedWorld = recordingWorld(
      store,
      { [CATALOG_LIST]: { outcome: 'ALLOWED' }, [PARTY_LIST]: { outcome: 'ALLOWED', predicate: assignedToMe } },
      { catalog: tenantScopedCatalog },
    );
    expect(hitIds((yield* discover(deniedWorld, scope, QUERY)).results)).toEqual(['party-mine', 'product-visible']);
  }),
);

const NO_COST = { accessDecisions: 0, moduleStateStatements: 0, pageStatements: 0, releaseReads: 0 };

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
    expect(world.counts).toEqual({
      accessDecisions: 5,
      moduleStateStatements: 5,
      pageStatements: 5,
      releaseReads: 10,
    });
  }),
);

it.effect('an access answer Core Access cannot give makes the discovery unavailable, never an empty success', () =>
  Effect.gen(function* unavailableAccessFailsClosed() {
    const store = yield* staffCorpus;
    const world = recordingWorld(store, { ...allowedLists, [CATALOG_LIST]: { outcome: 'UNAVAILABLE' } });
    const failure = yield* discover(world, scope, QUERY).pipe(Effect.flip);
    expect(Schema.is(ShellProviderUnavailableError)(failure)).toBe(true);
    expect(world.counts).toEqual({
      accessDecisions: 1,
      moduleStateStatements: 1,
      pageStatements: 0,
      releaseReads: 2,
    });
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

const publishedPartyGroup = (path: string) => ({
  ...identityGroup,
  fields: [path] as const,
  key: CapabilityKeySchema.make(PARTY_IDENTITY),
  modes: ['run'] as const,
  parentKey: CapabilityKeySchema.make(PARTY_LIST),
  searchAliasesRecorded: true as const,
});

/** The report of the Party unit withheld for what its released history cannot prove. */
const partyWithheld = (reason: string) => ({
  moduleId: PARTY,
  reason,
  resourceType: PARTY_TYPE,
  state: 'blocked' as const,
});

const releasedPartyFields = (path: string): ReleaseDouble => ({
  governed: (parent, groups) =>
    Effect.succeed(parent === PARTY_LIST ? governedFieldGroups(parent, groups, [publishedPartyGroup(path)]) : groups),
});

it.effect('a Party name still governed by the release stays out of matches, counts and suggestions after deploy', () =>
  Effect.gen(function* droppedFieldGate() {
    const world = recordingWorld(yield* staffCorpus, allowedLists, {
      releasedFieldPaths: releasedPartyFields('name'),
    });
    const answer = yield* discover(world, scope, QUERY);
    expect(hitIds(answer.results)).toEqual(['product-visible']);
    expect(answer.total).toBe(1);
    expect((yield* discover(world, scope, 'novak')).total).toBe(0);
    expect((yield* world.search.suggest({ now, scope }, 'nova')).suggestions).toEqual([]);
  }),
);

it.effect('a gate covering an exact identifier excludes only that unit from the searchable population', () =>
  Effect.gen(function* governedIdentifier() {
    const world = recordingWorld(yield* staffCorpus, allowedLists, {
      releasedFieldPaths: releasedPartyFields('code'),
    });
    const answer = yield* discover(world, scope, QUERY);
    expect(hitIds(answer.results)).toEqual(['product-visible']);
    expect(answer.total).toBe(1);
    expect(answer.reports).toEqual([partyWithheld(UNISOLATED_FIELD_GATES)]);
  }),
);

it.effect('an unknown legacy mapping excludes only the affected unit before retrieval', () =>
  Effect.gen(function* unknownLegacyPaths() {
    const world = recordingWorld(yield* staffCorpus, allowedLists, {
      releasedFieldPaths: {
        governed: (parent, groups) =>
          parent === PARTY_LIST ? Effect.fail(unknownReleasedFieldPaths()) : Effect.succeed(groups),
      },
    });
    const answer = yield* discover(world, scope, QUERY);
    expect(hitIds(answer.results)).toEqual(['product-visible']);
    expect(answer.total).toBe(1);
    expect((yield* world.search.suggest({ now, scope }, 'nova')).suggestions).toEqual([]);
    expect(answer.partial).toBe(true);
    expect(answer.reports).toEqual([partyWithheld(UNKNOWN_FIELD_PATHS)]);
  }),
);

it.effect('a release lookup failure makes discovery unavailable without querying the corpus', () =>
  Effect.gen(function* unavailableRelease() {
    const world = recordingWorld(yield* staffCorpus, allowedLists, {
      releasedFieldPaths: { governed: () => Effect.fail(accessDecisionUnavailable('catalog unavailable')) },
    });
    const failure = yield* discover(world, scope, QUERY).pipe(Effect.flip);
    expect(Schema.is(ShellProviderUnavailableError)(failure)).toBe(true);
    expect(failure).toMatchObject({ cause: { kind: 'AccessDecisionUnavailable' } });
    expect(world.counts.pageStatements).toBe(0);
  }),
);

/** A page read that answers only the unit of this list read, as a read missing another unit's rows would. */
const answeredOnly =
  (parentKey: string): ReleasedSearchGates =>
  ({ groups, unit }) =>
    unit.parentKey === parentKey
      ? Effect.succeed({ governed: groups, otherReads: NO_OTHER_READS })
      : Effect.fail(accessDecisionUnavailable('The release rows do not match the questions they answer'));

it.effect('a page read that cannot answer one unit refuses the discovery as a failed read does', () =>
  Effect.gen(function* unansweredUnit() {
    const world = recordingWorld(yield* staffCorpus, allowedLists, {
      releasedFieldPaths: {
        ...currentFieldPaths,
        gatesOf: () => Effect.succeed(answeredOnly(CATALOG_LIST)),
      },
    });
    const failure = yield* discover(world, scope, QUERY).pipe(Effect.flip);
    // Never a unit searched without its gates, nor one silently withheld: the same refusal, before any page.
    expect(Schema.is(ShellProviderUnavailableError)(failure)).toBe(true);
    expect(failure).toMatchObject({ cause: { kind: 'AccessDecisionUnavailable' } });
    expect(world.counts).toEqual({ accessDecisions: 0, moduleStateStatements: 1, pageStatements: 0, releaseReads: 0 });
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
    expect(world.counts).toEqual({ accessDecisions: 0, moduleStateStatements: 1, pageStatements: 0, releaseReads: 0 });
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
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1, releaseReads: 2 });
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

it.effect('a declared field group ending in .pending-release remains grantable', () =>
  Effect.gen(function* legitimateSuffix() {
    const key = `${PARTY_IDENTITY}.pending-release`;
    const group = { ...identityGroup, key: AccessKeySchema.make(key) };
    const slots: Slots = new Map([[PARTY, [registrationOf(partyUnit, PARTY_LIST, INDEXED_DECLARATION, [group])]]]);
    const world = recordingWorld(
      yield* corpusOf(slots, [partyUnit], PAGE_ENTRIES),
      { ...allowedLists, [key]: { outcome: 'ALLOWED' } },
      { catalog: installedCatalogOf(installedModules.slice(0, 2), slots) },
    );
    expect((yield* discover(world, scope, 'smlouva')).total).toBe(25);
  }),
);

it.effect('Party search rechecks release and actor on every admission before matching or exposing a title', () =>
  Effect.gen(function* adoptedTitle() {
    const store = yield* pagedCorpus;
    const allowed = { ...allowedLists, [PARTY_IDENTITY]: { outcome: 'ALLOWED' } } as const;
    // The deployed group now protects the title. Holding its old meaning cannot match the new name.
    const before = recordingWorld(store, allowed, {
      catalog: gatedCatalog,
      releasedFieldPaths: releasedPartyFields('old'),
    });
    expect((yield* discover(before, scope, 'smlouva')).total).toBe(0);
    const safe = yield* discover(before, scope, QUERY);
    expect(safe.total).toBe(25);
    expect(safe.results.every(({ title }) => title === undefined)).toBe(true);
    const published = { catalog: gatedCatalog, releasedFieldPaths: releasedPartyFields('name') };
    const pending = recordingWorld(store, allowedLists, published);
    expect((yield* discover(pending, scope, 'smlouva')).total).toBe(0);
    const adopted = recordingWorld(store, allowed, published);
    expect((yield* discover(adopted, scope, 'smlouva')).total).toBe(25);
    const revoked = recordingWorld(store, { ...allowed, [PARTY_IDENTITY]: { outcome: 'DENIED' } }, published);
    expect((yield* revoked.search.suggest({ now, scope }, 'smlou')).suggestions).toEqual([]);
  }),
);

it.effect('an explicit title alias requires the whole group including its pending paths', () =>
  Effect.gen(function* pendingAlias() {
    const group = { ...identityGroup, fields: ['old', 'new'] };
    const slots: Slots = new Map([[PARTY, [registrationOf(partyUnit, PARTY_LIST, INDEXED_DECLARATION, [group])]]]);
    const world = recordingWorld(
      yield* corpusOf(slots, [partyUnit], PAGE_ENTRIES),
      { ...allowedLists, [PARTY_IDENTITY]: { outcome: 'ALLOWED' } },
      {
        catalog: installedCatalogOf(installedModules.slice(0, 2), slots),
        releasedFieldPaths: releasedPartyFields('old'),
      },
    );
    expect((yield* discover(world, scope, 'smlouva')).total).toBe(0);
    expect((yield* discover(world, scope, QUERY)).total).toBe(25);
  }),
);

it.effect('an old pin can still match the original Party name without gaining its newly gated place', () =>
  Effect.gen(function* pinnedPartyName() {
    const allowed = makeTestAccessDecision({ answers: { ...allowedLists, [PARTY_IDENTITY]: { outcome: 'ALLOWED' } } });
    const denied = makeTestAccessDecision({ answers: {} });
    const world = recordingWorld(
      yield* pagedCorpus,
      {},
      {
        access: {
          listMany: (inputs) =>
            Effect.forEach(
              inputs,
              (input) => {
                const group = input.carrier.accessDeclaration;
                const held = !Schema.is(AccessFieldGroupSchema)(group) || group.fields.every((path) => path === 'name');
                return (held ? allowed : denied).listMany([input]);
              },
              { concurrency: 1 },
            ).pipe(Effect.map((answers) => answers.flat())),
        },
        catalog: gatedCatalog,
        releasedFieldPaths: {
          governed: () => Effect.succeed([{ ...identityGroup, fields: ['name', 'place'] }]),
        },
      },
    );
    expect((yield* discover(world, scope, 'smlouva')).total).toBe(25);
    expect((yield* discover(world, scope, QUERY)).total).toBe(0);
  }),
);

it.effect('retiring paths of the same group over two releases keeps unrelated Party fields usable', () =>
  Effect.gen(function* retiredAcrossReleases() {
    const store = yield* corpusOf(registrations, [partyUnit, productUnit], PAGE_ENTRIES);
    const world = recordingWorld(store, allowedLists, {
      releasedFieldPaths: {
        governed: (parent, groups) =>
          Effect.succeed(
            parent === PARTY_LIST
              ? ['name', 'old'].flatMap((path) => governedFieldGroups(parent, [], [publishedPartyGroup(path)]))
              : groups,
          ),
      },
    });
    const answer = yield* discover(world, scope, QUERY);
    expect(answer.total).toBe(25);
    expect(answer.results.every(({ title }) => title === undefined)).toBe(true);
    expect((yield* discover(world, scope, 'smlouva')).total).toBe(0);
  }),
);

it.effect('a removed field gate over a secondary class prevents inferring a Party from its place', () =>
  Effect.gen(function* governedPlace() {
    const store = yield* corpusOf(registrations, [partyUnit, productUnit], PAGE_ENTRIES);
    const world = recordingWorld(store, allowedLists, { releasedFieldPaths: releasedPartyFields('place') });
    expect((yield* discover(world, scope, QUERY)).total).toBe(0);
    expect((yield* discover(world, scope, 'smlouva')).total).toBe(25);
  }),
);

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
      expect(companyOnly.counts).toEqual({
        accessDecisions: 1,
        moduleStateStatements: 1,
        pageStatements: 1,
        releaseReads: 2,
      });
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
    expect(world.counts).toEqual({ accessDecisions: 1, moduleStateStatements: 1, pageStatements: 1, releaseReads: 2 });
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
 * generation and global publication and refuses settlement if either changes; the governed read is the module's own `{ run }` read.
 */
/** What a fast path world records and lets a test change between searches. */
interface FastWorldState {
  answers: GateAnswers;
  decisions: number;
  readonly evidence: StaffSearchEvidenceRow[];
  generation: number;
  /** Core pages and suggestions read, warm or cold. */
  pages: number;
  /** Release statements the admission sent: two per page, whatever the unit count. */
  releaseReads: number;
  /** Warm evidence settlements attempted, refused ones included. */
  settles: number;
}

type GateAnswers = NonNullable<NonNullable<Parameters<typeof makeTestAccessDecision>[0]>['answers']>;

/** The runtime's own answer to an aborted transaction is a retryable unavailable read. */
const unavailableRead = () => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'aborted' });

const fastWorld = (
  store: InMemoryCoreSearchStaffCorpus,
  revision: string,
  catalog: OntosSearchAdmissionDependencies['catalog'] = installedCatalog,
) => {
  const evidence: StaffSearchEvidenceRow[] = [];
  const state: FastWorldState = {
    answers: allowedLists,
    decisions: 0,
    evidence,
    generation: 1,
    pages: 0,
    releaseReads: 0,
    settles: 0,
  };
  let release: ReleaseDouble = currentFieldPaths;
  let publication = 0;
  const digest = () => `${state.generation}:${publication}`;
  const access: Pick<AccessDecisionService, 'listMany'> = {
    listMany: (input) =>
      Effect.suspend(() => {
        state.decisions += 1;
        return makeTestAccessDecision({ answers: state.answers }).listMany(input);
      }),
  };
  const admission = makeOntosSearchAdmission({
    access,
    catalog,
    moduleStates: allActive,
    release: ontosSearchRelease,
    releasedFieldPaths: releaseSeam(state, () => release),
  });
  const pages = makeOntosSearchPages({
    forTenant: () =>
      Effect.sync(() => {
        state.pages += 1;
        return store;
      }),
  });
  const fence: OntosSearchAccessFence = {
    read: () =>
      Effect.sync(() => ({
        digest: digest(),
        nextEdge: Option.none(),
        observedAt: DateTime.fromDateUnsafe(now),
        ready: true,
      })),
    settle: ({ basis, row }) =>
      Effect.suspend(() => {
        state.settles += 1;
        return basis.digest === digest()
          ? Effect.sync(() => {
              state.evidence.push(row);
            })
          : Effect.fail(new StaffAccessFenceRefused({ reason: 'moved' }));
      }),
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
    publish: (next: Pick<ReleaseDouble, 'governed'>) => {
      release = next;
      publication += 1;
    },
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
    // Kept: the warm searches asked the engine nothing, read no release and wrote one evidence row each.
    expect(world.state.decisions).toBe(1);
    expect(world.state.releaseReads).toBe(2);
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

/* The staff search timing line ------------------------------------------------------------------ */

/** Captures the staff timing lines a test's searches write: their annotations only. */
const timingLines = () => {
  const lines: ReturnType<typeof Logger.formatStructured.log>['annotations'][] = [];
  const logger = Logger.make((options) => {
    const { annotations, message } = Logger.formatStructured.log(options);
    if (message === STAFF_SEARCH_TIMING_MESSAGE) {
      lines.push(annotations);
    }
  });
  return { capture: Effect.provideService(Logger.CurrentLoggers, new Set([logger])), lines };
};
type TimingLine = ReturnType<typeof timingLines>['lines'][number];

const FIXED_TIMING_KEYS = new Set([
  'correlationId',
  'memo',
  'memoKept',
  'missReason',
  'operation',
  'outcome',
  'pid',
  'spanOverflow',
  'sqlSlowestPhase',
]);
const MEASUREMENT_KEY = /^[a-z][A-Za-z]*(?:Millis|SqlTrips|SpicedbCalls|Transactions|Connects|Trips|Calls)$/u;
const TimingValue = Schema.Union([
  Schema.Number,
  Schema.Boolean,
  StaffSearchMemoSchema,
  StaffSearchMemoKeptSchema,
  StaffSearchMissReasonSchema,
  StaffSearchOperationSchema,
  StaffSearchOutcomeSchema,
  StaffSearchPhaseSchema,
  Schema.String.check(Schema.isUUID(), Schema.isLowercased()),
]);

/** A line holds only its fixed words, numbers and a canonical correlation id: nothing a caller typed or reads. */
const expectPrivateLine = (line: TimingLine, privateValues: readonly string[]) => {
  for (const [key, value] of Object.entries(line)) {
    expect(FIXED_TIMING_KEYS.has(key) || MEASUREMENT_KEY.test(key)).toBe(true);
    expect(Schema.is(TimingValue)(value)).toBe(true);
  }
  const json = JSON.stringify(line);
  for (const value of privateValues) {
    expect(json).not.toContain(value);
  }
};

const PRIVATE_VALUES = [QUERY, 'kanc', 'Kancelář', 'Novák', me, colleague, tenantId, firstEntity];

it.effect('every staff search and suggestion writes one timing line with its memo outcome and nothing private', () =>
  Effect.gen(function* timingLine() {
    const store = yield* staffCorpus;
    const { revision } = (yield* installedCatalog).composition;
    const world = fastWorld(store, revision);
    const { capture, lines } = timingLines();
    const first = yield* world.search({ query: QUERY }).pipe(capture);
    const second = yield* world.search({ query: QUERY }).pipe(capture);
    const hints = yield* world.search({ purpose: 'suggestions', query: 'kanc' }).pipe(capture);
    world.state.generation += 1;
    const afterMove = yield* world.search({ query: QUERY }).pipe(capture);

    expect(lines).toHaveLength(4);
    const [cold, warm, suggestion, moved] = lines;
    expect(cold).toMatchObject({
      memo: 'miss',
      memoKept: 'kept',
      missReason: 'absent',
      operation: 'full',
      outcome: 'answered',
      pid: process.pid,
    });
    expect(warm).toMatchObject({ memo: 'hit', operation: 'full', outcome: 'answered' });
    expect(suggestion).toMatchObject({ memo: 'hit', operation: 'suggestions', outcome: 'answered' });
    expect(moved).toMatchObject({ memo: 'miss', memoKept: 'kept', missReason: 'moved', operation: 'full' });
    for (const hit of [warm, suggestion]) {
      expect(hit).not.toHaveProperty('missReason');
      expect(hit).not.toHaveProperty('memoKept');
      expect(hit).not.toHaveProperty('coldMillis');
    }
    // The cold line names every phase of the governed admission; the warm one its page and its settlement.
    expect(Object.keys(cold ?? {})).toEqual(
      expect.arrayContaining([
        'accessDecisionMillis',
        'admissionMillis',
        'admissionTransactionMillis',
        'coldMillis',
        'fenceReadMillis',
        'moduleStatesMillis',
        'pageMillis',
        'releasedPathsMillis',
        'totalMillis',
      ]),
    );
    expect(cold).not.toHaveProperty('warmMillis');
    expect(Object.keys(warm ?? {})).toEqual(expect.arrayContaining(['pageMillis', 'warmMillis', 'warmSettleMillis']));
    expect(Object.keys(suggestion ?? {})).toEqual(expect.arrayContaining(['suggestionsMillis', 'warmMillis']));
    // A moved fence: the warm attempt, then the cold read, both measured on the one line.
    expect(Object.keys(moved ?? {})).toEqual(expect.arrayContaining(['coldMillis', 'warmMillis', 'warmSettleMillis']));
    for (const line of lines) {
      // The world's correlation ids are not canonical UUIDs: the line keeps none of them.
      expect(line).not.toHaveProperty('correlationId');
      expectPrivateLine(line, PRIVATE_VALUES);
    }
    // No timing reaches an answer.
    for (const result of [first, second, hints, afterMove]) {
      const json = JSON.stringify(result);
      for (const field of ['Millis', 'memo', 'pid', 'SqlTrips', 'outcome']) {
        expect(json).not.toContain(field);
      }
    }
    expect(second).toEqual(yield* world.cold({ query: QUERY }));
  }),
);

it.effect('a memo this process already sees ended runs cold without a warm page or settlement', () =>
  Effect.gen(function* endedMemo() {
    const store = yield* staffCorpus;
    const { revision } = (yield* installedCatalog).composition;
    const world = fastWorld(store, revision);
    const { capture, lines } = timingLines();
    yield* world.search({ query: QUERY });
    yield* world.search({ query: QUERY });
    expect(world.state).toMatchObject({ decisions: 1, pages: 2, settles: 1 });

    // The memo's lifetime (15 minutes from the fence observed before its admission) has passed.
    yield* TestClock.setTime(now.getTime() + Duration.toMillis(Duration.minutes(15)));
    const ended = yield* world.search({ query: QUERY }).pipe(capture);
    // Before: a warm page and a refused settlement, then the cold read (4 pages, 2 settles). Now only the cold read.
    expect(world.state).toMatchObject({ decisions: 2, pages: 3, settles: 1 });
    expect(ended).toEqual(yield* world.cold({ query: QUERY }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ memo: 'miss', memoKept: 'kept', missReason: 'ended' });
    expect(lines[0]).not.toHaveProperty('warmMillis');
  }),
);

const sqlStatement = (text: string, millis: number) =>
  TestClock.adjust(millis).pipe(
    Effect.withSpan('postgresql', {
      attributes: { 'db.query.text': text, 'db.system.name': 'postgresql' },
      kind: 'client',
    }),
  );
const sqlControl = (operation: string, millis: number) =>
  TestClock.adjust(millis).pipe(
    Effect.withSpan(operation, {
      attributes: { 'db.operation.name': operation, 'db.system.name': 'postgresql' },
      kind: 'client',
    }),
  );

it.effect('the timing line counts SQL round trips, commits and SpiceDB calls in the phase that made them', () =>
  Effect.gen(function* phaseWork() {
    const { capture, lines } = timingLines();
    const page = Effect.all([
      sqlControl('BEGIN', 1),
      sqlStatement(`select hits where text = '${QUERY}'`, 40),
      sqlControl('COMMIT', 2),
    ]).pipe(Effect.withSpan('sql.transaction'), Effect.withSpan('OntosSearch.page'));
    const decision = TestClock.adjust(7).pipe(
      Effect.withSpan('SpiceDB.checkBulkPermissions', { kind: 'client' }),
      Effect.withSpan('OntosSearch.decideUnits'),
    );
    const correlationId = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
    const answer = yield* Effect.all([decision, page, sqlStatement('select 1', 3)]).pipe(
      Effect.as({ title: 'Kancelář Novák' }),
      withStaffSearchTiming({ correlationId }, 'full'),
      capture,
    );
    expect(answer).toEqual({ title: 'Kancelář Novák' });
    yield* Effect.void.pipe(withStaffSearchTiming({ correlationId: 'missing' }, 'suggestions'), capture);
    expect(lines).toEqual([
      {
        accessDecisionMillis: 7,
        accessDecisionSpicedbCalls: 1,
        correlationId,
        operation: 'full',
        otherSqlTrips: 1,
        outcome: 'answered',
        pageCommitMillis: 2,
        pageMillis: 43,
        pageSqlTrips: 3,
        pid: process.pid,
        spicedbCalls: 1,
        spicedbMillis: 7,
        sqlMillis: 46,
        sqlSlowestMillis: 40,
        sqlSlowestPhase: 'page',
        sqlTransactions: 1,
        sqlTrips: 4,
        totalMillis: 53,
      },
      { operation: 'suggestions', outcome: 'answered', pid: process.pid, totalMillis: 0 },
    ]);
    for (const line of lines) {
      expectPrivateLine(line, [QUERY, 'Kancelář', 'Novák', 'select']);
    }
  }),
);

it.effect('a failed search still writes its line, and a failing logger changes no answer', () =>
  Effect.gen(function* failedSearch() {
    const { capture, lines } = timingLines();
    const failure = unavailableRead();
    const observe = withStaffSearchTiming({ correlationId: 'missing' }, 'full');
    expect(yield* Effect.fail(failure).pipe(observe, capture, Effect.flip)).toBe(failure);
    expect(lines).toEqual([{ operation: 'full', outcome: 'failed', pid: process.pid, totalMillis: 0 }]);
    const broken = Effect.provideService(
      Logger.CurrentLoggers,
      new Set([
        Logger.make(() => {
          throw new Error('unavailable logger');
        }),
      ]),
    );
    expect(yield* Effect.succeed(42).pipe(observe, broken)).toBe(42);
    expect(yield* Effect.fail(failure).pipe(observe, broken, Effect.flip)).toBe(failure);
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

/* ------------------------------------------------------------------------------------------------ */
/* Search aliases across releases: a registration change never drops a released gate (#2251 C1)     */
/* ------------------------------------------------------------------------------------------------ */

/** The identity group governs `privateName`; the unit's title `name` is derived from it. */
const privateNameGroup = { ...identityGroup, fields: ['privateName'] as const };

/** The registration after its title gate was removed: the group is still declared, no field names it. */
const unlinkedSlots: Slots = new Map([
  [
    PARTY,
    [
      {
        ...registrationOf(partyUnit, PARTY_LIST, INDEXED_DECLARATION, [privateNameGroup]),
        listRead: {
          accessDeclaration: listDeclaration(PARTY_LIST),
          accessFieldGroups: [privateNameGroup],
          fieldGates: [
            { field: 'name', gates: [] },
            { field: 'place', gates: [] },
            { field: 'code', gates: [] },
          ],
          readKey: PARTY_LIST,
        },
      },
    ],
  ],
]);
const unlinkedCatalog = installedCatalogOf(installedModules.slice(0, 2), unlinkedSlots);
/** The index still holds the protected values as titles. */
const unlinkedCorpus = corpusOf(unlinkedSlots, [partyUnit], PAGE_ENTRIES);

/** A release published before alias bindings were recorded: it names field paths only. */
const unrecordedRelease: ReleaseDouble = {
  governed: (parent, groups) => {
    const { searchAliasesRecorded: _recorded, ...legacy } = publishedPartyGroup('privateName');
    return Effect.succeed(parent === PARTY_LIST ? governedFieldGroups(parent, groups, [legacy]) : groups);
  },
};

it.effect('a title alias whose gate the registration dropped is never matched, counted, suggested or ranked', () =>
  Effect.gen(function* droppedAliasGate() {
    const world = recordingWorld(yield* unlinkedCorpus, allowedLists, {
      catalog: unlinkedCatalog,
      releasedFieldPaths: unrecordedRelease,
    });
    const byTitle = yield* discover(world, scope, 'smlouva');
    expect({ results: byTitle.results, total: byTitle.total }).toEqual({ results: [], total: 0 });
    // The missing coverage is stated, never answered as a complete empty result.
    expect(byTitle.partial).toBe(true);
    expect(byTitle.reports).toEqual([partyWithheld(UNRECORDED_SEARCH_ALIASES)]);
    expect((yield* world.search.suggest({ now, scope }, 'smlou')).suggestions).toEqual([]);
    // Nothing of the unit is matched by its other fields either, so no hit order can reveal the title.
    const byPlace = yield* discover(world, scope, QUERY);
    expect(byPlace.results.every(({ title }) => title === undefined)).toBe(true);
    expect(
      (yield* world.search.suggest({ now, scope }, 'kanc')).suggestions.filter(({ title }) => title !== undefined),
    ).toEqual([]);
  }),
);

it.effect('a unit withheld for unrecorded aliases is reported to nobody who cannot list its records', () =>
  Effect.gen(function* withheldUnitStaysUndisclosed() {
    const world = recordingWorld(
      yield* unlinkedCorpus,
      { [CATALOG_LIST]: { outcome: 'ALLOWED' } },
      { catalog: unlinkedCatalog, releasedFieldPaths: unrecordedRelease },
    );
    const answer = yield* discover(world, scope, 'smlouva');
    expect({ partial: answer.partial, reports: answer.reports }).toEqual({ partial: false, reports: [] });
  }),
);

/** The same release as the current builder publishes it: it attests that `fields` name every alias. */
const recordedRelease = (...paths: readonly [string, ...string[]]): ReleaseDouble => ({
  governed: (parent, groups) =>
    Effect.succeed(
      parent === PARTY_LIST
        ? governedFieldGroups(parent, groups, [{ ...publishedPartyGroup(paths[0]), fields: paths }])
        : groups,
    ),
});

const identityHeld = { ...allowedLists, [PARTY_IDENTITY]: { outcome: 'ALLOWED' } } as const;
const identityRevoked = { ...allowedLists, [PARTY_IDENTITY]: { outcome: 'DENIED' } } as const;

/** What a query answers as a title search, a count, a typeahead and the order of the place hits. */
const disclosureOf = (world: ReturnType<typeof recordingWorld>) =>
  Effect.gen(function* disclosure() {
    const byTitle = yield* discover(world, scope, 'smlouva');
    const byPlace = yield* discover(world, scope, QUERY);
    return {
      placeOrder: byPlace.results.map(({ ref }) => ref.resourceId),
      shownTitles: byPlace.results.filter(({ title }) => title !== undefined).length,
      suggestions: (yield* world.search.suggest({ now, scope }, 'smlou')).suggestions.length,
      titleMatches: byTitle.total,
    };
  });

const aliasGroup = { ...identityGroup, fields: ['privateName', 'name'] as const };
const aliasSlots: Slots = new Map([
  [PARTY, [registrationOf(partyUnit, PARTY_LIST, INDEXED_DECLARATION, [aliasGroup])]],
]);

it.effect('publication fences warm titles, suggestions and counts before tenant adoption', () =>
  Effect.gen(function* publicationBeforeAdoption() {
    const { revision } = (yield* unlinkedCatalog).composition;
    const world = fastWorld(yield* unlinkedCorpus, revision, unlinkedCatalog);
    world.publish(recordedRelease('privateName'));
    const hints = { purpose: 'suggestions', query: 'smlou' } as const;
    expect(yield* world.search({ query: 'smlouva' })).toMatchObject({ total: 25 });
    expect(resultsOf(yield* world.search(hints)).length).toBeGreaterThan(0);
    expect(world.state.decisions).toBe(1);
    const evidence = world.state.evidence.length;
    world.publish(recordedRelease('privateName', 'name'));
    expect(yield* world.search(hints)).toEqual({ suggestions: [] });
    expect(world.state.evidence).toHaveLength(evidence);
    expect(world.state.decisions).toBeGreaterThan(1);
    expect(yield* world.search({ query: 'smlouva' })).toMatchObject({ results: [], total: 0 });
    const place = resultsOf(yield* world.search({ query: QUERY }));
    expect(place.length).toBeGreaterThan(0);
    expect(place.every(({ title }) => title === undefined)).toBe(true);
    expect(world.state.generation).toBe(1);
  }),
);

it.effect('a recorded alias stays gated before publication and after revocation when the deploy drops its gate', () =>
  Effect.gen(function* recordedAlias() {
    const store = yield* unlinkedCorpus;
    const release = recordedRelease('privateName', 'name');
    const world = (answers: Readonly<Record<string, TestGateAnswer>>) =>
      recordingWorld(store, answers, { catalog: unlinkedCatalog, releasedFieldPaths: release });
    // The deploy no longer names `name` anywhere; the release that did is still the published one.
    for (const answers of [allowedLists, identityRevoked]) {
      expect(yield* disclosureOf(world(answers))).toMatchObject({ shownTitles: 0, suggestions: 0, titleMatches: 0 });
    }
    expect((yield* disclosureOf(world(identityHeld))).titleMatches).toBe(25);
  }),
);

it.effect('an alias the deploy adds stays dark until published, then needs the holder’s own adoption', () =>
  Effect.gen(function* newAlias() {
    const store = yield* corpusOf(aliasSlots, [partyUnit], PAGE_ENTRIES);
    const catalog = installedCatalogOf(installedModules.slice(0, 2), aliasSlots);
    const unpublished = recordingWorld(store, identityHeld, {
      catalog,
      releasedFieldPaths: recordedRelease('privateName'),
    });
    expect(yield* disclosureOf(unpublished)).toMatchObject({ shownTitles: 0, suggestions: 0, titleMatches: 0 });

    // Published. A pin from before the alias holds `privateName` only, so it does not reach `name`.
    const published = { catalog, releasedFieldPaths: recordedRelease('privateName', 'name') };
    const held = makeTestAccessDecision({ answers: identityHeld });
    const lacking = makeTestAccessDecision({ answers: {} });
    const unadopted = recordingWorld(store, identityHeld, {
      ...published,
      access: {
        listMany: (inputs) =>
          Effect.forEach(
            inputs,
            (input) => {
              const group = input.carrier.accessDeclaration;
              const pinned = !Schema.is(AccessFieldGroupSchema)(group) || !group.fields.includes('name');
              return (pinned ? held : lacking).listMany([input]);
            },
            { concurrency: 1 },
          ).pipe(Effect.map((answers) => answers.flat())),
      },
    });
    expect(yield* disclosureOf(unadopted)).toMatchObject({ shownTitles: 0, suggestions: 0, titleMatches: 0 });
    expect((yield* disclosureOf(recordingWorld(store, identityHeld, published))).titleMatches).toBe(25);
    expect(yield* disclosureOf(recordingWorld(store, identityRevoked, published))).toMatchObject({
      shownTitles: 0,
      suggestions: 0,
      titleMatches: 0,
    });
  }),
);

/** The order of the place hits when the hidden titles read as `titleOf` says. */
const placeOrderUnder = (titleOf: (index: number) => string) =>
  Effect.gen(function* rankedDisclosure() {
    const written = PAGE_ENTRIES.map((spec, index) => ({ ...spec, title: titleOf(index) }));
    const store = yield* corpusOf(aliasSlots, [partyUnit], written);
    const world = recordingWorld(store, allowedLists, {
      catalog: installedCatalogOf(installedModules.slice(0, 2), aliasSlots),
      releasedFieldPaths: recordedRelease('privateName', 'name'),
    });
    return (yield* disclosureOf(world)).placeOrder;
  });

it.effect('a hidden alias title changes no order among the hits found by other fields', () =>
  Effect.gen(function* hiddenAliasRanking() {
    // A title matching the query would rank its record first if the hidden text still weighed.
    const matching = yield* placeOrderUnder((index) => (index % 2 === 0 ? `Kancelář ${index}` : `Smlouva ${index}`));
    expect(matching).toEqual(yield* placeOrderUnder((index) => `Smlouva ${index}`));
  }),
);

/** The shape of the real Party unit: the title is its one mapped field, and the gate governs it by path. */
const titleOnlySlots = (title: string, gates: readonly string[]): Slots => {
  const base = registrationOf(partyUnit, PARTY_LIST, INDEXED_DECLARATION, [identityGroup]);
  return new Map([
    [
      PARTY,
      [
        {
          ...base,
          fields: { body: [], identifiers: [], secondary: [], title },
          listRead: {
            accessDeclaration: listDeclaration(PARTY_LIST),
            accessFieldGroups: [identityGroup],
            fieldGates: [{ field: title, gates: gates.map((key) => AccessKeySchema.make(key)) }],
            readKey: PARTY_LIST,
          },
        },
      ],
    ],
  ]);
};

const titleOnlyWorld = (slots: Slots, releasedFieldPaths: ReleaseDouble) =>
  Effect.gen(function* titleOnly() {
    const store = yield* corpusOf(slots, [partyUnit], PAGE_ENTRIES);
    return recordingWorld(store, identityHeld, {
      catalog: installedCatalogOf(installedModules.slice(0, 2), slots),
      releasedFieldPaths,
    });
  });

const unrecordedName: ReleaseDouble = {
  governed: (parent, groups) => {
    const { searchAliasesRecorded: _recorded, ...legacy } = publishedPartyGroup('name');
    return Effect.succeed(parent === PARTY_LIST ? governedFieldGroups(parent, groups, [legacy]) : groups);
  },
};

it.effect('a release without alias records keeps a unit whose every mapped field its group still gates', () =>
  Effect.gen(function* upgradedPartyUnit() {
    const world = yield* titleOnlyWorld(titleOnlySlots('name', [PARTY_IDENTITY]), unrecordedName);
    expect((yield* discover(world, scope, 'smlouva')).total).toBe(25);
  }),
);

it.effect('remapping the title to an ungoverned field removes the alias only once releases record aliases', () =>
  Effect.gen(function* sanctionedRemoval() {
    const remapped = titleOnlySlots('publicLabel', []);
    const recorded = yield* titleOnlyWorld(remapped, recordedRelease('name'));
    expect((yield* discover(recorded, scope, 'smlouva')).total).toBe(25);
    // An older release cannot say that `publicLabel` was never gated by a registration alone.
    const unknown = yield* titleOnlyWorld(remapped, unrecordedName);
    expect((yield* discover(unknown, scope, 'smlouva')).total).toBe(0);
  }),
);

const PARTY_BROWSE = 'party.registry.party.browse';
const PARTY_DETAIL = 'party.registry.party.read';
type Release = Parameters<typeof governedFieldGroups>[2];

/** Releases, newest first, read by Core's own rules. */
const releaseHistory = (...releases: readonly Release[]): ReleaseDouble => ({
  governed: (parent, groups) => Effect.succeed(governedFieldGroups(parent, groups, releases[0] ?? [])),
  otherReadGates: (unit) => Effect.succeed(otherReadGates(unit, releases)),
});

const releasedRead = (key: string): Release[number] => ({
  key: CapabilityKeySchema.make(key),
  kind: 'read',
  modes: ['run'],
  placement: { group: 'staff-search', level: 'basic' },
  risk: 'sensitive',
});

/** A released field group of one read; before alias records it named its paths only. */
const releasedGroup = (parent: string, path: string, aliases: 'recorded' | 'unrecorded' = 'recorded') => {
  const { searchAliasesRecorded, ...group } = publishedPartyGroup(path);
  const entry = {
    ...group,
    key: CapabilityKeySchema.make(`${parent}.${path.replaceAll('.', '-').toLowerCase()}`),
    parentKey: CapabilityKeySchema.make(parent),
  };
  return aliases === 'recorded' ? { ...entry, searchAliasesRecorded } : entry;
};

const listedBy = (listKey: string, gates: readonly (typeof identityGroup)[] = []) => {
  const slots: Slots = new Map([[PARTY, [registrationOf(partyUnit, listKey, INDEXED_DECLARATION, gates)]]]);
  return { catalog: installedCatalogOf(installedModules.slice(0, 2), slots), slots };
};

/** What the unit listed by `listKey` answers over these releases to a caller who may list it under that read. */
const listedUnder = (
  listKey: string,
  releasedFieldPaths: ReleaseDouble,
  gates: readonly (typeof identityGroup)[] = [],
) =>
  Effect.gen(function* listedUnderEffect() {
    const { catalog, slots } = listedBy(listKey, gates);
    const store = yield* corpusOf(slots, [partyUnit], PAGE_ENTRIES);
    const answers = { ...identityHeld, [listKey]: { outcome: 'ALLOWED', predicate: assignedToMe } } as const;
    const world = recordingWorld(store, answers, { catalog, releasedFieldPaths });
    return {
      ...(yield* disclosureOf(world)),
      reports: (yield* discover(world, scope, 'smlouva')).reports,
    };
  });

const WITHHELD = {
  placeOrder: [],
  reports: [partyWithheld(UNKNOWN_LIST_READ)],
  shownTitles: 0,
  suggestions: 0,
  titleMatches: 0,
};

for (const aliases of ['recorded', 'unrecorded'] as const) {
  const searchGate = releasedGroup(PARTY_LIST, 'name', aliases);

  it.effect(`a move to a sibling read without the group keeps no title of a ${aliases} release searchable`, () =>
    Effect.gen(function* siblingMove() {
      const release = [releasedRead(PARTY_LIST), releasedRead(PARTY_BROWSE), searchGate];
      expect(yield* listedUnder(PARTY_BROWSE, releaseHistory(release))).toEqual(WITHHELD);
    }),
  );

  it.effect(`a list read renamed without lineage keeps no title of a ${aliases} release searchable`, () =>
    Effect.gen(function* renamedRead() {
      const old = [releasedRead(PARTY_LIST), searchGate];
      // Before the renamed read is published, and after.
      expect(yield* listedUnder(PARTY_BROWSE, releaseHistory(old))).toEqual(WITHHELD);
      expect(yield* listedUnder(PARTY_BROWSE, releaseHistory([releasedRead(PARTY_BROWSE)], old))).toEqual(WITHHELD);
    }),
  );
}

it.effect('a title gated only in the registration does not survive a rename without lineage', () =>
  Effect.gen(function* renamedAlias() {
    const old = [releasedRead(PARTY_LIST), releasedGroup(PARTY_LIST, 'privateName', 'unrecorded')];
    expect(yield* listedUnder(PARTY_BROWSE, releaseHistory([releasedRead(PARTY_BROWSE)], old))).toEqual(WITHHELD);
  }),
);

it.effect('a moved list read that still gates the title by path is searched', () =>
  Effect.gen(function* movedWithGate() {
    const release = [
      releasedRead(PARTY_LIST),
      releasedRead(PARTY_BROWSE),
      releasedGroup(PARTY_LIST, 'name'),
      { ...releasedGroup(PARTY_BROWSE, 'name'), key: CapabilityKeySchema.make(PARTY_IDENTITY) },
    ];
    const answer = yield* listedUnder(PARTY_BROWSE, releaseHistory(release), [identityGroup]);
    expect({ reports: answer.reports, titleMatches: answer.titleMatches }).toEqual({ reports: [], titleMatches: 25 });
  }),
);

it.effect('Party Search stays searchable beside its detail read on releases that record no fact', () =>
  Effect.gen(function* upgradedParty() {
    const release = [
      releasedRead(PARTY_LIST),
      releasedRead(PARTY_DETAIL),
      { ...releasedGroup(PARTY_LIST, 'name', 'unrecorded'), key: CapabilityKeySchema.make(PARTY_IDENTITY) },
      releasedGroup(PARTY_DETAIL, 'party.displayName', 'unrecorded'),
    ];
    // The real Party unit maps its title alone.
    const world = yield* titleOnlyWorld(titleOnlySlots('name', [PARTY_IDENTITY]), releaseHistory(release));
    const answer = yield* discover(world, scope, 'smlouva');
    expect({ reports: answer.reports, total: answer.total }).toEqual({ reports: [], total: 25 });
  }),
);

/** The shape of Projects: an ungated list read beside a detail read whose group names other fields. */
it.effect('an ungated unit stays searchable when a detail read of its resource has a field group', () =>
  Effect.gen(function* detailGroupBeside() {
    for (const aliases of ['recorded', 'unrecorded'] as const) {
      const detail = [releasedRead(PARTY_DETAIL), releasedGroup(PARTY_DETAIL, 'ownerPrincipalId', aliases)];
      const current = [releasedRead(PARTY_LIST), ...detail];
      // The older release predates the list read altogether.
      const answer = yield* listedUnder(PARTY_LIST, releaseHistory(current, detail));
      expect({ reports: answer.reports, titleMatches: answer.titleMatches }).toEqual({ reports: [], titleMatches: 25 });
    }
  }),
);

const FORMER_LIST = 'party.registry.contact.search';
const FORMER_BROWSE = 'party.registry.contact.list';

const renamedRead = (key: string, former: string): Release[number] => ({
  ...releasedRead(key),
  lineage: { renamedFrom: [releasedRead(former).key] },
});

it.effect('a sibling read of a release without field paths keeps no ungated title searchable', () =>
  Effect.gen(function* unknownSiblingPaths() {
    const { fields: _paths, ...unknown } = releasedGroup(PARTY_LIST, 'privateName');
    const old = [releasedRead(PARTY_LIST), releasedRead(PARTY_BROWSE), unknown];
    expect(yield* listedUnder(PARTY_BROWSE, releaseHistory([releasedRead(PARTY_BROWSE)], old))).toEqual(WITHHELD);
  }),
);

it.effect('an unrecorded alias gate of a retired read survives the move to a read released beside it', () =>
  Effect.gen(function* retiredSiblingAlias() {
    const old = [
      releasedRead(PARTY_LIST),
      releasedRead(PARTY_BROWSE),
      releasedGroup(PARTY_LIST, 'privateName', 'unrecorded'),
    ];
    expect(yield* listedUnder(PARTY_BROWSE, releaseHistory([releasedRead(PARTY_BROWSE)], old))).toEqual(WITHHELD);
  }),
);

it.effect('a resource renamed with lineage keeps the gates of the other reads of its former name', () =>
  Effect.gen(function* renamedResource() {
    const old = [releasedRead(FORMER_LIST), releasedRead(FORMER_BROWSE), releasedGroup(FORMER_LIST, 'name')];
    const renamed = renamedRead(PARTY_BROWSE, FORMER_BROWSE);
    // Both renames published at once, and the sibling already retired before the rename.
    expect(yield* listedUnder(PARTY_BROWSE, releaseHistory([renamed], old))).toEqual(WITHHELD);
    const moved = [releasedRead(FORMER_BROWSE)];
    expect(yield* listedUnder(PARTY_BROWSE, releaseHistory([renamed], moved, old))).toEqual(WITHHELD);
  }),
);

it.effect('a group on part of a field does not stand for a sibling group on the whole of it', () =>
  Effect.gen(function* narrowerGroup() {
    const release = [
      releasedRead(PARTY_LIST),
      releasedRead(PARTY_BROWSE),
      releasedGroup(PARTY_LIST, 'name'),
      releasedGroup(PARTY_BROWSE, 'name.suffix'),
    ];
    expect(yield* listedUnder(PARTY_BROWSE, releaseHistory(release))).toEqual(WITHHELD);
  }),
);

it('reads a former resource the running list read declares before any release knows the new one', () => {
  const release = [releasedRead(PARTY_LIST), releasedGroup(PARTY_LIST, 'name')];
  const unit = {
    moduleId: PARTY,
    parentKey: 'party.registry.partner.list',
    resourceType: `${PARTY}.partner`,
  };
  expect(otherReadGates(unit, [release]).paths).toEqual([]);
  const lineage = { renamedFrom: [CapabilityKeySchema.make(PARTY_LIST)] };
  expect(otherReadGates({ ...unit, lineage }, [release]).paths).toEqual(['name']);
});

it('the former key of a renamed list read is the same read, not another one', () => {
  const old = [releasedRead(PARTY_LIST), releasedGroup(PARTY_LIST, 'name', 'unrecorded')];
  const renamed = renamedRead(PARTY_BROWSE, PARTY_LIST);
  const unit = { moduleId: PARTY, parentKey: PARTY_BROWSE, resourceType: partyUnit.resourceType };
  expect(otherReadGates(unit, [[renamed], old])).toEqual({ everyField: false, paths: [] });
});
