import { NodeServices } from '@effect/platform-node';
import { AccessCatalogModulesSchema } from '@app/core-runtime/access/catalog';
import { DatabaseConfig, parseDatabaseConfig } from '@app/core-runtime';
import { hashPassword } from 'better-auth/crypto';
import { eq } from 'drizzle-orm';
import { Config, Console, Context, DateTime, Effect, Exit, FileSystem, Layer, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AuthDatabase, AuthDatabaseFromDatabaseConfigLive } from '../../apps/shell-super-app/api/auth/db/client.ts';
import { account, user } from '../../apps/shell-super-app/api/auth/db/schema.ts';
import { RecordsResponseSchema } from '@app/work-tasks/contracts/records';
import { ApplyCommandPayloadSchema } from '@app/work-tasks/contracts/apply-command';
import type { CreateTaskCommand } from '@app/work-tasks/contracts/apply-command';
import { readAccessCatalogArtifact } from '../authorization-catalog-artifact.mts';
import { resetChildEnvironment, resetEnvironment, validateResetEnvironment } from '../siampark/reset-configuration.mts';
import type { DemoResetChildEnvironment } from '../siampark/reset-configuration.mts';
import { ProcessDatabasePoolsLive } from '../zerops/process-database-pools.mts';
import { policyReleaseEntries, policyRoleCellRows } from './access-policy.mts';
import { demoId } from './fixture-ids.mts';
import { connectSeedClient, DemoSeedError, ownerAction } from './seed-client.mts';

const workspaceRoot = fileURLToPath(new URL('../..', import.meta.url));
const taskModule = 'work.tasks';
const phasePriorities = ['HIGH', 'NORMAL', 'NORMAL', 'NORMAL', 'NORMAL', 'LOW'] as const;
const audience = 'work-tasks';
const applyTask = ownerAction('apply-command', ApplyCommandPayloadSchema);
const fail = (reason: string) => new DemoSeedError({ reason });

const loopback = (url: URL) =>
  url.protocol === 'http:' &&
  ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
  !url.username &&
  !url.password &&
  !url.search &&
  !url.hash;

const LocalShellUrl = Schema.URLFromString.check(Schema.makeFilter((url) => loopback(url) && url.pathname === '/'));
const LocalCompositionUrl = Schema.URLFromString.check(
  Schema.makeFilter((url) => loopback(url) && url.pathname === '/active'),
);

export const validateLocalFixtureTarget = (environment: DemoResetChildEnvironment) =>
  Effect.gen(function* validateTarget() {
    if (!/^siampark_demo(?:_cold_\d+)?$/u.test(environment.ONTOS_DEMO_DATABASE_NAME)) {
      return yield* fail('Local fixtures require a siampark_demo or siampark_demo_cold_<number> database.');
    }
    const shell = yield* Schema.decodeUnknownEffect(LocalShellUrl)(environment.ONTOS_SHELL_URL);
    const composition = yield* Schema.decodeUnknownEffect(LocalCompositionUrl)(
      environment.ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL,
    );
    if (shell.origin !== environment.BETTER_AUTH_URL) {
      return yield* fail(
        'Local fixtures require ONTOS_SHELL_URL and BETTER_AUTH_URL to match on an HTTP loopback origin.',
      );
    }
    yield* validateResetEnvironment(environment);
    return { composition, shellOrigin: shell.origin };
  });

const companySpecs = [
  {
    company: 'Modrá dílna s.r.o.',
    desk: 'Zakázková výroba',
    name: 'Modrá dílna',
    slug: 'local-demo-dilna',
    steps: [
      'Upřesnit rozměry',
      'Spočítat spotřebu materiálu',
      'Připravit cenovou nabídku',
      'Naplánovat výrobu',
      'Zkontrolovat povrch',
      'Domluvit předání',
    ],
    subjects: ['Regály na míru', 'Pult pro kavárnu', 'Výstavní stojany', 'Zahradní lavice'],
  },
  {
    company: 'Studio Papírovka s.r.o.',
    desk: 'Příprava tisku',
    name: 'Studio Papírovka',
    slug: 'local-demo-studio',
    steps: [
      'Převzít zadání',
      'Připravit první návrh',
      'Zkontrolovat podklady',
      'Odeslat nátisk ke schválení',
      'Potvrdit termín tisku',
      'Připravit distribuci',
    ],
    subjects: ['Jarní katalog', 'Městská výstava', 'Obaly čajové kolekce', 'Sešit pro školy'],
  },
];

const makeAccount = (slug: string, role: 'owner' | 'reader', displayName: string) => {
  const key = `${slug}-${role}`;
  return {
    authBindingId: demoId('local-demo.auth-binding', key),
    authUserId: demoId('local-demo.auth-user', key),
    displayName,
    email: `${role}@${slug}.example`,
    principalId: demoId('local-demo.principal', key),
  };
};

export const localFixturePlans = companySpecs.map((spec) => ({
  legalEntity: {
    legalEntityId: demoId('local-demo.company', spec.slug),
    legalName: spec.company,
    registrationCountry: 'CZ',
    registrationNumber: spec.slug.toUpperCase(),
  },
  owner: makeAccount(spec.slug, 'owner', `Správce – ${spec.name}`),
  reader: makeAccount(spec.slug, 'reader', `Čtenář – ${spec.name}`),
  tasks: spec.subjects.flatMap((subject, index) =>
    spec.steps.map(
      (step, phase) =>
        ({
          _tag: 'CreateTask' as const,
          description: `${spec.desk}: ${subject}. Další krok: ${step.toLowerCase()}.`,
          plannedHours: 1 + (phase % 3),
          priority: phasePriorities[phase] ?? 'NORMAL',
          title: `[${spec.slug}:${index + 1}.${phase + 1}] ${subject} – ${step}`,
        }) satisfies CreateTaskCommand,
    ),
  ),
  tenant: {
    defaultLocale: 'cs',
    displayName: spec.name,
    slug: spec.slug,
    tenantId: demoId('local-demo.tenant', spec.slug),
  },
}));

type FixturePlan = (typeof localFixturePlans)[number];
const readerRoleKey = 'local-demo-task-reader';
const Text = Schema.NonEmptyString;
const Id = Schema.String.check(Schema.isUUID());
const AuthBindingId = Id.pipe(Schema.brand('AuthBindingId'));
const AuthUserId = Id.pipe(Schema.brand('AuthUserId'));
const LegalEntityId = Id.pipe(Schema.brand('LegalEntityId'));
const PrincipalId = Id.pipe(Schema.brand('PrincipalId'));
const TenantId = Id.pipe(Schema.brand('TenantId'));
const ModuleStateId = Id.pipe(Schema.brand('ModuleStateId'));
const CapabilityKey = Text.pipe(Schema.brand('CapabilityKey'));
const ModuleId = Text.pipe(Schema.brand('ModuleId'));
const RoleKey = Text.pipe(Schema.brand('RoleKey'));
const LocalBootstrapFixture = Schema.Struct({
  access: Schema.Struct({
    assignments: Schema.Array(
      Schema.Struct({ legalEntityId: LegalEntityId, principalId: PrincipalId, roleKey: RoleKey }),
    ),
    legalEntityIds: Schema.Array(LegalEntityId),
    memberships: Schema.Array(
      Schema.Struct({
        kind: Schema.Literal('member'),
        legalEntityId: Schema.optionalKey(LegalEntityId),
        principalId: PrincipalId,
      }),
    ),
    modules: Schema.toEncoded(AccessCatalogModulesSchema),
    roles: Schema.Array(
      Schema.Struct({
        cells: Schema.Array(
          Schema.Struct({ capabilityKey: CapabilityKey, mode: Schema.Literal('run'), selector: Schema.Literal('all') }),
        ),
        key: Text,
        label: Text,
        legalEntityId: LegalEntityId,
      }),
    ),
    workloads: Schema.Tuple([]),
  }),
  accounts: Schema.Array(
    Schema.Struct({
      authBindingId: AuthBindingId,
      authUserId: AuthUserId,
      displayName: Text,
      principalId: PrincipalId,
    }),
  ),
  companyMemberships: Schema.Array(
    Schema.Struct({ affiliation: Schema.Literal('employee'), legalEntityId: LegalEntityId, principalId: PrincipalId }),
  ),
  legalEntity: Schema.Struct({
    legalEntityId: LegalEntityId,
    legalName: Text,
    registrationCountry: Text,
    registrationNumber: Text,
  }),
  modules: Schema.Array(Schema.Struct({ moduleId: ModuleId, stateId: ModuleStateId })),
  tenant: Schema.Struct({ defaultLocale: Text, displayName: Text, slug: Text, tenantId: TenantId }),
});
const FixtureJson = Schema.fromJsonString(LocalBootstrapFixture);
export const makeBootstrapFixtures = (root: string) =>
  Effect.gen(function* buildFixtures() {
    const catalog = yield* readAccessCatalogArtifact(root);
    const release = policyReleaseEntries(catalog, [taskModule]);
    if (Result.isFailure(release)) {
      return yield* fail(release.failure);
    }
    const cells = policyRoleCellRows(
      {
        capabilityKeys: {
          [taskModule]: [
            'work.tasks.api-records.read',
            'work.tasks.navigation-records.read',
            'work.tasks.page-records.read',
            'work.tasks.page-work-tasks-home.read',
          ],
        },
        label: 'Čtenář úkolů',
        modules: { [taskModule]: 'read' },
        restrictedModules: [taskModule],
      },
      release.success,
    );
    if (Result.isFailure(cells)) {
      return yield* fail(cells.failure);
    }
    const modules = yield* Schema.encodeEffect(AccessCatalogModulesSchema)(catalog);
    return yield* Effect.all(
      localFixturePlans.map(({ legalEntity, owner, reader, tenant }) => {
        const { legalEntityId } = legalEntity;
        return Schema.decodeUnknownEffect(LocalBootstrapFixture)({
          access: {
            assignments: [{ legalEntityId, principalId: reader.principalId, roleKey: readerRoleKey }],
            legalEntityIds: [legalEntityId],
            memberships: [
              { kind: 'member', principalId: reader.principalId },
              { kind: 'member', legalEntityId, principalId: reader.principalId },
            ],
            modules,
            roles: [{ cells: cells.success, key: readerRoleKey, label: 'Čtenář úkolů', legalEntityId }],
            workloads: [],
          },
          accounts: [owner, reader].map(({ email: _email, ...identity }) => identity),
          companyMemberships: [owner, reader].map(({ principalId }) => ({
            affiliation: 'employee',
            legalEntityId,
            principalId,
          })),
          legalEntity,
          modules: [{ moduleId: taskModule, stateId: demoId('local-demo.module-state', tenant.slug) }],
          tenant,
        });
      }),
    );
  });

// Initial credentials follow the existing local reset's auth-owned bootstrap. Never update, unban,
// attach a credential to an existing identity, or turn a commerce customer into a staff operator.
const insertCredentials = (password: Redacted.Redacted) =>
  Effect.gen(function* prepareCredentials() {
    const { executor } = yield* AuthDatabase;
    const digest = yield* Effect.tryPromise({
      catch: () => fail('Could not hash local fixture password.'),
      try: async () => await hashPassword(Redacted.value(password)),
    });
    const now = yield* DateTime.nowAsDate;
    const identities = localFixturePlans.flatMap(({ owner, reader }) => [owner, reader]);
    return yield* executor.transaction((tx) =>
      Effect.gen(function* storeCredentials() {
        for (const { authUserId, displayName, email } of identities) {
          const credentialId = `${authUserId}-credential`;
          const created = yield* tx
            .insert(user)
            .values({ email, emailVerified: true, id: authUserId, name: displayName })
            .onConflictDoNothing()
            .returning({ id: user.id });
          if (created.length === 1) {
            yield* tx.insert(account).values({
              accountId: authUserId,
              id: credentialId,
              password: digest,
              providerId: 'credential',
              updatedAt: now,
              userId: authUserId,
            });
            continue;
          }
          const [existing] = yield* tx
            .select({
              banned: user.banned,
              credentialOwner: account.userId,
              email: user.email,
              providerAccount: account.accountId,
              providerId: account.providerId,
              role: user.role,
            })
            .from(user)
            .leftJoin(account, eq(account.id, credentialId))
            .where(eq(user.id, authUserId));
          if (
            existing === undefined ||
            existing.email !== email ||
            existing.banned === true ||
            (existing.role !== null && existing.role !== 'user') ||
            existing.credentialOwner !== authUserId ||
            existing.providerId !== 'credential' ||
            existing.providerAccount !== authUserId
          ) {
            return yield* fail(`Local fixture identity conflict for ${email}; existing credentials were not changed.`);
          }
        }
        return yield* Effect.void;
      }),
    );
  });

const fixtureTaskKey = (title: string) => /^\[local-demo-[a-z]+:\d+\.\d+\]/u.exec(title)?.[0] ?? title;

export const reconcileTasks = <E, R>(
  snapshot: { readonly items: readonly { readonly title: string }[]; readonly revision: number },
  tasks: readonly CreateTaskCommand[],
  create: (command: CreateTaskCommand, revision: number) => Effect.Effect<{ readonly revision: number }, E, R>,
) =>
  Effect.gen(function* createMissingTasks() {
    const present = new Set(snapshot.items.map(({ title }) => fixtureTaskKey(title)));
    let { revision } = snapshot;
    let added = 0;
    for (const task of tasks) {
      const key = fixtureTaskKey(task.title);
      if (present.has(key)) {
        continue;
      }
      ({ revision } = yield* create(task, revision));
      present.add(key);
      added += 1;
    }
    return added;
  });

const archivedRecordsRequest = Schema.Struct({ includeArchived: Schema.Boolean });
const records = (client: Effect.Success<ReturnType<typeof connectSeedClient>>) =>
  client.call(audience, '/reads/records', archivedRecordsRequest, { includeArchived: true }, RecordsResponseSchema);

const seedTasks = (plan: FixturePlan, shellUrl: string, password: Redacted.Redacted) =>
  Effect.gen(function* populateBoard() {
    const target = { legalEntityId: plan.legalEntity.legalEntityId, shellUrl, tenantId: plan.tenant.tenantId };
    const login = (email: string) =>
      Effect.acquireRelease(connectSeedClient(target, email, password), (client) => Effect.ignore(client.signOut));
    const writer = yield* login(plan.owner.email);
    const reader = yield* login(plan.reader.email);
    const readerSnapshot = yield* records(reader);
    if (readerSnapshot.canWrite) {
      return yield* fail(`Read-only fixture ${plan.reader.email} unexpectedly has write access.`);
    }
    const snapshot = yield* records(writer);
    if (!snapshot.canWrite) {
      return yield* fail(`Fixture owner ${plan.owner.email} cannot create tasks.`);
    }
    const added = yield* reconcileTasks(snapshot, plan.tasks, (task, revision) =>
      writer.apply(audience, applyTask, task, revision),
    );
    const visible = new Set((yield* records(reader)).items.map(({ title }) => fixtureTaskKey(title)));
    if (!plan.tasks.every(({ title }) => visible.has(fixtureTaskKey(title)))) {
      return yield* fail(`Task fixture readback was incomplete for ${plan.tenant.slug}.`);
    }
    return yield* Console.log(`${plan.tenant.slug}: ${added} tasks added, ${plan.tasks.length} visible to the reader.`);
  }).pipe(Effect.scoped);

const readLocalConfig = Effect.gen(function* loadLocalConfig() {
  const environment = resetChildEnvironment(yield* resetEnvironment);
  const target = yield* validateLocalFixtureTarget(environment);
  return { environment, ...target };
});
const LocalConfig = Context.Service<Effect.Success<typeof readLocalConfig>>('LocalDemoFixtures/Config');
const localConfigLive = Layer.effect(LocalConfig, readLocalConfig);

const main = Effect.gen(function* runFixtures() {
  const { composition, environment, shellOrigin: shellUrl } = yield* LocalConfig;
  const http = yield* HttpClient.HttpClient;
  const ready = yield* http.get(`${shellUrl}/.well-known/ontos-shell-runtime.json`).pipe(Effect.timeout('10 seconds'));
  if (ready.status !== 200) {
    return yield* fail('Local Shell is not ready. Run this after the sales reset and baseline seeds.');
  }
  const active = yield* http.get(composition).pipe(Effect.timeout('10 seconds'));
  if (active.status !== 200) {
    return yield* fail('Local composition is not published. Run this after the sales reset and baseline seeds.');
  }
  const password = yield* Config.Redacted('ONTOS_DEMO_PASSWORD').pipe(
    Config.withDefault(Redacted.make('password1234')),
  );
  const fixtures = yield* makeBootstrapFixtures(workspaceRoot);
  yield* insertCredentials(password);
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-local-fixtures-' });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  for (const fixture of fixtures) {
    const file = path.join(dir, `${fixture.tenant.slug}.json`);
    yield* fs.writeFileString(file, yield* Schema.encodeEffect(FixtureJson)(fixture), { mode: 0o600 });
    const code = yield* spawner.exitCode(
      ChildProcess.make(
        process.execPath,
        ['packages/core-runtime/scripts/bootstrap-development-context.mts', '--fixture', file],
        { cwd: workspaceRoot, env: { ...environment, MISE_ARGV0: '' }, stderr: 'inherit', stdout: 'inherit' },
      ),
    );
    if (code !== ChildProcessSpawner.ExitCode(0)) {
      return yield* fail(`Core bootstrap failed for ${fixture.tenant.slug}.`);
    }
  }
  for (const plan of localFixturePlans) {
    yield* seedTasks(plan, shellUrl, password);
  }
  return yield* Effect.void;
});

const authDatabaseLive = AuthDatabaseFromDatabaseConfigLive.pipe(
  Layer.provide(
    Layer.effect(
      DatabaseConfig,
      Effect.gen(function* runtimeAuthDatabase() {
        const { environment } = yield* LocalConfig;
        return yield* parseDatabaseConfig({ DATABASE_URL: environment.DATABASE_URL });
      }),
    ),
  ),
);

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    main.pipe(
      Effect.scoped,
      Layer.effectDiscard,
      Layer.provide(Layer.merge(FetchHttpClient.layer, authDatabaseLive)),
      Layer.provide(localConfigLive),
      Layer.provide(Layer.merge(NodeServices.layer, ProcessDatabasePoolsLive)),
      Layer.build,
      Effect.scoped,
      Effect.asVoid,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      Effect.tapError((failure) =>
        Console.error(
          `Local fixtures stopped (${failure._tag}). ${Schema.is(DemoSeedError)(failure) && !failure.reason.includes(': HTTP ') ? failure.reason : 'Check local configuration, Shell readiness, and the preceding bootstrap output.'}`,
        ),
      ),
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
