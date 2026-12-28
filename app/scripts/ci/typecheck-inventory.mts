import { ok } from 'node:assert/strict';

const sourceSuffix = /\.(?:[cm]?[jt]s|[jt]sx)$/iu;
const configName = /(?:^|[./])tsconfig(?:\.[^/]+)?\.json$/u;
const fixtureDirectory = 'tools/oxlint/effect-native/tests/fixtures/';

// Git inventories and patch headers are repository-relative; compiler output is relative to app/.
export const appRelative = (file: string) => {
  ok(
    !file.split('/').some((part) => part === '' || part === '.' || part === '..'),
    `Unexpected repository path: ${file}`,
  );
  return file.startsWith('app/') ? file.slice('app/'.length) : `../${file}`;
};

// The caller must verify that the solution still has no direct inputs before skipping it.
export const projectFiles = (tracked: readonly string[]) => {
  const projects: string[] = [];
  for (const path of tracked) {
    const file = appRelative(path);
    if (configName.test(file) && file !== 'tsconfig.json' && file !== 'tsconfig.base.json') {
      projects.push(file);
    }
  }
  return projects.toSorted();
};

export const partitionSources = (tracked: readonly string[], roots: ReadonlyMap<string, readonly string[]>) => {
  const projects = projectFiles(tracked);
  const inputs = new Set<string>();
  for (const project of projects) {
    const files = roots.get(project);
    ok(files, `Missing resolved config: ${project}`);
    for (const file of files) {
      ok(!file.startsWith(fixtureDirectory), `Lint fixture owned by ${project}: ${file}`);
      inputs.add(file);
    }
  }
  ok(roots.size === projects.length, 'Unexpected resolved config');

  const sources = tracked.flatMap((file) => (sourceSuffix.test(file) ? [appRelative(file)] : [])).toSorted();
  ok(new Set(sources).size === sources.length, 'Duplicate tracked source');
  const fixtures: string[] = [];
  const owned: string[] = [];
  const unowned: string[] = [];
  for (const source of sources) {
    if (source.startsWith(fixtureDirectory)) {
      fixtures.push(source);
    } else if (inputs.has(source)) {
      owned.push(source);
    } else {
      unowned.push(source);
    }
  }
  return { fixtures, owned, sources, unowned };
};
