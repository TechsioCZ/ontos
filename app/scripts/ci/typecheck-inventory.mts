import { ok } from 'node:assert/strict';

const sourceSuffix = /\.(?:[cm]?[jt]s|[jt]sx)$/iu;
const configName = /(?:^|[./])tsconfig(?:\.[^/]+)?\.json$/u;
const fixtureDirectory = 'tools/oxlint/effect-native/tests/fixtures/';

// The caller must verify that the solution still has no direct inputs before skipping it.
export const projectFiles = (tracked: readonly string[]) => {
  const projects: string[] = [];
  for (const path of tracked) {
    if (!path.startsWith('app/')) {
      ok(!sourceSuffix.test(path), `Source outside app: ${path}`);
      continue;
    }
    const file = path.slice('app/'.length);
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

  const sources = tracked.flatMap((file) => (sourceSuffix.test(file) ? [file.slice('app/'.length)] : [])).toSorted();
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
