import { makeReleasedSearchPaths } from '@app/core-runtime/access/enforcement';
import { OntosStaffSearchRegistrationSchema } from '@app/core-runtime/modules/manifest';
import { ontosSearchCorpusDeployment } from '@app/core-runtime/search/foundation/staff-corpus';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { withTrustedClock } from '@app/core-runtime/testing/reads';
import { AccessChangesStoreLive } from '@app/core-runtime/access/changes/persistence/drizzle-store';
import { CapabilityKeySchema, LegalEntityIdSchema, PrincipalIdSchema } from '@app/core-runtime/access/ids';
import { AccessReleasePublicationStoreLive } from '@app/core-runtime/access/changes/persistence/publication-store';
import { publishAccessCatalogRelease } from '@app/core-runtime/access/changes/release-publication';
import { TenantIntentLoaderLive } from '@app/core-runtime/access/intent/tenant-intent-loader';
import { accessPortalWritesForTransaction, defineAccessPortalRole } from '@app/core-runtime/access/portal';
import {
  DatabaseConfig,
  makeDatabaseIdentityEnrollmentLive,
  makeTenantModuleStateService,
  parseDatabaseConfig,
} from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { CoreDatabase, CoreDatabaseLive, CoreDatabasePool, DATABASE_POOLS } from '@app/core-runtime/db/client';
import { createEffectBffTestHandler } from '@modern-js/bff-effect/effect-edge';
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { bindShellSystemReadAccess } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { AuthenticationService } from '../../api/auth/service.ts';
import type { AuthenticationServiceContract } from '../../api/auth/service.ts';
import { makeShellAuthenticationApiRuntime, shellProductionRuntimeArguments } from '../../api/index.ts';
import {
  DecideAccessChangesResponseSchema,
  ListAccessApprovalsResponseSchema,
  ListAccessAssignmentsResponseSchema,
  ListAccessChangesResponseSchema,
  ListAccessPeopleOptionsResponseSchema,
  ListAccessPeopleResponseSchema,
  PreviewAccessChangesResponseSchema,
} from '../../shared/access-admin-api.ts';
import { ManagedApiKeyListResponseSchema, shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { ontosSearchRelease } from '../../api/ontos-search/discovery.ts';
import { makeOntosSearchAdmission, makeOntosSearchPages } from '../../api/ontos-search/service.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';

import {
  DECISION_AT,
  openRuntimeCoreDatabase,
  accessAdminTemplateLayer,
  withAccessAdminCase,
} from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase, Persona } from '../support/access-admin-real-gate-fixture.ts';

/*
 * The access administration groups over HTTP, through the composition `api/index.ts` builds for
 * production: the real Shell API runtime, pointed at one real-gate case database, with the real
 * People and Approvals BFFs, the real Core stores and the real access gate over the integration
 * SpiceDB. The signed-in person is the one thing this suite supplies itself — `resolveTenantContext`
 * answers the persona a request header names, with that persona's seeded principal — because
 * authentication is not what it tests. Every authorization answer is the engine's.
 *
 * It proves that the groups the browser calls are mounted and answer: People and its options read
 * 200 for the tenant owner, who is offered every "Lidé" write (the demo ships Lidé open, its writes
 * proven by `access-admin-people-writes.test.ts`), a company administrator reads only their company,
 * a plain member is refused, and the approval inbox reads 200.
 *
 * It is also the proof the Novinky write gate is open on (#1553, #1777): tenants bootstrapped from an
 * older build are offered what a promotion publication added and changed, and adopt, decline and undo
 * run over HTTP with every access answer read from the real gate.
 */

class ShellHttpFixtureFailure extends Schema.TaggedError<ShellHttpFixtureFailure>()('ShellHttpFixtureFailure', {
  reason: Schema.String,
}) {}

const PERSONA_HEADER = 'x-p14-persona';
const { apiPrefix } = shellAuthenticationApiContract;

const unsupported = (operation: string) =>
  Effect.fail(new ShellHttpFixtureFailure({ reason: `${operation} is not part of this suite` })).pipe(Effect.orDie);

/** Signs in whichever seeded persona the request header names; every other session method is unused. */
const personaAuthentication = (principals: ReadonlyMap<string, TrustedPrincipalContext>) => {
  const service: AuthenticationServiceContract = {
    availableTenants: () => unsupported('availableTenants'),
    createFixtureUser: () => unsupported('createFixtureUser'),
    currentSession: () => unsupported('currentSession'),
    readShellSession: () => unsupported('readShellSession'),
    resolveDocumentContext: () => unsupported('resolveDocumentContext'),
    resolveShellContext: () => unsupported('resolveShellContext'),
    resolveTenantContext: (headers) =>
      Effect.succeed(
        Option.match(Option.fromNullishOr(principals.get(headers.get(PERSONA_HEADER) ?? '')), {
          onNone: () => ({ setCookieHeaders: [], state: 'anonymous' as const }),
          onSome: (principal) => ({
            identity: {
              displayName: 'P14 person',
              email: 'p14@example.test',
              principalId: principal.principalId,
              tenantId: principal.tenantId,
            },
            principal,
            setCookieHeaders: [],
            state: 'authenticated' as const,
          }),
        }),
      ),
    signIn: () => unsupported('signIn'),
    signOut: () => unsupported('signOut'),
    switchLegalEntity: () => unsupported('switchLegalEntity'),
    switchTenant: () => unsupported('switchTenant'),
    switchToTenantContext: () => unsupported('switchToTenantContext'),
  };
  return Layer.succeed(AuthenticationService, service);
};

const PERSONAS_ASKED: readonly Persona[] = ['owner', 'companyAdmin', 'member', 'foreignOwner'];

/** The production Shell API runtime over this case's database, mounted as the browser reaches it. */
const shellHandlerFor = Effect.fn('AccessAdminShellHttp.handler')(function* shellHandler(accessCase: AccessAdminCase) {
  const principals = new Map<string, TrustedPrincipalContext>();
  for (const persona of PERSONAS_ASKED) {
    const scope = yield* accessCase.scopeFor(persona);
    principals.set(persona, yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(scope).pipe(Effect.orDie));
  }
  const [, issuer] = shellProductionRuntimeArguments;
  const runtime = makeShellAuthenticationApiRuntime(
    personaAuthentication(principals),
    issuer,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    accessCase.databases,
  );
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      catch: () => new ShellHttpFixtureFailure({ reason: 'The Shell API handler could not be created' }),
      try: async () => await createEffectBffTestHandler({ module: { default: runtime }, prefix: apiPrefix }),
    }),
    (handler) => Effect.promise(handler.dispose.bind(handler)),
  );
});

type ShellHandler = Effect.Success<ReturnType<typeof shellHandlerFor>>;

/** One JSON POST of the browser's own shape: the persona header and, for a write, its idempotency key. */
const post = Effect.fn('AccessAdminShellHttp.post')(function* postJson(
  handler: ShellHandler,
  input: {
    readonly idempotencyKey?: string;
    readonly path: string;
    readonly payload: object;
    readonly persona: Persona;
  },
) {
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(input.payload).pipe(Effect.orDie);
  const headers = new Headers({ 'content-type': 'application/json', [PERSONA_HEADER]: input.persona });
  if (input.idempotencyKey !== undefined) {
    headers.set('idempotency-key', input.idempotencyKey);
  }
  const response = yield* Effect.tryPromise({
    catch: () => new ShellHttpFixtureFailure({ reason: `POST ${input.path} did not answer` }),
    try: async () =>
      await handler.handler(
        new Request(`http://shell.test${apiPrefix}${input.path}`, {
          body,
          headers,
          method: 'POST',
        }),
      ),
  });
  const text = yield* Effect.promise(async () => await response.text());
  return { status: response.status, text };
});

const decodeBody = <Value, Encoded>(schema: Schema.Codec<Value, Encoded>, text: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(Effect.orDie);

/** Every scope a page of people names a membership in. */
const membershipScopesOf = (page: typeof ListAccessPeopleResponseSchema.Type) =>
  page.items.flatMap(({ memberships }) => memberships.map(({ scope }) => scope));

/**
 * The case clones its database, bootstraps a tenant into SpiceDB and signs every persona in, which takes
 * longer than the default 30 seconds on a CI runner.
 */
const CASE_TIMEOUT = 300_000;

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'the Shell API serves People and Ke schválení',
  (suite) => {
    suite.effect(
      'People, its options and the approval inbox answer 200 through the production composition',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* servedThroughShell() {
              const handler = yield* shellHandlerFor(accessCase);
              const owner = accessCase.ids.get('owner')?.principalId;
              const companyAdmin = accessCase.ids.get('companyAdmin')?.principalId;

              const people = yield* post(handler, {
                path: '/shell/access/people/list',
                payload: { limit: 50 },
                persona: 'owner',
              });
              expect({ status: people.status, text: people.status === 200 ? '' : people.text }).toEqual({
                status: 200,
                text: '',
              });
              const listed = yield* decodeBody(ListAccessPeopleResponseSchema, people.text);
              expect(listed.items.map(({ principalId }) => principalId)).toEqual(
                expect.arrayContaining([owner, companyAdmin]),
              );

              const options = yield* post(handler, {
                path: '/shell/access/people/options',
                payload: { limit: 100 },
                persona: 'owner',
              });
              expect(options.status).toBe(200);
              const offered = yield* decodeBody(ListAccessPeopleOptionsResponseSchema, options.text);
              // The screen reads both and refuses a mismatch, so the two answers must name one revision.
              expect(offered.revision).toBe(listed.revision);
              // Lidé ships open: the tenant owner is offered every write, admission and ending included.
              expect(offered.writeAvailability).toEqual({
                canAdmitMember: true,
                canAssign: true,
                canDelegate: true,
                canEndMembership: true,
                canManageTeams: true,
                canRevokeDelegation: true,
                canTransferOwnership: true,
                canUnassign: true,
              });

              const narrowed = yield* post(handler, {
                path: '/shell/access/people/list',
                payload: { limit: 50 },
                persona: 'companyAdmin',
              });
              expect(narrowed.status).toBe(200);
              const company = yield* decodeBody(ListAccessPeopleResponseSchema, narrowed.text);
              const [companyA] = accessCase.companies;
              // A company administrator sees only company A's rows: no tenant-context membership of anybody.
              expect(membershipScopesOf(company)).not.toContainEqual({
                kind: 'tenant',
              });
              expect(membershipScopesOf(company)).toContainEqual({
                kind: 'company',
                legalEntityId: companyA,
              });

              const refused = yield* post(handler, {
                path: '/shell/access/people/list',
                payload: { limit: 50 },
                persona: 'member',
              });
              expect(refused.status).toBe(403);

              const approvals = yield* post(handler, {
                path: '/shell/access/approvals/list',
                payload: { limit: 50 },
                persona: 'owner',
              });
              expect({ status: approvals.status, text: approvals.status === 200 ? '' : approvals.text }).toEqual({
                status: 200,
                text: '',
              });
              const inbox = yield* decodeBody(ListAccessApprovalsResponseSchema, approvals.text);
              expect(inbox).toEqual({ items: [], nextCursor: null });
            }),
          ),
        ),
      CASE_TIMEOUT,
    );
  },
);

// ---------------------------------------------------------------------------------------------
// Novinky writes
// ---------------------------------------------------------------------------------------------

type AccessCatalog = AccessAdminCase['catalog'];

const RESERVATION_READ = 'commerce.inventory.inventory-reservation.read';
const STOCK_LIST = 'commerce.inventory.stock-position.list-relevant';
const RESERVATION_CREATE = 'commerce.inventory.inventory-reservation.create';
const ADDED_LATER: ReadonlySet<string> = new Set([RESERVATION_READ, STOCK_LIST]);

/** The older build: two capabilities did not exist yet, and creating a reservation only ran. */
const olderBuild = (catalog: AccessCatalog): AccessCatalog =>
  catalog.map((module) => ({
    ...module,
    descriptors: module.descriptors.flatMap((descriptor) => {
      const declaration = descriptor.accessDeclaration;
      if (declaration === undefined || ADDED_LATER.has(declaration.key)) {
        return declaration === undefined ? [descriptor] : [];
      }
      return declaration.key === RESERVATION_CREATE
        ? [{ ...descriptor, accessDeclaration: { ...declaration, modes: ['run' as const] } }]
        : [descriptor];
    }),
  }));

/**
 * The promotion step, with the current build's declarations: the release is written with the administrative identity,
 * each tenant's intent is read with the runtime one, the only kind that installs a tenant scope.
 */
const publishCurrentBuild = Effect.fn('NovinkyProof.publish')(function* publishEffect(accessCase: AccessAdminCase) {
  const configuration = yield* parseDatabaseConfig({
    DATABASE_URL: accessCase.databases.admin.connectionString,
  }).pipe(Effect.orDie);
  const database = CoreDatabaseLive.pipe(
    Layer.provide(Layer.succeed(DatabaseConfig, configuration)),
    Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
  );
  const runtime = yield* openRuntimeCoreDatabase(accessCase);
  return yield* publishAccessCatalogRelease({ modules: accessCase.catalog }).pipe(
    Effect.provideContext(
      yield* Layer.build(
        Layer.merge(
          Layer.mergeAll(AccessChangesStoreLive, AccessReleasePublicationStoreLive).pipe(Layer.provide(database)),
          TenantIntentLoaderLive.pipe(Layer.provide(Layer.succeed(CoreDatabase, runtime))),
        ).pipe(Layer.provide(makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT))),
      ).pipe(Effect.orDie),
    ),
    Effect.orDie,
  );
}, Effect.scoped);

const mayRead = (accessCase: AccessAdminCase, declarationKey: string, persona: Persona = 'owner') =>
  accessCase.decide({ declarationKey, persona, scope: 'legal-entity' }).pipe(Effect.map((answer) => answer.outcome));

const listChanges = (handler: ShellHandler, persona: Persona) =>
  Effect.gen(function* listChangesEffect() {
    const response = yield* post(handler, { path: '/shell/access/changes/list', payload: { limit: 100 }, persona });
    expect({ status: response.status, text: response.status === 200 ? '' : response.text }).toEqual({
      status: 200,
      text: '',
    });
    return yield* decodeBody(ListAccessChangesResponseSchema, response.text);
  });

type Listed = typeof ListAccessChangesResponseSchema.Type;

const itemOf = (listed: Listed, capabilityKey: string) => {
  const item = listed.items.find((one) => one.capabilityKey === capabilityKey);
  if (item === undefined) {
    throw new Error(`No item for ${capabilityKey}`);
  }
  return item;
};

const previewOf = (
  handler: ShellHandler,
  listed: Listed,
  capabilityKey: string,
  decision: 'adopt' | 'undo' = 'adopt',
) =>
  Effect.gen(function* previewEffect() {
    const response = yield* post(handler, {
      path: '/shell/access/changes/preview',
      payload: {
        catalogSnapshotId: listed.catalogSnapshotId,
        decision,
        itemIds: [itemOf(listed, capabilityKey).id],
        legalEntityId: null,
      },
      persona: 'owner',
    });
    expect({ status: response.status, text: response.status === 200 ? '' : response.text }).toEqual({
      status: 200,
      text: '',
    });
    return yield* decodeBody(PreviewAccessChangesResponseSchema, response.text);
  });

/** The capability of every cell the previewed decision would add. */
const addedKeysOf = (preview: typeof PreviewAccessChangesResponseSchema.Type) =>
  preview.items.flatMap(({ addedCells }) => addedCells.map(({ cell }) => cell.capabilityKey));

interface Decision {
  readonly capabilityKey: string;
  readonly decision: 'adopt' | 'decline' | 'undo';
  readonly idempotencyKey: string;
  readonly persona?: Persona;
  readonly previewToken?: string;
  /** The release the person reviewed, when it is not the one the list reports. */
  readonly reviewedRelease?: string;
}

const decide = (handler: ShellHandler, listed: Listed, input: Decision) => {
  const item = itemOf(listed, input.capabilityKey);
  const base = {
    catalogSnapshotId: input.reviewedRelease ?? listed.catalogSnapshotId,
    decision: input.decision,
    itemIds: [item.id],
    legalEntityId: null,
  };
  const confirmed = input.previewToken === undefined ? base : { ...base, previewToken: input.previewToken };
  return post(handler, {
    idempotencyKey: input.idempotencyKey,
    path: '/shell/access/changes/decide',
    payload:
      input.decision === 'adopt' && item.namedEffect !== undefined
        ? { ...confirmed, namedEffect: item.namedEffect }
        : confirmed,
    persona: input.persona ?? 'owner',
  });
};

/** Every revision of the tenant's roles, which is what a decision either appends to or leaves alone. */
const revisionsOf = (accessCase: AccessAdminCase) =>
  accessCase.admin
    .unsafe<{ readonly cells: number; readonly revisions: number }>(
      `select count(*)::int as revisions,
              count(*) filter (where cells_json @> '[{"capabilityKey":"${RESERVATION_CREATE}","mode":"propose"}]')::int as cells
         from core.access_role_revisions where tenant_id = '${accessCase.tenantId}'`,
    )
    .pipe(
      Effect.map((rows) => rows[0] ?? { cells: -1, revisions: -1 }),
      Effect.orDie,
    );

const PARTY = 'party.registry';
const PARTY_LIST = 'party.registry.party.search';
const PARTY_NAME = 'party.registry.party-search-identity.read';
const unit = { moduleId: PARTY, resourceType: 'party.registry.party', writerModuleKey: PARTY };

const beforePartyTitle = (catalog: AccessAdminCase['catalog']): AccessAdminCase['catalog'] =>
  catalog.map((module) => ({
    ...module,
    descriptors: module.descriptors.map((descriptor) =>
      descriptor.accessDeclaration?.key === PARTY_LIST
        ? {
            ...descriptor,
            accessFieldGroups: (descriptor.accessFieldGroups ?? []).map((group) =>
              group.key === PARTY_NAME ? { ...group, fields: ['formerTitle'] } : group,
            ),
          }
        : descriptor,
    ),
  }));

const PARTY_BROWSE = 'party.registry.party.browse';

/** A second list read of the Party resource, without the field group the Party list read carries. */
const withPartyBrowse = (catalog: AccessAdminCase['catalog']): AccessAdminCase['catalog'] =>
  catalog.map((module) => ({
    ...module,
    descriptors: module.descriptors.flatMap((descriptor) => {
      const declaration = descriptor.accessDeclaration;
      return declaration?.key === PARTY_LIST
        ? [
            descriptor,
            {
              ...descriptor,
              accessDeclaration: { ...declaration, key: PARTY_BROWSE },
              accessFieldGroups: [],
              entrypoint: { ...descriptor.entrypoint, entrypointKey: 'party.registry.search.browse-parties' },
            },
          ]
        : [descriptor];
    }),
  }));

// Bind the Party registration to its real published owner declarations from the
// application artifact. The P14 fixture supplies the actor and the disposable database.
const partySearch = Effect.fn('P14.partySearch')(function* partySearchEffect(
  accessCase: AccessAdminCase,
  deployed: AccessAdminCase['catalog'] = accessCase.catalog,
  titleGates: readonly string[] = [PARTY_NAME],
  listKey: string = PARTY_LIST,
) {
  const descriptor = deployed
    .find(({ moduleId }) => moduleId === PARTY)
    ?.descriptors.find(({ accessDeclaration }) => accessDeclaration?.key === listKey);
  const registration = yield* Schema.decodeUnknownEffect(OntosStaffSearchRegistrationSchema)({
    declaration: {
      dimensions: ['legal-entity', 'record-key'],
      exactLookup: true,
      fieldGrantsInexpressible: false,
      legalEntityScope: 'optional',
      searchable: true,
    },
    fields: { body: [], identifiers: [], secondary: [], title: 'title' },
    listRead: {
      accessDeclaration: descriptor?.accessDeclaration,
      accessFieldGroups: descriptor?.accessFieldGroups,
      fieldGates: [{ field: 'title', gates: [...titleGates] }],
      readKey: descriptor?.entrypoint.entrypointKey,
    },
    unit,
  });
  const contract = makeModuleContractFixture({ appId: 'party-registry', moduleId: PARTY });
  const catalog = makeInstalledModuleCatalogLoader(
    makeCompositionSnapshot([
      {
        ...contract,
        manifest: {
          ...contract.manifest,
          publicSurface: {
            ...contract.manifest.publicSurface,
            resourceTypes: [
              {
                capabilities: {
                  graphVisible: false,
                  linkable: true,
                  mediaAttachable: false,
                  searchable: true,
                  timelineVisible: false,
                },
                description: 'Party records',
                key: unit.resourceType,
                label: 'Party',
                owningModuleId: PARTY,
              },
            ],
            staffSearch: [registration],
          },
        },
      },
    ]),
  );
  const owner = yield* accessCase.scopeFor('owner');
  const { binding, corpus } = yield* ontosSearchCorpusDeployment(accessCase.tenantId);
  const store = yield* makeInMemoryCoreSearchStaffCorpus({ binding, corpus, units: [registration] });
  const writer = store.writer(PARTY);
  const epoch = yield* writer.changeEpoch({ kind: 'begin', unit }, owner);
  yield* writer.changeEpoch(
    { expectedEpoch: epoch.servingEpoch, kind: 'flip', nextEpoch: epoch.buildingEpoch ?? '', unit },
    owner,
  );
  const title = 'Orchidea';
  const resourceId = 'record-2251';
  yield* writer.write(
    {
      columns: { listAccess: { recordKey: resourceId, teamIds: [] }, unit },
      kind: 'upsert',
      resourceId,
      structured: { codes: [], facets: [], fields: [{ role: 'title', text: title }], members: [], metrics: [] },
      title,
      version: '1',
    },
    owner,
  );
  const pages = makeOntosSearchPages({ forTenant: () => Effect.succeed(store) });
  const { executor } = yield* openRuntimeCoreDatabase(accessCase);

  return Effect.fn('P14.partySearch.discover')(function* discover(persona: Persona) {
    const scope = yield* accessCase.scopeFor(persona);
    const now = DateTime.makeUnsafe(DECISION_AT);
    const admission = yield* executor.transaction((transaction) =>
      Effect.gen(function* transactionAdmission() {
        const scoped = yield* installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT);
        const access = yield* Effect.fromNullishOr(
          bindShellSystemReadAccess(accessCase.boundGate, transaction, scope, now),
        );
        return yield* makeOntosSearchAdmission({
          access,
          catalog,
          moduleStates: makeTenantModuleStateService({ executor: scoped }),
          release: ontosSearchRelease,
          releasedFieldPaths: makeReleasedSearchPaths({ executor: scoped }),
        }).prepare({ now: access.now, scope }, { query: title });
      }).pipe(withTrustedClock(transaction)),
    );
    if (admission.kind === 'answered') {
      return { answer: admission.response, suggestions: [] };
    }
    const answer = yield* pages.page(admission);
    const { suggestions } = yield* pages.suggest(admission);
    return { answer, suggestions };
  });
});

const chooseTitleFor = (handler: ShellHandler, decision: 'adopt' | 'undo') =>
  Effect.gen(function* chooseTitle() {
    const listed = yield* listChanges(handler, 'owner');
    const preview = yield* previewOf(handler, listed, PARTY_NAME, decision);
    const result = yield* decide(handler, listed, {
      capabilityKey: PARTY_NAME,
      decision,
      idempotencyKey: `party-title-${decision}`,
      previewToken: preview.previewToken,
    });
    expect({ status: result.status, text: result.status === 200 ? '' : result.text }).toEqual({
      status: 200,
      text: '',
    });
  });

/**
 * Adds an older release to the history, as an upgraded database holds one: a copy of the newest release
 * published before alias bindings (and, with `paths`, before field paths) were recorded.
 */
const publishedBeforeAliasRecords = (
  accessCase: AccessAdminCase,
  digestCharacter: string,
  paths: 'recorded' | 'unrecorded' = 'recorded',
) =>
  accessCase.admin
    .unsafe(
      `with newest as (
         select catalog_snapshot_id from core.access_catalog_snapshots order by published_at desc limit 1
       ), legacy as (
         insert into core.access_catalog_snapshots (catalog_snapshot_id, digest, published_at)
         values (gen_random_uuid(), repeat('${digestCharacter}', 64), 'epoch')
         returning catalog_snapshot_id
       )
       insert into core.access_catalog_entries (catalog_snapshot_id, capability_key, entry_json)
       select legacy.catalog_snapshot_id, entry.capability_key,
         entry.entry_json - 'searchAliasesRecorded'${paths === 'unrecorded' ? " - 'fields'" : ''}
       from legacy, newest join core.access_catalog_entries as entry using (catalog_snapshot_id)`,
    )
    .pipe(Effect.orDie);

/** A release older than every published one, holding the entries `select` takes from the newest. */
const addedOldRelease = (accessCase: AccessAdminCase, digestCharacter: string, select: string) =>
  accessCase.admin
    .unsafe(
      `with newest as (
         select catalog_snapshot_id from core.access_catalog_snapshots order by published_at desc limit 1
       ), old as (
         insert into core.access_catalog_snapshots (catalog_snapshot_id, digest, published_at)
         values (gen_random_uuid(), repeat('${digestCharacter}', 64), 'epoch')
         returning catalog_snapshot_id
       )
       insert into core.access_catalog_entries (catalog_snapshot_id, capability_key, entry_json)
       select old.catalog_snapshot_id, added.* from old, (${select}) as added`,
    )
    .pipe(Effect.orDie);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'the Shell serves Novinky writes against the real gate',
  (suite) => {
    suite.effect(
      'keeps a Party title alias dark after its registration drops the gate, across publication and Undo',
      () =>
        withAccessAdminCase(
          (accessCase) =>
            Effect.scoped(
              Effect.gen(function* partyTitleAlias() {
                // The deployed code still derives the title from `formerTitle` and no longer names the gate.
                const discover = yield* partySearch(accessCase, beforePartyTitle(accessCase.catalog), []);
                const hidden = Effect.gen(function* hiddenTitle() {
                  const { answer, suggestions } = yield* discover('owner');
                  expect(answer.total).toBe(0);
                  expect(answer.results).toEqual([]);
                  expect(suggestions).toEqual([]);
                  expect((yield* discover('member')).answer.total).toBe(0);
                });
                // A release that records aliases attests there was none, so only an older one withholds it.
                expect((yield* discover('owner')).answer.total).toBe(1);
                yield* publishedBeforeAliasRecords(accessCase, 'a');
                yield* hidden;
                expect((yield* publishCurrentBuild(accessCase)).outcome).toBe('published');
                yield* hidden;
                const handler = yield* shellHandlerFor(accessCase);
                yield* chooseTitleFor(handler, 'adopt');
                // The new release names `title`, so the group gates it by path for whoever adopted it.
                expect((yield* discover('owner')).answer.results[0]?.title).toBe('Orchidea');
                expect((yield* discover('member')).answer.total).toBe(0);
                yield* chooseTitleFor(handler, 'undo');
                yield* hidden;
                // A release from before field paths cannot be interpreted at all.
                yield* publishedBeforeAliasRecords(accessCase, 'b', 'unrecorded');
                yield* hidden;
              }),
            ),
          { bootstrapCatalog: beforePartyTitle, changedFullAccess: true },
        ),
      { timeout: 150_000 },
    );
    suite.effect(
      'withholds a Party title whose list read moves to a sibling read without its field group',
      () =>
        withAccessAdminCase(
          (accessCase) =>
            Effect.scoped(
              Effect.gen(function* partyListReadMove() {
                const listed = yield* partySearch(accessCase);
                expect((yield* listed('owner')).answer.results[0]?.title).toBe('Orchidea');
                // The same releases, but the build lists Parties under the other read and drops the title gate.
                const moved = yield* partySearch(accessCase, withPartyBrowse(accessCase.catalog), [], PARTY_BROWSE);
                const withheld = Effect.gen(function* withheldTitle() {
                  const { answer, suggestions } = yield* moved('owner');
                  expect({ results: answer.results, suggestions, total: answer.total }).toEqual({
                    results: [],
                    suggestions: [],
                    total: 0,
                  });
                  expect(answer.partial).toBe(true);
                  expect(answer.reports).toMatchObject([{ state: 'blocked' }]);
                  expect((yield* moved('member')).answer.total).toBe(0);
                });
                yield* withheld;
                yield* publishedBeforeAliasRecords(accessCase, 'c');
                yield* withheld;
                expect((yield* listed('owner')).answer.results[0]?.title).toBe('Orchidea');
              }),
            ),
          { bootstrapCatalog: withPartyBrowse },
        ),
      { timeout: 150_000 },
    );
    suite.effect(
      'reads the gates of a former resource name once a release declares the rename',
      () =>
        withAccessAdminCase(
          (accessCase) =>
            Effect.scoped(
              Effect.gen(function* renamedPartyResource() {
                const { executor } = yield* openRuntimeCoreDatabase(accessCase);
                const paths = makeReleasedSearchPaths({ executor })
                  .otherReadGates({ moduleId: PARTY, parentKey: PARTY_BROWSE, resourceType: unit.resourceType })
                  .pipe(Effect.map((gates) => gates.paths));
                // The newest field groups, as an earlier release held them under the resource's former name.
                yield* addedOldRelease(
                  accessCase,
                  'd',
                  `select entry.capability_key, jsonb_set(
                   replace(entry.entry_json::text, 'party.registry.party.', 'party.registry.contact.')::jsonb,
                   '{fields}', '["formerName"]')
                 from newest join core.access_catalog_entries as entry using (catalog_snapshot_id)
                 where entry.entry_json->>'kind' = 'field_read'`,
                );
                expect(yield* paths).not.toContain('formerName');
                // The running list read declares that name before any release does.
                const declared = yield* makeReleasedSearchPaths({ executor }).otherReadGates({
                  lineage: { renamedFrom: [CapabilityKeySchema.make('party.registry.contact.list')] },
                  moduleId: PARTY,
                  parentKey: PARTY_BROWSE,
                  resourceType: unit.resourceType,
                });
                expect(declared.paths).toContain('formerName');
                yield* addedOldRelease(
                  accessCase,
                  'e',
                  `select entry.capability_key, jsonb_set(
                   entry.entry_json, '{lineage}', '{"renamedFrom":["party.registry.contact.search"]}')
                 from newest join core.access_catalog_entries as entry using (catalog_snapshot_id)
                 where entry.capability_key = '${PARTY_LIST}'`,
                );
                expect(yield* paths).toContain('formerName');
              }),
            ),
          { bootstrapCatalog: withPartyBrowse },
        ),
      { timeout: 150_000 },
    );
    suite.effect(
      'keeps a moved Party title dark in Search until explicit Adoption and after undo',
      () =>
        withAccessAdminCase(
          (accessCase) =>
            Effect.scoped(
              Effect.gen(function* partyTitleRelease() {
                const discover = yield* partySearch(accessCase);
                const hidden = Effect.gen(function* hiddenTitle() {
                  const { answer, suggestions } = yield* discover('owner');
                  expect(answer.total).toBe(0);
                  expect(answer.results).toEqual([]);
                  expect(suggestions).toEqual([]);
                });
                yield* hidden;
                expect((yield* publishCurrentBuild(accessCase)).outcome).toBe('published');
                yield* hidden;
                const handler = yield* shellHandlerFor(accessCase);
                yield* chooseTitleFor(handler, 'adopt');
                const shown = yield* discover('owner');
                expect(shown.answer.total).toBe(1);
                expect(shown.answer.results[0]?.title).toBe('Orchidea');
                expect(shown.suggestions).toHaveLength(1);
                expect((yield* discover('member')).answer.total).toBe(0);
                yield* chooseTitleFor(handler, 'undo');
                yield* hidden;
              }),
            ),
          { bootstrapCatalog: beforePartyTitle, changedFullAccess: true },
        ),
      { timeout: 150_000 },
    );
    suite.effect(
      'adopts, declines and undoes a later release, and refuses stale, foreign and company writes',
      () =>
        withAccessAdminCase(
          (accessCase) =>
            Effect.scoped(
              Effect.gen(function* novinkyWrites() {
                const published = yield* publishCurrentBuild(accessCase);
                expect(published.outcome).toBe('published');
                const handler = yield* shellHandlerFor(accessCase);

                const listed = yield* listChanges(handler, 'owner');
                expect(listed.writeAvailability.available).toBe(true);
                expect(listed.items.map(({ capabilityKey, kind }) => `${capabilityKey} ${kind}`).toSorted()).toEqual([
                  `${RESERVATION_CREATE} declaration_changed`,
                  `${RESERVATION_READ} new`,
                  `${STOCK_LIST} new`,
                ]);
                expect(itemOf(listed, RESERVATION_CREATE).declaration.before?.modes).toEqual(['run']);
                // Published and listed, granted to nobody.
                expect(yield* mayRead(accessCase, RESERVATION_READ)).toBe('DENIED');

                const member = yield* post(handler, {
                  path: '/shell/access/changes/list',
                  payload: { limit: 100 },
                  persona: 'member',
                });
                expect(member.status).toBe(403);

                // A preview taken before another decision touched the same role is stale.
                const stalePreview = yield* previewOf(handler, listed, STOCK_LIST);
                const preview = yield* previewOf(handler, listed, RESERVATION_READ);
                expect(addedKeysOf(preview)).toContain(RESERVATION_READ);

                const memberDecision = yield* decide(handler, listed, {
                  capabilityKey: RESERVATION_READ,
                  decision: 'adopt',
                  idempotencyKey: 'member-adopt',
                  persona: 'member',
                  previewToken: preview.previewToken,
                });
                expect(memberDecision.status).toBe(403);

                const foreignList = yield* listChanges(handler, 'foreignOwner');
                expect(foreignList.items.map(({ id }) => id)).not.toContain(itemOf(listed, RESERVATION_READ).id);
                const foreign = yield* decide(handler, listed, {
                  capabilityKey: RESERVATION_READ,
                  decision: 'adopt',
                  idempotencyKey: 'foreign-adopt',
                  persona: 'foreignOwner',
                  previewToken: preview.previewToken,
                });
                expect(foreign.status).toBe(409);

                const company = yield* post(handler, {
                  idempotencyKey: 'company-adopt',
                  path: '/shell/access/changes/decide',
                  payload: {
                    catalogSnapshotId: listed.catalogSnapshotId,
                    decision: 'decline',
                    itemIds: [itemOf(listed, RESERVATION_READ).id],
                    legalEntityId: accessCase.companies[0],
                  },
                  persona: 'owner',
                });
                expect(company.status).toBe(503);
                expect(yield* mayRead(accessCase, RESERVATION_READ)).toBe('DENIED');

                const adoption = {
                  capabilityKey: RESERVATION_READ,
                  decision: 'adopt' as const,
                  idempotencyKey: 'owner-adopt',
                  previewToken: preview.previewToken,
                };
                const adopted = yield* decide(handler, listed, adoption);
                expect({ status: adopted.status, text: adopted.status === 200 ? '' : adopted.text }).toEqual({
                  status: 200,
                  text: '',
                });
                expect(yield* mayRead(accessCase, RESERVATION_READ)).toBe('ALLOWED');
                expect(yield* mayRead(accessCase, RESERVATION_READ, 'member')).toBe('DENIED');
                expect(yield* mayRead(accessCase, STOCK_LIST)).toBe('DENIED');
                const afterAdoption = yield* revisionsOf(accessCase);

                // A lost response: the same request again answers the recorded decision and writes nothing.
                const retried = yield* decide(handler, listed, adoption);
                expect(retried.status).toBe(200);
                expect((yield* decodeBody(DecideAccessChangesResponseSchema, retried.text)).decisionIds).toEqual(
                  (yield* decodeBody(DecideAccessChangesResponseSchema, adopted.text)).decisionIds,
                );
                expect(yield* revisionsOf(accessCase)).toEqual(afterAdoption);

                const stale = yield* decide(handler, listed, {
                  capabilityKey: STOCK_LIST,
                  decision: 'adopt',
                  idempotencyKey: 'stale-adopt',
                  previewToken: stalePreview.previewToken,
                });
                expect(stale.status).toBe(409);
                expect(yield* mayRead(accessCase, STOCK_LIST)).toBe('DENIED');

                // A decline is bound to the release the person reviewed, so another one is refused.
                const staleDecline = yield* decide(handler, listed, {
                  capabilityKey: STOCK_LIST,
                  decision: 'decline',
                  idempotencyKey: 'stale-decline',
                  reviewedRelease: '00000000-0000-4000-8000-00000000f7f7',
                });
                expect(staleDecline.status).toBe(409);

                const declined = yield* decide(handler, listed, {
                  capabilityKey: STOCK_LIST,
                  decision: 'decline',
                  idempotencyKey: 'owner-decline',
                });
                expect(declined.status).toBe(200);
                expect(yield* mayRead(accessCase, STOCK_LIST)).toBe('DENIED');

                // Renewal pins the held run slot to the successor without acquiring propose or approve.
                const acknowledged = yield* previewOf(handler, listed, RESERVATION_CREATE);
                const [renewed] = acknowledged.items;
                const slot = { cell: { capabilityKey: RESERVATION_CREATE, mode: 'run' } };
                expect(renewed?.addedCells).toMatchObject([slot]);
                expect(renewed?.removedCells).toMatchObject([{ ...slot, roleId: renewed?.addedCells[0]?.roleId }]);
                const acknowledge = yield* decide(handler, listed, {
                  capabilityKey: RESERVATION_CREATE,
                  decision: 'adopt',
                  idempotencyKey: 'owner-acknowledge',
                  previewToken: acknowledged.previewToken,
                });
                expect({
                  status: acknowledge.status,
                  text: acknowledge.status === 200 ? '' : acknowledge.text,
                }).toEqual({
                  status: 200,
                  text: '',
                });
                expect(yield* revisionsOf(accessCase)).toEqual({ cells: 0, revisions: afterAdoption.revisions + 1 });

                const undoPreview = yield* previewOf(
                  handler,
                  yield* listChanges(handler, 'owner'),
                  RESERVATION_READ,
                  'undo',
                );
                const undone = yield* decide(handler, listed, {
                  capabilityKey: RESERVATION_READ,
                  decision: 'undo',
                  idempotencyKey: 'owner-undo',
                  previewToken: undoPreview.previewToken,
                });
                expect({ status: undone.status, text: undone.status === 200 ? '' : undone.text }).toEqual({
                  status: 200,
                  text: '',
                });
                expect(yield* mayRead(accessCase, RESERVATION_READ)).toBe('DENIED');
                expect((yield* listChanges(handler, 'owner')).items.map(({ status }) => status).toSorted()).toEqual([
                  'adopted',
                  'declined',
                  'undone',
                ]);

                // Reconsidering a Decline is a new decision into Roles the person names.
                const [declineId] = (yield* decodeBody(DecideAccessChangesResponseSchema, declined.text)).decisionIds;
                const relisted = yield* listChanges(handler, 'owner');
                const offered = itemOf(relisted, STOCK_LIST);
                const reconsidered = {
                  catalogSnapshotId: relisted.catalogSnapshotId,
                  itemIds: [offered.id],
                  legalEntityId: null,
                  roleChoices: [
                    { itemId: offered.id, reconsiderDeclineId: declineId, roleIds: offered.suggestedRoleIds },
                  ],
                };
                const again = yield* post(handler, {
                  path: '/shell/access/changes/preview',
                  payload: { ...reconsidered, decision: 'adopt' },
                  persona: 'owner',
                });
                expect(again.status).toBe(200);
                const reconsidering = yield* decodeBody(PreviewAccessChangesResponseSchema, again.text);
                const readopted = yield* post(handler, {
                  idempotencyKey: 'owner-reconsider',
                  path: '/shell/access/changes/decide',
                  payload: { ...reconsidered, decision: 'adopt', previewToken: reconsidering.previewToken },
                  persona: 'owner',
                });
                expect({ status: readopted.status, text: readopted.status === 200 ? '' : readopted.text }).toEqual({
                  status: 200,
                  text: '',
                });
                expect(yield* mayRead(accessCase, STOCK_LIST)).toBe('ALLOWED');
              }),
            ),
          { bootstrapCatalog: olderBuild, changedFullAccess: true },
        ),
      { timeout: 150_000 },
    );

    suite.effect(
      'adopts the new routine capabilities of one release together',
      () =>
        withAccessAdminCase(
          (accessCase) =>
            Effect.scoped(
              Effect.gen(function* novinkyBatch() {
                yield* publishCurrentBuild(accessCase);
                const handler = yield* shellHandlerFor(accessCase);
                const listed = yield* listChanges(handler, 'owner');
                const batch = {
                  catalogSnapshotId: listed.catalogSnapshotId,
                  decision: 'adopt' as const,
                  itemIds: [itemOf(listed, RESERVATION_READ).id, itemOf(listed, STOCK_LIST).id],
                  legalEntityId: null,
                };
                const previewed = yield* post(handler, {
                  path: '/shell/access/changes/preview',
                  payload: batch,
                  persona: 'owner',
                });
                expect({ status: previewed.status, text: previewed.status === 200 ? '' : previewed.text }).toEqual({
                  status: 200,
                  text: '',
                });
                const { previewToken } = yield* decodeBody(PreviewAccessChangesResponseSchema, previewed.text);
                const committed = yield* post(handler, {
                  idempotencyKey: 'owner-batch',
                  path: '/shell/access/changes/decide',
                  payload: { ...batch, previewToken },
                  persona: 'owner',
                });
                expect({ status: committed.status, text: committed.status === 200 ? '' : committed.text }).toEqual({
                  status: 200,
                  text: '',
                });
                expect(yield* mayRead(accessCase, RESERVATION_READ)).toBe('ALLOWED');
                expect(yield* mayRead(accessCase, STOCK_LIST)).toBe('ALLOWED');
                expect(yield* mayRead(accessCase, RESERVATION_READ, 'member')).toBe('DENIED');
              }),
            ),
          { bootstrapCatalog: olderBuild, changedFullAccess: true },
        ),
      { timeout: 150_000 },
    );
  },
);

// ---------------------------------------------------------------------------------------------
// Provenance of a machine's write
// ---------------------------------------------------------------------------------------------

const PORTAL_ROLE = defineAccessPortalRole({
  capabilities: ['commerce.inventory.inventory-reservation.read'],
  key: 'commerce.inventory.portal-reader',
  moduleKey: 'commerce.inventory',
  name: 'Portal reader',
});
const MACHINE = '00000000-0000-4000-8000-00000000e001';
const SOURCE = 'enrollment:p1780:1';

/** The owner's portal write as a background job makes it: Core's writes in one transaction of its own scope. */
const writeAsMachine = Effect.fn('ProvenanceProof.write')(function* writeEffect(
  accessCase: AccessAdminCase,
  change: 'grant' | 'revoke',
) {
  const [companyA = ''] = accessCase.companies;
  const person = accessCase.ids.get('member')?.principalId ?? '';
  const scope = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:portal-enrollment:run:1',
    authMethod: 'system',
    principalId: MACHINE,
    tenantId: accessCase.tenantId,
  }).pipe(
    Effect.map((context) => ({ ...context, correlationId: 'portal-enrollment' })),
    Effect.orDie,
  );
  const configuration = yield* parseDatabaseConfig({
    DATABASE_URL: accessCase.databases.runtime.connectionString,
  }).pipe(Effect.orDie);
  const database = yield* Layer.build(
    CoreDatabaseLive.pipe(
      Layer.provide(Layer.succeed(DatabaseConfig, configuration)),
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
    ),
  ).pipe(Effect.orDie);
  return yield* Context.get(database, CoreDatabase)
    .executor.transaction((transaction) =>
      Effect.gen(function* write() {
        const scoped = yield* installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT);
        const writes = accessPortalWritesForTransaction(scoped, scope);
        return yield* writes[change]({
          legalEntityId: LegalEntityIdSchema.make(companyA),
          principalId: PrincipalIdSchema.make(person),
          role: PORTAL_ROLE,
          source: SOURCE,
        });
      }).pipe(withTrustedClock(transaction)),
    )
    .pipe(Effect.orDie);
}, Effect.scoped);

/** The member's assignments as one reader of the Shell is answered, with the answer's own text. */
const assignmentsOfMember = Effect.fn('ProvenanceProof.assignments')(function* assignmentsEffect(
  accessCase: AccessAdminCase,
  handler: ShellHandler,
  persona: Persona,
) {
  const response = yield* post(handler, {
    path: '/shell/access/people/assignments',
    payload: { limit: 50, principalId: accessCase.ids.get('member')?.principalId },
    persona,
  });
  expect({ status: response.status, text: response.status === 200 ? '' : response.text }).toEqual({
    status: 200,
    text: '',
  });
  return { ...(yield* decodeBody(ListAccessAssignmentsResponseSchema, response.text)), text: response.text };
});

/** Every human decision of the tenant: a mandate, a change decision or a consent. */
const decisionsRecorded = (accessCase: AccessAdminCase) =>
  accessCase.admin
    .unsafe<{ readonly count: number }>(
      `select ((select count(*) from core.access_mandates where tenant_id = '${accessCase.tenantId}')
             + (select count(*) from core.access_change_decisions where tenant_id = '${accessCase.tenantId}')
             + (select count(*) from core.access_consent_snapshots where tenant_id = '${accessCase.tenantId}'))::int
           as count`,
    )
    .pipe(
      Effect.map((rows) => rows[0]?.count ?? -1),
      Effect.orDie,
    );

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'the Shell reads back who really changed access',
  (suite) => {
    suite.effect(
      'names the machine that granted and revoked over HTTP, apart from the person, and only to authority readers',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* machineProvenance() {
              yield* accessCase.admin.unsafe(
                `insert into core.principals (principal_id, tenant_id, kind, display_name, status, system_workload_key)
                 values ('${MACHINE}', '${accessCase.tenantId}', 'system', 'Enrollment job', 'active', 'fixture.enrollment-job')`,
              );
              const member = accessCase.ids.get('member')?.principalId ?? '';
              const decisionsBefore = yield* decisionsRecorded(accessCase);
              const granted = yield* writeAsMachine(accessCase, 'grant');
              const handler = yield* shellHandlerFor(accessCase);
              const recorded = {
                authMethod: 'system',
                executorKind: 'system',
                executorPrincipalId: MACHINE,
                sourceModuleKey: 'commerce.inventory',
                state: 'recorded',
              };

              const active = yield* assignmentsOfMember(accessCase, handler, 'owner');
              expect(active.items).toMatchObject([
                {
                  incarnationId: granted.assignmentIncarnationId,
                  principalId: member,
                  provenance: { attributedToPrincipalId: member, created: recorded },
                },
              ]);
              expect(active.items[0]?.provenance?.ended).toBeUndefined();

              yield* writeAsMachine(accessCase, 'revoke');
              const ended = yield* assignmentsOfMember(accessCase, handler, 'owner');
              expect(ended.items).toMatchObject([
                { provenance: { attributedToPrincipalId: member, created: recorded, ended: recorded } },
              ]);
              // Neither the owner's source key nor any credential or session reference leaves Core.
              for (const secret of [SOURCE, 'job:portal-enrollment', 'portal-enrollment']) {
                expect(ended.text).not.toContain(secret);
              }

              // A row written without provenance says so; the person it is attributed to is no substitute.
              const people = yield* post(handler, {
                path: '/shell/access/people/list',
                payload: { limit: 50 },
                persona: 'owner',
              });
              const listed = yield* decodeBody(ListAccessPeopleResponseSchema, people.text);
              const memberships = listed.items.find(({ principalId }) => principalId === member)?.memberships ?? [];
              expect(memberships.map(({ provenance }) => provenance?.created.state)).toContain('unknown');

              // A company administrator reads the same rows without the authority metadata.
              const narrowed = yield* assignmentsOfMember(accessCase, handler, 'companyAdmin');
              expect(narrowed.items.map(({ provenance }) => provenance)).toEqual([undefined]);

              // The machine approved and consented to nothing.
              expect(yield* decisionsRecorded(accessCase)).toBe(decisionsBefore);
            }),
          ),
        ),
      { timeout: 150_000 },
    );
  },
);

// ---------------------------------------------------------------------------------------------
// A name revoked between two reads
// ---------------------------------------------------------------------------------------------

const LIST_MANAGED = 'core.identity.principal.list-managed';
const READ_PERSONAL_DATA = 'core.identity.principal.read-personal-data';

/** Revokes the member's assignments of every role that carries the capability, as Core's own revoke does. */
const endAssignmentsOf = (accessCase: AccessAdminCase, capabilityKey: string) =>
  accessCase.admin
    .unsafe(
      `update core.access_assignments set status = 'revoked'
        where tenant_id = '${accessCase.tenantId}'
          and principal_id = '${accessCase.ids.get('member')?.principalId ?? ''}'
          and role_revision_id in (select role_revision_id from core.access_role_revisions
                                    where cells_json @> '[{"capabilityKey":"${capabilityKey}"}]')`,
    )
    .pipe(Effect.orDie);

const managedListOf = (handler: ShellHandler) =>
  post(handler, {
    path: '/auth/identity/api-keys/managed/list',
    payload: { limit: 100, offset: 0, scope: 'tenant-managed' },
    persona: 'member',
  });

const managedItemsOf = Effect.fn('RevokedNameProof.items')(function* itemsEffect(handler: ShellHandler) {
  const response = yield* managedListOf(handler);
  expect({ status: response.status, text: response.status === 200 ? '' : response.text }).toEqual({
    status: 200,
    text: '',
  });
  return (yield* decodeBody(ManagedApiKeyListResponseSchema, response.text)).items;
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'the Shell decides a principal name again on every read',
  (suite) => {
    suite.effect(
      'drops the name and its ordering after the name grant ends, then refuses the list after its own grant ends',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* revokeThenRead() {
              // Three managed identities whose names sort opposite to their ids, so the order shows which was used.
              yield* accessCase.admin.unsafe(
                `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
                 values ('00000000-0000-4000-8000-00000000c001', '${accessCase.tenantId}', 'service', 'Charlie', 'active'),
                        ('00000000-0000-4000-8000-00000000c002', '${accessCase.tenantId}', 'service', 'Bravo', 'active'),
                        ('00000000-0000-4000-8000-00000000c003', '${accessCase.tenantId}', 'service', 'Alpha', 'active')`,
              );
              const handler = yield* shellHandlerFor(accessCase);
              expect((yield* managedListOf(handler)).status).toBe(403);
              yield* accessCase.assignRole({ capabilityKeys: [LIST_MANAGED], persona: 'member' });
              yield* accessCase.assignRole({ capabilityKeys: [READ_PERSONAL_DATA], persona: 'member' });

              const named = yield* managedItemsOf(handler);
              // The fixture's own workload identity is the fourth.
              expect(named.map(({ displayName }) => displayName)).toEqual([
                'Alpha',
                'Bravo',
                'Charlie',
                'P14 workload',
              ]);

              yield* endAssignmentsOf(accessCase, READ_PERSONAL_DATA);
              const unnamed = yield* managedItemsOf(handler);
              expect(unnamed.filter(({ displayName }) => displayName !== undefined)).toEqual([]);
              expect(unnamed.map(({ principalId }) => principalId)).toEqual(
                named.map(({ principalId }) => principalId).toSorted(),
              );

              yield* endAssignmentsOf(accessCase, LIST_MANAGED);
              expect((yield* managedListOf(handler)).status).toBe(403);
            }),
          ),
        ),
      { timeout: 150_000 },
    );
  },
);
