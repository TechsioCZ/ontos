import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { Predicate } from 'effect';
import { expect, it } from 'effect-rstest';
import { parseSync, Visitor } from 'oxc-parser';
import type { Expression } from 'oxc-parser';

// Browser code reaches its backend only through the MicroVertical's generated Effect BFF client. This check proves one
// part of that rule: browser code imports no HTTP client library. Raw `fetch` is not detected here.

const appRoot = path.resolve(import.meta.dirname, '../..');
const HTTP_CLIENT_LIBRARIES = new Set([
  'axios',
  'cross-fetch',
  'got',
  'isomorphic-fetch',
  'ky',
  'node-fetch',
  'ofetch',
  'redaxios',
  'superagent',
  'undici',
  'whatwg-fetch',
  'wretch',
]);
const ROUTE_OR_COMPONENT_SOURCE = /\/src\/(?:routes|components)\/.+\.[cm]?[jt]sx?$/u;

/** Browser code: route and component trees, and every TSX or JSX file of an application or MicroVertical source tree. */
const isBrowserSource = (file: string) =>
  file.includes('/src/') &&
  (/\.[jt]sx$/u.test(file) || ROUTE_OR_COMPONENT_SOURCE.test(file)) &&
  !file.endsWith('.d.ts');

const packageName = (specifier: string) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

const literalSpecifier = (node: Expression | null | undefined): string | undefined => {
  if (node?.type === 'Literal' && Predicate.isString(node.value)) {
    return node.value;
  }
  return node?.type === 'TemplateLiteral' && node.expressions.length === 0
    ? (node.quasis[0]?.value.cooked ?? undefined)
    : undefined;
};

/** Value imports (static, re-export, literal dynamic `import()` or `require()`) of an HTTP client library. */
const httpClientImports = (file: string, source: string): readonly string[] => {
  const specifiers: (string | undefined)[] = [];
  new Visitor({
    CallExpression: (node) => {
      const [argument] = node.arguments;
      if (node.callee.type === 'Identifier' && node.callee.name === 'require' && argument?.type !== 'SpreadElement') {
        specifiers.push(literalSpecifier(argument));
      }
    },
    ExportAllDeclaration: (node) => {
      specifiers.push(node.exportKind === 'type' ? undefined : node.source.value);
    },
    ExportNamedDeclaration: (node) => {
      specifiers.push(node.exportKind === 'type' ? undefined : node.source?.value);
    },
    ImportDeclaration: (node) => {
      const typeOnly =
        node.importKind === 'type' ||
        (node.specifiers.length > 0 &&
          node.specifiers.every(
            (specifier) => specifier.type === 'ImportSpecifier' && specifier.importKind === 'type',
          ));
      specifiers.push(typeOnly ? undefined : node.source.value);
    },
    ImportExpression: (node) => {
      specifiers.push(literalSpecifier(node.source));
    },
  }).visit(parseSync(file, source).program);
  return specifiers.filter(
    (specifier): specifier is string => specifier !== undefined && HTTP_CLIENT_LIBRARIES.has(packageName(specifier)),
  );
};

it('recognizes value imports of an HTTP client library and ignores type-only imports', () => {
  expect(
    httpClientImports(
      'a.tsx',
      [
        "import axios from 'axios';",
        "export { default as ky } from 'ky';",
        "const got = await import('got');",
        "const { request } = require('undici');",
        "import type { AxiosInstance } from 'axios';",
        "import { type Options } from 'ky';",
        "const text = 'axios';",
      ].join('\n'),
    ),
  ).toEqual(['axios', 'ky', 'got', 'undici']);
});

it('imports no HTTP client library in browser code', () => {
  const violations = execFileSync('/usr/bin/git', ['ls-files', '-z', '--', 'apps', 'verticals'], {
    cwd: appRoot,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter((file) => isBrowserSource(file) && existsSync(path.join(appRoot, file)))
    .flatMap((file) =>
      httpClientImports(file, readFileSync(path.join(appRoot, file), 'utf-8')).map((library) => `${file}: ${library}`),
    );
  expect(violations).toEqual([]);
});
