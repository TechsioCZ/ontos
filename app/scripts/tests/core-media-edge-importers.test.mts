import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { Predicate } from 'effect';
import { expect, it } from 'effect-rstest';
import { parseSync, Visitor } from 'oxc-parser';
import type { Expression } from 'oxc-parser';

/**
 * The Core Media byte surface carries the object store adapter and its credential path. Only the Shell host may import
 * it; every other deployment reaches Core Media through the Shell-hosted operations.
 */
const appRoot = path.resolve(import.meta.dirname, '../..');
const EDGE_SPECIFIER = ['@app/core-runtime', 'media', 'edge'].join('/');
const SHELL_DIRECTORY = 'apps/shell-super-app/';
const SCANNED_ROOTS = ['apps', 'packages', 'verticals', 'scripts', 'tools'] as const;
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;

/** Tracked sources only, so build output and installed packages are never scanned. */
const trackedSources = (): readonly string[] =>
  execFileSync('/usr/bin/git', ['ls-files', '-z', '--', ...SCANNED_ROOTS], {
    cwd: appRoot,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter((file) => SOURCE_FILE.test(file) && existsSync(path.join(appRoot, file)));

const literalSpecifier = (node: Expression | null | undefined): string | undefined => {
  if (node?.type === 'Literal' && Predicate.isString(node.value)) {
    return node.value;
  }
  return node?.type === 'TemplateLiteral' && node.expressions.length === 0
    ? (node.quasis[0]?.value.cooked ?? undefined)
    : undefined;
};

/** Module edges only: static import and export-from, and literal dynamic `import()` and `require()` specifiers. */
const importsEdge = (file: string, source: string): boolean => {
  if (!source.includes(EDGE_SPECIFIER)) {
    return false;
  }
  const specifiers: (string | undefined)[] = [];
  new Visitor({
    CallExpression: (node) => {
      if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
        const [argument] = node.arguments;
        specifiers.push(argument?.type === 'SpreadElement' ? undefined : literalSpecifier(argument));
      }
    },
    ExportAllDeclaration: (node) => {
      specifiers.push(node.source.value);
    },
    ExportNamedDeclaration: (node) => {
      specifiers.push(node.source?.value);
    },
    ImportDeclaration: (node) => {
      specifiers.push(node.source.value);
    },
    ImportExpression: (node) => {
      specifiers.push(literalSpecifier(node.source));
    },
  }).visit(parseSync(file, source).program);
  return specifiers.includes(EDGE_SPECIFIER);
};

it('recognizes module edges to the Core Media byte surface and ignores comments and string text', () => {
  expect(importsEdge('a.ts', `import { put } from '${EDGE_SPECIFIER}';`)).toBe(true);
  expect(importsEdge('a.ts', `export * from '${EDGE_SPECIFIER}';`)).toBe(true);
  expect(importsEdge('a.mjs', `const edge = await import(\`${EDGE_SPECIFIER}\`);`)).toBe(true);
  expect(importsEdge('a.cjs', `const edge = require("${EDGE_SPECIFIER}");`)).toBe(true);
  expect(
    importsEdge('a.ts', `// import '${EDGE_SPECIFIER}'\nconst fixture = "import x from '${EDGE_SPECIFIER}'";`),
  ).toBe(false);
});

it('lets only the Shell host import the Core Media byte surface', () => {
  const importers = trackedSources().filter((file) =>
    importsEdge(file, readFileSync(path.join(appRoot, file), 'utf-8')),
  );
  expect(importers.filter((file) => !file.startsWith(SHELL_DIRECTORY))).toStrictEqual([]);
});
