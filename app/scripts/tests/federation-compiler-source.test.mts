import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { inspectModuleFederationConfigSource } from '@modern-js/app-tools-extensions/module-federation-config';
import { Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const loadCommonJs = createRequire(import.meta.url);
const InspectorModuleSchema = Schema.Struct({
  inspectModuleFederationConfigSource: Schema.Opaque<typeof inspectModuleFederationConfigSource>()(
    Schema.Unknown.pipe(Schema.refine(Predicate.isFunction)),
  ),
});
const commonJs = Schema.decodeUnknownSync(InspectorModuleSchema)(
  loadCommonJs('@modern-js/app-tools-extensions/module-federation-config'),
);
const publishedEsm = Schema.decodeUnknownSync(InspectorModuleSchema)(
  loadCommonJs(
    path.resolve(
      path.dirname(loadCommonJs.resolve('@modern-js/app-tools-extensions/module-federation-config')),
      '../../esm/module-federation-config/inspect.mjs',
    ),
  ),
);
const implementations = [
  { inspect: inspectModuleFederationConfigSource, name: 'ESM' },
  { inspect: commonJs.inspectModuleFederationConfigSource, name: 'CommonJS' },
  { inspect: publishedEsm.inspectModuleFederationConfigSource, name: 'published ESM' },
];
const appRoot = fileURLToPath(new URL('../..', import.meta.url));
const actualConfigs = ['apps', 'verticals'].flatMap((root) =>
  readdirSync(path.join(appRoot, root), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(appRoot, root, entry.name, 'module-federation.config.ts'))
    .filter((config) => existsSync(config)),
);
const sdkImport = "import { resolveEffectTsrsCompiler } from '@modern-js/app-tools-extensions/config';";
const effectCompilerTag = 'effect-tsgo';
const fixture = (imports: string, declaration: string, compiler = 'compiler') => `
import { createModuleFederationConfig } from '@module-federation/modern-js-v3';
${imports}
${declaration}
export default createModuleFederationConfig({
  exposes: { './Page': './src/page.tsx' },
  dts: {
    generateTypes: { compilerInstance: ${compiler} },
    tsConfigPath: './tsconfig.mf-types.json',
  },
});
`;

for (const { inspect, name } of implementations) {
  const compilerKind = (source: string) =>
    inspect(source, 'verticals/fixture', 'module-federation.config.ts').dts.compilerInstance;

  it(`${name} recognizes the actual Property Leasing Rust compiler configuration`, () => {
    const source = readFileSync(
      new URL('../../verticals/property-leasing/module-federation.config.ts', import.meta.url),
      'utf-8',
    );
    // This is the existing inspection tag consumed by the MF archive validator, not an executable override.
    expect(compilerKind(source)).toBe(effectCompilerTag);
  });

  it(`${name} recognizes the compiler of every actual exposed app`, () => {
    let exposed = 0;
    for (const config of actualConfigs) {
      const observed = inspect(readFileSync(config, 'utf-8'), path.dirname(config), config);
      if (observed.exposes.length === 0) {
        continue;
      }
      expect(observed.dts.compilerInstance, config).toBe(effectCompilerTag);
      exposed += 1;
    }
    expect(exposed).toBeGreaterThan(0);
  });

  it(`${name} follows the public resolver import alias and renamed constant`, () => {
    expect(
      compilerKind(
        fixture(
          "import { resolveEffectTsrsCompiler as choose } from '@modern-js/app-tools-extensions/config';",
          'const chosenCompiler = choose({ from: import.meta.url }); const compiler = chosenCompiler;',
        ),
      ),
    ).toBe(effectCompilerTag);
  });

  it(`${name} retains the canonical legacy resolver and literal compiler contracts`, () => {
    expect(
      compilerKind(
        fixture(
          "import { resolveEffectTsgoCompiler } from '@modern-js/app-tools-extensions/config';",
          'const compiler = resolveEffectTsgoCompiler({ from: import.meta.url });',
        ),
      ),
    ).toBe(effectCompilerTag);
    expect(compilerKind(fixture('', '', "'effect-tsgo'"))).toBe(effectCompilerTag);
  });

  const rejected = [
    {
      name: 'a counterfeit resolver import',
      source: fixture(
        "import { resolveEffectTsrsCompiler } from './counterfeit';",
        'const compiler = resolveEffectTsrsCompiler({ from: import.meta.url });',
      ),
    },
    {
      name: 'a local function with the resolver name',
      source: fixture(
        '',
        "function resolveEffectTsrsCompiler() { return '/bin/tsc'; } const compiler = resolveEffectTsrsCompiler({ from: import.meta.url });",
      ),
    },
    {
      name: 'a counterfeit old magic variable name',
      source: fixture('', "const tsgoCompilerInstance = '/bin/tsc';", 'tsgoCompilerInstance'),
    },
    {
      name: 'a mutable compiler binding',
      source: fixture(sdkImport, 'let compiler = resolveEffectTsrsCompiler({ from: import.meta.url });'),
    },
    {
      name: 'a foreign compiler resolution origin',
      source: fixture(
        sdkImport,
        "const compiler = resolveEffectTsrsCompiler({ from: 'file:///foreign/package.json' });",
      ),
    },
    {
      name: 'a mutable argument object',
      source: fixture(
        sdkImport,
        'const options = { from: import.meta.url }; const compiler = resolveEffectTsrsCompiler(options);',
      ),
    },
    {
      name: 'cyclic compiler aliases',
      source: fixture(sdkImport, 'const compiler = other; const other = compiler;'),
    },
    {
      name: 'a different literal compiler',
      source: fixture('', '', "'tsc'"),
    },
  ];
  for (const control of rejected) {
    it(`${name} refuses ${control.name}`, () => {
      expect(compilerKind(control.source)).not.toBe(effectCompilerTag);
    });
  }
}
