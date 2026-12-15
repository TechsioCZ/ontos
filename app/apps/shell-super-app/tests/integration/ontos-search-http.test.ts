import {
  DATABASE_POOLS,
  PARTY_REGISTRY_WORKER_IDENTITY,
  loadDatabaseConfig,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { CoreDatabase, makeCoreDatabase } from '@app/core-runtime/db/client';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffUnitRegistration,
} from '@app/core-runtime/search/foundation/contracts';
import {
  staffFirstBuildScope,
  staffFirstBuildTransaction,
} from '@app/core-runtime/search/foundation/staff-first-build';
import { makeCoreSearchStaffWriters } from '@app/core-runtime/search/structured/persistence-write';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { createEffectBffTestHandler } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { publishApplicationCompositionAuthority } from '../../../../packages/core-runtime/src/modules/application-composition-authority.ts';
import { AuthenticationService } from '../../api/auth/service.ts';
import type { AuthenticationServiceContract } from '../../api/auth/service.ts';
import { makeShellAuthenticationApiRuntime, shellProductionRuntimeArguments } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import {
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
  shellAuthenticationApiContract,
} from '../../shared/browser-api.ts';
import type { OntosSearchGovernedInput } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import {
  ORDER_CODE,
  ORDER_READ,
  PARTY_NAME,
  PARTY_READ,
  PRIVATE_TERM,
  deniedParty,
  orderEntries,
  orders,
  parties,
  staffAnswers,
  staffContracts,
  visibleParty,
  writeBuyers,
} from '../fixtures/ontos-search.ts';
import {
  replacedDatabase,
  templateDatabaseLayer,
  withAccessAdminCase,
} from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';

// Only the signed-in session is supplied. Both HTTP routes run the Shell's governed read, access engine,
// PostgreSQL corpus, memo fence and evidence settlement in the same process, across changes to the grant.
const unused = () => Effect.die('Unexpected session operation during staff search');
const signedIn = (principal: TrustedPrincipalContext, legalEntityId: string) => {
  const service: AuthenticationServiceContract = {
    availableTenants: unused,
    createFixtureUser: unused,
    currentSession: unused,
    readShellSession: () =>
      Effect.succeed({
        complete: Effect.succeed({
          availableLegalEntities: [{ legalEntityId, legalName: 'Company' }],
          identity: {
            displayName: 'Member',
            email: 'member@example.test',
            legalEntityId,
            legalName: 'Company',
            principalId: principal.principalId,
            tenantId: principal.tenantId,
          },
          principal,
          setCookieHeaders: [],
          state: 'authenticated' as const,
        }),
        savedPrincipal: Option.some(principal),
        setCookieHeaders: [],
        state: 'authenticated' as const,
      }),
    resolveShellContext: unused,
    resolveTenantContext: unused,
    signIn: unused,
    signOut: unused,
    switchLegalEntity: unused,
    switchTenant: unused,
  };
  return Layer.succeed(AuthenticationService, service);
};

const seedUnit = Effect.fn('OntosSearchHttp.seedUnit')(function* seedUnit(
  principal: TrustedPrincipalContext,
  registration: CoreSearchStaffUnitRegistration,
  entries: readonly CoreSearchStaffEntryWriteInput[],
) {
  const { unit } = registration;
  const scope = yield* staffFirstBuildScope(unit.writerModuleKey, principal.principalId, principal.tenantId);
  const writers = yield* makeCoreSearchStaffWriters({
    registrations: [registration],
    writerModuleKey: unit.writerModuleKey,
  });
  yield* staffFirstBuildTransaction(scope, (transaction) =>
    Effect.gen(function* publishUnit() {
      const writer = yield* writers.forTransaction(transaction);
      const { buildingEpoch, servingEpoch } = yield* writer.changeEpoch({ kind: 'begin', unit }, scope);
      for (const entry of entries) {
        expect((yield* writer.write(entry, scope)).applied).toBe(true);
      }
      if (unit.resourceType === parties.unit.resourceType) {
        yield* writeBuyers(writer, scope);
      }
      yield* writer.changeEpoch(
        { expectedEpoch: servingEpoch, kind: 'flip', nextEpoch: buildingEpoch ?? '', unit },
        scope,
      );
    }),
  );
  return (entry: CoreSearchStaffEntryWriteInput) =>
    staffFirstBuildTransaction(scope, (transaction) =>
      writers.forTransaction(transaction).pipe(Effect.flatMap((writer) => writer.write(entry, scope))),
    );
});

const searchRoutes = Effect.fn('OntosSearchHttp.routes')(function* searchRoutes(
  fixture: AccessAdminCase,
  principal: TrustedPrincipalContext,
  company: string,
) {
  const snapshot = yield* makeCompositionSnapshot(staffContracts);
  const admin = yield* makeCoreDatabase(fixture.databases.admin, DATABASE_POOLS.operator);
  yield* admin.executor.transaction((tx) => publishApplicationCompositionAuthority(tx, snapshot));
  yield* provisionFixtureStaffSearch({
    adminConnectionString: Redacted.make(fixture.databases.admin.connectionString),
    principalId: principal.principalId,
    snapshot,
    tenantId: principal.tenantId,
  });
  const runtime = makeShellAuthenticationApiRuntime(
    signedIn(principal, company),
    shellProductionRuntimeArguments[1],
    undefined,
    makeInstalledModuleCatalogLoader(Effect.succeed(snapshot)),
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    fixture.databases,
  );
  const { apiPrefix } = shellAuthenticationApiContract;
  const handler = yield* Effect.acquireRelease(
    Effect.tryPromise(() => createEffectBffTestHandler({ module: { default: runtime }, prefix: apiPrefix })),
    (server) => Effect.promise(server.dispose.bind(server)),
  );
  const post = (path: string, payload: OntosSearchGovernedInput) =>
    Effect.gen(function* postQuery() {
      const request = new Request(`http://shell.test${apiPrefix}/shell/${path}`, {
        body: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(payload),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
      const response = yield* Effect.tryPromise(() => handler.handler(request));
      expect(response.status).toBe(200);
      return yield* Effect.tryPromise(() => response.text());
    });
  return (query: string) =>
    Effect.gen(function* answers() {
      const payload = { compositionRevision: snapshot.composition.revision, query };
      const hints = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OntosSearchSuggestionsResponseSchema), {
        onExcessProperty: 'error',
      })(yield* post('search-suggestions', { ...payload, purpose: 'suggestions' }));
      const page = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OntosSearchResponseSchema), {
        onExcessProperty: 'error',
      })(yield* post('search', payload));
      return { hints, page };
    });
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'governed staff search HTTP',
  (suite) => {
    suite.effect(
      'an exact Order code wins without leaking a denied or revoked Party through its buyer alias',
      () =>
        withAccessAdminCase((fixture) =>
          Effect.scoped(
            Effect.gen(function* buyerNameAccess() {
              const [company, other] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.String, Schema.String]))(
                fixture.companies,
              );
              const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(
                yield* fixture.scopeFor('member', company),
              );
              yield* fixture.assignRole({ capabilityKeys: ['core.shell.resources.search'], persona: 'member' });
              yield* fixture.assignRole({
                capabilityKeys: [ORDER_READ, PARTY_READ],
                legalEntityId: company,
                persona: 'member',
              });
              const search = yield* searchRoutes(fixture, principal, company);
              const shared = yield* makeCoreDatabase(fixture.databases.runtime, DATABASE_POOLS.ownerRequest);
              // The case template grants schema usage only to the shared login. Party writes use its own worker identity.
              yield* fixture.admin.unsafe('grant usage on schema core to party_registry_worker');
              const worker = yield* loadDatabaseConfig({ identity: PARTY_REGISTRY_WORKER_IDENTITY });
              const partyDatabase = yield* makeCoreDatabase(
                {
                  connectionString: replacedDatabase(worker.connectionString, fixture.databases.runtime.database),
                },
                DATABASE_POOLS.ownerRequest,
              );
              yield* seedUnit(principal, orders, orderEntries(company)).pipe(
                Effect.provideService(CoreDatabase, shared),
              );
              const addParty = yield* seedUnit(principal, parties, [visibleParty(company)]).pipe(
                Effect.provideService(CoreDatabase, partyDatabase),
              );

              const baseline = yield* search(ORDER_CODE);
              expect(baseline).toEqual(staffAnswers(principal.tenantId, false));
              yield* fixture.assignRole({ capabilityKeys: [PARTY_NAME], legalEntityId: company, persona: 'member' });
              const named = yield* search(ORDER_CODE);
              expect(named).toEqual(staffAnswers(principal.tenantId, true));

              // A new buyer of an already readable Order, in the same tenant but outside the granted company.
              const added = yield* addParty(deniedParty(other)).pipe(
                Effect.provideService(CoreDatabase, partyDatabase),
              );
              expect(added.applied).toBe(true);
              expect(yield* search(ORDER_CODE)).toEqual(named);
              expect(yield* search(PRIVATE_TERM)).toEqual({
                hints: { suggestions: [] },
                page: { partial: false, reports: [], results: [], total: 0 },
              });

              // The database trigger advances the real access fence. The first request after revocation is typeahead.
              const revoked = yield* fixture.admin.unsafe(
                `update core.access_assignments set status = 'revoked'
                  where tenant_id = $1 and principal_id = $2 and role_revision_id in
                    (select role_revision_id from core.access_role_revisions
                     where cells_json @> jsonb_build_array(jsonb_build_object('capabilityKey', $3::text)))
                  returning role_revision_id`,
                [principal.tenantId, principal.principalId, PARTY_NAME],
              );
              expect(revoked).toHaveLength(1);
              expect(yield* search(ORDER_CODE)).toEqual(baseline);
            }),
          ),
        ),
      { timeout: 150_000 },
    );
  },
);
