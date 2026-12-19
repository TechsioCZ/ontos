import { readFileSync } from 'node:fs';

import { Array as Arr, ConfigProvider, Effect, Order, Predicate, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import { isMap, isScalar, isSeq, parse, parseDocument, YAMLMap, YAMLSeq } from 'yaml';

import {
  DEPLOYMENT_ENVIRONMENT_VARIABLE,
  materializeZeropsEnvironment,
  materializeZeropsSetupFiles,
  SPICEDB_ENDPOINT_VARIABLE,
  SYMMY_INGRESS_VARIABLE,
  SYMMY_SOURCE_SYNC_PROCESSING_VARIABLE,
} from '../materialize-zerops-environment.mts';
import { MUTATION_MARKER } from '../zerops/delivery-plan.mts';
import { DEMO_FIXTURES_ENABLED_VARIABLE, N1_STOREFRONT_ORIGIN_VARIABLE } from '../zerops/deployment-profile.mts';
import { readZeropsDeploymentYaml } from './zerops-deployment.fixture.mts';
import { declaresModuleCalls } from '../ops/owner-runtime-configuration.mts';
import { loadStorefrontClientTokenLimits } from '../../apps/shell-super-app/api/auth/storefront-client/limits.ts';
import {
  channelRouteKeys,
  channelRouteLimits,
} from '../../verticals/commerce-storefront-api/api/ingress/channel-routes.ts';

/** The whole stage deployment: the SpiceDB data plane, the storefront, and the one application container. */
const SETUPS = ['spicedb', 'storefront', 'n1', 'app'];
const runtimeDatabaseUrl = `DATABASE_URL: postgresql://ontos_runtime:\${db18_password}@\${db18_hostname}:\${db18_port}/\${db18_dbName}`;
const zeropsImportPath = new URL('../../zerops-import.yaml', import.meta.url);
const stageWorkflowPath = new URL('../../../.github/workflows/zerops-stage.yml', import.meta.url);
const deliverStageActionPath = new URL('../../../.github/actions/deliver-stage/action.yml', import.meta.url);
const stagePushPath = new URL('../zerops/stage-push.sh', import.meta.url);
const DELIVER_STAGE = './.github/actions/deliver-stage';
const INSTALL_APP = './.github/actions/install-app';
const INSTALL_WORKSPACE = 'Install the app workspace';
const SYNC_SECRET = 'sync-service-secret.sh';

const ZeropsYamlSchema = Schema.Struct({
  zerops: Schema.Array(Schema.Struct({ run: Schema.Struct({ base: Schema.String }), setup: Schema.String })),
});
const ZeropsImportSchema = Schema.Struct({
  services: Schema.Array(
    Schema.Struct({
      enableSubdomainAccess: Schema.optional(Schema.Boolean),
      hostname: Schema.String,
      type: Schema.String,
    }),
  ),
});
const ServiceEnvironmentSchema = Schema.Struct({
  zerops: Schema.Array(
    Schema.Struct({
      run: Schema.Struct({ envVariables: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
      setup: Schema.String,
    }),
  ),
});
/** The database identity URLs; only the application container holds all of them. */
const DATABASE_URL_KEYS = [
  'ASSORTMENT_DATABASE_URL',
  'ASSORTMENT_WORKER_DATABASE_URL',
  'DATABASE_URL',
  'PARTY_REGISTRY_DATABASE_URL',
  'PARTY_REGISTRY_WORKER_DATABASE_URL',
  'SHELL_GATEWAY_ISSUER_DATABASE_URL',
];
const identityUrl = (role: string, password: string) =>
  `postgresql://${role}:\${${password}}@\${db18_hostname}:\${db18_port}/\${db18_dbName}`;

const serviceEnvironments = (): ReadonlyMap<string, Readonly<Record<string, string>>> =>
  new Map(
    Schema.decodeUnknownSync(ServiceEnvironmentSchema)(parse(readZeropsDeploymentYaml())).zerops.map(
      ({ run, setup }) => [setup, run.envVariables ?? {}],
    ),
  );

const databaseUrlKeys = (environment: Readonly<Record<string, string>>) =>
  DATABASE_URL_KEYS.filter((key) => environment[key] !== undefined);

/** The app's start-time release step and the runtime tools it needs (scripts/zerops/unpack-app-release.sh). */
const APP_RELEASE_UNPACK = 'sh .zerops-release/unpack.sh';
const APP_RELEASE_TOOLS = 'sudo apk add --no-cache tar zstd';

const serviceNode = (zeropsYaml: string, setup: string) => {
  const services = Schema.decodeUnknownSync(Schema.instanceOf(YAMLSeq))(parseDocument(zeropsYaml).get('zerops', true));
  const matches = services.items.filter((item) => isMap(item) && item.get('setup') === setup);
  expect(matches).toHaveLength(1);
  return Schema.decodeUnknownSync(Schema.instanceOf(YAMLMap))(matches[0]);
};

const serviceStrings = (service: YAMLMap, keys: readonly string[]): readonly string[] => {
  const sequence = service.getIn(keys, true);
  if (sequence === undefined) {
    return [];
  }
  const values = isSeq(sequence) ? sequence.items.map((item) => (isScalar(item) ? item.value : item)) : sequence;
  return Schema.decodeUnknownSync(Schema.Array(Schema.String))(values);
};

const serviceBlock = (zeropsYaml: string, setup: string): string => {
  const { range } = Schema.decodeUnknownSync(
    Schema.Struct({ range: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]) }),
  )(serviceNode(zeropsYaml, setup));
  return zeropsYaml.slice(range[0], range[1]);
};

it('has exactly the spicedb, storefront, n1 and app setups, in that order', () => {
  const setups = Schema.decodeUnknownSync(ZeropsYamlSchema)(parse(readZeropsDeploymentYaml())).zerops.map(
    ({ setup }) => setup,
  );
  expect(setups).toStrictEqual(SETUPS);
});

/** The checked-in zerops.yaml and every setup file materialized from it for stage and production. */
const everyDeploymentYaml = Effect.gen(function* everyDeploymentYaml() {
  const source = readZeropsDeploymentYaml();
  const stage = yield* materializeZeropsSetupFiles(source, { environment: 'stage' });
  const production = yield* materializeZeropsSetupFiles(source, {
    environment: 'production',
    spiceDbEndpoint: 'spicedb.production.example:443',
  });
  return [source, ...stage.map(({ file }) => file), ...production.map(({ file }) => file)];
});

/** Zerops's duration syntax (`10s`, `3m`, `1h0m0s`) in seconds; anything else is not a duration. */
const DURATION = /^(?:(?<hours>\d+)h)?(?:(?<minutes>\d+)m)?(?:(?<seconds>\d+)s)?$/u;
const durationSeconds = (value: string): number | undefined => {
  const groups = value === '' ? undefined : DURATION.exec(value)?.groups;
  return groups === undefined
    ? undefined
    : Number(groups['hours'] ?? 0) * 3600 + Number(groups['minutes'] ?? 0) * 60 + Number(groups['seconds'] ?? 0);
};
/** Zerops refuses a probe `retryPeriod` outside 10 s to 1 h: the whole build-and-deploy request answers 400. */
const RETRY_PERIOD_SECONDS = { max: 3600, min: 10 } as const;
const retryPeriodAccepted = (value: string) => {
  const seconds = durationSeconds(value);
  return seconds !== undefined && seconds >= RETRY_PERIOD_SECONDS.min && seconds <= RETRY_PERIOD_SECONDS.max;
};

it('accepts only probe retry periods Zerops accepts', () => {
  expect(['10s', '1m', '1h', '1h0m0s'].every(retryPeriodAccepted)).toBe(true);
  expect(['2s', '9s', '1h0m1s', '2h', '10', ''].some(retryPeriodAccepted)).toBe(false);
});

it.effect('keeps every readiness and health check retry period within the 10 s to 1 h Zerops accepts', () =>
  Effect.gen(function* probeRetryPeriods() {
    const yamls = yield* everyDeploymentYaml;
    let checked = 0;
    for (const yaml of yamls) {
      const { zerops } = Schema.decodeUnknownSync(ZeropsYamlSchema)(parse(yaml));
      for (const { setup } of zerops) {
        const service = serviceNode(yaml, setup);
        for (const probe of [
          ['deploy', 'readinessCheck'],
          ['run', 'readinessCheck'],
          ['run', 'healthCheck'],
        ]) {
          const period = service.getIn([...probe, 'retryPeriod']);
          if (period !== undefined) {
            checked += 1;
            const value = Schema.decodeUnknownSync(Schema.String)(period);
            expect(retryPeriodAccepted(value), `${setup} ${probe.join('.')}.retryPeriod ${value}`).toBe(true);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
  }),
);

it.effect('repairs checkout ownership before any build command in every setup with a restored build cache', () =>
  Effect.gen(function* cachedBuildOwnership() {
    const yamls = yield* everyDeploymentYaml;
    for (const yaml of yamls) {
      const { zerops } = Schema.decodeUnknownSync(ZeropsYamlSchema)(parse(yaml));
      for (const { setup } of zerops) {
        const service = serviceNode(yaml, setup);
        if (serviceStrings(service, ['build', 'cache']).length > 0) {
          const [firstCommand] = serviceStrings(service, ['build', 'buildCommands']);
          expect(firstCommand?.split(' && ')[0], `${setup}: restored build cache must belong to the build user`).toBe(
            'sudo chown -R "$(id -u):$(id -g)" .',
          );
        }
      }
    }
  }),
);

it('binds generated PostgreSQL credentials into the application container', () => {
  expect(serviceBlock(readZeropsDeploymentYaml(), 'app')).toContain(runtimeDatabaseUrl);
});

it('binds the SpiceDB datastore password, never a URL, into the SpiceDB and application services', () => {
  const zeropsYaml = readZeropsDeploymentYaml();
  const spicedb = serviceBlock(zeropsYaml, 'spicedb');

  expect(serviceBlock(zeropsYaml, 'app')).toContain(`SPICEDB_DATABASE_PASSWORD: \${spicedb_SPICEDB_DATABASE_PASSWORD}`);
  expect(spicedb).toContain(`SPICEDB_DATABASE_HOST: \${db18_hostname}`);
  expect(spicedb).toContain(`SPICEDB_DATABASE_PORT: \${db18_port}`);
  expect(serviceStrings(serviceNode(zeropsYaml, 'spicedb'), ['build', 'deployFiles'])).toContain(
    'app/scripts/spicedb-datastore-uri.sh',
  );
  expect(zeropsYaml).not.toContain('SPICEDB_DATASTORE_CONN_URI');
  expect(zeropsYaml).not.toContain('SPICEDB_DATABASE_URL');
});

it('runs the whole application in the app container through native Node, from the whole workspace', () => {
  const app = serviceNode(readZeropsDeploymentYaml(), 'app');

  expect(app.getIn(['run', 'start'])).toBe(`sh -c 'cd app && exec node scripts/zerops/app-host.mts'`);
  // The runtime tree travels as one release archive (scripts/zerops/pack-app-release.sh) and is unpacked into app/
  // before that unchanged start command, on every container start (scripts/zerops/unpack-app-release.sh).
  expect(serviceStrings(app, ['build', 'deployFiles'])).toStrictEqual(['.zerops-release']);
  const buildCommands = serviceStrings(app, ['build', 'buildCommands']);
  // One unit identity table per build, outside the checkout; the unit build and the host build both read it.
  const digests = 'ZEROPS_UNIT_DIGESTS=/tmp/zerops-unit-digests.tsv';
  const identities = buildCommands.indexOf(
    'cd app && sh scripts/zerops/build-app.sh --digests-only /tmp/zerops-unit-digests.tsv',
  );
  // The Outbox Worker host builds beside the pack (build-app.sh --outbox-host); app-release.test.mts runs both.
  expect(buildCommands.at(-1)).toBe(
    `sh app/scripts/zerops/pack-app-release.sh sh -c 'cd app && ${digests} sh scripts/zerops/build-app.sh --outbox-host'`,
  );
  // The tree without its left-out packages is proven before the pack (prove-app-runtime.test.mts runs the proof).
  expect(buildCommands.at(-2)).toBe('cd app && node scripts/zerops/prove-app-runtime.mts');
  const units = buildCommands.indexOf(`cd app && ${digests} sh scripts/zerops/build-app.sh`);
  expect(identities).toBeGreaterThan(-1);
  expect(units).toBeGreaterThan(identities);
  expect(units).toBeLessThan(buildCommands.length - 2);
  expect(serviceStrings(app, ['build', 'prepareCommands'])[0]).toBe('sudo apk add --no-cache curl tar unzip zstd');
  expect(serviceStrings(app, ['run', 'prepareCommands'])).toStrictEqual([APP_RELEASE_TOOLS]);
  expect(serviceStrings(app, ['run', 'initCommands'])).toStrictEqual([APP_RELEASE_UNPACK]);
  const pack = readFileSync(new URL('../zerops/pack-app-release.sh', import.meta.url), 'utf-8');
  expect(pack).toContain("list='app/scripts/zerops/app-runtime-paths.txt'");
  expect(pack).toContain('pack app "$@" $main_paths');
  expect(pack).toContain('pack outbox-worker-host "$host"');
  // Packed beside and renamed in; tar's status and the digest are checked (app-release.test.mts runs the failures).
  expect(pack).toContain(String.raw`printf '%s\n' "$digest" >"$staging/$name.tar.zst.sha256"`);
  expect(pack).toContain('mv "$staging" "$release"');
  expect(pack).toContain('cp app/scripts/zerops/unpack-app-release.sh "$staging/unpack.sh"');
  const unpack = readFileSync(new URL('../zerops/unpack-app-release.sh', import.meta.url), 'utf-8');
  // Digest first, then a scratch unpack renamed into place, then the archive removed.
  const order = [
    'if ! actual="$(sha256sum "$archive")"; then',
    'if ! { zstd -q -dc "$archive"; echo "$?" >"$status"; } | tar --extract --file - -C "$scratch" ||',
    'mv "$scratch/app" app',
    'rm -rf app.previous "$scratch"\nremove_archives',
  ].map((line) => unpack.lastIndexOf(line));
  expect(order.every((index) => index > -1)).toBe(true);
  expect(order.toSorted((left, right) => left - right)).toStrictEqual(order);
  for (const branch of [
    ['deploy', 'readinessCheck'],
    ['run', 'healthCheck'],
  ]) {
    // Probes use the loopback control port; the public port 3000 opens only once the host has published.
    expect(app.getIn([...branch, 'httpGet', 'port'])).toBe(3001);
  }
  expect(app.getIn(['run', 'healthCheck', 'httpGet', 'path'])).toBe('/_host/live');
  expect(app.getIn(['deploy', 'readinessCheck', 'httpGet', 'path'])).toBe('/_host/ready');
  expect(app.getIn(['deploy', 'readinessCheck', 'retryPeriod'])).toBe('10s');
});

it('starts the storefront from its standalone bundle and keeps the Shell URL in-project', () => {
  const storefront = serviceBlock(readZeropsDeploymentYaml(), 'storefront');

  expect(storefront).toContain('exec node akros-storefront/server.js');
  expect(storefront).toContain('ONTOS_SHELL_URL: http://app:3000');
});

it('deploys each storefront from the runner-built archive, checked against its setup, never building on Zerops', () => {
  const zeropsYaml = readZeropsDeploymentYaml();
  for (const [setup, pkg] of [
    ['storefront', 'akros-storefront'],
    ['n1', 'n1-storefront'],
  ] as const) {
    const service = serviceNode(zeropsYaml, setup);
    const commands = serviceStrings(service, ['build', 'buildCommands']);
    expect(commands.join('\n')).not.toMatch(/pnpm|next build|npm install/u);
    expect(commands[0]).toContain('test -f app/.zerops-storefront.tar.gz && test -f app/.zerops-storefront.json');
    expect(commands[1]).toContain(`m.setup !== "${setup}" || m.package !== "${pkg}" || m.archiveSha256 !== digest`);
    expect(commands[1]).toContain('m.arch !== process.arch || m.nativeAddons !== 0');
    expect(commands[2]).toBe(
      'mkdir -p app/.zerops/runtime && tar -xzf app/.zerops-storefront.tar.gz -C app/.zerops/runtime',
    );
    expect(commands[3]).toBe(`test -f 'app/.zerops/runtime/${pkg}/${pkg}/server.js'`);
    expect(serviceStrings(service, ['build', 'deployFiles'])).toStrictEqual([`app/.zerops/runtime/${pkg}`]);
    expect(service.getIn(['build', 'cache'])).toBeUndefined();
    expect(service.getIn(['run', 'start'])).toContain(
      `cd app/.zerops/runtime/${pkg} && HOSTNAME=0.0.0.0 exec node ${pkg}/server.js`,
    );
    // The old release keeps serving until the new one answers its readiness probe.
    expect(service.getIn(['deploy', 'temporaryShutdown'])).toBe(false);
    expect(service.getIn(['deploy', 'readinessCheck', 'retryPeriod'])).toBe('10s');
  }
});

it('ships checksum-pinned Bun with the native Node Shell default and no runtime download', () => {
  const app = serviceNode(readZeropsDeploymentYaml(), 'app');
  expect(serviceStrings(app, ['build', 'prepareCommands'])).toContain(
    'sh /build/source/app/scripts/install-zerops-bun.sh 1.4.4',
  );
  expect(serviceStrings(app, ['build', 'buildCommands'])).toContain(
    `mkdir -p 'app/.zerops/bun' && cp -a "$HOME/.local/bun-1.4.4/bin" 'app/.zerops/bun/'`,
  );
  // The boot record's directory ships with an empty record; the running container never creates it.
  expect(serviceStrings(app, ['build', 'buildCommands'])).toContain(
    `mkdir -p 'app/.zerops/state' && printf '[]' >'app/.zerops/state/module-credential-boots.json'`,
  );
  expect(app.getIn(['run', 'envVariables', 'ONTOS_SHELL_RUNTIME_DEFAULT'])).toBe('node');
  expect(app.getIn(['run', 'envVariables', 'ONTOS_SHELL_RUNTIME'])).toBeUndefined();
  // The only start-time step unpacks the release; nothing downloads a runtime.
  expect(serviceStrings(app, ['run', 'initCommands'])).toEqual([APP_RELEASE_UNPACK]);
  const installer = readFileSync(new URL('../install-zerops-bun.sh', import.meta.url), 'utf-8');
  expect(installer).toContain('bun-linux-x64-musl-baseline');
  expect(installer).toContain('6e9c37098b293920aed28bfb51ab240e26d23bfdd9bbfecb3ad428ac166549bc');
  // Zerops builds on Alpine and names no C library, so the installer's default stays the musl build.
  expect(installer).toContain(':-musl}');
  expect(installer).toContain('sha256sum -c -');
  expect(installer.indexOf('sha256sum -c -')).toBeLessThan(installer.indexOf('unzip -q'));
});

it('fails the application build whose Zephyr upload fails', () => {
  const app = serviceNode(readZeropsDeploymentYaml(), 'app');

  expect(app.getIn(['build', 'envVariables', 'ZE_FAIL_BUILD'])).toBe('true');
});

it('excludes compressed asset copies from both CI archives and the final Zerops package', () => {
  const deployIgnore = readFileSync(new URL('../../../.deployignore', import.meta.url), 'utf-8');
  // Every STABLE unit archive is packed by the one pack step (scripts/zerops/reuse-shard-units.sh) in the gates'
  // stage-units job, which the release takes them from.
  const workflow = readFileSync(
    new URL('../../../.github/workflows/ultramodern-workspace-gates.yml', import.meta.url),
    'utf-8',
  );
  const shardPack = readFileSync(new URL('../zerops/reuse-shard-units.sh', import.meta.url), 'utf-8');
  expect(workflow).toContain('bash scripts/zerops/reuse-shard-units.sh pack "$RUNNER_TEMP/units.tar.zst" $units');
  for (const extension of ['br', 'gz']) {
    expect(deployIgnore).toContain(`app/apps/*/dist/**/*.${extension}`);
    expect(deployIgnore).toContain(`app/verticals/*/dist/**/*.${extension}`);
    expect(shardPack).toContain(`--exclude='*.${extension}'`);
  }
});

it('bakes the public origins the app runs with into its bundles, including the AKROS storefront', () => {
  const app = serviceNode(readZeropsDeploymentYaml(), 'app');
  const buildApp = readFileSync(new URL('../zerops/build-app.sh', import.meta.url), 'utf-8');

  for (const key of ['ONTOS_PUBLIC_ORIGIN', 'ONTOS_STOREFRONT_ORIGIN', 'ONTOS_SHOP_STOREFRONT_ORIGIN']) {
    expect(app.getIn(['build', 'envVariables', key])).toBe(app.getIn(['run', 'envVariables', key]));
  }
  // Without it the merchandise and Shell bundles fall back to the local storefront (http://localhost:3070).
  expect(buildApp).toContain('export ULTRAMODERN_PUBLIC_URL_AKROS_STOREFRONT="$ONTOS_STOREFRONT_ORIGIN"');
  expect(buildApp).toContain('export ULTRAMODERN_PUBLIC_URL_SHOP_STOREFRONT="$ONTOS_SHOP_STOREFRONT_ORIGIN"');
});

it('uses native Alpine Node 26 for every Node build and runtime without a custom Node installation', () => {
  const zeropsYaml = readZeropsDeploymentYaml();
  const pnpm = /"packageManager": "pnpm@(?<pnpm>[^"+]+)"/u.exec(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf-8'),
  )?.groups?.['pnpm'];
  expect(pnpm).toBeDefined();
  for (const setup of ['storefront', 'n1', 'app']) {
    const service = serviceNode(zeropsYaml, setup);
    const block = serviceBlock(zeropsYaml, setup);
    expect(service.getIn(['build', 'base'])).toBe('alpine/nodejs@26');
    expect(service.getIn(['run', 'base'])).toBe('alpine/nodejs@26');
    // Only the app installs on Zerops; the storefronts arrive built from the runner (scripts/zerops/build-storefront.sh).
    const installsPnpm = serviceStrings(service, ['build', 'prepareCommands']).includes(
      `sudo npm install --global pnpm@${pnpm}`,
    );
    expect(installsPnpm).toBe(setup === 'app');
    // The app's runtime image adds only the tools that unpack its release archive.
    expect(serviceStrings(service, ['run', 'prepareCommands'])).toEqual(setup === 'app' ? [APP_RELEASE_TOOLS] : []);
    expect(serviceStrings(service, ['run', 'initCommands'])).toEqual(setup === 'app' ? [APP_RELEASE_UNPACK] : []);
    expect(block).not.toMatch(/install-zerops-node|\.local\/node-|\.zerops\/node|\/node\/bin|libatomic/u);
    expect(block).toMatch(/start: sh -c '.*exec node /u);
    expect(block).not.toMatch(/virtual-store|VIRTUAL_STORE|--force|reset-workspace-dependencies/u);
  }
});

it.effect('materializes every Zerops setup with the deploying environment named in its builds and runtimes', () =>
  Effect.gen(function* materializedEnvironment() {
    const zeropsYaml = readZeropsDeploymentYaml();
    const source = parseDocument(zeropsYaml);
    // Every setup file stays within Zerops' 50 kB limit; rejoined they are the whole deployment.
    const pushedFiles = (files: readonly { readonly file: string; readonly setup: string }[]) => {
      expect(files.map(({ setup }) => setup)).toEqual(
        Schema.decodeUnknownSync(ZeropsYamlSchema)(parse(zeropsYaml)).zerops.map(({ setup }) => setup),
      );
      for (const { file } of files) {
        expect(new TextEncoder().encode(file).byteLength).toBeLessThan(50_000);
      }
      return `zerops:\n${files.map(({ file }) => file.replace(/^zerops:\n/u, '')).join('')}`;
    };
    const stage = pushedFiles(yield* materializeZeropsSetupFiles(zeropsYaml, { environment: 'stage' }));
    expect(Schema.decodeUnknownSync(Schema.Unknown)(parse(stage))).toEqual(
      Schema.decodeUnknownSync(Schema.Unknown)(parse(zeropsYaml)),
    );
    const productionEndpoint = 'spicedb.production.example:443';
    const production = pushedFiles(
      yield* materializeZeropsSetupFiles(zeropsYaml, {
        environment: 'production',
        spiceDbEndpoint: productionEndpoint,
      }),
    );
    const actual = parseDocument(production);
    const { zerops } = Schema.decodeUnknownSync(ZeropsYamlSchema)(parse(zeropsYaml));
    let environmentCount = 0;
    let endpointCount = 0;
    let ingressCount = 0;
    let sourceSyncCount = 0;
    let demoOnlyCount = 0;
    for (const [index] of zerops.entries()) {
      for (const phase of ['build', 'run']) {
        const environment = ['zerops', index, phase, 'envVariables'];
        const target = [...environment, DEPLOYMENT_ENVIRONMENT_VARIABLE];
        if (source.hasIn(target)) {
          expect(source.getIn(target)).toBe('stage');
          expect(actual.getIn(target)).toBe('production');
          source.setIn(target, 'production');
          environmentCount += 1;
        }
        const endpoint = [...environment, SPICEDB_ENDPOINT_VARIABLE];
        if (source.hasIn(endpoint)) {
          expect(actual.getIn(endpoint)).toBe(productionEndpoint);
          expect(actual.getIn([...environment, 'SPICEDB_CA_CERT'])).toBe(
            source.getIn([...environment, 'SPICEDB_CA_CERT']),
          );
          expect(actual.hasIn([...environment, 'SPICEDB_INSECURE'])).toBe(false);
          source.setIn(endpoint, productionEndpoint);
          endpointCount += 1;
        }
        const ingress = [...environment, SYMMY_INGRESS_VARIABLE];
        if (source.hasIn(ingress)) {
          expect(actual.getIn(ingress)).toBe('0');
          source.setIn(ingress, '0');
          ingressCount += 1;
        }
        for (const demoOnly of [DEMO_FIXTURES_ENABLED_VARIABLE, N1_STOREFRONT_ORIGIN_VARIABLE]) {
          const path = [...environment, demoOnly];
          if (source.hasIn(path)) {
            expect(actual.hasIn(path)).toBe(false);
            source.deleteIn(path);
            demoOnlyCount += 1;
          }
        }
        const sourceSync = [...environment, SYMMY_SOURCE_SYNC_PROCESSING_VARIABLE];
        if (source.hasIn(sourceSync)) {
          expect(source.getIn(sourceSync)).toBe('true');
          expect(actual.hasIn(sourceSync)).toBe(false);
          source.deleteIn(sourceSync);
          sourceSyncCount += 1;
        }
      }
    }
    expect(environmentCount).toBeGreaterThan(0);
    expect(endpointCount).toBeGreaterThan(0);
    expect(ingressCount).toBeGreaterThan(0);
    expect(sourceSyncCount).toBeGreaterThan(0);
    expect(demoOnlyCount).toBe(2);
    expect(Schema.decodeUnknownSync(Schema.Unknown)(actual.toJS())).toEqual(
      Schema.decodeUnknownSync(Schema.Unknown)(source.toJS()),
    );
    const missing = yield* Effect.flip(
      materializeZeropsEnvironment('zerops:\n  - setup: api\n', { environment: 'stage' }),
    );
    expect(missing.message).toContain(DEPLOYMENT_ENVIRONMENT_VARIABLE);
    const schemeEndpoint = yield* Effect.flip(
      materializeZeropsEnvironment(zeropsYaml, { environment: 'production', spiceDbEndpoint: 'https://spicedb:443' }),
    );
    expect(schemeEndpoint.message).toContain('host:port');
  }),
);

it('connects the application container to each database identity only through its own URL', () => {
  const app = serviceEnvironments().get('app') ?? {};

  expect(databaseUrlKeys(app)).toStrictEqual(DATABASE_URL_KEYS);
  expect(app['DATABASE_URL']).toBe(identityUrl('ontos_runtime', 'db18_password'));
  expect(app['COMMERCE_PORTAL_AUTH_DATABASE_URL']).toBe(identityUrl('ontos_runtime', 'db18_password'));
  expect(app['PARTY_REGISTRY_DATABASE_URL']).toBe(
    identityUrl('party_registry_runtime', 'PARTY_REGISTRY_DATABASE_PASSWORD'),
  );
  expect(app['ASSORTMENT_WORKER_DATABASE_URL']).toBe(
    identityUrl('assortment_worker', 'ASSORTMENT_WORKER_DATABASE_PASSWORD'),
  );
  expect(app['PARTY_REGISTRY_WORKER_DATABASE_URL']).toBe(
    identityUrl('party_registry_worker', 'PARTY_REGISTRY_WORKER_DATABASE_PASSWORD'),
  );
  expect(app['SHELL_GATEWAY_ISSUER_DATABASE_URL']).toBe(
    identityUrl('shell_gateway_issuer', 'SHELL_GATEWAY_ISSUER_DATABASE_PASSWORD'),
  );
});

it('uses the superuser only in the admin URLs the application supervisor reads', () => {
  const app = serviceEnvironments().get('app') ?? {};

  expect(app['DATABASE_ADMIN_URL']).toBe(
    `postgresql://\${db18_superUser}:\${db18_superUserPassword}@\${db18_hostname}:\${db18_port}/\${db18_dbName}`,
  );
  const superuserReferences = Object.entries(app)
    .filter(([, value]) => value.includes(`\${db18_superUserPassword}`))
    .map(([key]) => key);
  expect(Arr.sort(superuserReferences, Order.String)).toStrictEqual([
    'COMMERCE_PORTAL_AUTH_DATABASE_ADMIN_URL',
    'DATABASE_ADMIN_URL',
  ]);
});

it('reads each identity password from the application secrets and references it only there', () => {
  const environments = serviceEnvironments();
  const owners = {
    PARTY_REGISTRY_DATABASE_PASSWORD: ['app'],
    PARTY_REGISTRY_WORKER_DATABASE_PASSWORD: ['app'],
    SHELL_GATEWAY_ISSUER_DATABASE_PASSWORD: ['app'],
  };

  for (const [secretKey, expected] of Object.entries(owners)) {
    const reference = new RegExp(`\\$\\{(?:[a-z0-9]+_)?${secretKey}\\}`, 'u');
    const referencing = [...environments]
      .filter(([, environment]) => Object.values(environment).some((value) => reference.test(value)))
      .map(([setup]) => setup);
    expect(referencing).toStrictEqual(expected);
    // A zerops.yaml variable of the same name would override the app's secret.
    const declaring = [...environments].filter(([, environment]) => Object.hasOwn(environment, secretKey));
    expect(declaring).toStrictEqual([]);
  }
});

it('declares the import list of the data plane, the app and the three storefronts only', () => {
  const { services } = Schema.decodeUnknownSync(ZeropsImportSchema)(parse(readFileSync(zeropsImportPath, 'utf-8')));

  expect(
    services.map(
      ({ enableSubdomainAccess = false, hostname, type }) => `${hostname} ${type} ${String(enableSubdomainAccess)}`,
    ),
  ).toStrictEqual([
    'db18 postgresql:single@18 false',
    'spicedb docker@26.1.5 false',
    'app alpine/nodejs@26 true',
    'storefront alpine/nodejs@26 true',
    'shop alpine/nodejs@26 true',
    'n1 alpine/nodejs@26 true',
  ]);
  for (const { hostname } of services) {
    expect(hostname).toMatch(/^[a-z0-9]{1,25}$/u);
  }
  // Services reach each other by Zerops hostname, which never contains a hyphen.
  const hostnames = new Set(services.map(({ hostname }) => hostname));
  for (const [, host] of readZeropsDeploymentYaml().matchAll(/http:\/\/(?<host>[^/:']+):/gu)) {
    expect(hostnames).toContain(host);
  }
});

it('keeps the application at 4 to 8 GiB and four to eight dedicated CPUs in exactly one container', () => {
  const services = Schema.decodeUnknownSync(Schema.instanceOf(YAMLSeq))(
    parseDocument(readFileSync(zeropsImportPath, 'utf-8')).get('services', true),
  );
  const app = Schema.decodeUnknownSync(Schema.instanceOf(YAMLMap))(
    services.items.find((service) => isMap(service) && service.get('hostname') === 'app'),
  );

  expect(app.getIn(['verticalAutoscaling', 'minRam'])).toBe(4);
  expect(app.getIn(['verticalAutoscaling', 'maxRam'])).toBe(8);
  expect(app.getIn(['verticalAutoscaling', 'minFreeRamGB'])).toBe(0.5);
  expect(app.getIn(['verticalAutoscaling', 'cpuMode'])).toBe('DEDICATED');
  expect(app.getIn(['verticalAutoscaling', 'minCpu'])).toBe(4);
  expect(app.getIn(['verticalAutoscaling', 'maxCpu'])).toBe(8);
  expect(app.get('minContainers')).toBe(1);
  expect(app.get('maxContainers')).toBe(1);
});

it('runs the pseudonymous demo e-shop on shared CPU and pushes it from the storefront setup', () => {
  const services = Schema.decodeUnknownSync(Schema.instanceOf(YAMLSeq))(
    parseDocument(readFileSync(zeropsImportPath, 'utf-8')).get('services', true),
  );
  const shop = Schema.decodeUnknownSync(Schema.instanceOf(YAMLMap))(
    services.items.find((service) => isMap(service) && service.get('hostname') === 'shop'),
  );
  const workflow = readFileSync(stageWorkflowPath, 'utf-8');

  expect(shop.getIn(['verticalAutoscaling', 'cpuMode'])).toBe('SHARED');
  expect(shop.getIn(['verticalAutoscaling', 'maxRam'])).toBe(1);
  expect(shop.get('maxContainers')).toBe(1);
  expect(workflow).toContain('uses: ./.github/actions/deliver-stage');
  expect(readFileSync(deliverStageActionPath, 'utf-8')).toContain('bash app/scripts/zerops/stage-push.sh start shop');
  const stagePush = readFileSync(stagePushPath, 'utf-8');
  expect(stagePush).toContain(
    `shop) printf '%s storefront' "\${ZEROPS_SHOP_STOREFRONT_SERVICE_ID:?shop service id is required}"`,
  );
  expect(stagePush).toContain('push-service.sh" "$id" "$setup" "$RELEASE_SHA"');
});

it('runs the N1 e-shop on one minimal service of its own, from the n1 setup, with no AKROS or shop identity', () => {
  const services = Schema.decodeUnknownSync(Schema.instanceOf(YAMLSeq))(
    parseDocument(readFileSync(zeropsImportPath, 'utf-8')).get('services', true),
  );
  const n1 = Schema.decodeUnknownSync(Schema.instanceOf(YAMLMap))(
    services.items.find((service) => isMap(service) && service.get('hostname') === 'n1'),
  );
  const block = serviceBlock(readZeropsDeploymentYaml(), 'n1');
  const workflow = readFileSync(stageWorkflowPath, 'utf-8');
  const delivery = readFileSync(deliverStageActionPath, 'utf-8');
  const stagePush = readFileSync(stagePushPath, 'utf-8');

  expect(n1.getIn(['verticalAutoscaling', 'cpuMode'])).toBe('SHARED');
  expect(n1.getIn(['verticalAutoscaling', 'maxRam'])).toBe(1);
  expect(n1.get('minContainers')).toBe(1);
  expect(n1.get('maxContainers')).toBe(1);
  expect(block).not.toMatch(/akros-storefront|ONTOS_AKROS_STOREFRONT_API_KEY|DATABASE_URL|SMTP_|PAYMENT_|SHIPPING_/u);
  expect(block).toContain('ONTOS_SHELL_URL: http://app:3000');
  expect(block).toContain('test -n "$ONTOS_STOREFRONT_CLIENT_ID" && test -n "$ONTOS_STOREFRONT_CLIENT_SECRET"');
  expect(stagePush).toContain(`n1) printf '%s n1' "\${ZEROPS_N1_STOREFRONT_SERVICE_ID:?n1 service id is required}"`);
  expect(workflow).toContain(`n1-storefront-api-key: \${{ secrets.ONTOS_N1_STOREFRONT_API_KEY }}`);
  expect(delivery).toContain(`ONTOS_N1_STOREFRONT_API_KEY: \${{ inputs.n1-storefront-api-key }}`);
  expect(delivery).toContain('route-stage-domains.sh ontos-stage-n1.web-revolution.cz');
});

it('declares no project-level variable that could carry a database credential', () => {
  const deployment = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
    parse(readZeropsDeploymentYaml()),
  );
  const imports = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
    parse(readFileSync(zeropsImportPath, 'utf-8')),
  );

  // Every service inherits project variables, so identity passwords stay secrets of the app service.
  expect(Object.keys(deployment)).toStrictEqual(['zerops']);
  expect(Object.keys(imports)).toStrictEqual(['services']);
  expect(readFileSync(zeropsImportPath, 'utf-8')).not.toMatch(/envVariables|DB_PASSWORD|DATABASE_URL/u);
});

const DeliveryStepSchema = Schema.Struct({
  background: Schema.optional(Schema.Boolean),
  'continue-on-error': Schema.optional(Schema.Boolean),
  env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  id: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  'timeout-minutes': Schema.optional(Schema.Number),
  uses: Schema.optional(Schema.String),
  wait: Schema.optional(Schema.String),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
type DeliveryStep = typeof DeliveryStepSchema.Type;
/** The delivery every run shares (.github/actions/deliver-stage), from its secret syncs to its last proof. */
const deliverySteps = (): readonly DeliveryStep[] =>
  Schema.decodeUnknownSync(Schema.Struct({ runs: Schema.Struct({ steps: Schema.Array(DeliveryStepSchema) }) }))(
    parse(readFileSync(deliverStageActionPath, 'utf-8')),
  ).runs.steps;
/** The release's one job: it plans, takes the proven units and delivers. */
const stageJob = () =>
  Schema.decodeUnknownSync(
    Schema.Struct({
      jobs: Schema.Record(
        Schema.String,
        Schema.Struct({
          'continue-on-error': Schema.optional(Schema.Boolean),
          env: Schema.Record(Schema.String, Schema.String),
          environment: Schema.Struct({ deployment: Schema.Boolean, name: Schema.String }),
          if: Schema.String,
          permissions: Schema.Struct({ actions: Schema.Literal('read'), contents: Schema.Literal('read') }),
          steps: Schema.Array(DeliveryStepSchema),
        }),
      ),
    }),
  )(parse(readFileSync(stageWorkflowPath, 'utf-8'))).jobs;
const RELEASE_STEP = 'Choose the release commit on demo/sales-crm';
const PROOF_STEP = 'Require full CI proof for this commit';
const APP_PLANNED = "steps.head.outputs.current == 'true' && steps.plan.outputs.app == 'true'";

// Hotfix delivery (6c6620eafb): no browser install and no warm-up, MCP OAuth or N1 checkout proof; the delivery checks
// that every public origin answers. The browser and proof assertions went with those steps.
it('releases only a CI-proven commit on the trunk and marks the attempt before any remote mutation', () => {
  const jobs = stageJob();
  // No lint and no unit build: the proof linted and built the exact commit. The regression suite runs after the delivery.
  expect(Object.keys(jobs)).toEqual(['deliver', 'e2e']);
  const job = jobs['deliver'];
  assert(job !== undefined, 'Expected the deliver job');
  expect(job.if).toBe("github.ref == 'refs/heads/demo/sales-crm'");
  expect(job.environment).toEqual({ deployment: false, name: 'stage-edge' });
  const { steps } = job;
  const index = (name: string) => steps.findIndex((step) => step.name === name);
  const checkouts = steps.flatMap(({ uses }, at) => (uses?.startsWith('actions/checkout@') === true ? [at] : []));
  const release = index(RELEASE_STEP);
  const targetGuard = index('Refuse any target except preserved STABLE');
  const proof = index(PROOF_STEP);
  const firstSecret = steps.findIndex((step) => /\bsecrets\./u.test(JSON.stringify(step)));
  // Only the workflow file, from the trunk head, chooses the commit: the head, or a commit the head contains.
  expect(release).toBe(0);
  expect(steps[release]?.id).toBe('release');
  expect(steps[release]?.env).toEqual({ GH_TOKEN: `\${{ github.token }}`, REQUESTED: `\${{ inputs.sha }}` });
  for (const part of [
    `sha="\${REQUESTED:-$GITHUB_SHA}"`,
    '^[0-9a-f]{40}$',
    'compare/$GITHUB_SHA...$sha',
    'identical | behind) ;;',
    // A commit from before this release workflow would run scripts that check the head's proof, not its own.
    'contents/$workflow?ref=$GITHUB_SHA',
    'contents/$workflow?ref=$sha',
    '[ "$head_blob" != "$release_blob" ]',
    'echo "RELEASE_SHA=$sha" >>"$GITHUB_ENV"',
  ]) {
    expect(steps[release]?.run, part).toContain(part);
  }
  // Executable target/event rejection cases live in ops/zerops-stable/environment-roles.test.mjs.
  expect(targetGuard).toBe(release + 1);
  expect(checkouts).toEqual([targetGuard + 1]);
  expect(steps[targetGuard + 1]?.with?.['ref']).toBe(`\${{ steps.release.outputs.sha }}`);
  expect(proof).toBeGreaterThan(targetGuard + 1);
  // A proof still running is waited for (commit-proof.sh), within the step's own bound.
  expect(steps[proof]).toEqual({
    env: { GH_TOKEN: `\${{ github.token }}` },
    id: 'proof',
    name: PROOF_STEP,
    run: 'bash app/scripts/ci/commit-proof.sh require-full',
    'timeout-minutes': 50,
  });
  expect(job['continue-on-error']).toBeUndefined();
  expect(firstSecret).toBeGreaterThan(proof);
  expect(steps[firstSecret]?.id).toBe('head');
  expect(steps[firstSecret]?.if).toBe("steps.plan.outputs.any == 'true'");
  const retained = index('Retain the delivery decision');
  expect(retained).toBeGreaterThan(proof);
  const mark = steps[index(MUTATION_MARKER)];
  const deliverStep = steps.findIndex(({ uses }) => uses === DELIVER_STAGE);
  expect(index(MUTATION_MARKER)).toBeGreaterThan(firstSecret);
  expect(firstSecret).toBeGreaterThan(retained);
  expect(deliverStep).toBeGreaterThan(index(MUTATION_MARKER));
  // No status function bypasses the implicit success() check after a failed proof.
  expect(mark?.if).toBe("steps.head.outputs.current == 'true'");
  expect(steps[deliverStep]?.if).toBe(mark?.if);
  // Nothing before the mark syncs a secret or pushes.
  for (const step of steps.slice(0, index(MUTATION_MARKER))) {
    expect(step.run ?? '', step.name).not.toMatch(/sync-service-secret|stage-push|push-service/u);
  }
});

it('syncs the app secrets before the first push, ends with the origin check, and delivers the release commit', () => {
  // The delivery syncs the app's secrets and checks every storefront secret before its first push, and ends with the
  // origin check, unconditionally.
  const delivered = deliverySteps();
  const sync = delivered.findIndex(({ run }) => run?.includes(SYNC_SECRET) === true);
  const firstPush = delivered.findIndex(({ run }) => run?.includes('stage-push.sh start') === true);
  expect(sync).toBe(0);
  expect(firstPush).toBeGreaterThan(sync);
  const origins = delivered.find(({ name }) => name === 'Check that the stage origins answer');
  expect(origins).toBeDefined();
  expect(origins?.if).toBeUndefined();
  expect(origins?.['continue-on-error']).toBeUndefined();
  for (const url of ['STAGE_SHELL_URL', 'STAGE_STOREFRONT_URL', 'STAGE_SHOP_URL', 'STAGE_N1_URL']) {
    expect(origins?.run, url).toContain(`"$${url}"`);
  }
  for (const step of delivered) {
    expect(step.with?.['fail-on-cache-miss'], step.name ?? step.uses).not.toBe(true);
  }
  const source = readFileSync(stageWorkflowPath, 'utf-8');
  expect(source).not.toContain('actions/caches?key=');
  // Every script reads the release commit, never the dispatch's own GITHUB_SHA.
  for (const script of ['stage-push.sh', 'build-storefront.sh', 'read-delivery-history.sh']) {
    expect(readFileSync(new URL(`../zerops/${script}`, import.meta.url), 'utf-8'), script).not.toContain('GITHUB_SHA');
  }
});

it('keeps the worker only with its closure, all hosted identities, materializer inputs and flags proved', () => {
  const script = readFileSync(new URL('../zerops/build-app.sh', import.meta.url), 'utf-8');
  const digest = readFileSync(new URL('../zerops/outbox-build-digest.mjs', import.meta.url), 'utf-8');
  expect(script).toContain("echo 'kept outbox-worker-host (inputs unchanged)'");
  expect(script).toContain('worker_cache/node_modules');
  expect(digest).toContain('artifact.sourceInputs');
  expect(digest).toContain('artifact.ownerBuildIdentities');
  expect(digest).toContain('Missing owner digest');
  expect(digest).toContain('Worker owner build identity changed');
  expect(digest).toContain('--app outbox-worker-host --package app --package-dir . --worker');
  expect(digest).toContain('scripts/materialize-outbox-worker.mjs');
  expect(digest).toContain('pnpm-lock.yaml');
});

it('takes the app units from the exact run that proved the release, by identity, and builds none', () => {
  const { steps } = stageJob()['deliver'] ?? { steps: [] };
  const at = (name: string) => steps.findIndex((step) => step.name === name);
  const proof = at(PROOF_STEP);
  const identities = at('Write the unit identities');
  const download = at("Download the proven run's STABLE unit builds");
  const take = at("Take this commit's units from the proven run by identity");
  expect(identities).toBeGreaterThan(proof);
  expect(download).toBeGreaterThan(identities);
  expect(take).toBe(download + 1);
  expect(take).toBeLessThan(at(MUTATION_MARKER));
  expect(steps[download]?.with).toEqual({
    'github-token': `\${{ github.token }}`,
    path: `\${{ runner.temp }}/proven-units`,
    pattern: 'zerops-units-*',
    'run-id': `\${{ steps.proof.outputs.run_id }}`,
  });
  expect(steps[take]?.run).toContain(
    'reuse-shard-units.sh take-units "$RUNNER_TEMP/zerops-unit-identities" \\\n  "$RUNNER_TEMP/proven-units" "$RUNNER_TEMP/dists"',
  );
  // A unit the proven run lacks refuses the release before any mutation; nothing falls back to a Zerops build.
  expect(steps[download]?.['continue-on-error']).toBeUndefined();
  expect(steps[take]?.run).toContain('if [ -s "$missing" ]; then');
  expect(steps[take]?.run).toContain('exit 1');
  // The proving run built them with the release's declared build environment, so the identities agree.
  const gates = Schema.decodeUnknownSync(
    Schema.Struct({
      jobs: Schema.Record(
        Schema.String,
        Schema.Struct({
          env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
          needs: Schema.optional(Schema.Unknown),
        }),
      ),
    }),
  )(
    parse(
      readFileSync(new URL('../../../.github/workflows/ultramodern-workspace-gates.yml', import.meta.url), 'utf-8'),
    ),
  );
  const stageUnits = gates.jobs['stage-units']?.env ?? {};
  expect(Object.keys(steps[identities]?.env ?? {}).length).toBeGreaterThan(0);
  for (const [variable, value] of Object.entries(steps[identities]?.env ?? {})) {
    expect(stageUnits[variable], variable).toBe(value);
  }
  const workflowEnvironment = Schema.decodeUnknownSync(
    Schema.Struct({ env: Schema.Record(Schema.String, Schema.String) }),
  )(parse(readFileSync(stageWorkflowPath, 'utf-8'))).env;
  expect(stageUnits['ONTOS_INTERNAL_SYMMY_INGRESS']).toBe(workflowEnvironment['ONTOS_INTERNAL_SYMMY_INGRESS']);
  // Every run that can prove a release carries them: Workspace gates requires the job.
  expect(gates.jobs['workspace-gates']?.needs).toContain('stage-units');
  // No runner of the release builds a unit; the Zerops build builds whatever the proven run did not lend.
  expect(readFileSync(stageWorkflowPath, 'utf-8').match(/sh scripts\/zerops\/build-app\.sh[^\n]*/gu)).toEqual([
    'sh scripts/zerops/build-app.sh --digests-only "$RUNNER_TEMP/zerops-unit-identities/digests.tsv"',
  ]);
  expect(readFileSync(deliverStageActionPath, 'utf-8')).not.toContain('build-app.sh');
});

// STABLE, twice: the storefronts went live on the new commit within a minute while the app stayed UPGRADING for 21
// minutes on a refused composition publication and then failed, so the new storefronts talked to the old app and
// checkout broke. The app deploys first; the storefront services are touched only once it is ACTIVE on this commit.
it('deploys the app first and touches the storefront services only once the app is live on this commit', () => {
  const steps = deliverySteps();
  const at = (predicate: (step: DeliveryStep) => boolean) => steps.findIndex(predicate);
  const named = (name: string) => at((step) => step.name === name);
  const runs = (command: string) => at(({ run }) => run?.includes(command) === true);
  const appPush = at(({ id }) => id === 'push-app');
  const appWait = at(({ run }) => run === 'bash app/scripts/zerops/stage-push.sh wait app');
  const live = at(({ run }) => run === 'bash app/scripts/zerops/stage-push.sh live-app');
  const storefrontSecrets = named('Sync the storefront secrets');
  const storefrontPushes = steps.flatMap(({ run }, index) =>
    /stage-push\.sh start (?:storefront|shop|n1)/u.test(run ?? '') ? [index] : [],
  );
  const storefrontWait = named('Wait for the storefront deployments');
  const route = runs('route-stage-domains.sh');
  expect(steps[appPush]?.run).toBe('bash app/scripts/zerops/stage-push.sh start app');
  expect(appWait).toBeGreaterThan(appPush);
  expect(live).toBe(appWait + 1);
  expect(steps[appWait]?.if).toBe("inputs.app == 'true'");
  expect(steps[live]?.if).toBe("inputs.app == 'true'");
  // Every write to a storefront service, its secrets included, follows the live app.
  expect(storefrontSecrets).toBe(live + 1);
  expect(steps[storefrontSecrets]?.run).toContain(SYNC_SECRET);
  // Before any mutation, the first step proves every selected storefront secret present without writing it.
  expect(steps[0]?.run).toContain('SHOP_STOREFRONT_API_KEY:?');
  expect(steps[0]?.run).toContain('ONTOS_N1_STOREFRONT_API_KEY:?');
  expect(steps.slice(0, live).some(({ run }) => /ZEROPS_(?:SHOP_|N1_)?STOREFRONT_SERVICE_ID/u.test(run ?? ''))).toBe(
    false,
  );
  expect(storefrontPushes).toHaveLength(2);
  for (const push of storefrontPushes) {
    expect(push).toBeGreaterThan(storefrontSecrets);
    expect(push).toBeLessThan(storefrontWait);
  }
  expect(route).toBeGreaterThan(storefrontWait);
  // A failed app deploy skips them all: no storefront step outruns a failure, and no failure step starts a push.
  for (const step of steps.slice(appWait, route + 1)) {
    expect(step.if ?? '', step.name).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/u);
    expect(step['continue-on-error'], step.name).toBeUndefined();
  }
  for (const step of steps.filter(({ if: condition }) => /always\(\)|failure\(\)/u.test(condition ?? ''))) {
    expect(step.run ?? '', step.name).not.toMatch(/stage-push\.sh start|sync-service-secret/u);
  }
  // The operator reads the app's refusal in the job summary.
  const logs = named('Show app runtime and build logs after a failed deploy');
  expect(logs).toBeGreaterThan(named('Wait for every push this job started'));
  expect(steps[logs]?.if).toBe("failure() && steps.push-app.outcome != 'skipped'");
  expect(steps[logs]?.run).toContain('bash app/scripts/zerops/stage-push.sh refusal "$runtime"');
});

/** Lines that run, without comments: a comment may name node or pnpm. */
const code = (source: string) =>
  source
    .split('\n')
    .filter((line) => !/^\s*#/u.test(line))
    .join('\n');
/** The shared upload path must also work for callers without a toolchain. */
const TOOLCHAIN = /\b(?:mise|pnpm|npm|npx|node|zcli|playwright)\b/u;
/**
 * Every script a command runs (bash, sh), sources (source, .) or assigns to run, and every script those reach in turn
 * (stage-push.sh starts push-service.sh).
 */
const scriptsReachedBy = (command: string): readonly string[] => {
  const reached = new Set<string>();
  const visit = (source: string) => {
    for (const [, name] of source.matchAll(
      /(?:(?:\b(?:bash|sh|source)|(?:^|[\s;&|(])\.) +"?|=)(?:\$script_dir\/|(?:app\/)?scripts\/zerops\/)(?<script>[\w-]+\.sh)/gmu,
    )) {
      if (name === undefined || reached.has(name)) {
        continue;
      }
      reached.add(name);
      visit(code(readFileSync(new URL(`../zerops/${name}`, import.meta.url), 'utf-8')));
    }
  };
  visit(command);
  return [...reached];
};
/** Where a job runs the shared delivery. */
const delivery = (job: { steps: readonly DeliveryStep[] }) => job.steps.findIndex(({ uses }) => uses === DELIVER_STAGE);

it('keeps the shared app upload independent of the toolchain and installs the full workspace only afterwards', () => {
  const steps = deliverySteps();
  const index = (name: string) => steps.findIndex((step) => step.name === name);
  const appPush = steps.findIndex(({ id }) => id === 'push-app');
  const firstInstall = index(INSTALL_WORKSPACE);
  // The caller's root importer install restored the pnpm store; the whole workspace installs from it, once.
  expect(steps[firstInstall]?.if).toBeUndefined();
  expect(steps.some(({ uses }) => uses === INSTALL_APP)).toBe(false);
  expect(appPush).toBeGreaterThanOrEqual(0);
  expect(firstInstall).toBeGreaterThan(appPush);
  // The boot reader starts right after the upload (a reader started after the new boot loses it) and
  // is the one step before the install that brings its own tool: the pinned zcli, from the npm on PATH there.
  const reader = index("Read the new app container's boot stages");
  expect(reader).toBe(appPush + 1);
  expect(steps[reader]?.run).toBe('bash app/scripts/zerops/app-boot-stages.sh start');
  const readerScript = code(readFileSync(new URL('../zerops/app-boot-stages.sh', import.meta.url), 'utf-8'));
  expect(readerScript.match(/\bnpm install\b/gu)).toEqual(['npm install']);
  expect(readerScript).toContain('npm install --global @zerops/zcli@1.1.3');
  expect(readerScript).not.toMatch(/\b(?:mise|pnpm|npx|playwright)\b/u);
  // Nothing else before the install runs the toolchain or its tools, in the step or in any script it reaches.
  const reached = new Set<string>();
  for (const step of steps.slice(0, firstInstall).filter((_, position) => position !== reader)) {
    expect(step.uses, step.name).toBeUndefined();
    expect(code(step.run ?? ''), step.name).not.toMatch(TOOLCHAIN);
    for (const script of scriptsReachedBy(step.run ?? '')) {
      reached.add(script);
    }
  }
  for (const script of reached) {
    expect(code(readFileSync(new URL(`../zerops/${script}`, import.meta.url), 'utf-8')), script).not.toMatch(TOOLCHAIN);
  }
  expect([...reached].toSorted()).toEqual([
    'pack-prebuilt-units.sh',
    'push-service.sh',
    'stage-push.sh',
    'sync-service-secret.sh',
  ]);
});

it('provisions STABLE logins over a scoped VPN only for a marked app delivery, before the shared push', () => {
  const job = stageJob()['deliver'];
  assert(job !== undefined, 'Expected the deliver job');
  const { steps } = job;
  const at = (name: string) => steps.findIndex((step) => step.name === name);
  const mark = at(MUTATION_MARKER);
  const push = delivery(job);
  expect(mark).toBeGreaterThan(-1);
  expect(steps[push]?.with?.['toolchain']).toBeUndefined();
  expect(steps[push]?.with?.['app']).toBe(`\${{ steps.plan.outputs.app }}`);

  // One root importer install serves the planner, the identities and the login launcher, before any mutation. The VPN
  // tools install in the background beside it: they need neither.
  const installs = steps.filter(({ uses }) => uses === INSTALL_APP);
  assert(Predicate.isTupleOf(installs, 1), 'Expected one install-app');
  expect(installs[0].with).toEqual({ 'install-args': '--trust-lockfile --filter app' });
  expect(installs[0].env).toBeUndefined();
  expect(steps.indexOf(installs[0])).toBeLessThan(at('Plan from the last verified run, never HEAD parent'));
  const tools = steps.find(({ id }) => id === 'vpn-tools');
  assert(tools !== undefined, 'Expected the VPN tools install');
  expect(tools.background).toBe(true);
  expect(steps.indexOf(tools)).toBeLessThan(at(PROOF_STEP));
  expect(tools.run).toContain('npm install --global --prefix "$RUNNER_TEMP/zcli" @zerops/zcli@1.1.3');
  expect(tools.env).toBeUndefined();

  // Storefront-only plans skip the whole block: only a join that allocated state can trigger cleanup.
  const provisioning = steps.slice(mark + 1, push);
  assert(Predicate.isTupleOf(provisioning, 5), 'Expected keys, the tools wait, VPN, logins and cleanup before push');
  const [keys, wait, vpn, logins, clear] = provisioning;
  for (const step of provisioning) {
    expect(step['continue-on-error'], step.name).toBeUndefined();
  }
  for (const step of [keys, vpn, logins]) {
    expect(step.if, step.name).toBe(APP_PLANNED);
  }
  expect(wait.wait).toBe('vpn-tools');
  const token = `\${{ secrets.ZEROPS_TOKEN }}`;
  expect(keys.run).toBe('node ops/zerops-stable/stage-storefront-keys.mjs verify');
  expect(keys.env).toEqual({ OWNER_SECRETS: `\${{ secrets.DEMO_IMMUTABLE_RELEASE_SECRETS }}`, ZEROPS_TOKEN: token });
  const markets = steps[push + 1];
  expect(markets?.run).toBe('node ops/zerops-stable/stage-markets.mjs');
  expect(markets?.if).toBe(keys.if);
  expect(markets?.env).toEqual({ ZEROPS_TOKEN: token });
  expect(markets?.['continue-on-error']).toBeUndefined();
  expect(vpn.id).toBe('vpn');
  expect(vpn.env).toEqual({ ZEROPS_TOKEN: token });
  expect(vpn.run).toContain('"$RUNNER_TEMP/zcli/lib/node_modules/@zerops/zcli/lib/resolve.js"');
  expect(vpn.run).toContain('mktemp --directory "$RUNNER_TEMP/ontos-zerops-vpn.XXXXXX"');
  expect(vpn.run).toMatch(/state-directory=.*cli-path=.*GITHUB_OUTPUT.*vpn up/su);
  expect(vpn.run).toContain('vpn up --project-id "$ZEROPS_PROJECT_ID" --mtu 1350');
  expect(job.env['ZEROPS_PROJECT_ID']).toBe(`\${{ vars.ZEROPS_PROJECT_ID }}`);
  expect(job.env['ZEROPS_APP_SERVICE_ID']).toBe(`\${{ vars.ZEROPS_APP_SERVICE_ID }}`);
  expect(JSON.stringify(job.env)).not.toContain('secrets.');
  // The script itself waits until db18 answers through the VPN (ops/zerops-stable/stage-logins.test.mjs).
  expect(logins.run).toBe('node ops/zerops-stable/stage-logins.mjs');
  expect(logins.env).toEqual({ DATABASE_ADMIN_URL: `\${{ secrets.DATABASE_ADMIN_URL }}`, ZEROPS_TOKEN: token });
  expect(steps.filter((step) => JSON.stringify(step).includes('secrets.DATABASE_ADMIN_URL'))).toEqual([logins]);
  expect(clear.if).toBe("always() && steps.vpn.outputs.state-directory != ''");
  expect(clear.env).toEqual({
    VPN_CLI_PATH: `\${{ steps.vpn.outputs.cli-path }}`,
    VPN_STATE_DIRECTORY: `\${{ steps.vpn.outputs.state-directory }}`,
    ZEROPS_TOKEN: token,
  });
  expect(clear.run).toContain('[[ "$VPN_STATE_DIRECTORY" == "$RUNNER_TEMP"/ontos-zerops-vpn.*');
  expect(clear.run).toContain('vpn clear --project-id "$ZEROPS_PROJECT_ID"');
  expect(clear.run).toContain('sudo rm --recursive --force -- "$VPN_STATE_DIRECTORY"');
  expect(clear.run).toContain('exit "$cleanup_status"');
});

it('plans from the run history with only the root importer and a depth-1 checkout', () => {
  const { steps } = stageJob()['deliver'] ?? { steps: [] };
  expect(steps.find(({ uses }) => uses?.startsWith('actions/checkout@') === true)?.with?.['fetch-depth']).toBe(1);
  expect(steps.find(({ uses }) => uses === INSTALL_APP)?.with?.['install-args']).toBe('--trust-lockfile --filter app');
  // The changes come from GitHub's compare API: the checkout the app push ships stays shallow.
  const source = readFileSync(stageWorkflowPath, 'utf-8');
  expect(source).not.toContain('--unshallow');
  // No delivery state lives in the Actions cache, which evicts at will.
  expect(source).not.toMatch(/zerops-stage-(?:delivery|attempt)-|zerops-planner-modules-|actions\/cache/u);
  const history = steps.findIndex(({ run }) => run?.includes('read-delivery-history.sh') === true);
  const plan = steps.findIndex(({ run }) => run?.includes('delivery-plan-cli.mts plan') === true);
  expect(history).toBeGreaterThanOrEqual(0);
  expect(plan).toBeGreaterThan(history);
});

it('installs the whole workspace once the app upload is done, from the store of the root importer install', () => {
  expect(deliverySteps().find(({ name }) => name === INSTALL_WORKSPACE)?.run).toBe(
    'mise exec -- pnpm install --frozen-lockfile --trust-lockfile',
  );
});

it('counts a module as a caller by its declared requirement callers or registered-workload calls', () => {
  const requirement = {};
  expect(declaresModuleCalls({})).toBe(false);
  expect(declaresModuleCalls({ requirements: { operations: [requirement] } })).toBe(false);
  expect(declaresModuleCalls({ requirements: { operations: [{ ...requirement, callers: [] }] } })).toBe(false);
  expect(
    declaresModuleCalls({ requirements: { operations: [{ ...requirement, callers: [{ kind: 'person' }] }] } }),
  ).toBe(true);
  expect(declaresModuleCalls({ registeredWorkloadCalls: [{ workloadKey: 'commerce.catalog.read' }] })).toBe(true);
});

it('names the packaged N1 Next build before its standalone bundle moves into the push', () => {
  const build = readFileSync(new URL('../zerops/build-storefront.sh', import.meta.url), 'utf-8');
  expect(build).toContain('build_id="$(cat "$package/.next/BUILD_ID")"');
  expect(build).toContain(String.raw`printf 'STAGE_N1_BUILD_ID=%s\n'`);
  expect(build.indexOf('STAGE_N1_BUILD_ID')).toBeLessThan(build.indexOf('mv "$package/.next/standalone"'));
});

it.effect('the app serves the storefront token endpoint and every declared Storefront API route a limit', () =>
  Effect.gen(function* storefrontLimits() {
    const app = serviceEnvironments().get('app') ?? {};
    const provider = ConfigProvider.layer(ConfigProvider.fromUnknown(app));
    yield* loadStorefrontClientTokenLimits.pipe(Effect.provide(provider));
    for (const routeKey of channelRouteKeys) {
      yield* channelRouteLimits(routeKey).pipe(Effect.provide(provider));
    }
  }),
);
