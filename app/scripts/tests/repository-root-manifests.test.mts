import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { expect, it } from 'effect-rstest';

const repositoryRoot = path.resolve(import.meta.dirname, '../../..');

const PACKAGE_MANAGER_FILES = [
  'bun.lock',
  'bun.lockb',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
];

it('keeps package manifests, lockfiles and the pnpm workspace under app/', () => {
  const outsideApp = execFileSync(
    '/usr/bin/git',
    [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      ...PACKAGE_MANAGER_FILES.map((file) => `:(glob)**/${file}`),
      ':(exclude)app/**',
    ],
    { cwd: repositoryRoot, encoding: 'utf-8' },
  )
    .split('\0')
    .filter((file) => file !== '');
  expect(outsideApp).toEqual([]);
});
