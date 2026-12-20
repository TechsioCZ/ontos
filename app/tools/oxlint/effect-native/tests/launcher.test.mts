import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import nodePath from 'node:path';

import { expect, it } from 'effect-rstest';

import { appRoot, runOxlint } from './oxlint.mts';
import { withTemporaryWorkspace } from './temporary-workspace.mts';

it('Oxlint accepts spaces in config and input paths', () => {
  withTemporaryWorkspace((directory) => {
    const config = nodePath.join(directory, 'lint config.json');
    const input = 'source with spaces.ts';
    writeFileSync(config, JSON.stringify({ categories: { correctness: 'off' } }));
    writeFileSync(nodePath.join(directory, input), 'export const value = 1;');
    const run = runOxlint(config, [input], directory);
    expect(run.exitCode).toBe(0);
    expect(run.numberOfFiles).toBe(1);
    expect(run.diagnostics).toEqual([]);
  });
});

it('the production Rust diagnostics command fails on an Effect warning and accepts the corrected source', () => {
  withTemporaryWorkspace((directory) => {
    const project = nodePath.join(directory, 'tsconfig.json');
    const input = nodePath.join(directory, 'probe.ts');
    const base = nodePath.join(appRoot, 'tsconfig.base.json');
    writeFileSync(project, JSON.stringify({ extends: base, files: ['probe.ts'] }));
    const cli = nodePath.join(appRoot, 'scripts/check-effect-diagnostics.mts');
    const check = (...additionalProjects: string[]) =>
      spawnSync(process.execPath, [cli, project, ...additionalProjects], {
        cwd: appRoot,
        encoding: 'utf-8',
      });
    writeFileSync(
      input,
      "// @effect-diagnostics floatingEffect:warning -- Deliberately warn to prove the production exit policy.\nimport { Effect } from 'effect';\nexport const task = () => { Effect.succeed(123); return 123; };\n",
    );
    const invalid = check();
    expect(invalid.error).toBeUndefined();
    expect(invalid.stdout + invalid.stderr).toContain('warning effect(floatingEffect)');
    expect(invalid.status).toBe(1);
    writeFileSync(input, "import { Effect } from 'effect';\nexport const task = () => Effect.succeed(123);\n");
    const valid = check();
    expect(valid.error).toBeUndefined();
    expect(valid.status, valid.stdout + valid.stderr).toBe(0);
    const missing = check(nodePath.join(directory, 'missing.tsconfig.json'));
    expect(missing.error).toBeUndefined();
    expect(missing.status, missing.stdout + missing.stderr).toBe(1);
  });
});
