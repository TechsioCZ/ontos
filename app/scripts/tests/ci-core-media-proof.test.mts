import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Array as EffectArray, Option, Order } from 'effect';
import type { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { coreMediaEvidence, observedCoreMediaEvidence } from '../ci/core-media-evidence.mts';
import type { RunInput } from '../ci/core-media-evidence.mts';
import { observeContent, observeOutcome } from '../integration/support/core-media-observations.mts';

const app = fileURLToPath(new URL('../../', import.meta.url));
const SHELL = 'apps/shell-super-app';
const UNVERIFIED = 'NOT VERIFIED';
const UNRECORDED = ['never', 'recorded', 'secret'].join('-');
const DECLARED = `${SHELL}/tests/integration/core-media-e2e-current.test.ts`;

const fingerprinted = { byteSize: 3, sha256: 'a'.repeat(64) };
const content = { expected: fingerprinted, kind: 'content', label: 'download', observed: fingerprinted };
const outcome = { expected: '403', kind: 'outcome', label: 'metadata-only download', observed: '403' };

/** The first case keeps `evidence`, as the recorder leaves it on a case's report entry. */
const run = (
  results: readonly string[],
  overrides: Partial<RunInput> = {},
  evidence: typeof Schema.Json.Type = [content, outcome],
): RunInput => ({
  declared: [DECLARED],
  name: 'shell-e2e',
  packageDirectory: SHELL,
  report: Option.some({
    files: [
      {
        results: results.map((status, index) => {
          const result = { fullName: `case ${index}`, status };
          return index === 0 ? { ...result, meta: { coreMediaEvidence: evidence } } : result;
        }),
        status: results.includes('fail') ? 'fail' : 'pass',
        testPath: 'tests/integration/core-media-e2e-current.test.ts',
      },
    ],
    status: results.includes('fail') ? 'fail' : 'pass',
  }),
  settings: { D20_E2E_REQUIRED: '1' },
  ...overrides,
});

/** One declared file whose cases, by default a single one, kept no observation. */
const silentRun = (
  file: string,
  results: NonNullable<Option.Option.Value<RunInput['report']>>['files'][number]['results'] = [
    { fullName: 'case', status: 'pass' },
  ],
): RunInput => {
  const packageDirectory = /^(?<directory>.+?)\/tests\//u.exec(file)?.groups?.['directory'] ?? '';
  return run(['pass'], {
    declared: [file],
    packageDirectory,
    report: Option.some({
      files: [
        { results, status: 'pass', testPath: packageDirectory === '' ? file : file.slice(packageDirectory.length + 1) },
      ],
      status: 'pass',
    }),
  });
};

it('records a pass only when every declared file ran and every one of its cases passed', () => {
  expect(coreMediaEvidence([run(['pass', 'pass'])])).toMatchObject({
    status: 'PASS',
    totals: { failed: 0, files: 1, passed: 2, skipped: 0 },
  });
  // A skip is never a pass, and neither is a run that reported nothing about a declared file.
  for (const incomplete of [
    run(['pass', 'skip']),
    run(['todo']),
    run([]),
    run(['pass'], { report: Option.none() }),
    run(['pass'], { declared: [DECLARED, `${SHELL}/tests/integration/core-media-e2e-http-routes.test.ts`] }),
  ]) {
    expect(coreMediaEvidence([incomplete]).status).toBe(UNVERIFIED);
  }
  expect(coreMediaEvidence([]).status).toBe(UNVERIFIED);
  expect(coreMediaEvidence([run(['pass', 'fail']), run(['skip'])]).status).toBe('FAIL');
  // A report can fail with no failed case, for example on an unhandled error.
  const unhandled = run(['pass']);
  expect(
    coreMediaEvidence([
      { ...unhandled, report: unhandled.report.pipe(Option.map((report) => ({ ...report, status: 'fail' }))) },
    ]).status,
  ).toBe('FAIL');
});

const evidenceOf = (evidence: typeof Schema.Json.Type) => coreMediaEvidence([run(['pass'], {}, evidence)]);

it('copies what a case expected and observed, and nothing an observation was not declared to hold', () => {
  const smuggled = 'http://127.0.0.1:9000/bucket/core-media/v1/key?X-Amz-Signature=abc';
  const record = evidenceOf([{ ...content, bytes: smuggled, observed: { ...fingerprinted, url: smuggled } }, outcome]);
  expect(record).toMatchObject({ status: 'PASS', totals: { contentObservations: 1, outcomeObservations: 1 } });
  expect(record.runs[0]?.files[0]?.tests[0]?.evidence).toEqual([
    { ...content, match: true },
    { ...outcome, match: true },
  ]);
});

it('fails on an answer that was not the expected one, even when the case itself passed', () => {
  for (const mismatch of [
    { ...content, observed: { ...fingerprinted, sha256: 'b'.repeat(64) } },
    { ...content, observed: { ...fingerprinted, byteSize: 4 } },
    { ...outcome, observed: '200' },
  ]) {
    const record = evidenceOf([content, outcome, mismatch]);
    expect(record.status).toBe('FAIL');
    expect(record.runs[0]?.files[0]?.tests[0]?.evidence[2]).toMatchObject({ match: false });
  }
});

it('fails on an observation that could carry a URL, a key or bytes, and keeps none of it', () => {
  for (const unusable of [
    { ...outcome, label: 'http://127.0.0.1:9000/signed' },
    { ...outcome, observed: 'core-media/v1/key' },
    { ...content, observed: { ...fingerprinted, sha256: 'the bytes themselves' } },
    { expected: 'x', kind: 'bytes', label: 'raw', observed: 'x' },
  ]) {
    const record = evidenceOf([content, outcome, unusable]);
    expect(record.status).toBe('FAIL');
    expect(record.runs[0]?.files[0]?.tests[0]).toMatchObject({ evidence: [], rejectedEvidence: true });
  }
});

it('does not verify a Core Media run whose green cases kept no fingerprint or no outcome', () => {
  for (const incomplete of [[], [content], [outcome]]) {
    expect(observedCoreMediaEvidence([run(['pass'], {}, incomplete)]).status).toBe(UNVERIFIED);
    // The shared verdicts stay about the cases themselves: the Content record keeps no observations.
    expect(evidenceOf(incomplete).status).toBe('PASS');
  }
  expect(observedCoreMediaEvidence([run(['pass'])]).status).toBe('PASS');
  // Another run's observations do not speak for an observing file that kept none.
  for (const file of [
    `${SHELL}/tests/integration/core-media-e2e-acceptance-1-3.test.ts`,
    `${SHELL}/tests/integration/core-media-e2e-machine-ingest.test.ts`,
  ]) {
    expect(observedCoreMediaEvidence([run(['pass']), silentRun(file)]).status).toBe(UNVERIFIED);
    const partlyRecorded = silentRun(file, [
      { fullName: 'observed sibling', meta: { coreMediaEvidence: [content, outcome] }, status: 'pass' },
      { fullName: 'silent case', status: 'pass' },
    ]);
    expect(observedCoreMediaEvidence([partlyRecorded]).status).toBe(UNVERIFIED);
  }
});

it('attaches observed values to the real runner context for the JSON report', (ctx) => {
  const bytes = new TextEncoder().encode('synthetic media proof');
  observeContent(ctx, 'synthetic content', bytes, bytes);
  observeOutcome(ctx, 'synthetic permission', 403, 403);
  const digest = {
    byteSize: bytes.length,
    sha256: 'adebcccefc429c8b67eb6f48b500f5f1309f7819ab9a9f052de57880beb119b7',
  };
  expect(ctx.task.meta['coreMediaEvidence']).toEqual([
    { expected: digest, kind: 'content', label: 'synthetic content', observed: digest },
    { expected: '403', kind: 'outcome', label: 'synthetic permission', observed: '403' },
  ]);
});

const fingerprint = (settings: RunInput['settings']) =>
  coreMediaEvidence([run(['pass'], { settings })]).runs[0]?.configFingerprint;

it('fingerprints the recorded settings independently of their order', () => {
  const recorded = fingerprint({ BUCKET: 'b', REGION: 'r' });
  expect(
    fingerprint(
      Object.fromEntries([
        ['REGION', 'r'],
        ['BUCKET', 'b'],
      ]),
    ),
  ).toBe(recorded);
  expect(fingerprint({ BUCKET: 'b', REGION: 'other' })).not.toBe(recorded);
});

it('records a root integration file, whose reported path is already relative to app/', () => {
  const file = 'scripts/integration/core-media-catalog-handoff.test.mts';
  const chain = run(['pass'], {
    declared: [file],
    name: 'catalog-chain',
    packageDirectory: '',
    report: Option.some({
      files: [
        {
          results: [{ fullName: 'chain', meta: { coreMediaEvidence: [content, outcome] }, status: 'pass' }],
          status: 'pass',
          testPath: file,
        },
      ],
      status: 'pass',
    }),
  });
  expect(coreMediaEvidence([chain])).toMatchObject({ status: 'PASS', totals: { files: 1, passed: 1 } });
});

const testFiles = (launch: string | undefined) => launch?.match(/tests\/integration\/\S+\.test\.ts/gu) ?? [];

const launchProof = (environment: Record<string, string>) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ontos-core-media-proof-'));
  const launches = path.join(directory, 'launches');
  const evidence = path.join(directory, 'evidence');
  const pids = path.join(directory, 'pids');
  const recordFile = path.join(evidence, 'core-media-evidence.json');
  // Stand in for Rstest with one observed case per file. Run the real evidence command over those reports.
  writeFileSync(
    path.join(directory, 'mise'),
    [
      '#!/bin/sh',
      // A restore hold inherited from the caller's environment must not reach any run of the proof.
      'printenv CORE_MEDIA_RESTORE_HOLD >/dev/null && exit 1',
      'guard="$(printenv CORE_MEDIA_DIGEST_STEP_TIMEOUT_MS || echo unset)"',
      'report="$(basename "$ONTOS_RSTEST_JSON_REPORT")"',
      String.raw`printf "%s|%s|%s|%s|%s|%s|%s|%s|%s|%s\n" "$report" "$ONTOS_CI_WORKER_SLOT" "$CORE_MEDIA_S3_BUCKET" "$ONTOS_CI_ENGINE_RELAY_PORT" "$ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL" "$D20_E2E_REQUIRED" "$guard" "$CORE_MEDIA_S3_ENDPOINT" "$SPICEDB_ENDPOINT" "$*" >>"$LAUNCHES"`,
      'if [ "$3" = node ]; then shift 3; exec "$NODE" "$@"; fi',
      'for run in shell-e2e-1 shell-e2e-2 shell-digest-step-guard core-runtime-s3-providers catalog-chain; do',
      '  test -s "$CORE_MEDIA_EVIDENCE_DIR/runs/$run.files" || exit 1',
      'done',
      '[ "$report" = "$OMIT_REPORT" ] && exit 0',
      // Once both lanes run, one of them signals the proof itself, two shells above its lane's shell.
      'if [ -n "$INTERRUPT" ]; then',
      '  echo "started $report"',
      '  echo "$$" >>"$PIDS"',
      '  while [ "$(wc -l <"$PIDS")" -lt 2 ]; do sleep 0.02; done',
      '  [ "$report" = shell-e2e-1.report.json ] && kill "-$INTERRUPT" "$(ps -o ppid= -p "$(ps -o ppid= -p "$PPID" | tr -d " ")" | tr -d " ")"',
      '  exec sleep 60',
      'fi',
      String.raw`printf '%s\n' "$@" | jq -Rn --argjson observations "$OBSERVATIONS" '`,
      '  {status: "pass", files: [inputs | select(endswith(".test.ts") or endswith(".test.mts")) |',
      '    {testPath: ., status: "pass", results: [{fullName: "case", status: "pass", meta: {coreMediaEvidence: $observations}}]}]}',
      '\' >"$ONTOS_RSTEST_JSON_REPORT" || exit 1',
      '[ "$report" != "$FAIL_RUN" ]',
      '',
    ].join('\n'),
  );
  writeFileSync(
    path.join(directory, 'docker'),
    [
      '#!/bin/sh',
      'case "$*" in',
      '  inspect*) echo pinned-emulator-image ;;',
      '  exec*psql*) echo "reset $3" >>"$LAUNCHES" ;;',
      '  restart*) echo "reset $4" >>"$LAUNCHES" ;;',
      'esac',
      '',
    ].join('\n'),
  );
  for (const executable of ['mise', 'docker']) {
    chmodSync(path.join(directory, executable), 0o755);
  }
  try {
    const result = spawnSync('/bin/bash', [path.join(app, 'scripts/ci/run-core-media-proof.sh')], {
      cwd: app,
      env: {
        CORE_MEDIA_EVIDENCE_DIR: evidence,
        CORE_MEDIA_RESTORE_HOLD: '[{"tenantId":"*"}]',
        LAUNCHES: launches,
        NODE: process.execPath,
        OBSERVATIONS: JSON.stringify([content, outcome]),
        ONTOS_CI_CORE_MEDIA_COMPOSITION_PORT: '19012',
        ONTOS_CI_CORE_MEDIA_ENGINE_RELAY_PORT: '19011',
        ONTOS_CI_CORE_MEDIA_S3_RELAY_PORT: '19010',
        ONTOS_CI_MINIO_BUCKET: 'bucket',
        ONTOS_CI_MINIO_PORT: '19000',
        ONTOS_CI_MINIO_ROOT_PASSWORD: UNRECORDED,
        ONTOS_CI_MINIO_ROOT_USER: 'never-recorded-user',
        ONTOS_GATEWAY_ISSUER: 'http://localhost:3020',
        ONTOS_GATEWAY_PRIVATE_JWK: 'never-recorded-key',
        ONTOS_GATEWAY_PUBLIC_JWKS: 'public',
        PATH: `${directory}:/usr/bin:/bin`,
        PIDS: pids,
        POSTGRES_DB: 'ontos_ci',
        POSTGRES_USER: 'admin',
        SPICEDB_ENDPOINT: 'localhost:50051',
        TMPDIR: directory,
        ...environment,
      },
      stdio: 'pipe',
    });
    const runs = path.join(evidence, 'runs');
    const declared = readdirSync(runs)
      .filter((file) => file.endsWith('.files'))
      .flatMap((file) => readFileSync(path.join(runs, file), 'utf-8').split('\n').filter(Boolean));
    // The declarations and settings the record is built from hold no credential.
    const recorded = readdirSync(runs)
      .map((file) => readFileSync(path.join(runs, file), 'utf-8'))
      .join('');
    const record: unknown = existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, 'utf-8')) : undefined;
    return {
      declared,
      launches: readFileSync(launches, 'utf-8').trim().split('\n'),
      output: result.stdout.toString(),
      pids: existsSync(pids) ? readFileSync(pids, 'utf-8').trim().split('\n') : [],
      record,
      recorded,
      status: result.status,
    };
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

it('partitions every case across isolated workers, runs the guard separately and records no credential', () => {
  const { declared, launches, record, recorded, status } = launchProof({ ONTOS_CI_ISOLATED_WORKERS: '2' });
  expect(status).toBe(0);
  const launchFor = (name: string) => launches.find((line) => line.startsWith(`${name}.report.json|`));
  const first = launchFor('shell-e2e-1');
  const second = launchFor('shell-e2e-2');
  const guard = launchFor('shell-digest-step-guard');
  const providers = launchFor('core-runtime-s3-providers');
  const chain = launchFor('catalog-chain');
  const resets = launches.filter((line) => line.startsWith('reset '));
  expect(resets).toEqual(['reset ontos-ci-db-2', 'reset ontos-ci-spicedb-2']);
  expect(launches.indexOf(resets.at(-1) ?? '')).toBeLessThan(launches.indexOf(second ?? ''));
  expect(first).toContain(
    '|1|bucket|19011|http://127.0.0.1:19012/composition|1|unset|http://127.0.0.1:19010|localhost:19011|exec -- pnpm --filter ./apps/shell-super-app',
  );
  expect(second).toContain(
    '|2|bucket|19021|http://127.0.0.1:19022/composition|1|unset|http://127.0.0.1:19020|localhost:19021|exec -- pnpm --filter ./apps/shell-super-app',
  );
  expect(guard).toContain(
    '|2|bucket|19021|http://127.0.0.1:19022/composition|1|50|http://127.0.0.1:19020|localhost:19021|exec -- pnpm --filter ./apps/shell-super-app',
  );
  expect(providers).toContain(
    '|2|bucket|||1|unset|http://127.0.0.1:19000|localhost:50051|exec -- pnpm --filter ./packages/core-runtime',
  );
  // The real Catalog chain talks to the store and the engine directly: nothing in it cuts them.
  expect(chain).toContain(
    '|2|bucket|||1|unset|http://127.0.0.1:19000|localhost:50051|exec -- pnpm exec rstest --project integration scripts/integration/core-media-catalog-handoff.test.mts --pool.maxWorkers 1',
  );
  // Lane 2's two resets, the five runs and the evidence command.
  expect(launches).toHaveLength(8);
  expect(launches.at(-1)).toContain('exec -- node scripts/ci/core-media-evidence.mts --runs ');
  for (const launch of [first, second, guard, providers, chain]) {
    expect(launch).toContain('--pool.maxWorkers 1 --testTimeout 120000');
  }
  // Every Shell end-to-end file runs exactly once, the digest guard only with its setting.
  const shellFiles = readdirSync(path.join(app, SHELL, 'tests/integration'))
    .filter((file) => file.startsWith('core-media-e2e-'))
    .map((file) => `tests/integration/${file}`);
  expect(EffectArray.sort([...testFiles(first), ...testFiles(second), ...testFiles(guard)], Order.String)).toEqual(
    EffectArray.sort(shellFiles, Order.String),
  );
  expect(EffectArray.sort(testFiles(first), Order.String)).toEqual(
    ['acceptance-1-3', 'acceptance-4-5', 'disposal', 'http-routes', 'recovery-faults'].map(
      (name) => `tests/integration/core-media-e2e-${name}.test.ts`,
    ),
  );
  expect(testFiles(guard)).toEqual(['tests/integration/core-media-e2e-digest-step-guard.test.ts']);
  // Every suite that registers the provider rows runs here: left in a shard without a store it would only skip.
  const coreIntegration = path.join(app, 'packages/core-runtime/tests/integration');
  const providerSuites = readdirSync(coreIntegration)
    .filter((file) => readFileSync(path.join(coreIntegration, file), 'utf-8').includes('/s3-provider-under-test.ts'))
    .map((file) => `tests/integration/${file}`);
  expect(EffectArray.sort(testFiles(providers), Order.String)).toEqual(EffectArray.sort(providerSuites, Order.String));
  // Every file the proof runs must keep observations: one that kept none cannot leave the record PASS.
  const expectedFiles = [
    ...shellFiles.map((file) => `${SHELL}/${file}`),
    ...providerSuites.map((file) => `packages/core-runtime/${file}`),
    'scripts/integration/core-media-catalog-handoff.test.mts',
  ];
  expect(EffectArray.sort(declared, Order.String)).toEqual(EffectArray.sort(expectedFiles, Order.String));
  expect(
    declared.filter((file) => observedCoreMediaEvidence([run(['pass']), silentRun(file)]).status === 'PASS'),
  ).toEqual([]);
  expect(recorded).toContain('pinned-emulator-image');
  expect(recorded).not.toContain('never-recorded');
  expect(record).toMatchObject({
    status: 'PASS',
    totals: { failed: 0, files: expectedFiles.length, passed: expectedFiles.length, skipped: 0 },
  });
});

it('runs both partitions on the first slot without isolated workers', () => {
  const { launches, status } = launchProof({});
  expect(status).toBe(0);
  expect(launches).toHaveLength(6);
  expect(launches[0]).toContain('shell-e2e-1.report.json|1|bucket|19011|');
  expect(launches[1]).toContain('shell-e2e-2.report.json|1|bucket|19011|');
});

it('keeps either lane failure even when all reports pass and still writes the record', () => {
  for (const lane of [1, 2]) {
    const { record, status } = launchProof({
      FAIL_RUN: `shell-e2e-${lane}.report.json`,
      ONTOS_CI_ISOLATED_WORKERS: '4',
    });
    expect(status).toBe(1);
    expect(record).toMatchObject({ status: 'PASS' });
  }
});

it('fails the whole proof when a successful lane leaves no report', () => {
  const { record, status } = launchProof({ OMIT_REPORT: 'shell-e2e-2.report.json', ONTOS_CI_ISOLATED_WORKERS: '2' });
  expect(status).toBe(1);
  expect(record).toMatchObject({ status: UNVERIFIED });
});

it('stops both lanes and their test processes when the proof is interrupted', () => {
  for (const [signal, exitCode] of [
    ['INT', 130],
    ['TERM', 143],
  ] as const) {
    const { launches, output, pids, record, status } = launchProof({
      INTERRUPT: signal,
      ONTOS_CI_ISOLATED_WORKERS: '2',
    });
    expect(status).toBe(exitCode);
    expect(record).toBeUndefined();
    // What each lane had printed stays in the step log.
    expect(output).toContain('[lane 1] started shell-e2e-1.report.json');
    expect(output).toContain('[lane 2] started shell-e2e-2.report.json');
    // Lane 2's two resets and one run per lane: no later suite started.
    expect(launches).toHaveLength(4);
    expect(pids).toHaveLength(2);
    const gone = spawnSync('/bin/sh', [
      '-c',
      'for pid; do i=0; while kill -0 "$pid" 2>/dev/null; do i=$((i+1)); [ "$i" -gt 100 ] && exit 1; sleep 0.05; done; done',
      'sh',
      ...pids,
    ]);
    expect(gone.status).toBe(0);
  }
});
