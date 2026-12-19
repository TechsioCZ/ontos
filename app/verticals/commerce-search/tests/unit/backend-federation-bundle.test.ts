import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'effect-rstest';

import { appRoot, staticImportGraph } from '../support/static-import-graph.ts';

/**
 * The Node host fetches backendRemoteEntry.cjs as one verified CommonJS file and evaluates it with
 * `new Function`, which can require only node builtins and has no module path, so all data must be
 * inside the bundle. The loader refuses entries over 16 MiB (DEFAULT_MAX_ENTRY_BYTES in
 * @modern-js/server-runtime-extensions backend-federation-security), and the proof then reports only
 * 'could not load ./effect-api'. A 6.48 MB generated TypeScript dictionary pushed the remote over
 * that limit.
 */
describe('Commerce Search backend federation bundle', () => {
  const root = path.join(appRoot, 'verticals/commerce-search');
  const graph = staticImportGraph([path.join(root, 'api/effect-api.ts')]);

  it('packs the Czech dictionary inside the backend remote', () => {
    const morphology = path.join(appRoot, 'packages/core-runtime/src/search/lexical/morphology');
    const parts = readdirSync(morphology).filter((name) => /^cs-data-v2-part-\d+\.ts$/u.test(name));
    expect(parts.length).toBeGreaterThan(0);
    expect(['cs-data-v2.ts', ...parts].filter((name) => !graph.has(path.join(morphology, name)))).toEqual([]);
  });

  it('keeps every reached file under a megabyte', () => {
    const offenders = [...graph.keys()]
      .filter((file) => statSync(file).size >= 1_000_000)
      .map((file) => `${path.relative(appRoot, file)}: ${statSync(file).size}`);
    expect(offenders).toEqual([]);
  });
});
