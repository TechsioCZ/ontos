import { expect, it } from 'effect-rstest';

import { installOwnerSsrUiKitFallback } from '../../module-federation.owner-ssr.ts';

const button = '@techsio/ui-kit/atoms/button';
const kit = {
  modules: [{ file: '/installed/ui-kit/dist/atoms/button.js', request: button }],
  version: '0.73.1',
};
const remoteConsumer = (version: string) => ({
  import: false,
  requiredVersion: version,
  singleton: true,
  strictVersion: true,
  treeShaking: false,
});

const fixture = (target: string, version: string) => {
  const shared = { [button]: remoteConsumer(version), react: { singleton: true } };
  const initial = { shared };
  const amended: unknown[][] = [];
  const chain = {
    get: () => target,
    plugin: (name: string) => {
      expect(name).toBe('plugin-module-federation-server');
      return {
        tap(update: (args: unknown[]) => unknown[]) {
          amended.push(update([initial]));
        },
      };
    },
    plugins: { has: (name: string) => name === 'plugin-module-federation-server' },
  };
  return { chain, initial, result: () => amended[0] ?? [initial] };
};

it('supplies the exact Kit module to the standalone owner renderer without relaxing its singleton', () => {
  const test = fixture('async-node', kit.version);
  installOwnerSsrUiKitFallback(test.chain, kit);
  expect(test.result()).toEqual([
    {
      shared: {
        [button]: { ...remoteConsumer(kit.version), import: kit.modules[0]?.file, version: kit.version },
        react: { singleton: true },
      },
    },
  ]);
  expect(test.initial.shared[button]).toEqual(remoteConsumer(kit.version));
});

it('does not ship a UI kit fallback in a browser build', () => {
  const test = fixture('web', kit.version);
  installOwnerSsrUiKitFallback(test.chain, kit);
  expect(test.result()).toEqual([test.initial]);
});

it('does not replace a declared shared version with a different installed version', () => {
  const test = fixture('async-node', '0.73.0');
  installOwnerSsrUiKitFallback(test.chain, kit);
  expect(test.result()).toEqual([test.initial]);
});
