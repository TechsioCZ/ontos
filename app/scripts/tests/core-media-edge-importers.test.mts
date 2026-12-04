import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'effect-rstest';

/**
 * The Core Media byte surface carries the object store adapter and its credential path. Only the Shell host may import
 * it; every other deployment reaches Core Media through the Shell-hosted operations.
 */
const appRoot = path.resolve(import.meta.dirname, '../..');
const EDGE_SPECIFIER = ['@app/core-runtime', 'media', 'edge'].join('/');
const SHELL_DIRECTORY = 'apps/shell-super-app/';
const SCANNED_ROOTS = ['apps', 'packages', 'verticals', 'scripts', 'tools'] as const;
const SKIPPED_DIRECTORIES = new Set(['.output', '.wrangler', 'dist', 'dist-cloudflare', 'node_modules']);
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/u;
const EDGE_REFERENCE = new RegExp(`['"\`]${EDGE_SPECIFIER}['"\`]`, 'u');

const sourceFiles = (directory: string): readonly string[] =>
  readdirSync(path.join(appRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    if (SKIPPED_DIRECTORIES.has(entry.name)) {
      return [];
    }
    const relative = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      return sourceFiles(relative);
    }
    return SOURCE_FILE.test(entry.name) ? [relative] : [];
  });

it('lets only the Shell host import the Core Media byte surface', () => {
  const importers = SCANNED_ROOTS.flatMap(sourceFiles).filter((file) =>
    EDGE_REFERENCE.test(readFileSync(path.join(appRoot, file), 'utf-8')),
  );

  expect(importers.length).toBeGreaterThan(0);
  expect(importers.filter((file) => !file.startsWith(SHELL_DIRECTORY))).toStrictEqual([]);
});
