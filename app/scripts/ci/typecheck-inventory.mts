import { ok } from 'node:assert/strict';

const sourceSuffixes = ['.cjs', '.cts', '.js', '.jsx', '.mjs', '.mts', '.ts', '.tsx'];
const configName = /(?:^|[./])tsconfig(?:\.[^/]+)?\.json$/u;
const fixtureDirectory = 'tools/oxlint/effect-native/tests/fixtures/';

// A first-parent-root comparison including migration snapshots exceeds Node's string limit.
// Only source files can have added-line diagnostics. Keep their pathspecs and inventory in sync.
export const sourceDiffArgs = (base: string) => [
  '-c',
  'core.quotePath=false',
  'diff',
  '--no-relative',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--no-renames',
  '--no-ext-diff',
  '--no-color',
  '-U0',
  base,
  '--',
  ...sourceSuffixes.map((suffix) => `:(top,glob,icase)**/*${suffix}`),
];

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

  const sources = tracked
    .flatMap((file) => {
      const lower = file.toLowerCase();
      return sourceSuffixes.some((suffix) => lower.endsWith(suffix)) ? [appRelative(file)] : [];
    })
    .toSorted();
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
