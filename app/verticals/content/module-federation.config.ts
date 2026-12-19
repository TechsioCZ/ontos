import { createRequire } from 'node:module';

import { resolveEffectTsrsCompiler } from '@modern-js/app-tools-extensions/config';
import { createModuleFederationConfig } from '@module-federation/modern-js-v3';
import {
  decodeUnknownSync as decodePackageVersion,
  String as PackageVersionString,
  Struct as PackageVersionStruct,
} from 'effect/Schema';

import { createSharedRuntimeConfig, resolveUiKitShare } from '../../module-federation.shared.ts';
import { dependencies } from './package.json';

const require = createRequire(import.meta.url);
const PackageVersionSchema = PackageVersionStruct({ version: PackageVersionString });
const packageVersion = (specifier: string): string =>
  decodePackageVersion(PackageVersionSchema)(require(specifier)).version;
const i18nVersion = packageVersion('@modern-js/plugin-i18n/package.json');
const runtimeVersion = packageVersion('@modern-js/runtime/package.json');
const reactVersion = packageVersion('react/package.json');
const reactDomVersion = packageVersion('react-dom/package.json');

// UltraModern .17's source inspector recognizes this binding by name; its executable is tsrs.
const tsgoCompilerInstance = resolveEffectTsrsCompiler({ from: import.meta.url });

const uiKit = resolveUiKitShare(import.meta.url);

const moduleFederationConfig: Parameters<typeof createModuleFederationConfig>[0] = createModuleFederationConfig({
  bridge: {
    enableBridgeRouter: false,
  },
  dts: {
    displayErrorInTerminal: true,
    generateTypes: {
      compilerInstance: tsgoCompilerInstance,
    },
    tsConfigPath: './tsconfig.mf-types.json',
  },
  exposes: {
    './PageArticleEditor': './src/routes/[lang]/obsah/clanky/[id]/page.tsx',
    './PageArticleNew': './src/routes/[lang]/obsah/clanky/novy/page.tsx',
    './PageArticles': './src/routes/[lang]/obsah/clanky/page.tsx',
    './PageSystem': './src/routes/[lang]/obsah/stranky/page.tsx',
    './PageSystemEditor': './src/routes/[lang]/obsah/stranky/[id]/page.tsx',
    './PageSystemNew': './src/routes/[lang]/obsah/stranky/nova/page.tsx',
    './Route': './src/federation-entry.tsx',
  },
  filename: 'remoteEntry.js',
  name: 'verticalContent',
  shared: createSharedRuntimeConfig(
    {
      '@modern-js/plugin-i18n/runtime': i18nVersion,
      '@modern-js/runtime': runtimeVersion,
      '@tanstack/react-router': dependencies['@tanstack/react-router'],
      react: reactVersion,
      'react-dom': reactDomVersion,
    },
    { role: 'remote', uiKit },
  ),
});

export default moduleFederationConfig;
