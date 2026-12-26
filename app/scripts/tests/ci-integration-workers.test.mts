import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  IntegrationWorkerSettingsSchema,
  integrationWorkerEnvironment,
  isIntegrationWorkerEndpoint,
} from '../ci/integration-worker-environment.mts';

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

it('keeps a fault relay in front of the lane’s own engine when a suite names one', () => {
  const current = Result.getOrThrow(
    decode({ ...environment, ONTOS_CI_ENGINE_RELAY_PORT: '19011', ONTOS_CI_WORKER_SLOT: '2' }).pipe(
      Result.map(integrationWorkerEnvironment),
      Result.map(Option.getOrUndefined),
    ),
  );
  expect(current?.SPICEDB_ENDPOINT).toBe('localhost:19011');
  expect(current).toHaveProperty('D20_E2E_ENGINE_UPSTREAM', 'localhost:55052');
  expect(
    Result.isFailure(decode({ ...environment, ONTOS_CI_ENGINE_RELAY_PORT: 'relay:1', ONTOS_CI_WORKER_SLOT: '2' })),
  ).toBe(true);
});

it('refuses a missing or unprovisioned slot instead of sharing the source cluster', () => {
  for (const worker of [undefined, '0', '5', 'invalid']) {
    expect(Result.isFailure(decode({ ...environment, ONTOS_CI_WORKER_SLOT: worker }))).toBe(true);
  }
  expect(Result.isFailure(decode({ ...environment, ONTOS_CI_ISOLATED_WORKERS: '1', ONTOS_CI_WORKER_SLOT: '1' }))).toBe(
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
  const unprovisioned = [...packages].filter(
    (directory) =>
      !readFileSync(new URL(`${directory}/rstest.config.ts`, app), 'utf-8').includes(
        'scripts/ci/integration-worker-setup.mts',
      ),
  );
  expect(unprovisioned).toEqual([]);
});

it('keeps a single-worker package process in the scheduler-owned lane', () => {
  const current = Result.getOrThrow(
    decode({ ...environment, ONTOS_CI_WORKER_SLOT: '2', RSTEST_WORKER_ID: '1' }).pipe(
      Result.map(integrationWorkerEnvironment),
      Result.map(Option.getOrUndefined),
    ),
  );
  expect(current?.ONTOS_TEST_DB_CONTAINER).toBe('ontos-ci-db-2');
  expect(new URL(current?.DATABASE_ADMIN_URL ?? '').port).toBe('5542');
  expect(current?.SPICEDB_ENDPOINT).toBe('localhost:55052');
});

it('launches package and root suites with the assigned lane and propagates failures', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ontos-integration-lane-'));
  const pricingSelector = './verticals/pricing';
  const output = path.join(directory, 'launch');
  const mise = path.join(directory, 'mise');
  const script = integrationSuitesScript;
  writeFileSync(
    mise,
    '#!/bin/sh\nprintf "%s\\n" "$ONTOS_CI_WORKER_SLOT" "$*" > "$LAUNCH_OUTPUT"\nexit "$LAUNCH_STATUS"\n',
  );
  chmodSync(mise, 0o755);
  const launchEnvironment = {
    LAUNCH_OUTPUT: output,
    LAUNCH_STATUS: '0',
    ONTOS_CI_WORKER_SLOT: '1',
    PATH: `${directory}:/usr/bin:/bin`,
  };
  try {
    execFileSync('/bin/bash', [script, '--task', pricingSelector], { env: launchEnvironment });
    expect(readFileSync(output, 'utf-8').trim().split('\n')).toEqual([
      '2',
      'exec -- pnpm --filter ./verticals/pricing run test:integration --pool.maxWorkers 1 --exclude tests/integration/market-revision-whole-current-pricing-postgres.test.ts',
    ]);
    execFileSync('/bin/bash', [script, '--task', 'root:scripts/integration/trusted-gateway-scope.test.mts'], {
      env: launchEnvironment,
    });
    expect(readFileSync(output, 'utf-8').trim().split('\n')).toEqual([
      '2',
      'exec -- pnpm exec rstest --project integration --pool.maxWorkers 1 --include scripts/integration/trusted-gateway-scope.test.mts',
    ]);
    execFileSync('/bin/bash', [script, '--task', './verticals/commerce-customer-context#2/4'], {
      env: launchEnvironment,
    });
    expect(readFileSync(output, 'utf-8').trim().split('\n')).toEqual([
      '2',
      'exec -- pnpm --filter ./verticals/commerce-customer-context run test:integration --pool.maxWorkers 1 --shard 2/4',
    ]);
    // A shard has no object store, so the files whole:core-media runs against one are left out of it.
    for (const [task, command] of [
      [
        './apps/shell-super-app#2/17',
        'exec -- pnpm --filter ./apps/shell-super-app run test:integration --pool.maxWorkers 1 --shard 2/17 --exclude tests/integration/core-media-e2e-*.test.ts --exclude tests/integration/storefront-e0-acceptance.test.ts --exclude tests/integration/commerce-storefront-price.test.ts --exclude tests/integration/channel-publication-sitemap.test.ts',
      ],
      [
        'whole:storefront-acceptance',
        'exec -- pnpm --filter ./apps/shell-super-app run test:integration tests/integration/storefront-e0-acceptance.test.ts --pool.maxWorkers 1',
      ],
      [
        'whole:storefront-sitemap',
        'exec -- pnpm --filter ./apps/shell-super-app run test:integration tests/integration/channel-publication-sitemap.test.ts --pool.maxWorkers 1',
      ],
      [
        './packages/core-runtime#2/4',
        'exec -- pnpm --filter ./packages/core-runtime run test:integration --pool.maxWorkers 1 --shard 2/4 --exclude tests/integration/core-media-s3-storage.test.ts --exclude tests/integration/core-media-recovery-s3.test.ts --exclude tests/integration/core-media-upload-edge.test.ts --exclude tests/integration/core-media-restore-verification-s3.test.ts --exclude tests/integration/core-media-s3-erase.test.ts',
      ],
    ] as const) {
      execFileSync('/bin/bash', [script, '--task', task], { env: launchEnvironment });
      expect(readFileSync(output, 'utf-8').trim().split('\n')).toEqual(['2', command]);
    }
    execFileSync('/bin/bash', [script, '--task', './verticals/privacy#2/4'], {
      env: launchEnvironment,
    });
    expect(readFileSync(output, 'utf-8').trim().split('\n')).toEqual([
      '2',
      'exec -- pnpm --filter ./verticals/privacy run test:integration --pool.maxWorkers 1 --shard 2/4 --exclude tests/integration/privacy-composition-drain.test.ts',
    ]);
    for (const [task, file] of [
      ['whole:organization', 'organization-source-customer-owner-conformance'],
      ['whole:organization-identity', 'organization-source-customer-identity-conformance'],
      ['whole:customer-readback', 'symmy-c14-customer-owner-conformance'],
      ['whole:customer-roundtrip', 'symmy-c14-customer-roundtrip-conformance'],
      ['whole:pricing-routes', 'symmy-c14-pricing-routes-conformance'],
    ] as const) {
      execFileSync('/bin/bash', [script, '--task', task], { env: launchEnvironment });
      expect(readFileSync(output, 'utf-8').trim().split('\n')).toEqual([
        '2',
        `exec -- pnpm exec rstest --project integration scripts/integration/${file}.test.mts --pool.maxWorkers 1`,
      ]);
    }
    const pricePatterns = new Map<string, RegExp>();
    for (const partition of ['markets', 'availability', 'outcomes']) {
      execFileSync('/bin/bash', [script, '--task', `whole:storefront-price-${partition}`], { env: launchEnvironment });
      const command = readFileSync(output, 'utf-8');
      expect(command).toContain('tests/integration/commerce-storefront-price.test.ts --pool.maxWorkers 1 -t ');
      pricePatterns.set(partition, new RegExp(command.split(' -t ')[1]?.trim() ?? '', 'u'));
    }
    for (const [name, expected] of [
      ['Market selection > prices the chosen Market', 'markets'],
      ['Guest and unavailable prices > refuses an unknown session', 'availability'],
      ['Pricing outcomes > keeps the stale outcome', 'outcomes'],
      ['a new case outside the named groups', 'outcomes'],
    ] as const) {
      const title = `display price on the Commerce Storefront API > ${name}`;
      expect(
        [...pricePatterns].filter(([, pattern]) => pattern.test(title)).map(([part]) => part),
        title,
      ).toEqual([expected]);
    }
    const privacyAdmissionTask = 'whole:privacy';
    const privacyRecoveryTask = 'whole:privacy-recovery';
    const privacyPatterns = new Map<string, RegExp>();
    for (const task of [privacyAdmissionTask, privacyRecoveryTask]) {
      execFileSync('/bin/bash', [script, '--task', task], { env: launchEnvironment });
      const command = readFileSync(output, 'utf-8');
      expect(command).toContain('tests/integration/privacy-composition-drain.test.ts --pool.maxWorkers 1 -t ');
      privacyPatterns.set(task, new RegExp(command.split(' -t ')[1]?.trim() ?? '', 'u'));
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
      expect(readFileSync(output, 'utf-8').trim().split('\n')).toEqual([
        '2',
        `exec -- pnpm --filter @app/commerce-customer-context run test:integration:native-preproposal -t ${name}`,
      ]);
    }
    expect(() =>
      execFileSync('/bin/bash', [script, '--task', pricingSelector], {
        env: { ...launchEnvironment, LAUNCH_STATUS: '9' },
        stdio: 'pipe',
      }),
    ).toThrow();
    expect(() =>
      execFileSync('/bin/bash', [script, '--task', pricingSelector], {
        env: { ...launchEnvironment, ONTOS_CI_WORKER_SLOT: '5' },
        stdio: 'pipe',
      }),
    ).toThrow();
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
    expect(engineCalls[0]).toBe('restart -t 0 ontos-ci-spicedb-2');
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
    spawnSync('/bin/bash', [integrationSuitesScript, '--task', './verticals/pricing'], {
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

it('accepts two active lanes but refuses an unprovisioned third cluster', () => {
  const settings = { ...environment, ONTOS_CI_ISOLATED_WORKERS: '2', ONTOS_CI_WORKER_SLOT: '2' };
  expect(Result.isSuccess(decode(settings))).toBe(true);
  expect(Result.isFailure(decode({ ...settings, ONTOS_CI_WORKER_SLOT: '3' }))).toBe(true);
  expect(isIntegrationWorkerEndpoint({ container: 'ontos-ci-db-2', isolatedWorkers: '2', port: 5542 })).toBe(true);
  expect(isIntegrationWorkerEndpoint({ container: 'ontos-ci-db-3', isolatedWorkers: '2', port: 5543 })).toBe(false);
});
