import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');

// Collect the names from the materialized setups that actually run. Dedicated workers and the
// tunnel aren't part of this project. A new reference must fail preflight until configured.
export function migratorKeys(recipes, setups) {
  const keys = new Set();
  for (const setup of setups) {
    const matches = recipes.filter((recipe) => recipe.setup === setup);
    if (matches.length !== 1) throw new Error(`Missing or duplicate recipe: ${setup}`);
    const { build, run } = matches[0];
    for (const phase of [build, run]) {
      for (const value of Object.values(phase.envVariables ?? {})) {
        for (const [, name] of String(value).matchAll(/\$\{([^}]+)\}/g)) {
          if (name.startsWith('migrator_')) keys.add(name.slice('migrator_'.length));
          if (setup === 'migrator' && /^[A-Z]/.test(name)) keys.add(name);
        }
      }
    }
  }
  if (!keys.size || [...keys].some((key) => !/^[A-Z][A-Z0-9_]+$/.test(key))) {
    throw new Error('Invalid migrator configuration references');
  }
  return [...keys].sort();
}

export function prepare(sha, impact, selection, recipes) {
  const setups = impact.phases.map((phase) => phase.stageSetup);
  if (
    impact.comparison.mode !== 'full' ||
    impact.comparison.headRevision !== sha ||
    setups[0] !== 'migrator' ||
    setups[1] !== 'spicedb' ||
    setups.at(-2) !== 'outbox-worker-host' ||
    setups.at(-1) !== 'shellsuperapp' ||
    impact.phases.slice(2, -2).some((p) => p.kind !== 'provider') ||
    new Set(setups).size !== setups.length ||
    selection.shell.mode !== 'fresh' ||
    selection.retained.length ||
    !selection.fresh.length ||
    selection.complete.length !== selection.fresh.length
  ) {
    throw new Error('Expected a full host-mode build of the reviewed main release');
  }
  // The intent, not every available provider in the impact closure, selects release artifacts.
  const units = [...selection.fresh, selection.shell.unit].map(({ id, path, packageName }) => {
    const phase = impact.phases.find((p) => p.id === id && ['provider', 'shell'].includes(p.kind));
    if (
      !phase ||
      path !== (id === 'shell-super-app' ? `apps/${id}` : `verticals/${id}`) ||
      packageName !== `@app/${id}`
    ) {
      throw new Error(`Unexpected release placement: ${id}`);
    }
    const ports = recipes
      .find(({ setup }) => setup === phase.stageSetup)
      .run.ports.filter(({ httpSupport }) => httpSupport);
    if (ports.length !== 1 || !Number.isInteger(ports[0].port) || ports[0].port < 1 || ports[0].port > 65535) {
      throw new Error(`Missing or ambiguous HTTP port for ${id}`);
    }
    return { id, path, packageName, setup: phase.stageSetup, port: ports[0].port };
  });
  return { sha, setups, units, migratorKeys: migratorKeys(recipes, setups) };
}

if (import.meta.main) {
  const read = (file) => readFileSync(join(process.env.RUNNER_TEMP, file), 'utf8');
  console.log(
    JSON.stringify(
      prepare(
        process.env.GITHUB_SHA,
        JSON.parse(read('impact.json')),
        JSON.parse(read('selection.json')),
        parse(read('zerops.yaml')).zerops,
      ),
    ),
  );
}
