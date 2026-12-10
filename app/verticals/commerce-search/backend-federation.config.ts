import bffPackage from '@modern-js/plugin-bff/package.json' with { type: 'json' };
import federationPackage from '@module-federation/runtime/package.json' with { type: 'json' };
import { Schema } from 'effect';
import effectPackage from 'effect/package.json' with { type: 'json' };

const PackageVersionSchema = Schema.Struct({ version: Schema.String });
const bffVersion = Schema.decodeUnknownSync(PackageVersionSchema)(bffPackage).version;
const effectVersion = Schema.decodeUnknownSync(PackageVersionSchema)(effectPackage).version;
const federationRuntimeVersion = Schema.decodeUnknownSync(PackageVersionSchema)(federationPackage).version;

const moduleFederationConfig = {
  dts: false,
  exposes: {
    './effect-api': './api/effect-api.ts',
  },
  filename: 'backendRemoteEntry.cjs',
  library: { type: 'commonjs-module' },
  name: 'verticalCommerceSearchBackend',
  shared: {
    '@modern-js/plugin-bff': { requiredVersion: bffVersion, singleton: true, treeShaking: false },
    '@module-federation/runtime': { requiredVersion: federationRuntimeVersion, singleton: true, treeShaking: false },
    effect: { requiredVersion: effectVersion, singleton: true, treeShaking: false },
  },
};

export default moduleFederationConfig;
