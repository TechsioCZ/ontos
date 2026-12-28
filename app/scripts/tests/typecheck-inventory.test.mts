import { describe, expect, it } from 'effect-rstest';

import { partitionSources, projectFiles } from '../ci/typecheck-inventory.mts';

const fixture = 'tools/oxlint/effect-native/tests/fixtures/rule/invalid/example.ts';
const shared = 'pkg/shared.ts';
const project = 'pkg/tsconfig.json';

describe('typecheck inventory', () => {
  it('selects leaf configs including root variants, excluding only the root solution and base', () => {
    expect(
      projectFiles([
        'app/tsconfig.json',
        'app/tsconfig.base.json',
        'app/tsconfig.build.node.json',
        `app/${project}`,
        'app/pkg/tsconfig.base.json',
        'app/not-tsconfig.json',
        'app/client.tsconfig.json',
      ]),
    ).toEqual(['client.tsconfig.json', 'pkg/tsconfig.base.json', project, 'tsconfig.build.node.json']);
  });

  it('counts shared inputs once and keeps future root sources and non-lint fixtures', () => {
    const tracked = [
      `app/${project}`,
      'app/tsconfig.test.json',
      'app/fixtures/test.js',
      `app/${fixture}`,
      'app/new.mts',
      'app/pkg/shared.ts',
      'README.md',
    ];
    const roots = new Map([
      [project, [shared]],
      ['tsconfig.test.json', [shared]],
    ]);
    expect(partitionSources(tracked, roots)).toEqual({
      fixtures: [fixture],
      owned: [shared],
      sources: ['fixtures/test.js', 'new.mts', shared, fixture],
      unowned: ['fixtures/test.js', 'new.mts'],
    });
  });

  it('covers module, declaration and JSX suffixes inside and outside app', () => {
    const files = ['cjs', 'cts', 'd.cts', 'd.mts', 'd.ts', 'js', 'jsx', 'mjs', 'mts', 'ts', 'tsx'].map(
      (suffix) => `file.${suffix}`,
    );
    expect(
      partitionSources(
        files.map((file) => `app/${file}`),
        new Map(),
      ).unowned,
    ).toEqual(files);
    expect(
      partitionSources(
        files.map((file) => `ops/${file}`),
        new Map(),
      ).unowned,
    ).toEqual(files.map((file) => `../ops/${file}`));
  });

  it('distinguishes external projects, workflow tests and same-named app inputs', () => {
    const localTool = 'ops/tool.mjs';
    const externalTool = '../ops/tool.mjs';
    const tracked = ['ops/tsconfig.json', localTool, 'app/ops/tool.mjs', '.github/workflows/test.mjs'];
    const roots = new Map([['../ops/tsconfig.json', [externalTool]]]);
    expect(partitionSources(tracked, roots)).toEqual({
      fixtures: [],
      owned: [externalTool],
      sources: ['../.github/workflows/test.mjs', externalTool, localTool],
      unowned: ['../.github/workflows/test.mjs', localTool],
    });
  });

  it('rejects absent and unexpected project resolutions', () => {
    expect(() => partitionSources([`app/${project}`], new Map())).toThrow(project);
    expect(() => partitionSources([], new Map([['tsconfig.json', ['root.ts']]]))).toThrow('Unexpected resolved config');
  });

  it('rejects overlap with lint fixtures and duplicate tracked sources', () => {
    expect(() => partitionSources([`app/${project}`, `app/${fixture}`], new Map([[project, [fixture]]]))).toThrow(
      fixture,
    );
    expect(() => partitionSources(['app/a.ts', 'app/a.ts'], new Map())).toThrow('Duplicate tracked source');
  });
});
