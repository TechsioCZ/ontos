import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'effect-rstest';

import { registeredToolingPackageOwner } from '../../anti-slop/effect/rules/registered-tooling-package-proof.ts';

describe('registered tooling ownership', () => {
  it('does not read the contract bundler working directory, whose files may be half written', () => {
    const owner = realpathSync(mkdtempSync(path.join(tmpdir(), 'registered-tooling-')));
    try {
      writeFileSync(path.join(owner, 'package.json'), '{"scripts":{"check":"node ./main.mts"}}');
      writeFileSync(path.join(owner, 'main.mts'), 'export const main = 1;\n');
      const bundle = path.join(
        owner,
        'verticals',
        'catalog',
        '.codex',
        'module-contract-bundles',
        '.ontos-contract-AbC123',
      );
      mkdirSync(bundle, { recursive: true });
      writeFileSync(path.join(bundle, 'entry.mts'), 'export const = ');

      expect(registeredToolingPackageOwner(path.join(owner, 'main.mts'))).toBe(owner);

      const lookalike = path.join(owner, '.ontos-contract-AbC123');
      mkdirSync(lookalike);
      writeFileSync(path.join(lookalike, 'entry.mts'), 'export const = ');
      expect(registeredToolingPackageOwner(path.join(owner, 'main.mts'))).toBeNull();
    } finally {
      rmSync(owner, { force: true, recursive: true });
    }
  });
});
