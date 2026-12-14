import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { deriveApplicationComposition } from '../../app/scripts/active-application-composition.mts';
import {
  deriveImmutableNodeReleasePlan,
  immutableNodeBuildEnvironment,
  readVerifiedNodeReleaseOutput,
} from '../../app/scripts/immutable-application-release.mts';
import { OpsShellLive } from '../../app/scripts/ops/ops-shell.mts';

const require = createRequire(new URL('../../app/package.json', import.meta.url));
const { Effect, Layer } = require('effect');
const { NodeServices } = require('@effect/platform-node');
const services = OpsShellLive.pipe(Layer.provideMerge(NodeServices.layer));
const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(services)));

export async function planBuilds(
  { GITHUB_SHA: sha, MAIN_WORKERS_DEV_SUBDOMAIN: workersDevSubdomain },
  plan,
  placement,
) {
  if (
    sha !== plan.sha ||
    sha !== placement.sha ||
    plan.units.length !== placement.targets.length ||
    !workersDevSubdomain
  ) {
    throw new Error('Build inputs must belong to this exact main revision and asset namespace');
  }
  const builds = [];
  for (const unit of plan.units) {
    const target = placement.targets.find((t) => t.setup === unit.setup);
    const appDirectory = resolve(unit.path);
    const release = await run(
      deriveImmutableNodeReleasePlan({
        appDirectory,
        backend: { transport: 'node-http', baseUrl: target.baseUrl },
        projectId: placement.projectId,
        serviceId: target.serviceId,
        setup: unit.setup,
        workersDevSubdomain,
      }),
    );
    if (release.sourceRevision !== sha || release.appId !== unit.id) throw new Error('Mismatched Node source identity');
    builds.push({ unit, appDirectory, release, environment: immutableNodeBuildEnvironment(release) });
  }
  return builds;
}

// A verified local envelope is build evidence only, never a deployment or publication receipt.
async function build(env, plan, placement) {
  const builds = await planBuilds(env, plan, placement);
  const pending = builds.slice();
  const modules = [];
  let shellArtifacts;
  // Two independent compiler lanes, with no deployment credentials in either process.
  async function compile() {
    while (pending.length) {
      const { unit, environment } = pending.shift();
      const child = spawn('pnpm', ['--filter', unit.packageName, '--fail-if-no-match', 'run', 'build'], {
        stdio: 'inherit',
        env: {
          ...process.env,
          ...environment,
          MODERN_PUBLIC_SITE_URL: 'https://ontos-prod.web-revolution.cz',
          ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'production',
        },
      });
      const [code] = await once(child, 'exit');
      if (code !== 0) throw new Error(`Failed to compile ${unit.id}`);
    }
  }
  await Promise.all([compile(), compile()]);
  for (const { unit, appDirectory, release } of builds) {
    const { artifacts, assets } = await run(readVerifiedNodeReleaseOutput(appDirectory, release));
    const pinned = ({ url, sha256 }) => {
      const file = assets.find((asset) => new URL(asset.path, release.assetsOrigin).href === url);
      if (!file || createHash('sha256').update(file.bytes).digest('hex') !== sha256) {
        throw new Error(`Local artifact does not match ${unit.id} pin`);
      }
      return { bytes: file.bytes, url };
    };
    const federationManifest = artifacts.federationManifest && pinned(artifacts.federationManifest);
    if (unit.id === 'shell-super-app') {
      shellArtifacts = { federationManifest, runtimeContract: pinned(artifacts.runtimeContract) };
    } else {
      modules.push({
        appId: unit.id,
        backend: release.backend,
        contract: pinned(artifacts.contract),
        federationManifest,
      });
    }
    console.log(`Verified local ${unit.id} at ${release.sourceRevision}: ${artifacts.assetsSha256}`);
  }
  // Check dependency closure, Shell ABI and federation compatibility without creating a lease.
  const content = await run(
    deriveApplicationComposition({ environment: 'production', modules, shell: shellArtifacts }),
  );
  console.log(`Local composition content: ${content.revision} (not published)`);
}

// The native CLI locks publication, verifies the clean workspace and checks the public bytes
// before writing a receipt. A local build alone can never authorize a backend push.
async function retainAssets(env, plan, placement) {
  for (const { unit, appDirectory, release, environment } of await planBuilds(env, plan, placement)) {
    const planFile = resolve(env.RUNNER_TEMP, `${unit.id}.plan.json`);
    writeFileSync(planFile, JSON.stringify({ ...release, buildEnvironment: environment }), { mode: 0o600 });
    const result = spawnSync(
      process.execPath,
      [
        'scripts/immutable-application-release.mts',
        'node-assets',
        '--app-directory',
        appDirectory,
        '--plan-file',
        planFile,
        '--assets-receipt-file',
        resolve(env.RUNNER_TEMP, `${unit.id}.assets.json`),
      ],
      { stdio: 'ignore' },
    );
    if (result.status !== 0) throw new Error(`Failed to retain or verify ${unit.id} assets`);
    console.log(`Verified immutable public assets: ${unit.id}`);
  }
}

if (import.meta.main) {
  const operation = { build, assets: retainAssets }[process.argv[2]];
  if (!operation) throw new Error('Expected build or assets');
  await operation(process.env, JSON.parse(process.env.MAIN_PLAN), JSON.parse(process.env.MAIN_PLACEMENT));
}
