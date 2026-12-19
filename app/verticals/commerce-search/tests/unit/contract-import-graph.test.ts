import { readdirSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'effect-rstest';

import { appRoot, importChain, staticImportGraph } from '../support/static-import-graph.ts';

/**
 * Configuration contracts and generated API clients are bundled into consumers, so they must never
 * pull in the Czech dictionary. The dictionary belongs to the morphology runtime only.
 */
describe('Commerce Search contract import graph', () => {
  const root = path.join(appRoot, 'verticals/commerce-search');
  const files = (directory: string, suffix: string): readonly string[] =>
    readdirSync(path.join(root, directory))
      .filter((name) => name.endsWith(suffix))
      .map((name) => path.join(root, directory, name));
  const entries = [
    path.join(root, 'shared/configuration-contracts.ts'),
    ...files('shared/apis', '.ts'),
    ...files('src/api', '-client.ts'),
  ];
  const dictionary =
    /packages\/core-runtime\/src\/search\/lexical\/morphology\/(?:live|cs-data-v\d+(?:-part-\d+)?)\.ts$/u;

  it('never reaches the Czech dictionary from contract bundles', () => {
    const graph = staticImportGraph(entries);
    const offenders = [...graph.keys()]
      .filter((file) => dictionary.test(file))
      .map((file) => importChain(graph, file).join(' -> '));
    expect(offenders).toEqual([]);
  });

  it('walks through the runtime registry into the dictionary', () => {
    const graph = staticImportGraph([path.join(root, 'src/capabilities/registry.ts')]);
    const morphology = path.join(appRoot, 'packages/core-runtime/src/search/lexical/morphology');
    expect(graph.has(path.join(morphology, 'cs-data-v2.ts'))).toBe(true);
    expect(graph.has(path.join(morphology, 'cs-data-v2-part-1.ts'))).toBe(true);
  });
});
