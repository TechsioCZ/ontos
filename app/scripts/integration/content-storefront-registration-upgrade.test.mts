import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { migrate } from 'drizzle-orm/effect-postgres/migrator';
import { Effect, FileSystem, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';
import type { SqlError } from 'effect/sql/SqlError';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../database/identity-enrollment.ts';
import { ContentDocumentSchema } from '../../packages/content-contracts/src/document/document.ts';
import type { ContentScope } from '../../packages/content-contracts/src/domain/scope.ts';
import { SubjectKeySchema } from '../../packages/content-contracts/src/domain/subject.ts';
import { TrustedPrincipalContextSchema } from '../../packages/core-runtime/src/actions/principal-context.ts';
import { findPostgresFailure } from '../../packages/core-runtime/src/database/postgres-failure.ts';
import { loadDatabaseConnectionPair } from '../../packages/core-runtime/src/db/config.ts';
import { coreRelations } from '../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../packages/core-runtime/src/db/scoped-transaction.ts';
import { withTrustedClock } from '../../packages/core-runtime/src/operations/transaction-time.ts';
import type { ScopedTransactionExecutor } from '../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
  makeTestPgSession,
} from '../../packages/core-runtime/tests/support/database.ts';
import {
  StorefrontApplicationIdSchema,
  StorefrontRegistryResourceIdSchema,
} from '../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { publishedContentQueryServiceForScope } from '../../verticals/content/src/services/published-content-query.service.ts';
import { selectionDeterminationService } from '../../verticals/content/src/services/selection-determination.service.ts';
import { readMigrations } from '../migration-reader.mts';
import { collectToolingProcess } from '../tests/tooling-process-fixture.mts';

/*
 * The upgrade of a populated database by the registration binding of Storefront determinations (#2230, #2292, #2365).
 * An empty database of this run's own gets the Storefront Registry chain and the Content chain up to, but without, the
 * binding. Two Tenants then hold determinations of the Tenant, a Channel and two Storefronts, written as that release
 * left them. Both Tenants registered the first Storefront id; the second is registered in one of them only. The rest
 * of the Content chain is applied as the table owner, and Content's own services read the result as the runtime role.
 * The Registry's rows are written by its own routine; its HTTP API and Shell are absent.
 */
const BINDING = '20261214095946_determination-storefront-registration';
/** The text of the binding that later databases compare theirs with. An applied migration is never edited again. */
const BINDING_HASH = '7c37f33fe657304360ae597463e045117fe31937c04eb37593404b93b43f644e';
const verticals = fileURLToPath(new URL('../../verticals', import.meta.url));
const contentMigrations = path.join(verticals, 'content', 'drizzle');

const NO_REGISTRATION = '00000000-0000-0000-0000-000000000000';
const FIRST_TENANT = '00000000-0000-4000-8000-000000000a01';
const SECOND_TENANT = '00000000-0000-4000-8000-000000000b01';
const principalId = '00000000-0000-4000-8000-0000000000c1';
const LANGUAGE = 'cs';
const USE = 'about-us';
/** The key of a use without a subject, and a set cursor before every entry. */
const NO_SUBJECT = SubjectKeySchema.make('');
const SET_START = { language: '', subjectKey: '', useKey: '' };
const APPEND_ONLY = '55000';
const CHECK_VIOLATION = '23514';
const SET_TENANT = "select set_config('ontos.tenant_id', $1, true)";
const BOUND_TABLES = ['content_change', 'selection_event', 'use_selection'] as const;
const HISTORY_TABLES = ['content_change', 'selection_event'] as const;

const storefront = (storefrontAppId: string) =>
  ({
    channel: 'B2C',
    kind: 'STOREFRONT',
    storefrontAppId: StorefrontApplicationIdSchema.make(storefrontAppId),
  }) as const;
/** Registered by both Tenants before the upgrade. */
const shared = storefront('shop-shared');
/** Registered by the second Tenant only: the first one's rows name no application the Registry holds. */
const orphaned = storefront('shop-orphaned');
const channel = { channel: 'B2C', kind: 'CHANNEL' } as const;
const tenantWide = { kind: 'TENANT' } as const;
const targets: readonly ContentScope[] = [tenantWide, channel, shared, orphaned];

const channelOf = (target: ContentScope) => (target.kind === 'TENANT' ? null : target.channel);
const storefrontOf = (target: ContentScope) => (target.kind === 'STOREFRONT' ? target.storefrontAppId : null);
const labelOf = (target: ContentScope) => storefrontOf(target) ?? target.kind;

const databaseUrl = (connectionString: string, database: string) => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.href;
};

const refusedWith = <A, R>(code: string, operation: Effect.Effect<A, SqlError, R>, constraint?: string) =>
  operation.pipe(
    Effect.flip,
    Effect.map((failure) =>
      expect(Option.getOrUndefined(findPostgresFailure(failure))).toMatchObject(
        constraint === undefined ? { code } : { code, constraint },
      ),
    ),
  );

/** Applies the whole chain of one owner with that owner's own migration command, as the deployed migrator does. */
const migrateOwner = Effect.fnUntraced(function* migrateOwner(owner: string, adminUrl: string) {
  const directory = path.join(verticals, owner);
  const { status, stderr, stdout } = yield* collectToolingProcess(
    ChildProcess.make(
      path.join(directory, 'node_modules/.bin/drizzle-kit'),
      ['migrate', '--config', 'drizzle.config.ts'],
      {
        cwd: directory,
        env: { APP_ENV_PATH: '/dev/null', DATABASE_ADMIN_URL: adminUrl },
        extendEnv: true,
        stderr: 'pipe',
        stdin: 'ignore',
        stdout: 'pipe',
      },
    ),
  ).pipe(Effect.scoped, Effect.timeout('60 seconds'));
  expect(status, `${stdout}${stderr}`).toBe(0);
});

/** One published variant per target, chosen for the same use of that exact target, before rows named a registration. */
const seedDeterminations = Effect.fnUntraced(function* seedDeterminations(admin: PgClient.PgClient, tenantId: string) {
  const contentId = randomUUID();
  yield* admin.unsafe(
    `insert into content.content (tenant_id, id, kind, internal_name, created_by_principal_id)
     values ($1, $2, 'PAGE', 'About us', $3)`,
    [tenantId, contentId, principalId],
  );
  const publications = new Map<
    ContentScope,
    { changePosition: number; contentId: string; revisionId: string; variantId: string }
  >();
  for (const [index, target] of targets.entries()) {
    const position = (index + 1) * 2;
    const variantId = randomUUID();
    const revisionId = randomUUID();
    const key = [tenantId, target.kind, channelOf(target), storefrontOf(target)];
    publications.set(target, { changePosition: position - 1, contentId, revisionId, variantId });
    const document = yield* Schema.decodeUnknownEffect(ContentDocumentSchema)({ blocks: [], title: labelOf(target) });
    yield* admin.unsafe(
      `insert into content.content_variant (tenant_id, scope_kind, channel, storefront_app_id, content_id, id, language)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [...key, contentId, variantId, LANGUAGE],
    );
    yield* admin.unsafe(
      `insert into content.content_revision (tenant_id, variant_id, id, author_principal_id, document, sequence)
       values ($1, $2, $3, $4, $5::jsonb, 1)`,
      [tenantId, variantId, revisionId, principalId, JSON.stringify(document)],
    );
    yield* admin.unsafe(
      `update content.content_variant set head_revision_id = $3, published_revision_id = $3,
         publication_state = 'PUBLISHED', publication_version = 1 where tenant_id = $1 and id = $2`,
      [tenantId, variantId, revisionId],
    );
    yield* admin.unsafe(
      `insert into content.content_change (tenant_id, position, kind, content_id, variant_id, revision_id)
       values ($1, $2, 'PUBLICATION_CHANGED', $3, $4, $5)`,
      [tenantId, position - 1, contentId, variantId, revisionId],
    );
    yield* admin.unsafe(
      `insert into content.publication_event (tenant_id, change_position, kind, principal_id, variant_id, revision_id)
       values ($1, $2, 'PUBLISHED', $3, $4, $5)`,
      [tenantId, position - 1, principalId, variantId, revisionId],
    );
    yield* admin.unsafe(
      `insert into content.content_change (tenant_id, target_kind, channel, storefront_app_id, position, kind,
         content_id, variant_id, language, use_key, subject_key)
       values ($1, $2, $3, $4, $5, 'SELECTION_CHANGED', $6, $7, $8, $9, '')`,
      [...key, position, contentId, variantId, LANGUAGE, USE],
    );
    yield* admin.unsafe(
      `insert into content.selection_event (tenant_id, target_kind, channel, storefront_app_id, change_position,
         previous_choice, new_choice, new_variant_id, language, use_key, principal_id)
       values ($1, $2, $3, $4, $5, 'UNSET', 'VARIANT', $6, $7, $8, $9)`,
      [...key, position, variantId, LANGUAGE, USE, principalId],
    );
    yield* admin.unsafe(
      `insert into content.use_selection (tenant_id, target_kind, channel, storefront_app_id, choice, variant_id,
         language, use_key)
       values ($1, $2, $3, $4, 'VARIANT', $5, $6, $7)`,
      [...key, variantId, LANGUAGE, USE],
    );
  }
  yield* admin.unsafe('insert into content.change_position (tenant_id, position) values ($1, $2)', [
    tenantId,
    targets.length * 2,
  ]);
  return (target: ContentScope) => Option.getOrThrow(Option.fromNullishOr(publications.get(target)));
});

/** A database of this run's own with the Registry chain and the Content chain that precedes the binding. */
const previousRelease = Effect.gen(function* previousReleaseEffect() {
  const fs = yield* FileSystem.FileSystem;
  const previous = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-content-registration-upgrade-' });
  const identities = yield* loadDatabaseConnectionPair({
    envPath: path.join(previous, 'absent'),
  });
  const database = `ontos_test_registration_${randomUUID().replaceAll('-', '')}`;
  const source = yield* makeTestPgClient(identities.admin.connectionString);
  yield* Effect.acquireRelease(source.unsafe(`create database "${database}"`), () =>
    source.unsafe(`drop database if exists "${database}" with (force)`).pipe(Effect.orDie),
  );
  const adminUrl = databaseUrl(identities.admin.connectionString, database);
  const admin = yield* makeTestPgClient(adminUrl);
  const owner = yield* makeTestDatabaseFromClient(admin, coreRelations);
  const migrations = readMigrations(contentMigrations).map(({ hash, name }) => ({ hash, name }));
  const prefix = migrations.slice(0, 5);
  expect(prefix.map(({ name }) => name)).toEqual([
    '20261129144526_content-foundation',
    '20261129144527_enforce-content-grants',
    '20261129165852_harden-content-history',
    '20261210211246_searchable-content-title',
    '20261211155032_published-content-search-function',
  ]);
  expect(migrations[prefix.length]).toEqual({ hash: BINDING_HASH, name: BINDING });
  for (const { name } of prefix) {
    yield* fs.makeDirectory(path.join(previous, name));
    yield* fs.copyFile(path.join(contentMigrations, name, 'migration.sql'), path.join(previous, name, 'migration.sql'));
  }
  // The migrator reads its folder synchronously; a failure to read it is a defect of the suite.
  yield* Effect.suspend(() =>
    migrate(owner, {
      migrationsFolder: previous,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations_content',
    }),
  );
  const journal = admin.unsafe<{ readonly hash: string; readonly id: number; readonly name: string }>(
    'select id, name, hash from drizzle.__drizzle_migrations_content order by id',
  );
  expect((yield* journal).map(({ hash, name }) => ({ hash, name }))).toEqual(prefix);
  expect(
    yield* admin.unsafe(`select table_name from information_schema.columns
    where table_schema = 'content' and column_name = 'storefront_application_id'`),
  ).toEqual([]);
  yield* migrateOwner('storefront-registry', adminUrl);
  const runtime = yield* makeTestPgSession(databaseUrl(identities.runtime.connectionString, database));
  for (const client of [admin, runtime]) {
    expect(yield* client.unsafe('select current_database() as name')).toEqual([{ name: database }]);
  }
  return {
    admin,
    journal,
    migrations,
    runtime,
    upgrade: migrateOwner('content', adminUrl),
  };
});

const RegisteredSchema = Schema.TaggedStruct('created', {
  storefrontApplicationId: StorefrontRegistryResourceIdSchema,
});

/** What the runtime role of a release sees and writes, in transactions scoped as Core scopes them. */
const runtimeOf = Effect.fnUntraced(function* runtimeOf(client: PgClient.PgClient) {
  const executor = yield* makeTestDatabaseFromClient(client, coreRelations);
  const inTenant = <Value, Failure, Requirements>(
    tenantId: string,
    program: (
      transaction: ScopedTransactionExecutor,
      scope: Parameters<typeof installOperationalScope>[1],
    ) => Effect.Effect<Value, Failure, Requirements>,
  ) =>
    executor.transaction((raw) =>
      Effect.gen(function* scopedTransaction() {
        const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          authContextRef: 'job:content-registration-upgrade:run:1',
          authMethod: 'system',
          principalId,
          tenantId,
        });
        const scope = { ...principal, correlationId: 'content-registration-upgrade' };
        return yield* program(yield* installOperationalScope(raw, scope, APP_DATABASE_IDENTITY_ENROLLMENT), scope);
      }).pipe(withTrustedClock(raw)),
    );
  /** Read every change, including the publication IDs a successor still receives before making a choice. */
  const told = (tenantId: string, target: ContentScope, storefrontApplicationId?: string) =>
    inTenant(
      tenantId,
      Effect.fnUntraced(function* readTarget(transaction, scope) {
        const content = yield* publishedContentQueryServiceForScope(transaction, scope);
        const asked = { language: LANGUAGE, storefrontApplicationId, target };
        const detail = yield* content.determinations({ ...asked, subjectKey: NO_SUBJECT, useKeys: [USE] });
        const set = yield* content.setRows({ ...asked, after: SET_START, useKey: USE }, 100);
        const changes = yield* content.changes(asked, 0, Number.MAX_SAFE_INTEGER, 100);
        return {
          changes: changes.map(({ changePosition, contentId, kind, previousVariantId, revisionId, variantId }) => ({
            changePosition,
            contentId,
            kind,
            previousVariantId,
            revisionId,
            variantId,
          })),
          detail: detail.map(({ determination }) => determination),
          set: set.map(({ determination }) => determination),
        };
      }),
    );
  /** Registers an application through the Registry's own routine and answers the id it issued. */
  const register = (tenantId: string, { storefrontAppId }: typeof shared) =>
    Effect.gen(function* registerApplication() {
      yield* client.unsafe(SET_TENANT, [tenantId]);
      const [row] = yield* client.unsafe<{ readonly payload: unknown }>(
        'select payload from storefront_registry.register_storefront_application($1::uuid, $2::jsonb)',
        [
          tenantId,
          JSON.stringify({
            actionInvocationId: randomUUID(),
            allowedChannels: ['B2C'],
            allowedOrigins: [],
            effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z', effectiveTo: null },
            lifecycle: 'ACTIVE',
            principalId,
            reason: 'Content registration upgrade',
            recordedAt: '2026-12-01T00:00:00.000Z',
            storefrontAppId,
          }),
        ],
      );
      return (yield* Schema.decodeUnknownEffect(RegisteredSchema)(row?.payload)).storefrontApplicationId;
    }).pipe(client.withTransaction);
  /** The Tenants whose rows one table shows, with the scope of one Tenant installed or with none. */
  const visibleTenants = (table: string, tenantId?: string) => {
    const read = client
      .unsafe<{ readonly tenantId: string }>(
        `select tenant_id::text as "tenantId" from content.${table} order by tenant_id`,
      )
      .pipe(Effect.map((rows) => rows.map((row) => row.tenantId)));
    return tenantId === undefined
      ? read
      : client.unsafe(SET_TENANT, [tenantId]).pipe(Effect.andThen(read), client.withTransaction);
  };
  return { inTenant, register, told, visibleTenants };
});

/** Compare all fields in primary-key order. The only new field must name the measured registration. */
const storedRows = (admin: PgClient.PgClient) =>
  Effect.forEach(
    BOUND_TABLES,
    (table) =>
      admin
        .unsafe<{ readonly row: { readonly storefront_app_id: string | null; readonly tenant_id: string } }>(
          `select to_jsonb(stored) as row from content.${table} as stored
         order by tenant_id, ${table === 'content_change' ? 'position' : 'id'}`,
        )
        .pipe(Effect.map((rows) => rows.map(({ row }) => row))),
    { concurrency: 1 },
  );

type PublicationOf = Effect.Success<ReturnType<typeof seedDeterminations>>;

/** Publication invalidations follow variant scope. Only selection changes and actual choices follow the UUID. */
const expectedRead = (
  pageOf: PublicationOf,
  target: ContentScope,
  selected?: ReturnType<PublicationOf>,
  position?: number,
) => {
  const scopes = target.kind === 'TENANT' ? [tenantWide] : [tenantWide, channel];
  const publications = (target.kind === 'STOREFRONT' ? [...scopes, target] : scopes).map((scope) => ({
    ...pageOf(scope),
    kind: 'PUBLICATION_CHANGED',
    previousVariantId: null,
  }));
  if (selected === undefined) {
    return { changes: publications, detail: [], set: [] };
  }
  const { changePosition, contentId, revisionId, variantId } = selected;
  const variant = { contentId, publication: { revisionId, state: 'PUBLISHED' }, variantId };
  const choices = [{ choice: 'VARIANT', target, variant }];
  const selection = {
    changePosition: position ?? changePosition + 1,
    contentId,
    kind: 'SELECTION_CHANGED',
    previousVariantId: null,
    revisionId: null,
    variantId,
  };
  return { changes: [...publications, selection], detail: choices, set: choices };
};

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    '2365 binds populated Storefront selections to their Tenant registration and keeps unmatched choices hidden',
    () =>
      Effect.gen(function* populatedUpgrade() {
        const { admin, journal, migrations, runtime, upgrade } = yield* previousRelease;
        const { inTenant, register, told, visibleTenants } = yield* runtimeOf(runtime);
        const first = yield* seedDeterminations(admin, FIRST_TENANT);
        const second = yield* seedDeterminations(admin, SECOND_TENANT);
        const firstShared = yield* register(FIRST_TENANT, shared);
        const secondShared = yield* register(SECOND_TENANT, shared);
        const secondOrphaned = yield* register(SECOND_TENANT, orphaned);
        const registrations = new Map<string, string>([
          [`${FIRST_TENANT}/${shared.storefrontAppId}`, firstShared],
          [`${FIRST_TENANT}/${orphaned.storefrontAppId}`, NO_REGISTRATION],
          [`${SECOND_TENANT}/${shared.storefrontAppId}`, secondShared],
          [`${SECOND_TENANT}/${orphaned.storefrontAppId}`, secondOrphaned],
        ]);
        const before = yield* storedRows(admin);
        for (const tenantId of [FIRST_TENANT, SECOND_TENANT]) {
          expect(before.map((rows) => rows.filter((row) => row.tenant_id === tenantId).length)).toEqual([8, 4, 4]);
        }
        const expected = before.map((rows) =>
          rows.map((row) => ({
            ...row,
            storefront_application_id:
              row.storefront_app_id === null ? null : registrations.get(`${row.tenant_id}/${row.storefront_app_id}`),
          })),
        );

        // Check the same rows, positive reads and protections after the upgrade and after a replay.
        const checkUpgrade = Effect.gen(function* checkUpgrade() {
          expect(yield* storedRows(admin)).toEqual(expected);
          for (const [tenantId, pageOf, registration] of [
            [FIRST_TENANT, first, firstShared],
            [SECOND_TENANT, second, secondShared],
          ] as const) {
            expect(yield* told(tenantId, tenantWide)).toEqual(expectedRead(pageOf, tenantWide, pageOf(tenantWide)));
            expect(yield* told(tenantId, channel)).toEqual(expectedRead(pageOf, channel, pageOf(channel)));
            expect(yield* told(tenantId, shared, registration)).toEqual(expectedRead(pageOf, shared, pageOf(shared)));
            expect(yield* told(tenantId, shared, randomUUID())).toEqual(expectedRead(pageOf, shared));
            expect(yield* told(tenantId, shared)).toEqual(expectedRead(pageOf, shared));
          }
          expect(yield* told(FIRST_TENANT, shared, secondShared)).toEqual(expectedRead(first, shared));
          expect(yield* told(SECOND_TENANT, orphaned, secondOrphaned)).toEqual(
            expectedRead(second, orphaned, second(orphaned)),
          );
          expect(yield* told(FIRST_TENANT, orphaned, secondOrphaned)).toEqual(expectedRead(first, orphaned));
          expect(yield* told(FIRST_TENANT, orphaned)).toEqual(expectedRead(first, orphaned));

          // The runtime session can touch its own current choices only, even without a Tenant predicate.
          const updated = yield* runtime
            .unsafe(SET_TENANT, [FIRST_TENANT])
            .pipe(
              Effect.andThen(runtime.unsafe('update content.use_selection set version = version returning tenant_id')),
              runtime.withTransaction,
            );
          expect(updated).toEqual(targets.map(() => ({ tenant_id: FIRST_TENANT })));

          for (const table of HISTORY_TABLES) {
            // A CASCADE may also reach a different table's truncate trigger.
            const guards = yield* admin.unsafe(
              `select tgname from pg_trigger where tgrelid = 'content.${table}'::regclass
             and not tgisinternal and tgenabled = 'O' order by tgname`,
            );
            expect(guards).toEqual([{ tgname: `${table}_append_only` }, { tgname: `${table}_no_truncate` }]);
            yield* refusedWith(
              APPEND_ONLY,
              admin.unsafe(`update content.${table} set storefront_application_id = null`),
            );
            yield* refusedWith(APPEND_ONLY, admin.unsafe(`delete from content.${table}`));
            yield* refusedWith(APPEND_ONLY, admin.unsafe(`truncate content.${table} cascade`));
          }
          const security = yield* admin.unsafe(
            `select oid::regclass::text as name, relrowsecurity as enabled, relforcerowsecurity as forced from pg_class
           where oid = any (array['content.content_change', 'content.selection_event', 'content.use_selection',
             'storefront_registry.storefront_applications']::regclass[]) order by 1`,
          );
          expect(security).toEqual(
            [...BOUND_TABLES.map((table) => `content.${table}`), 'storefront_registry.storefront_applications'].map(
              (name) => ({ enabled: true, forced: true, name }),
            ),
          );
          for (const table of BOUND_TABLES) {
            for (const tenantId of [FIRST_TENANT, SECOND_TENANT]) {
              const count = table === 'content_change' ? 8 : 4;
              expect(yield* visibleTenants(table, tenantId), table).toEqual(
                Array.from({ length: count }, () => tenantId),
              );
              // No setter on the same connection after the scoped transaction.
              expect(yield* visibleTenants(table), table).toEqual([]);
            }
            yield* refusedWith(
              CHECK_VIOLATION,
              admin.unsafe(
                `insert into content.${table} select (jsonb_populate_record(stored, jsonb_build_object(
                 'storefront_application_id', null, 'id', gen_random_uuid(), 'use_key', 'legacy-writer',
                 'position', 9, 'change_position', 1))).* from content.${table} as stored
               where storefront_app_id is not null limit 1`,
              ),
              `${table}_storefront_registration_ck`,
            );
          }
        });

        yield* upgrade;
        const applied = yield* journal;
        expect(applied.map(({ hash, name }) => ({ hash, name }))).toEqual(migrations);
        yield* checkUpgrade;

        // A real late registration must not adopt a nil selection, even on replay.
        const laterOrphaned = yield* register(FIRST_TENANT, orphaned);
        expect(laterOrphaned).not.toBe(NO_REGISTRATION);
        expect(yield* told(FIRST_TENANT, orphaned, laterOrphaned)).toEqual(expectedRead(first, orphaned));
        yield* upgrade;
        expect(yield* journal).toEqual(applied);
        yield* checkUpgrade;
        expect(yield* told(FIRST_TENANT, orphaned, laterOrphaned)).toEqual(expectedRead(first, orphaned));

        // Determining the use for the later registration discloses that choice alone and keeps the old history.
        const { variantId } = first(tenantWide);
        yield* inTenant(FIRST_TENANT, (transaction) =>
          Effect.gen(function* determineAgain() {
            const determination = yield* selectionDeterminationService(transaction);
            const key = { language: LANGUAGE, subjectKey: NO_SUBJECT, target: orphaned, useKey: USE };
            const current = yield* determination.lockDetermination(key);
            const previous = yield* Effect.fromOption(current);
            expect(previous).toMatchObject({
              storefrontApplicationId: NO_REGISTRATION,
              variantId: first(orphaned).variantId,
              version: 1,
            });
            const { contentId } = yield* Effect.fromOption(yield* determination.selectableVariant(variantId));
            const recorded = yield* determination.recordDetermination({
              contentId,
              current,
              key,
              next: { choice: 'VARIANT', storefrontApplicationId: laterOrphaned, variantId },
              previous,
              principalId,
            });
            expect(Option.getOrUndefined(recorded)).toMatchObject({ changePosition: 9, version: 2 });
          }),
        );
        expect(yield* told(FIRST_TENANT, orphaned, laterOrphaned)).toEqual(
          expectedRead(first, orphaned, first(tenantWide), 9),
        );
        const feed = yield* admin.unsafe(
          `select previous_variant_id as previous, storefront_application_id::text as "applicationId"
         from content.content_change where tenant_id = $1 and storefront_app_id = $2 order by position`,
          [FIRST_TENANT, orphaned.storefrontAppId],
        );
        expect(feed).toEqual([
          { applicationId: NO_REGISTRATION, previous: null },
          { applicationId: laterOrphaned, previous: null },
        ]);
      }),
    120_000,
  );
});
