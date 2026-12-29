import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { integrationReporter } from '../ci/integration-reporter.mts';
import {
  IntegrationWorkerSettingsSchema,
  integrationWorkerEnvironment,
  isIntegrationWorkerEndpoint,
} from '../ci/integration-worker-environment.mts';

const pricingSelector = './verticals/pricing';
const shellSelector = './apps/shell-super-app';
const sampleFile = 'sample.test.ts';
const workerLimit = '--pool.maxWorkers';
const integrationScript = 'test:integration';
const testPath = '/usr/bin:/bin';
const integrationSuitesScript = fileURLToPath(new URL('../ci/run-integration-suites.sh', import.meta.url));

const decode = Schema.decodeUnknownResult(IntegrationWorkerSettingsSchema);

const decodeScheduledTasks = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      integration: Schema.Array(Schema.Struct({ tasks: Schema.optionalKey(Schema.Array(Schema.String)) })),
    }),
  ),
);

const SECOND_CLUSTER = 'ontos-ci-db-2';
const environment = {
  ASSORTMENT_DATABASE_URL: 'postgresql://assortment_runtime:assortment@localhost:5433/ontos_ci',
  ASSORTMENT_WORKER_DATABASE_URL: 'postgresql://assortment_worker:assortment_worker@localhost:5433/ontos_ci',
  DATABASE_ADMIN_URL: 'postgresql://admin:admin@localhost:5433/ontos_ci',
  DATABASE_URL: 'postgresql://runtime:runtime@localhost:5433/ontos_ci',
  ONTOS_CI_ISOLATED_WORKERS: '4',
  PARTY_REGISTRY_DATABASE_URL: 'postgresql://party:party@localhost:5433/ontos_ci',
  PARTY_REGISTRY_WORKER_DATABASE_URL: 'postgresql://worker:worker@localhost:5433/ontos_ci',
  SHELL_GATEWAY_ISSUER_DATABASE_URL: 'postgresql://issuer:issuer@localhost:5433/ontos_ci',
};

it('leaves ordinary local test configuration untouched', () => {
  expect(
    Result.getOrThrow(decode({}).pipe(Result.map(integrationWorkerEnvironment), Result.map(Option.getOrUndefined))),
  ).toBeUndefined();
});

it('retargets every identity and child fixture to four distinct clusters and datastores', () => {
  for (const worker of ['1', '2', '3', '4']) {
    const current = Result.getOrThrow(
      decode({ ...environment, ONTOS_CI_WORKER_SLOT: worker }).pipe(
        Result.map(integrationWorkerEnvironment),
        Result.map(Option.getOrUndefined),
      ),
    );
    for (const key of [
      'ASSORTMENT_DATABASE_URL',
      'ASSORTMENT_WORKER_DATABASE_URL',
      'DATABASE_ADMIN_URL',
      'DATABASE_URL',
      'PARTY_REGISTRY_DATABASE_URL',
      'PARTY_REGISTRY_WORKER_DATABASE_URL',
      'SHELL_GATEWAY_ISSUER_DATABASE_URL',
    ] as const) {
      const original = new URL(environment[key]);
      const retargeted = new URL(current?.[key] ?? '');
      expect(retargeted.port).toBe(String(5540 + Number(worker)));
      expect(retargeted.username).toBe(original.username);
      expect(retargeted.password).toBe(original.password);
      expect(retargeted.pathname).toBe(original.pathname);
    }
    expect(current?.ONTOS_TEST_DB_CONTAINER).toBe(`ontos-ci-db-${worker}`);
    expect(current?.ONTOS_TEST_SCHEMA_TEMPLATE_SOURCE).toBe('ontos_ci');
    expect(current?.SPICEDB_ENDPOINT).toBe(`localhost:${55_050 + Number(worker)}`);
    expect(current?.SPICEDB_GRPC_PORT).toBe(String(55_050 + Number(worker)));
    expect(current?.SPICEDB_HTTP_PORT).toBe(String(58_440 + Number(worker)));
  }
});

it('refuses a missing or unprovisioned slot instead of sharing the source cluster', () => {
  for (const worker of [undefined, '0', '5', 'invalid']) {
    expect(Result.isFailure(decode({ ...environment, ONTOS_CI_WORKER_SLOT: worker }))).toBe(true);
  }
  expect(Result.isFailure(decode({ ...environment, ONTOS_CI_ISOLATED_WORKERS: '3', ONTOS_CI_WORKER_SLOT: '1' }))).toBe(
    true,
  );
  // An Rstest worker id grows past the provisioned clusters, so it never stands in for the lane's slot.
  expect(Result.isFailure(decode({ ...environment, RSTEST_WORKER_ID: '1' }))).toBe(true);
  expect(Result.isFailure(decode({ ...environment, ONTOS_CI_WORKER_SLOT: '5', RSTEST_WORKER_ID: '1' }))).toBe(true);
});

it('points every scheduled package suite at the services of its own lane', () => {
  const app = new URL('../../', import.meta.url);
  const scheduled = Result.getOrThrow(
    decodeScheduledTasks(readFileSync(new URL('scripts/ci-matrices.json', app), 'utf-8')),
  ).integration.flatMap(({ tasks }) => tasks ?? []);
  const packages = new Set(scheduled.filter((task) => task.startsWith('./')).map((task) => task.split('#')[0] ?? task));
  expect(packages.size).toBeGreaterThan(0);
  // An owner row runs only the worker clusters: a suite without this setup connects to the job's source database,
  // which no service of that row listens on.
  const setups = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))))(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    const setups = [];
    for (const directory of process.argv.slice(1)) {
      const config = (await import(directory + '/rstest.config.ts')).default;
      setups.push(config.projects.find(project => project.name === 'integration')?.setupFiles);
    }
    process.stdout.write(JSON.stringify(setups));
  `,
        ...packages,
      ],
      { cwd: fileURLToPath(app), encoding: 'utf-8', stdio: 'pipe' },
    ),
  );
  expect(setups).toHaveLength(packages.size);
  for (const files of setups) {
    expect(files).toContain('../../scripts/ci/integration-worker-setup.mts');
  }
});

it('keeps a single-worker package process in the scheduler-owned lane', () => {
  const current = Result.getOrThrow(
    decode({ ...environment, ONTOS_CI_WORKER_SLOT: '2', RSTEST_WORKER_ID: '1' }).pipe(
      Result.map(integrationWorkerEnvironment),
      Result.map(Option.getOrUndefined),
    ),
  );
  expect(current?.ONTOS_TEST_DB_CONTAINER).toBe(SECOND_CLUSTER);
  expect(new URL(current?.DATABASE_ADMIN_URL ?? '').port).toBe('5542');
  expect(current?.SPICEDB_ENDPOINT).toBe('localhost:55052');
});

const fields = (tokens: string[]) =>
  Object.fromEntries(
    tokens.map((entry) => {
      const [key, value, ...extra] = entry.split('=');
      if (key === undefined || key === '' || value === undefined || value === '' || extra.length > 0) {
        throw new Error('Invalid event field');
      }
      return [key, value];
    }),
  );
const records = (file: string) =>
  readFileSync(file, 'utf-8')
    .trim()
    .split('\n')
    .map((line) => line.split(' '));

it.effect('records only case ordinals, durations and fixed categories from native failures', () =>
  Effect.gen(function* checkFailureEvents() {
    const app = mkdtempSync(path.join(tmpdir(), 'ontos-events-'));
    const output = path.join(app, 'events');
    const reporter = integrationReporter(output, app);
    const failure = {
      name: 'private title',
      project: 'private project',
      status: 'fail' as const,
      testId: 'private id',
      testPath: path.join(app, sampleFile),
    };
    try {
      reporter.onTestFileResult({
        ...failure,
        results: [
          { ...failure, status: 'pass' },
          {
            ...failure,
            duration: 12.6,
            errors: [{ actual: 'private', message: 'private input', name: 'AssertionError', stack: 'private stack' }],
          },
          { ...failure, errors: [{ message: 'test timed out in 50ms (no expect assertions completed)' }] },
          { ...failure, duration: Infinity, errors: [{ message: 'private\nforged.test.ts', name: 'private' }] },
        ],
      });
      yield* Effect.promise(() => Promise.resolve(reporter.onTestRunEnd()));
      expect(records(output).map(([file, ...tokens]) => ({ file, ...fields(tokens) }))).toEqual([
        { case: '2', duration_ms: '13', file: sampleFile, reason: 'assertion' },
        { case: '3', file: sampleFile, reason: 'timeout' },
        { case: '4', file: sampleFile, reason: 'other' },
      ]);
    } finally {
      rmSync(app, { force: true, recursive: true });
    }
  }),
);

it('launches package and root suites with the assigned lane and propagates failures', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ontos-integration-lane-'));
  const output = path.join(directory, 'launch');
  const mise = path.join(directory, 'mise');
  const script = integrationSuitesScript;
  writeFileSync(
    mise,
    '#!/bin/sh\nprintf "%s\\n" "$ONTOS_CI_WORKER_SLOT" "$@" > "$LAUNCH_OUTPUT"\nexit "$LAUNCH_STATUS"\n',
  );
  chmodSync(mise, 0o755);
  const launch = () => readFileSync(output, 'utf-8').trimEnd().split('\n');
  const launchEnvironment = {
    LAUNCH_OUTPUT: output,
    LAUNCH_STATUS: '0',
    ONTOS_CI_WORKER_SLOT: '1',
    PATH: `${directory}:/usr/bin:/bin`,
  };
  try {
    execFileSync('/bin/bash', [script, '--task', pricingSelector], { env: launchEnvironment });
    expect(launch()).toEqual([
      '2',
      'exec',
      '--',
      'pnpm',
      '--filter',
      pricingSelector,
      'run',
      integrationScript,
      workerLimit,
      '1',
      '--exclude',
      'tests/integration/market-revision-whole-current-pricing-postgres.test.ts',
    ]);
    execFileSync('/bin/bash', [script, '--task', 'root:2/4'], {
      env: launchEnvironment,
    });
    expect(launch()).toEqual([
      '2',
      'exec',
      '--',
      'pnpm',
      'exec',
      'rstest',
      '--project',
      'integration',
      workerLimit,
      '1',
      '--shard',
      '2/4',
      '--exclude',
      'scripts/integration/organization-source-customer-owner-conformance.test.mts',
      '--exclude',
      'scripts/integration/organization-source-customer-identity-conformance.test.mts',
      '--exclude',
      'scripts/integration/symmy-c14-customer-owner-conformance.test.mts',
      '--exclude',
      'scripts/integration/symmy-c14-customer-roundtrip-conformance.test.mts',
      '--exclude',
      'scripts/integration/symmy-c14-pricing-routes-conformance.test.mts',
      '--exclude',
      'scripts/integration/commerce-search-metrics.test.mts',
      '--exclude',
      'scripts/integration/scoped-owner-migrations.test.mts',
      '--exclude',
      'scripts/integration/migrator-runtime-owner-access.test.mts',
      '--exclude',
      'scripts/integration/stage-recovery-lifecycle.test.mts',
      '--exclude',
      'scripts/integration/vat-deploy-sequence.test.mts',
      '--exclude',
      'scripts/integration/content-acceptance.test.mts',
      '--exclude',
      'scripts/integration/channel-publication-owner-admission.test.mts',
      '--exclude',
      'scripts/integration/commerce-search-discovery.test.mts',
    ]);
    execFileSync('/bin/bash', [script, '--task', './verticals/commerce-customer-context#2/4'], {
      env: launchEnvironment,
    });
    expect(launch()).toEqual([
      '2',
      'exec',
      '--',
      'pnpm',
      '--filter',
      './verticals/commerce-customer-context',
      'run',
      integrationScript,
      workerLimit,
      '1',
      '--shard',
      '2/4',
      '--exclude',
      'tests/integration/organization-profile-ico-migration-postgres.test.ts',
      '--exclude',
      'tests/integration/stage-recovery-lane15-lifecycle.test.ts',
    ]);
    // The migration and recovery proofs run alone as whole tasks, never inside a shard of their package.
    for (const [task, command] of [
      [
        './packages/core-runtime#2/4',
        [
          'exec',
          '--',
          'pnpm',
          '--filter',
          './packages/core-runtime',
          'run',
          integrationScript,
          workerLimit,
          '1',
          '--shard',
          '2/4',
          '--exclude',
          'tests/integration/action-authority-v2-migration.test.ts',
          '--exclude',
          'tests/integration/application-composition-authority-migration.test.ts',
          '--exclude',
          'tests/integration/application-composition-durable-work-migration.test.ts',
          '--exclude',
          'tests/integration/auth-namespace-migration.test.ts',
          '--exclude',
          'tests/integration/contacts-identity-migration.test.ts',
          '--exclude',
          'tests/integration/search-v2-cutover-migration.test.ts',
        ],
      ],
      [
        'whole:storefront-acceptance',
        [
          'exec',
          '--',
          'pnpm',
          '--filter',
          shellSelector,
          'run',
          integrationScript,
          'tests/integration/storefront-e0-acceptance.test.ts',
          workerLimit,
          '1',
        ],
      ],
      [
        'whole:storefront-sitemap',
        [
          'exec',
          '--',
          'pnpm',
          '--filter',
          shellSelector,
          'run',
          integrationScript,
          'tests/integration/channel-publication-sitemap.test.ts',
          workerLimit,
          '1',
        ],
      ],
      [
        './verticals/party-registry#2/4',
        [
          'exec',
          '--',
          'pnpm',
          '--filter',
          './verticals/party-registry',
          'run',
          'test:integration:shared',
          workerLimit,
          '1',
          '--shard',
          '2/4',
          '--exclude',
          'tests/integration/official-identifier-original-input-migration.test.ts',
          '--exclude',
          'tests/integration/verification-removal-migration.test.ts',
          '--exclude',
          'tests/integration/retail-customer-profile-atomicity.test.ts',
        ],
      ],
      [
        'whole:core-runtime-migrations',
        [
          'exec',
          '--',
          'pnpm',
          '--filter',
          './packages/core-runtime',
          'run',
          integrationScript,
          'tests/integration/action-authority-v2-migration.test.ts',
          'tests/integration/application-composition-authority-migration.test.ts',
          'tests/integration/application-composition-durable-work-migration.test.ts',
          'tests/integration/auth-namespace-migration.test.ts',
          'tests/integration/contacts-identity-migration.test.ts',
          'tests/integration/search-v2-cutover-migration.test.ts',
          workerLimit,
          '1',
        ],
      ],
      [
        'whole:customer-context-migrations',
        [
          'exec',
          '--',
          'pnpm',
          '--filter',
          './verticals/commerce-customer-context',
          'run',
          integrationScript,
          'tests/integration/organization-profile-ico-migration-postgres.test.ts',
          'tests/integration/stage-recovery-lane15-lifecycle.test.ts',
          workerLimit,
          '1',
        ],
      ],
      [
        'whole:party-migrations',
        [
          'exec',
          '--',
          'pnpm',
          '--filter',
          './verticals/party-registry',
          'run',
          'test:integration:shared',
          'tests/integration/official-identifier-original-input-migration.test.ts',
          'tests/integration/verification-removal-migration.test.ts',
          workerLimit,
          '1',
        ],
      ],
    ] as const) {
      execFileSync('/bin/bash', [script, '--task', task], { env: launchEnvironment });
      expect(launch(), task).toEqual(['2', ...command]);
    }
    execFileSync('/bin/bash', [script, '--task', './verticals/privacy#2/4'], {
      env: launchEnvironment,
    });
    expect(launch()).toEqual([
      '2',
      'exec',
      '--',
      'pnpm',
      '--filter',
      './verticals/privacy',
      'run',
      integrationScript,
      workerLimit,
      '1',
      '--shard',
      '2/4',
      '--exclude',
      'tests/integration/privacy-composition-drain.test.ts',
    ]);
    for (const [task, file, pattern] of [
      ['whole:organization', 'organization-source-customer-owner-conformance'],
      ['whole:organization-identity', 'organization-source-customer-identity-conformance'],
      ['whole:customer-readback', 'symmy-c14-customer-owner-conformance'],
      ['whole:customer-roundtrip', 'symmy-c14-customer-roundtrip-conformance'],
      ['whole:pricing-routes', 'symmy-c14-pricing-routes-conformance'],
      ['whole:retail-search-metrics', 'commerce-search-metrics', '^E5/I4: signed Retail price,'],
      ['whole:retail-search-metrics-rest', 'commerce-search-metrics', '^(?!E5/I4: signed Retail price,)'],
      ['whole:migrator-owner-access', 'migrator-runtime-owner-access'],
      ['whole:stage-recovery', 'stage-recovery-lifecycle'],
      ['whole:vat-deploy-sequence', 'vat-deploy-sequence'],
    ] as const) {
      execFileSync('/bin/bash', [script, '--task', task], { env: launchEnvironment });
      expect(launch()).toEqual([
        '2',
        'exec',
        '--',
        'pnpm',
        'exec',
        'rstest',
        '--project',
        'integration',
        `scripts/integration/${file}.test.mts`,
        workerLimit,
        '1',
        ...(pattern === undefined ? [] : ['-t', pattern]),
      ]);
    }
    execFileSync('/bin/bash', [script, '--task', 'whole:shell-hosted-native'], { env: launchEnvironment });
    expect(launch()).toEqual([
      '2',
      'exec',
      '--',
      'pnpm',
      '--filter',
      shellSelector,
      'run',
      'test:integration',
      'tests/integration/server-owner-relay-native.test.ts',
      'tests/integration/crm-party-intake-workload-native.test.ts',
      workerLimit,
      '1',
    ]);
    const pricePatterns = new Map<string, RegExp>();
    for (const partition of ['markets', 'availability', 'outcomes']) {
      execFileSync('/bin/bash', [script, '--task', `whole:storefront-price-${partition}`], { env: launchEnvironment });
      const command = launch();
      expect(command.slice(-5, -1)).toEqual([
        'tests/integration/commerce-storefront-price.test.ts',
        workerLimit,
        '1',
        '-t',
      ]);
      pricePatterns.set(partition, new RegExp(command.at(-1) ?? '', 'u'));
    }
    for (const [name, expected] of [
      ['Market selection > keeps one application from pricing through another', 'markets'],
      // demo trunk only: the signed-in priced Market selection cases wait; put back by the repair "D26 trunk repair R" (#1599)
      ['Market selection > prices the chosen Market', undefined],
      ['Guest and unavailable prices > refuses an unknown session', 'availability'],
      ['Pricing outcomes > keeps the stale outcome', 'outcomes'],
      ['a new case outside the named groups', 'outcomes'],
    ] as const) {
      const title = `display price on the Commerce Storefront API > ${name}`;
      expect(
        [...pricePatterns].filter(([, pattern]) => pattern.test(title)).map(([part]) => part),
        title,
      ).toEqual(expected === undefined ? [] : [expected]);
    }
    const privacyAdmissionTask = 'whole:privacy';
    const privacyRecoveryTask = 'whole:privacy-recovery';
    const privacyPatterns = new Map<string, RegExp>();
    for (const task of [privacyAdmissionTask, privacyRecoveryTask]) {
      execFileSync('/bin/bash', [script, '--task', task], { env: launchEnvironment });
      const command = launch();
      expect(command.slice(-5, -1)).toEqual([
        'tests/integration/privacy-composition-drain.test.ts',
        workerLimit,
        '1',
        '-t',
      ]);
      privacyPatterns.set(task, new RegExp(command.at(-1) ?? '', 'u'));
    }
    for (const [name, expectedTask] of [
      ['refuses foreign connection and elevated native identities before owned setup', privacyAdmissionTask],
      ['owned bootstrap source contract > matches closed fixture privileges', privacyAdmissionTask],
      ['Privacy private readiness transport > receives private Shell readiness', privacyAdmissionTask],
      ['Privacy message-bound completion admission > rolls back failed dispatch', privacyAdmissionTask],
      [
        'Privacy message-bound completion recovery > completes the real public BUSINESS_REJECTED receipt',
        privacyRecoveryTask,
      ],
      ['Privacy message-bound completion recovery > retains exact debt across process loss', privacyRecoveryTask],
    ] as const) {
      expect(
        [...privacyPatterns].filter(([, pattern]) => pattern.test(name)).map(([task]) => task),
        name,
      ).toEqual([expectedTask]);
    }
    // Both native proofs retain their package test entry and its lane environment setup.
    const timeout = path.join(directory, 'timeout');
    writeFileSync(timeout, '#!/bin/sh\nshift 2\nexec "$@"\n');
    chmodSync(timeout, 0o755);
    for (const [task, name] of [
      ['whole:preproposal-basis', 'produces an exact preproposal basis'],
      ['whole:preproposal-approval', 'submits and approves'],
    ] as const) {
      execFileSync('/bin/bash', [script, '--task', task], { env: launchEnvironment });
      expect(launch()).toEqual([
        '2',
        'exec',
        '--',
        'pnpm',
        '--filter',
        '@app/commerce-customer-context',
        'run',
        'test:integration:native-preproposal',
        '-t',
        name,
      ]);
    }
    const pricingStatus = (slot: string) =>
      spawnSync('/bin/bash', [script, '--task', pricingSelector], {
        env: { ...launchEnvironment, LAUNCH_STATUS: '9', ONTOS_CI_WORKER_SLOT: slot },
      }).status;
    expect(pricingStatus('1')).toBe(9);
    rmSync(output);
    expect(pricingStatus('5')).toBe(2);
    expect(existsSync(output)).toBe(false);
    const failures = path.join(directory, 'failures');
    const privacyShard = './verticals/privacy#2/8';
    const runLane = (task: string, status: string, overlay = '') =>
      spawnSync('/bin/bash', [script, '--task', task], {
        cwd: path.resolve(path.dirname(script), '../..'),
        env: {
          ...launchEnvironment,
          CI_MATRICES_OVERLAY: overlay,
          INTEGRATION_FAILURES: failures,
          LAUNCH_STATUS: status,
        },
      }).status;
    const overlayTask = './verticals/workforce';
    expect(runLane(privacyShard, '0')).toBe(0);
    expect(runLane('./verticals/not-in-matrix', '9')).toBe(9);
    expect(runLane(overlayTask, '9')).toBe(9);
    expect(existsSync(failures)).toBe(false);
    expect(runLane(privacyShard, '9')).toBe(9);
    expect(runLane(overlayTask, '9', 'scripts/ci-matrices.demo.json')).toBe(9);
    const lane = { slot: '2', task: privacyShard };
    expect(records(failures).map(fields)).toEqual([
      { ...lane, phase: 'execute', status: '9' },
      { ...lane, phase: 'execute', status: '9', task: overlayTask },
    ]);
    const app = path.resolve(path.dirname(script), '../..');
    const tracked = 'verticals/privacy/tests/integration/privacy-composition-drain.test.ts';
    writeFileSync(
      mise,
      `#!/bin/sh
while [ "$#" -gt 2 ]; do shift; done
[ "$1" = --config ] && [ "$2" = "$PWD/scripts/ci/gate.mts" ] || exit 88
printf '%s' "$EVENTS" > "$ONTOS_INTEGRATION_EVENTS"
exit "$LAUNCH_STATUS"
`,
    );
    const runOwner = (events: string, status: string) =>
      spawnSync('/bin/bash', [script, '--task', privacyShard], {
        cwd: app,
        env: {
          ...launchEnvironment,
          EVENTS: events,
          GITHUB_WORKSPACE: path.dirname(app),
          INTEGRATION_FAILURES: failures,
          LAUNCH_STATUS: status,
          RUNNER_TEMP: directory,
        },
      }).status;
    rmSync(failures);
    expect(runOwner('started\n', '0')).toBe(0);
    expect(existsSync(failures)).toBe(false);
    // Missing required reset inputs stop before any database command.
    const reset = spawnSync('/bin/bash', [script, '--task', privacyShard], {
      cwd: app,
      env: { ...launchEnvironment, INTEGRATION_FAILURES: failures, ONTOS_CI_ISOLATED_WORKERS: '2' },
    });
    expect(reset.status).toBe(1);
    expect(runOwner('', '17')).toBe(17);
    expect(runOwner('started\n', '124')).toBe(124);
    expect(runOwner(`started\n../outside.test.ts\nuntracked.test.ts\nsecret text\n${tracked}\n`, '9')).toBe(9);
    expect(
      runOwner(
        `${tracked} case=1 reason=private\n${tracked} case=2 duration_ms=7 reason=timeout\nuntracked.test.ts case=3 reason=other\n`,
        '8',
      ),
    ).toBe(8);
    expect(records(failures).map(fields)).toEqual([
      { ...lane, phase: 'reset', status: '1' },
      { ...lane, phase: 'setup', status: '17' },
      { ...lane, phase: 'test', status: '124' },
      { ...lane, file: `app/${tracked}`, phase: 'test', status: '9' },
      { ...lane, case: '2', duration_ms: '7', file: `app/${tracked}`, phase: 'test', reason: 'timeout', status: '8' },
    ]);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('recognizes only a provisioned worker container and port pair in isolated CI mode', () => {
  for (const slot of [1, 2, 3, 4]) {
    const endpoint = { container: `ontos-ci-db-${slot}`, isolatedWorkers: '4', port: 5540 + slot };
    expect(isIntegrationWorkerEndpoint(endpoint)).toBe(true);
    expect(isIntegrationWorkerEndpoint({ ...endpoint, isolatedWorkers: '' })).toBe(false);
    expect(isIntegrationWorkerEndpoint({ ...endpoint, port: 5433 })).toBe(false);
    expect(isIntegrationWorkerEndpoint({ ...endpoint, container: 'unowned-cluster' })).toBe(false);
  }
  expect(isIntegrationWorkerEndpoint({ container: 'ontos-ci-db-5', isolatedWorkers: '4', port: 5545 })).toBe(false);
});

/** Lists the scheduler's tasks for this environment. */
const listTasks = (env: Readonly<Record<string, string>>) => () =>
  execFileSync('/bin/bash', [integrationSuitesScript, '--list'], { env, stdio: 'pipe' });

it('refuses to start without an explicit task list instead of inventing one', () => {
  expect(listTasks({ PATH: testPath })).toThrow();
  for (const tasks of ['null', '[]']) {
    expect(listTasks({ INTEGRATION_TASKS: tasks, PATH: testPath })).toThrow();
  }
});

it('runs isolated workers offline with the producer images and rejects archive, pin or image drift', () => {
  execFileSync('/bin/bash', [fileURLToPath(new URL('../ci/test-integration-images.sh', import.meta.url))], {
    stdio: 'pipe',
  });
});

it('refuses a missing database archive before writing into any worker cluster', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ontos-archive-boundary-'));
  const invoked = path.join(directory, 'docker-invoked');
  const docker = path.join(directory, 'docker');
  writeFileSync(docker, '#!/bin/sh\ntouch "$DOCKER_INVOKED"\n');
  chmodSync(docker, 0o755);
  try {
    expect(() =>
      execFileSync('/bin/bash', [fileURLToPath(new URL('../ci/restore-integration-workers.sh', import.meta.url))], {
        env: {
          DOCKER_INVOKED: invoked,
          GITHUB_SHA: 'a'.repeat(40),
          INTEGRATION_DATABASE_ARCHIVE: directory,
          ONTOS_CI_ISOLATED_WORKERS: '2',
          PATH: `${directory}:${testPath}`,
          POSTGRES_DB: 'ontos_ci',
          POSTGRES_PASSWORD: 'test',
          POSTGRES_USER: 'ci_admin',
          RUNNER_TEMP: directory,
          SPICEDB_PRESHARED_KEY: 'test',
        },
        stdio: 'pipe',
      }),
    ).toThrow();
    expect(existsSync(invoked)).toBe(false);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('runs the reviewed role, Retail profile and search proofs exclusively before the numbered Shell shards', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ontos-reviewed-role-lane-'));
  const commands = path.join(directory, 'commands');
  const mise = path.join(directory, 'mise');
  try {
    writeFileSync(
      mise,
      `#!/bin/bash
case " $* " in
  *" tests/integration/reviewed-people-apply.test.ts --pool.maxWorkers 1 "*)
    printf 'reviewed-start %s\n' "$ONTOS_CI_WORKER_SLOT" >>"$COMMANDS"
    sleep 0.05
    printf 'reviewed-end %s\n' "$ONTOS_CI_WORKER_SLOT" >>"$COMMANDS"
    ;;
  *" integration scripts/integration/commerce-search-metrics.test.mts --pool.maxWorkers 1 "*)
    grep -qx 'reviewed-end 1' "$COMMANDS" || exit 47
    printf 'metrics %s\n' "$ONTOS_CI_WORKER_SLOT" >>"$COMMANDS"
    ;;
  *" test:integration:shared tests/integration/retail-customer-profile-atomicity.test.ts --pool.maxWorkers 1 "*)
    grep -qx 'metrics 1' "$COMMANDS" || exit 51
    printf 'profile %s\n' "$ONTOS_CI_WORKER_SLOT" >>"$COMMANDS"
    ;;
  *" --exclude tests/integration/reviewed-people-apply.test.ts "*)
    grep -qx 'profile 1' "$COMMANDS" || exit 50
    grep -q ' --exclude tests/integration/channel-publication-sitemap.test.ts ' <<<" $* " || exit 49
    sleep 0.05
    printf 'numbered %s\n' "$ONTOS_CI_WORKER_SLOT" >>"$COMMANDS"
    ;;
  *) exit 48 ;;
esac
`,
    );
    chmodSync(mise, 0o755);
    execFileSync('/bin/bash', [integrationSuitesScript], {
      env: {
        COMMANDS: commands,
        INTEGRATION_LANES: '2',
        INTEGRATION_TASKS: JSON.stringify([
          './apps/shell-super-app#20/30',
          'whole:reviewed-people-apply',
          './apps/shell-super-app#21/30',
          'whole:retail-search-metrics',
          'whole:retail-search-metrics-rest',
          'whole:retail-profile-atomicity',
        ]),
        PATH: `${directory}:${testPath}`,
      },
    });
    expect(readFileSync(commands, 'utf-8').trimEnd().split('\n')).toEqual([
      'reviewed-start 1',
      'reviewed-end 1',
      'metrics 1',
      'metrics 1',
      'profile 1',
      'numbered 1',
      'numbered 1',
    ]);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('gives every task an empty engine as well as an empty database, and waits until the engine answers', () => {
  // Run 51969939924: the sixth task of a lane met the relations of the five before it, and a case that takes 13 s on
  // an empty in-memory engine passed its 30 s limit.
  const directory = mkdtempSync(path.join(tmpdir(), 'ontos-task-reset-'));
  const calls = path.join(directory, 'calls');
  const docker = path.join(directory, 'docker');
  // The engine refuses its first probe, as a container that has just started does.
  writeFileSync(
    docker,
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$DOCKER_CALLS"\ncase "$*" in *grpc_health_probe*) [ "$(grep -c grpc_health_probe "$DOCKER_CALLS")" -gt 1 ] ;; esac\n',
  );
  chmodSync(docker, 0o755);
  try {
    execFileSync('/bin/bash', [fileURLToPath(new URL('../ci/reset-integration-database.sh', import.meta.url)), '2'], {
      env: {
        DOCKER_CALLS: calls,
        PATH: `${directory}:${testPath}`,
        POSTGRES_DB: 'ontos_ci',
        POSTGRES_USER: 'ci_admin',
      },
      input: '',
      stdio: 'pipe',
    });
    const engineCalls = readFileSync(calls, 'utf-8')
      .split('\n')
      .filter((call) => call.includes('ontos-ci-spicedb-'));
    // Jobs 161666007068, 161862320411, 161862320654 and 161998751516: a zero timeout sends SIGTERM and SIGKILL back to
    // back, and Docker marked the restarted engine exited 12 s later. One signal, then Docker waits for the exit.
    expect(engineCalls[0]).toBe('restart --signal KILL ontos-ci-spicedb-2');
    expect(engineCalls.slice(1)).toHaveLength(2);
    expect(engineCalls.slice(1).every((call) => call.startsWith('exec ontos-ci-spicedb-2 '))).toBe(true);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('prints the state and the warnings of the engine a failed task ran against', () => {
  // Run 51975870228: an engine went away 12 s after it started, and nothing kept its last words.
  const directory = mkdtempSync(path.join(tmpdir(), 'ontos-engine-diagnostics-'));
  const executables = {
    docker: [
      '#!/bin/sh',
      'case "$*" in',
      '  inspect*ontos-ci-spicedb-2) echo "status=exited exit=2" ;;',
      String.raw`  logs*ontos-ci-spicedb-2) printf "%s\n" "{\"level\":\"info\"}" "fatal error: the last words" >&2 ;;`,
      'esac',
      '',
    ],
    mise: ['#!/bin/sh', 'exit "$LAUNCH_STATUS"', ''],
  };
  for (const [name, lines] of Object.entries(executables)) {
    writeFileSync(path.join(directory, name), lines.join('\n'));
    chmodSync(path.join(directory, name), 0o755);
  }
  const outputOf = (launchStatus: string) =>
    spawnSync('/bin/bash', [integrationSuitesScript, '--task', pricingSelector], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: {
        LAUNCH_STATUS: launchStatus,
        ONTOS_CI_ISOLATED_WORKERS: '2',
        ONTOS_CI_WORKER_SLOT: '1',
        PATH: `${directory}:${testPath}`,
        POSTGRES_DB: 'ontos_ci',
        POSTGRES_USER: 'ci_admin',
      },
    });
  try {
    const failed = outputOf('9');
    expect(failed.status).toBe(9);
    expect(failed.stdout.toString()).toContain('status=exited exit=2');
    expect(failed.stdout.toString()).toContain('fatal error: the last words');
    expect(failed.stdout.toString()).not.toContain('"level":"info"');
    const passed = outputOf('0');
    expect(passed.status).toBe(0);
    expect(passed.stdout.toString()).not.toContain('fatal error: the last words');
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('runs the explicit measured schedule without adding implicit package or root tasks', () => {
  const rows = Schema.decodeUnknownSync(
    Schema.Struct({
      integration: Schema.Array(Schema.Struct({ tasks: Schema.optional(Schema.Array(Schema.String)) })),
    }),
  )(JSON.parse(readFileSync(new URL('../ci-matrices.json', import.meta.url), 'utf-8'))).integration;
  for (const row of rows) {
    if (row.tasks === undefined) {
      continue;
    }
    const tasks = execFileSync('/bin/bash', [integrationSuitesScript, '--list'], {
      env: { INTEGRATION_TASKS: JSON.stringify(row.tasks), PATH: testPath },
    })
      .toString()
      .split('\0')
      .filter(Boolean);
    expect(tasks).toEqual(row.tasks);
  }
});

it('uses only the first isolated cluster and engine for a serial owner', () => {
  const settings = { ...environment, ONTOS_CI_ISOLATED_WORKERS: '1', ONTOS_CI_WORKER_SLOT: '1' };
  const current = Option.getOrThrow(integrationWorkerEnvironment(Result.getOrThrow(decode(settings))));
  expect(current.ONTOS_TEST_DB_CONTAINER).toBe('ontos-ci-db-1');
  expect(current.SPICEDB_ENDPOINT).toBe('localhost:55051');
  expect(Result.isFailure(decode({ ...settings, ONTOS_CI_WORKER_SLOT: '2' }))).toBe(true);
  expect(isIntegrationWorkerEndpoint({ container: 'ontos-ci-db-1', isolatedWorkers: '1', port: 5541 })).toBe(true);
  expect(isIntegrationWorkerEndpoint({ container: SECOND_CLUSTER, isolatedWorkers: '1', port: 5542 })).toBe(false);
});

it('accepts two active lanes but refuses an unprovisioned third cluster', () => {
  const settings = { ...environment, ONTOS_CI_ISOLATED_WORKERS: '2', ONTOS_CI_WORKER_SLOT: '2' };
  expect(Result.isSuccess(decode(settings))).toBe(true);
  expect(Result.isFailure(decode({ ...settings, ONTOS_CI_WORKER_SLOT: '3' }))).toBe(true);
  expect(isIntegrationWorkerEndpoint({ container: SECOND_CLUSTER, isolatedWorkers: '2', port: 5542 })).toBe(true);
  expect(isIntegrationWorkerEndpoint({ container: 'ontos-ci-db-3', isolatedWorkers: '2', port: 5543 })).toBe(false);
});
