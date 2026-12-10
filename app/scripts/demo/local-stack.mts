import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { hostname } from 'node:os';
import path from 'node:path';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Clock, Config, ConfigProvider, Console, Duration, Effect, FileSystem, Redacted, Result, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import { materializeOutboxWorker } from '../materialize-outbox-worker.mjs';
import {
  encodeModuleCredentialHandover,
  MODULE_CREDENTIAL_CALLERS,
  ProvisioningOutputJsonSchema,
} from '../zerops/module-credentials.mts';
import type { ProvisioningOutput } from '../zerops/module-credentials.mts';
import { akrosDemoStorefrontAppId } from './fixture-ids.mts';
import { buildOwners } from './local-stack-build.mts';
import {
  COMPOSE_ARGS,
  ensureDemoEnv,
  ownerPlans,
  readDemoEnv,
  readN1LocalEnvironment,
  readN1SourceRevision,
  StackOptions,
  StackStartupError,
} from './local-stack-config.mts';
import type { OwnerPlan } from './local-stack-config.mts';
import { StackProcesses } from './local-stack-processes.mts';

const app = process.cwd();
const scratch = path.join(app, '.scratch');
const logDir = path.join(scratch, 'demo-logs');
const node = process.execPath;
const worker = 'outbox-worker-host';
const n1Storefront = 'n1-storefront';
const portalSettings = [
  'COMMERCE_CORE_IDENTITY_BASE_URL',
  'COMMERCE_TENANT_CREDENTIALS',
  'ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT',
  'COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS',
  'ONTOS_PRIVACY_GATEWAY_API_KEY',
  'COMMERCE_MARKETING_ACTOR_PRINCIPAL_ID',
];
const logFile = (name: string) => path.join(logDir, `${name}.log`);
const demoPassword = Config.Redacted('ONTOS_DEMO_PASSWORD').pipe(Config.withDefault(Redacted.make('password1234')));

const say = (text: string) => Console.log(`[demo] ${text}`);
const portAvailable = (port: number) =>
  Effect.callback<null, StackStartupError>((resume) => {
    const test = createServer();
    test.once('error', () => {
      resume(
        Effect.fail(
          new StackStartupError({
            message: `Port ${port} is not available; stop the process using it before starting the demo`,
          }),
        ),
      );
    });
    test.listen({ host: '127.0.0.1', port }, () => {
      test.close(() => {
        resume(Effect.succeed(null));
      });
    });
  });

const waitHttp = Effect.fn('Demo.waitHttp')(function* waitHttp(
  port: number,
  route: string,
  label: string,
  seconds: number,
) {
  const url = `http://127.0.0.1:${port}${route}`;
  const end = (yield* Clock.currentTimeMillis) + Duration.toMillis(Duration.seconds(seconds));
  while ((yield* Clock.currentTimeMillis) < end) {
    const ready = yield* Effect.tryPromise({
      catch: () => false,
      try: async () => {
        const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
        await response.body?.cancel();
        return response.status === 200;
      },
    }).pipe(Effect.orElseSucceed(() => false));
    if (ready) {
      return yield* Effect.void;
    }
    yield* Effect.sleep('1 second');
  }
  return yield* new StackStartupError({ message: `${label} did not return HTTP 200 at ${url}; see ${logFile(label)}` });
});

const up = Effect.gen(function* up() {
  const fs = yield* FileSystem.FileSystem;
  const processes = yield* StackProcesses;
  yield* ensureDemoEnv(app);
  const initialEnvFile = yield* readDemoEnv(app);
  const provider = ConfigProvider.orElse(ConfigProvider.fromEnv(), ConfigProvider.fromUnknown(initialEnvFile));
  const options = yield* StackOptions.parse(provider);
  const n1 =
    options.profile === 'n1'
      ? { ...(yield* readN1LocalEnvironment(app, options)), revision: yield* readN1SourceRevision(app) }
      : undefined;
  yield* processes.run('env-local-ensure', 'pnpm', ['env:local:ensure']);
  const envFile = yield* readDemoEnv(app);
  const password = yield* demoPassword.parse(provider);
  const demoDatabase = yield* Config.String('ONTOS_DEMO_DATABASE_NAME')
    .pipe(Config.withDefault('siampark_demo'))
    .parse(provider);
  const plans = yield* ownerPlans(app, options.verticals);
  const externalN1Frontend = n1 !== undefined && options.n1FrontendMode === 'external';
  const full = options.verticals === undefined;
  const verticals = plans.modules.map(({ id }) => id);
  const evidence = path.join(scratch, 'legacy-completion-evidence');
  yield* fs.makeDirectory(evidence, { mode: 0o700, recursive: true });
  let env = {
    ...envFile,
    ...n1?.backend,
    EMAIL_DISPATCHER_PORT: String(options.dispatcherPort),
    MISE_ARGV0: '',
    NEXT_TELEMETRY_DISABLED: '1',
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `http://127.0.0.1:${options.compositionPort}/active`,
    ONTOS_DEMO_PASSWORD: Redacted.value(password),
    ONTOS_DEMO_VERTICALS: verticals.join(','),
    ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY: evidence,
    ONTOS_STOREFRONT_APP_ID: full ? akrosDemoStorefrontAppId : envFile['ONTOS_STOREFRONT_APP_ID'],
  };
  const run = Effect.fn('Demo.runStep')(function* run(
    label: string,
    command: string,
    args: readonly string[],
    extra: Readonly<Record<string, string>> = {},
  ) {
    yield* say(label);
    return yield* processes.run(label, command, args, { env: { ...env, ...extra } });
  });
  // Refuse the wrong database before stopping or starting a service or touching its data.
  const validation = 'demo-reset-validate';
  yield* run(validation, 'pnpm', ['demo:reset', '--validate-only']).pipe(
    Effect.tapError(() =>
      fs.readFileString(logFile(validation)).pipe(
        Effect.flatMap((output) =>
          Effect.forEach(
            output.split('\n').filter((line) => line.startsWith('Nájempark reset failed (')),
            (line) => Console.error(line),
            { discard: true },
          ),
        ),
        Effect.ignore,
      ),
    ),
  );
  yield* processes.stopAll();
  yield* fs.writeFileString(path.join(scratch, 'demo-verticals'), `${verticals.join(' ')}\n`);
  yield* run('containers', 'docker', [...COMPOSE_ARGS, 'up', '-d', '--wait']);
  yield* Effect.forEach(
    [
      options.compositionPort,
      options.dispatcherPort,
      ...(externalN1Frontend ? [] : [n1 === undefined ? 3070 : 3071]),
      ...plans.all.map(({ port }) => port),
    ],
    portAvailable,
    { discard: true },
  );
  yield* run('db-migrate', 'pnpm', ['db:migrate'], { DATABASE_LOGIN_ROLE_POLICY: 'initialize-local' });
  yield* run('local-initialize', 'pnpm', ['local:initialize']);
  if (options.reset) {
    yield* run('demo-reset', 'pnpm', ['demo:reset']);
  }
  yield* buildOwners({
    app,
    owners: plans.all,
    ...options,
    runBuild: (id, dir, script) => run(`build-${id}`, 'pnpm', ['--dir', dir, 'exec', 'sh', '-c', script]),
  });

  const live = new Map<string, Effect.Success<ReturnType<typeof processes.start>>>();
  const start = Effect.fn('Demo.start')(function* start(
    label: string,
    command: string,
    args: readonly string[],
    credentialChannel: boolean,
    environment?: Readonly<Record<string, string>>,
  ) {
    const childEnv = { ...(environment ?? env) };
    if (label === plans.shell.id) {
      Object.assign(childEnv, { ONTOS_SHELL_RENDER_API_URL: `http://127.0.0.1:${plans.shell.port}` });
    }
    if (credentialChannel) {
      Object.assign(childEnv, { ONTOS_MODULE_CREDENTIAL_HANDOVER: 'fd3' });
    }
    const handle = yield* processes.start(label, command, args, { credentialChannel, env: childEnv });
    live.set(label, handle);
    return handle;
  });
  const startOwner = Effect.fn('Demo.startOwner')(function* startOwner(owner: OwnerPlan) {
    if (MODULE_CREDENTIAL_CALLERS.includes(owner.id)) {
      yield* processes.run(
        `credential-claim-${owner.id}`,
        node,
        ['scripts/zerops/hosted-credential-claim-cli.mts', 'expose', owner.directory],
        { env },
      );
      return yield* start(owner.id, node, ['scripts/demo/serve-module.mts', owner.id, owner.directory], true);
    }
    return yield* start(owner.id, 'pnpm', ['--dir', owner.directory, 'run', 'serve'], false);
  });
  const issueCredentials = Effect.fn('Demo.issueCredentials')(function* issueCredentials(label: string) {
    yield* say(label);
    const raw = yield* processes.captureFd3(
      label,
      node,
      [
        'scripts/zerops/provision-module-credentials.mts',
        'issue-installed',
        `--operation=${randomUUID()}`,
        `--host=local-demo:${hostname().split('.')[0]}`,
        `--boot=${randomUUID()}`,
      ],
      { env },
    );
    return yield* Schema.decodeEffect(ProvisioningOutputJsonSchema)(raw.trim()).pipe(
      Effect.mapError(() => new StackStartupError({ message: `${label} returned invalid provisioning output` })),
    );
  });
  const handOver = Effect.fn('Demo.handOver')(function* handOver(
    output: ProvisioningOutput,
    processId: string,
    ownerIds: readonly string[],
  ) {
    const target = live.get(processId);
    if (target === undefined) {
      return yield* new StackStartupError({ message: `Missing handover channel for ${processId}` });
    }
    const bytes = yield* encodeModuleCredentialHandover(output.credentials, ownerIds, output.workloadCredentials);
    return yield* target.writeHandover(bytes);
  });
  const issueAndHandOver = Effect.fn('Demo.issueAndHandOver')(function* issueAndHandOver(label: string) {
    const credentials = yield* issueCredentials(label);
    for (const { id } of plans.all) {
      if (MODULE_CREDENTIAL_CALLERS.includes(id)) {
        if (credentials.credentials[id] === undefined) {
          return yield* new StackStartupError({ message: `No module credential issued for ${id}` });
        }
        yield* handOver(credentials, id, [id]);
      }
    }
    return credentials;
  });
  const restart = Effect.fn('Demo.restartOwner')(function* restartOwner(
    owner: OwnerPlan,
    credentials: ProvisioningOutput,
  ) {
    yield* processes.stop(owner.id);
    yield* startOwner(owner);
    if (MODULE_CREDENTIAL_CALLERS.includes(owner.id)) {
      yield* handOver(credentials, owner.id, [owner.id]);
    }
    yield* waitHttp(owner.port, owner.manifest, owner.id, 180);
  });

  yield* Effect.gen(function* runDemo() {
    yield* say(`starting Shell and ${plans.modules.length} owners`);
    for (const owner of plans.all) {
      yield* startOwner(owner);
    }
    yield* Effect.forEach(plans.all, (owner) => waitHttp(owner.port, owner.manifest, owner.id, 180), {
      concurrency: 'unbounded',
      discard: true,
    });
    // Demo only, as in rebuild-one.sh: the database keeps the composition authority of the last stack run. Once that
    // run stopped nobody renewed its lease, and the publisher refuses to drain an expired lease; the durable work its
    // owners left unfinished can never finish under it, because no process of that release serves any more.
    yield* run('composition-lease', 'docker', [
      ...COMPOSE_ARGS,
      'exec',
      '-T',
      'ontos-db',
      'sh',
      '-c',
      'psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$1" -c "$2"',
      'sh',
      demoDatabase,
      [
        'with expired as (select revision from core.application_composition_authority',
        "where authority_key = 'active' and valid_until < now() + interval '2 minutes'),",
        'abandoned as (delete from core.application_composition_durable_work as work using expired',
        'where work.original_revision = expired.revision)',
        "update core.application_composition_authority as authority set valid_until = now() + interval '30 minutes'",
        "from expired where authority.authority_key = 'active' and authority.revision = expired.revision",
      ].join(' '),
    ]);
    yield* start(
      'composition',
      node,
      [
        'scripts/siampark/development-composition.mts',
        '--environment',
        'development',
        '--port',
        String(options.compositionPort),
      ],
      false,
    );
    yield* waitHttp(options.compositionPort, '/ready', 'composition', 180);
    const bootstrapCredentials = yield* issueAndHandOver('module-credentials-bootstrap');
    // The Shell served its manifest while publication was in flight. Its composition reader may still hold the
    // previous revision, so start the Shell against the published revision before running any seed Actions.
    yield* restart(plans.shell, bootstrapCredentials);

    if (options.reset) {
      yield* run('demo-reset-sales', 'pnpm', ['demo:reset:sales']);
      yield* run('demo-seed-eshop', 'pnpm', ['demo:seed:eshop']);
      yield* run('demo-seed-akros', 'pnpm', ['demo:seed:akros']);
      yield* run('demo-seed-siampark-crm', node, ['scripts/demo/seed-siampark-crm.mts']);
    }
    yield* run('access-release', node, ['scripts/activate-access-catalog-release.mts']);
    yield* run('db-verify', 'pnpm', ['db:verify']);
    if (n1 !== undefined) {
      yield* run('n1-staff-search', node, [
        'scripts/demo/reconcile-local-staff-search.mts',
        '--tenant-id',
        n1.storefront.ONTOS_STOREFRONT_TENANT_ID,
        '--owner-principal-id',
        n1.backend.N1_LOCAL_OWNER_PRINCIPAL_ID,
      ]);
    }
    yield* start('email-dispatcher', node, ['scripts/demo/email-dispatcher/main.mts'], false);
    yield* waitHttp(options.dispatcherPort, '/healthz', 'email-dispatcher', 60);
    const permissions = ['scripts/demo/reset-permissions.mts'];
    if (full) {
      permissions.push('--local-installed-modules');
    }
    if (n1 === undefined) {
      yield* run('demo-permissions', node, permissions);
    }
    yield* run('internal-workloads', node, ['scripts/demo/release-internal-workloads.mts']);
    const credentials = yield* issueAndHandOver('module-credentials-internal-workloads');

    const runtimeDir = path.join(scratch, 'demo-worker');
    yield* say('outbox-worker-build');
    yield* Effect.tryPromise({
      catch: (failure) =>
        new StackStartupError({
          message: Schema.is(Schema.instanceOf(Error))(failure) ? failure.message : 'Outbox worker build failed',
        }),
      try: async () =>
        await materializeOutboxWorker({
          appId: worker,
          nodeWorkspaceBuilds: true,
          packageDir: '.',
          packageName: 'app',
          runtimeDir,
          servedUnits: plans.all.map(({ id }) => id),
          workspaceRoot: app,
        }),
    });
    yield* start(worker, node, [path.join(runtimeDir, 'worker.mjs')], true);
    yield* handOver(credentials, worker, Object.keys(credentials.credentials));

    if (n1 === undefined) {
      yield* run('accounts-admin-grants', node, ['scripts/demo/accounts-admin-grants.mts']);
      yield* run('navigation-exclusions', node, ['scripts/demo/navigation-exclusions.mts']);
      yield* run('company-welcome', node, ['scripts/demo/company-welcome.mts']);
      yield* run('ai-profiles', node, ['scripts/demo/ai-profiles.mts', '--mode', 'apply'], {
        ONTOS_AGENT_SETUP_EMAIL: 'obchod@demo.ontos',
        ONTOS_AGENT_SETUP_PASSWORD: Redacted.value(password),
      });
      yield* run('commerce-portal', 'pnpm', ['demo:commerce-portal']);
      const updated = yield* readDemoEnv(app);
      env = { ...env, ...Object.fromEntries(portalSettings.map((key) => [key, updated[key]])) };
      yield* restart(plans.shell, credentials);
      const commerce = plans.modules.find(({ id }) => id === 'commerce-customer-context');
      if (commerce !== undefined) {
        yield* restart(commerce, credentials);
      }
    }

    if (options.reset && verticals.includes('work-tasks')) {
      yield* run('local-demo-fixtures', node, ['scripts/demo/local-demo-fixtures.mts']);
    }
    if (full) {
      yield* run('seed-eshop-markets', node, ['scripts/demo/seed-eshop-markets.mts', '--local', '--mode', 'apply'], {
        ONTOS_DEMO_SEED_PASSWORD: Redacted.value(password),
      });
    }
    if (n1 === undefined) {
      yield* run('build-akros-storefront', node, ['akros-storefront/scripts/with-demo-env.mjs', 'build', '--webpack']);
      yield* run('check-akros-browser-bundle', node, ['akros-storefront/scripts/check-browser-bundle.mjs']);
      yield* start('akros-storefront', node, ['akros-storefront/scripts/with-demo-env.mjs', 'start'], false);
      yield* waitHttp(3070, '/cs', 'akros-storefront', 90);
    } else if (!externalN1Frontend) {
      yield* start(
        n1Storefront,
        node,
        [
          `${n1Storefront}/node_modules/next/dist/bin/next`,
          'dev',
          n1Storefront,
          '--webpack',
          '--hostname',
          '127.0.0.1',
          '--port',
          '3071',
        ],
        false,
        {
          ...n1.storefront,
          GITHUB_SHA: n1.revision,
          NEXT_TELEMETRY_DISABLED: '1',
          NODE_OPTIONS: '--max-old-space-size=1536',
          PORT: '3071',
        },
      );
      yield* waitHttp(3071, '/cs', n1Storefront, 180);
    }
    yield* waitHttp(plans.shell.port, '/cs/login', 'shell-super-app', 60);
  }).pipe(
    Effect.onError(() => processes.stopAll().pipe(Effect.ignore)),
    Effect.ensuring(
      Effect.sync(() => {
        for (const handle of live.values()) {
          handle.closeHandover();
        }
      }),
    ),
  );
  if (options.reset && full) {
    const business = run('local-business-fixtures', node, ['scripts/demo/local-business-fixtures.mts', '--apply']);
    const commerce = Effect.all(
      [
        Effect.result(
          run('local-commerce-catalog-fixtures', node, ['scripts/demo/local-commerce-catalog-fixtures.mts']),
        ),
        Effect.result(run('local-commerce-flow-fixtures', node, ['scripts/demo/local-commerce-flow-fixtures.mts'])),
      ],
      { concurrency: 1 },
    );
    const [businessResult, commerceResults] = yield* Effect.all([Effect.result(business), commerce], {
      concurrency: 2,
    });
    const failed = [businessResult, ...commerceResults].flatMap((result) =>
      Result.isFailure(result) ? [result.failure.message] : [],
    );
    if (failed.length > 0) {
      return yield* new StackStartupError({
        message: `Local fixture seeding failed; the stack is still running.\n${failed.join('\n')}`,
      });
    }
  }
  yield* say(
    externalN1Frontend
      ? `UP. Backend/Shell: http://localhost:${plans.shell.port}/cs | Start N1 frontend in its checkout: mise run demo:n1:frontend`
      : `UP. Shell: http://localhost:${plans.shell.port}/cs | Storefront: http://localhost:${n1 === undefined ? 3070 : 3071}/cs | Mailpit: http://localhost:8025`,
  );
  return yield* say(`Logs: ${logDir} | Stop: mise run demo:down`);
});

const down = (containers: boolean) =>
  Effect.gen(function* stopLocalStack() {
    const processes = yield* StackProcesses;
    yield* processes.stopAll();
    if (containers) {
      yield* processes.run('containers-stop', 'docker', [...COMPOSE_ARGS, 'stop']);
    }
    yield* say('Stopped. Database volume preserved.');
  });

const command = Command.make('local-stack').pipe(
  Command.withSubcommands([
    Command.make('up', {}, () => up),
    Command.make('down', { containers: Flag.Boolean('containers').pipe(Flag.withDefault(false)) }, ({ containers }) =>
      down(containers),
    ),
  ]),
);

NodeRuntime.runMain(
  Command.run(command, { version: '1.0.0' }).pipe(
    Effect.provide(StackProcesses.layer(app)),
    Effect.provide(NodeServices.layer),
    Effect.scoped,
  ),
);
