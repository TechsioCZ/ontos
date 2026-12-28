import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'effect-rstest';

import { addedLines } from '../ci/typecheck-diagnostics.mts';
import { partitionSources, projectFiles, sourceDiffArgs } from '../ci/typecheck-inventory.mts';

const fixture = 'tools/oxlint/effect-native/tests/fixtures/rule/invalid/example.ts';
const shared = 'pkg/shared.ts';
const project = 'pkg/tsconfig.json';
const git = (cwd: string, ...args: string[]) =>
  execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf-8', env: { PATH: '/usr/bin:/bin' } });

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

  it('diffs every inventoried source from app without buffering unrelated migration snapshots', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ontos-typecheck-diff-'));
    try {
      git(root, 'init', '--quiet');
      const base = git(root, 'write-tree').trim();
      const files = [
        'tool.TS',
        'app/a.d.ts',
        'app/b.tsx',
        'app/demo space/c.MTS',
        'app/owner/d.cts',
        'ops/run.cjs',
        '.github/workflows/test.mjs',
        'app/view.jsx',
        'ops/tool.js',
        'app/owner/drizzle/20261228/snapshot.json',
        'app/guide.ts/README.md',
      ];
      for (const file of files) {
        const target = path.join(root, file);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, 'example\n');
      }
      git(root, 'add', '--', ...files);
      const diff = git(path.join(root, 'app'), ...sourceDiffArgs(base));
      expect([...addedLines(diff).keys()].toSorted()).toEqual(partitionSources(files, new Map()).sources);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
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
