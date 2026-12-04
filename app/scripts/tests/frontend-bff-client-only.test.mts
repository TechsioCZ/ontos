import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'effect-rstest';
import { parseSync, Visitor } from 'oxc-parser';
import type { ArrowFunctionExpression, BindingPattern, CallExpression, ParamPattern } from 'oxc-parser';

// Frontend code reaches its backend only through the MicroVertical's generated Effect BFF client, which keeps
// typed failures. A raw `fetch`, XMLHttpRequest or HTTP library call in browser code bypasses that client.

const appRoot = path.resolve(import.meta.dirname, '../..');
const SOURCE_ROOTS = ['apps', 'verticals'];
const SKIPPED_DIRECTORIES = new Set(['.modern', '.output', 'dist', 'dist-cloudflare', 'node_modules']);
const RAW_HTTP_GLOBALS = new Set(['fetch', 'XMLHttpRequest']);
const GLOBAL_OBJECTS = new Set(['globalThis', 'self', 'window']);
const HTTP_LIBRARIES = new Set(['axios', 'ky', 'ofetch', 'superagent']);
const ROUTE_OR_COMPONENT_SOURCE = /\/src\/(?:routes|components)\/.+\.[cm]?tsx?$/u;

/** Browser code: route and component trees, and every TSX file of an application or MicroVertical source tree. */
const isBrowserSource = (file: string) =>
  file.includes('/src/') && (file.endsWith('.tsx') || ROUTE_OR_COMPONENT_SOURCE.test(file));

const sourceFiles = (directory: string): readonly string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return SKIPPED_DIRECTORIES.has(entry.name) ? [] : sourceFiles(entryPath);
    }
    return entry.isFile() && !entry.name.endsWith('.d.ts') ? [entryPath] : [];
  });

const boundName = (pattern: BindingPattern | ParamPattern | null) =>
  pattern?.type === 'Identifier' ? [pattern.name] : [];

/** Every raw HTTP use in one file; a `fetch` the file binds itself (import, declaration, parameter) is not the global. */
const rawHttpIn = (file: string, source: string): readonly string[] => {
  const { program } = parseSync(file, source);
  const local = new Set<string>();
  const calls: { readonly name: string; readonly owner?: string }[] = [];
  const uses: string[] = [];
  const recordCallee = (callee: CallExpression['callee']) => {
    if (callee.type === 'Identifier' && RAW_HTTP_GLOBALS.has(callee.name)) {
      calls.push({ name: callee.name });
    } else if (
      callee.type === 'MemberExpression' &&
      !callee.computed &&
      callee.object.type === 'Identifier' &&
      GLOBAL_OBJECTS.has(callee.object.name) &&
      RAW_HTTP_GLOBALS.has(callee.property.name)
    ) {
      calls.push({ name: callee.property.name, owner: callee.object.name });
    }
  };
  const bind = (...patterns: readonly (BindingPattern | ParamPattern | null)[]) => {
    for (const name of patterns.flatMap(boundName)) {
      local.add(name);
    }
  };
  const bindFunction = (node: Pick<ArrowFunctionExpression, 'params'> & { readonly id?: BindingPattern | null }) =>
    bind(node.id ?? null, ...node.params);
  new Visitor({
    ArrowFunctionExpression: bindFunction,
    CallExpression: (node) => recordCallee(node.callee),
    FunctionDeclaration: bindFunction,
    FunctionExpression: bindFunction,
    ImportDeclaration: (node) => {
      if (HTTP_LIBRARIES.has(node.source.value.split('/')[0] ?? '')) {
        uses.push(`import '${node.source.value}'`);
      }
      for (const specifier of node.specifiers) {
        local.add(specifier.local.name);
      }
    },
    NewExpression: (node) => recordCallee(node.callee),
    VariableDeclarator: (node) => bind(node.id),
  }).visit(program);
  return [
    ...uses,
    ...calls
      .filter(({ name, owner }) => owner !== undefined || !local.has(name))
      .map(({ name, owner }) => (owner === undefined ? name : `${owner}.${name}`)),
  ];
};

it('recognizes raw HTTP in browser code and leaves a local binding named fetch alone', () => {
  expect(rawHttpIn('a.tsx', "const load = () => fetch('/x');")).toEqual(['fetch']);
  expect(rawHttpIn('a.tsx', "void globalThis.fetch('/x'); void new window.XMLHttpRequest();")).toEqual([
    'globalThis.fetch',
    'window.XMLHttpRequest',
  ]);
  expect(rawHttpIn('a.tsx', "import axios from 'axios';")).toEqual(["import 'axios'"]);
  expect(rawHttpIn('a.ts', 'const port = (fetch: (n: number) => number) => fetch(1);')).toEqual([]);
  expect(rawHttpIn('a.ts', 'client.fetch(1); const text = "fetch(1)";')).toEqual([]);
});

it('keeps browser code on the generated BFF client', () => {
  const violations = SOURCE_ROOTS.flatMap((root) => sourceFiles(path.join(appRoot, root)))
    .map((file) => path.relative(appRoot, file))
    .filter(isBrowserSource)
    .flatMap((file) =>
      rawHttpIn(file, readFileSync(path.join(appRoot, file), 'utf-8')).map((use) => `${file}: ${use}`),
    );
  expect(violations).toEqual([]);
});
