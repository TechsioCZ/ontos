import { AccessPeopleStoreLive } from '../../../../../packages/core-runtime/src/access/intent/people-store.ts';
import { AccessTeamStoreLive } from '../../../../../packages/core-runtime/src/access/intent/teams.ts';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Effect, FileSystem, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it, rs } from 'effect-rstest';

import { TenantAccessBootstrapLive } from '../../../../../packages/core-runtime/src/access/bootstrap/bootstrap-tenant-access.ts';
import { AccessCatalogModulesSchema } from '../../../../../packages/core-runtime/src/access/catalog/module-schema.ts';
import {
  AccessChangesCommands,
  AccessChangesCommandsLive,
} from '../../../../../packages/core-runtime/src/access/changes/commands.ts';
import { AccessChangesStoreLive } from '../../../../../packages/core-runtime/src/access/changes/persistence/drizzle-store.ts';
import { AccessReleasePublicationStoreLive } from '../../../../../packages/core-runtime/src/access/changes/persistence/publication-store.ts';
import { publishAccessCatalogRelease } from '../../../../../packages/core-runtime/src/access/changes/release-publication.ts';
import { AccessChangesStore } from '../../../../../packages/core-runtime/src/access/changes/persistence/store.ts';
import { followsFullAccess } from '../../../../../packages/core-runtime/src/access/changes/release-roles.ts';
import { planRoleCellEdit } from '../../../../../packages/core-runtime/src/access/changes/role-edits.ts';
import { RoleRevisionIdSchema } from '../../../../../packages/core-runtime/src/access/ids.ts';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '../../../../../packages/core-runtime/src/access/compiler/spice-db-compiler.ts';
import { AccessCatalogSnapshotWriterLive } from '../../../../../packages/core-runtime/src/access/intent/catalog-snapshot-writer.ts';
import { AccessMembershipStoreLive } from '../../../../../packages/core-runtime/src/access/intent/memberships.ts';
import { AccessProjectionCompiler } from '../../../../../packages/core-runtime/src/access/intent/projection-compiler.ts';
import { AccessProjectionWriterLive } from '../../../../../packages/core-runtime/src/access/intent/projection-writer.ts';
import { TenantIntentLoaderLive } from '../../../../../packages/core-runtime/src/access/intent/tenant-intent-loader.ts';
import { AccessWriteJournalStoreLive } from '../../../../../packages/core-runtime/src/access/lifecycle/persistence/journal-store.ts';
import { TrustedPrincipalContextSchema } from '../../../../../packages/core-runtime/src/actions/principal-context.ts';
import type { AccessCatalogModule } from '../../../../../packages/core-runtime/src/authorization/access-declaration.ts';
import { CoreDatabase } from '../../../../../packages/core-runtime/src/db/client.ts';
import { coreRelations } from '../../../../../packages/core-runtime/src/db/schema.ts';
import { reconcileStageContextBootstraps } from '../../../../../packages/core-runtime/src/install/stage-context-bootstrap.ts';
import type { OperationalScope } from '../../../../../packages/core-runtime/src/operations/context.ts';
import { loadSpiceDbConfig } from '../../../../../packages/core-runtime/src/permissions/config.ts';
import { spiceDbTransport } from '../../../../../packages/core-runtime/src/permissions/spicedb-transport.node.ts';
import { createTemplateDatabase } from '../../../../../packages/core-runtime/tests/support/access-scenarios/database.ts';
import { makeTestDatabaseFromClient } from '../../../../../packages/core-runtime/tests/support/database.ts';
import { mountChannelPublication } from '../../support/operator-http.fixture.ts';
import { scratchDatabase } from '../../support/scratch-database.fixture.ts';

/*
 * #1746: a Tenant that existed before D27, through the mounted route of one D27 operation. Its release has no D27 entry;
 * the later release is published and the Tenant adopts the capability and takes it back with Core's own commands, the
 * ones the Novinky screen calls. The same request is refused, answered and refused again. The run keeps its own
 * database, because a published release is global to one.
 */

const MODULE_KEY = 'commerce.channel-publication';
const LIST_TARGETS = `${MODULE_KEY}.list-targets.read`;
const FULL_ACCESS = 'Plný přístup';
const uid = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;
const OWNER = uid(2);
const OWNER_BINDING = uid(11);

/** The D27 module and Core's own Shell as the checked catalog artifact ships them. */
const releaseModules = Effect.gen(function* loadCatalog() {
  const fileSystem = yield* FileSystem.FileSystem;
  const source = yield* fileSystem.readFileString(
    new URL('../../../../../topology/authorization-catalog.json', import.meta.url).pathname,
  );
  const artifact = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ modules: AccessCatalogModulesSchema })),
  )(source);
  const moduleOf = (moduleId: string) =>
    Effect.fromOption(Option.fromUndefinedOr(artifact.modules.find((module) => module.moduleId === moduleId)));
  const [shell, party, publication] = yield* Effect.all([
    moduleOf('core.shell'),
    moduleOf('party.registry'),
    moduleOf(MODULE_KEY),
  ]);
  const before: readonly AccessCatalogModule[] = [party, shell];
  return { after: [...before, publication], before };
}).pipe(Effect.orDie);

/** Core's access services over one database and the environment's SpiceDB, as the Shell composes them. */
const coreAccess = Effect.fnUntraced(function* coreAccess(runtime: PgClient.PgClient) {
  const spiceDb = yield* loadSpiceDbConfig();
  const executor = yield* makeTestDatabaseFromClient(runtime, coreRelations);
  const rpc = spiceDbTransport.open(spiceDb, 10_000);
  yield* Effect.addFinalizer(() => Effect.sync(() => rpc.close()));
  const platforms = Layer.mergeAll(
    Layer.succeed(CoreDatabase, { executor }),
    Layer.effect(
      AccessProjectionCompiler,
      Effect.sync(() => makeAccessProjectionCompiler(makeAccessProjectionTransport(spiceDb))),
    ),
    NodeServices.layer,
  );
  const stores = Layer.mergeAll(
    platforms,
    TenantIntentLoaderLive.pipe(Layer.provide(platforms)),
    AccessWriteJournalStoreLive.pipe(Layer.provide(platforms)),
    AccessChangesStoreLive.pipe(Layer.provide(platforms)),
    AccessPeopleStoreLive.pipe(Layer.provide(platforms)),
    AccessTeamStoreLive.pipe(Layer.provide(platforms)),
    AccessMembershipStoreLive.pipe(Layer.provide(platforms)),
    AccessReleasePublicationStoreLive.pipe(Layer.provide(platforms)),
  );
  const catalog = AccessCatalogSnapshotWriterLive.pipe(Layer.provide(stores));
  const writer = AccessProjectionWriterLive.pipe(Layer.provide(stores));
  return yield* Layer.build(
    Layer.mergeAll(
      catalog,
      writer,
      TenantAccessBootstrapLive.pipe(Layer.provide(Layer.mergeAll(stores, catalog, writer))),
      AccessChangesCommandsLive.pipe(Layer.provide(Layer.mergeAll(stores, writer))),
      stores,
    ),
  );
});

const tenantFile = (tenantId: string) => ({
  attachedLogins: [],
  retiredPrincipals: [],
  retiredTenants: [],
  tenants: [
    {
      accounts: [
        {
          authBindingId: OWNER_BINDING,
          displayName: 'Owner',
          owner: true,
          principalId: OWNER,
          providerUserId: `auth-owner-${tenantId}`,
          roles: [],
        },
      ],
      tenant: {
        defaultLocale: 'cs',
        displayName: 'Existing tenant',
        legalEntity: {
          legalEntityId: uid(5),
          legalName: 'Existing tenant s.r.o.',
          registrationCountry: 'CZ',
          registrationNumber: 'D27-1',
        },
        moduleKey: 'party.registry',
        moduleStateId: uid(21),
        slug: 'existing-tenant',
        tenantId,
      },
    },
  ],
});

const services = Layer.mergeAll(
  makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([])),
  NodeServices.layer,
  NodeCrypto.layer,
  Reactivity.layer,
);

// The published composition and the gateway assertion are read against the real clock.
it.layer(services, { excludeTestServices: true })('a tenant that existed before D27 (#1746)', (suite) => {
  suite.effect(
    'is refused on a mounted D27 route until its adoption, answered after it and refused again after the undo',
    () =>
      Effect.scoped(
        Effect.gen(function* existingTenantUsesD27() {
          const database = yield* scratchDatabase;
          yield* createTemplateDatabase(database.admin);
          yield* Effect.addFinalizer(() => Effect.sync(() => rs.unstubAllEnvs()));
          rs.stubEnv('DATABASE_ADMIN_URL', database.adminUrl);
          rs.stubEnv('DATABASE_URL', database.runtimeUrl);
          expect((yield* loadDatabaseConnectionPair()).runtime.connectionString).toBe(database.runtimeUrl);

          const tenantId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
          const release = yield* releaseModules;
          const core = yield* coreAccess(database.runtime);
          yield* reconcileStageContextBootstraps(tenantFile(tenantId), {
            authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
            composition: { contracts: [] },
            modules: release.before,
          }).pipe(Effect.provide(core));
          yield* database.admin.unsafe(
            `insert into core.tenant_module_states (tenant_module_state_id, tenant_id, module_key, state)
             values (gen_random_uuid(), '${tenantId}', '${MODULE_KEY}', 'active')`,
          );

          // Loaded afresh after the database is named: Core's layers take the environment when their module loads.
          rs.resetModules();
          const api = yield* Effect.promise(async () => await import('../../../api/index.ts'));
          const mounted = yield* mountChannelPublication(api.makeChannelPublicationApiRuntime);
          const caller = {
            authBindingId: OWNER_BINDING,
            authContextRef: 'session:existing-tenant',
            authMethod: 'session' as const,
            principalId: OWNER,
            tenantId,
          };
          const listTargets = mounted.read(caller, 'list-targets', {});
          const before = yield* listTargets;
          expect(before.status, before.text).toBe(403);

          const changes = Context.get(core, AccessChangesCommands);
          const scope: OperationalScope = {
            ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)(caller)),
            correlationId: 'existing-tenant',
          };
          // ADR-0030 (accepted 19 December 2026, #2249): the unchanged "Plný přístup" follows releases by itself and is
          // never adopted into. The owner takes one approval cell out of it before the release, so it still holds its
          // whole release but is an ordinary Role, and only an Adoption gives it the D27 capability.
          const store = Context.get(core, AccessChangesStore);
          const full = (yield* store.loadTenantChanges(scope)).roles.find((candidate) => followsFullAccess(candidate));
          const cells = full?.revision.cells ?? [];
          const approval = cells.find(
            (cell) =>
              cell.mode === 'approve' &&
              cells.some((other) => other.capabilityKey === cell.capabilityKey && other.mode === 'run'),
          );
          const current = yield* store.loadPublishedCatalog();
          const edit =
            full === undefined || approval === undefined
              ? undefined
              : planRoleCellEdit(
                  full,
                  [],
                  [approval],
                  RoleRevisionIdSchema.make(yield* (yield* SecureRandom.SecureRandom).uuidV4()),
                );
          if (edit === undefined || Option.isNone(current)) {
            yield* Effect.die(new Error('The tenant has no unchanged "Plný přístup" with an approval cell'));
            return;
          }
          yield* store.recordRoleRevision({
            catalogSnapshotId: current.value.id,
            decidedAt: yield* DateTime.nowAsDate,
            edit: { ...edit, targetRevisionId: RoleRevisionIdSchema.make(edit.targetRevisionId) },
            scope,
          });
          // The promotion step: the later release is published and each tenant's Novinky items are recorded.
          const published = yield* publishAccessCatalogRelease({ modules: release.after }).pipe(Effect.provide(core));
          expect(published.outcome).toBe('published');
          // The publication grants nothing.
          expect((yield* listTargets).status).toBe(403);

          const view = yield* changes.read(scope);
          const item = yield* Effect.fromOption(
            Option.fromUndefinedOr(view.items.find(({ capabilityKey }) => capabilityKey === LIST_TARGETS)),
          );
          const role = yield* Effect.fromOption(
            Option.fromUndefinedOr(view.roles.find(({ name }) => name === FULL_ACCESS)),
          );
          // The role that still holds the whole catalog it started on is the one the release suggests.
          expect(item.suggestedRoleIds).toEqual([role.roleId]);
          const preview = yield* changes.preview(scope, { itemIds: [item.id], mode: 'adopt' });
          const catalogSnapshotId = yield* Effect.fromOption(Option.fromUndefinedOr(published.catalogSnapshotId));
          yield* changes.adopt(scope, {
            catalogSnapshotId,
            idempotencyKey: 'adopt-list-targets',
            itemIds: [item.id],
            previewToken: preview.token,
          });
          const answered = yield* listTargets;
          expect(answered.status, answered.text).toBe(200);

          const undo = yield* changes.preview(scope, { itemIds: [item.id], mode: 'undo' });
          yield* changes.undo(scope, {
            catalogSnapshotId,
            idempotencyKey: 'undo-list-targets',
            itemIds: [item.id],
            previewToken: undo.token,
          });
          expect((yield* listTargets).status).toBe(403);
        }),
      ),
    { timeout: 120_000 },
  );
});
