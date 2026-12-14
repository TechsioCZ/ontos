import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const project = 'UaSxKjiwQJAAjdugIQq5ZQ';
const origin = 'https://ontos-prod.web-revolution.cz';
const sourceKey = 'ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL';
const intent = 'topology/application-release-intent.json';
const immutable = 'scripts/immutable-application-release.mts';
const publisher = 'scripts/publish-active-application-composition.mts';
const production = ['--environment', 'production'];
const activeKv =
  /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/([a-f0-9]{32})\/storage\/kv\/namespaces\/[a-f0-9]{32}\/values\/active$/;

// Only these controlled diagnostics are safe to print in public workflow logs.
class ReleaseError extends Error {}

// Renewal has no build or placement. Bind it to the same project's actual runtime source too.
async function runtimeSource() {
  const require = createRequire(new URL('../../app/package.json', import.meta.url));
  const { Effect, Layer } = require('effect');
  const { FetchHttpClient } = require('effect/http');
  const { ZeropsPublicApi, ZeropsPublicApiLive } = await import('../../app/scripts/zerops-public-api.mts');
  return Effect.runPromise(
    ZeropsPublicApi.pipe(
      Effect.flatMap((api) => api.projectEnvFile(project)),
      Effect.map((variables) => variables.get(sourceKey)),
      Effect.provide(ZeropsPublicApiLive.pipe(Layer.provide(FetchHttpClient.layer))),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    ),
  );
}

function runNative(env, script, command, ...args) {
  // Native errors may contain provider bodies, secret configuration or entire snapshots.
  const result = spawnSync(process.execPath, [script, command, ...args], { env, stdio: 'ignore' });
  if (result.status !== 0) throw new ReleaseError(`Native ${command} failed`);
}

async function probe(fetch, path, status, limit) {
  const response = await fetch(origin + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: { 'cache-control': 'no-cache' },
  });
  if (response.status !== status || !response.body) throw new ReleaseError(`Unexpected HTTP status for ${path}`);
  const chunks = [];
  for await (const chunk of response.body) {
    limit -= chunk.byteLength;
    if (limit < 0) throw new ReleaseError(`Oversized response for ${path}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Credential-free ingress checks, not a substitute for authenticated tenant acceptance.
export async function smoke(composition, fetch = globalThis.fetch) {
  const runtime = await probe(fetch, '/.well-known/ontos-shell-runtime.json', 200, 4 * 1024 * 1024);
  if (createHash('sha256').update(runtime).digest('hex') !== composition.shell.runtimeContract.sha256) {
    throw new ReleaseError('Public Shell differs from the approved release');
  }
  const page = await probe(fetch, '/en/login', 200, 4 * 1024 * 1024);
  if (!/<input\b[^>]*\btype="password"/i.test(page.toString())) throw new ReleaseError('Missing Shell login form');
  const session = await probe(fetch, '/shell-super-app-api/auth/session', 200, 4096);
  if (!isDeepStrictEqual(JSON.parse(session), { state: 'anonymous' }))
    throw new ReleaseError('Expected anonymous session');
  const denied = await probe(fetch, '/shell-super-app-api/shell/composition', 401, 16 * 1024);
  if (JSON.parse(denied)._tag !== 'ShellAuthenticationRequiredProblem') {
    throw new ReleaseError('Expected protected composition');
  }
}

const io = {
  runtimeSource,
  runNative,
  smoke,
  read: (path) => JSON.parse(readFileSync(path, 'utf8')),
  write: (path, value) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 }),
  async planBuilds(...args) {
    const { planBuilds } = await import('./zerops-main-build.mjs');
    return planBuilds(...args);
  },
};

export async function release(mode, env, ops = io) {
  const { MAIN_COMPOSITION_URL: source, CLOUDFLARE_ACCOUNT_ID: account, RUNNER_TEMP: temp } = env;
  if (
    !['prepare', 'publish', 'refresh'].includes(mode) ||
    env.GITHUB_REPOSITORY !== 'TechsioCZ/ontos' ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    !['push', 'workflow_dispatch', 'schedule'].includes(env.GITHUB_EVENT_NAME) ||
    (env.GITHUB_EVENT_NAME === 'schedule' && mode !== 'refresh') ||
    !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) ||
    !isAbsolute(temp) ||
    !account ||
    activeKv.exec(source)?.[1] !== account ||
    (env.ZEROPS_PROJECT_ID !== undefined && env.ZEROPS_PROJECT_ID !== project) ||
    (env.MAIN_ZEROPS_PROJECT_ID !== undefined && env.MAIN_ZEROPS_PROJECT_ID !== project) ||
    (env[sourceKey] !== undefined && env[sourceKey] !== source) ||
    (await ops.runtimeSource()) !== source
  ) {
    throw new ReleaseError('Expected a main release and the dedicated PROD active KV source');
  }
  const run = ops.runNative.bind(null, { ...env, [sourceKey]: source });
  const file = (name) => join(temp, `${name}.json`);
  const capture = (name, ...flags) =>
    run(publisher, 'capture-approved-snapshot', ...production, '--snapshot-file', file(name), ...flags);
  const started = Date.now();
  let expected;
  if (mode === 'refresh') {
    // Native refresh re-observes the approved pins, never the latest checkout's desired graph.
    run(publisher, 'prove-greenfield', ...production);
    run(publisher, 'refresh', ...production);
  } else {
    const plan = JSON.parse(env.MAIN_PLAN);
    const placement = JSON.parse(env.MAIN_PLACEMENT);
    if (placement.projectId !== project) throw new ReleaseError('Wrong Zerops release project');
    const builds = await ops.planBuilds(env, plan, placement);
    const preparing = mode === 'prepare';
    const receipts = [];
    let shell;
    for (const { unit, release } of builds) {
      const path = file(`${unit.id}.${preparing ? 'assets' : 'receipt'}`);
      const receipt = ops.read(path);
      if (!isDeepStrictEqual(receipt.plan, release)) throw new ReleaseError('Wrong release plan in MAIN receipt');
      if (receipt.stage !== (preparing ? 'public-assets-retained' : 'node-backend-deployed')) {
        throw new ReleaseError('Wrong MAIN receipt stage');
      }
      if (unit.id === 'shell-super-app') shell = path;
      else receipts.push(preparing ? '--assets-receipt-file' : '--receipt-file', path);
    }
    if (!shell || !receipts.length) throw new ReleaseError('Incomplete MAIN release');
    const selection = ['--intent-file', intent, '--selection-file', file('selection')];
    if (preparing) {
      capture('baseline', '--allow-absent', '--baseline-only');
      // Unlike the build-only plan, the native selection must account for removals from the real baseline.
      ops.write(
        file('impacted-units'),
        plan.units.map(({ id }) => ({ id })),
      );
      run(
        immutable,
        'select',
        ...selection,
        '--target',
        'zerops',
        '--baseline-file',
        file('baseline'),
        '--impacted-units-file',
        file('impacted-units'),
      );
    }
    const candidate = [...selection, '--candidate-file', file(preparing ? 'candidate' : 'deployed-candidate')];
    const baseline = ops.read(file('baseline')) === null ? [] : ['--approved-baseline-file', file('baseline')];
    run(
      immutable,
      'node-candidate',
      '--phase',
      preparing ? 'preflight' : 'deployed',
      ...candidate,
      ...baseline,
      ...receipts,
      '--shell-receipt-file',
      shell,
    );
    const publication = [...production, ...candidate, '--expected-composition-file', file('expected-composition')];
    if (preparing) {
      run(publisher, 'prepare', ...publication);
      return ops.read(file('expected-composition')).revision;
    }
    // Never regenerate T or recapture B after migration. A deployed candidate must reproduce both.
    if (!isDeepStrictEqual(ops.read(file('candidate')), ops.read(file('deployed-candidate')))) {
      throw new ReleaseError('Deployed candidate differs from the prepared release');
    }
    expected = ops.read(file('expected-composition'));
    run(publisher, 'publish', ...publication, '--snapshot-file', file('published'));
  }
  // KV readback inside publish precedes the Core commit. Check both again after the lock is released.
  capture('approved');
  const approved = ops.read(file('approved'));
  if (
    !(Date.parse(approved.observedAt) >= started) ||
    (expected && !isDeepStrictEqual(approved.composition, expected))
  ) {
    throw new ReleaseError('Wrong approved composition or stale observation');
  }
  await ops.smoke(approved.composition);
  return approved.composition.revision;
}

if (import.meta.main) {
  const mode = process.argv[2];
  try {
    const revision = await release(mode, process.env);
    console.log(`MAIN ${mode} verified: ${revision}`);
  } catch (error) {
    console.error(error instanceof ReleaseError ? error.message : 'MAIN composition or ingress check failed');
    process.exitCode = 1;
  }
}
