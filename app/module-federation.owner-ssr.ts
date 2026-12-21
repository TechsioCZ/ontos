import { resolveUiKitShare } from './module-federation.shared.ts';
import type { UiKitShare } from './module-federation.shared.ts';

const serverFederation = 'plugin-module-federation-server';

interface OwnerSsrBundlerChain {
  get(key: string): unknown;
  readonly plugins: { has(name: string): boolean };
  plugin(name: string): { tap(update: (args: unknown[]) => unknown[]): unknown };
}

interface OwnerSsrModernApi {
  modifyBundlerChain(update: (chain: OwnerSsrBundlerChain) => void): unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The browser remote must keep consuming the Shell's Kit. A standalone Node renderer
 * has no Shell share scope, so a failed loadShare needs its own pinned local getter.
 */
export const installOwnerSsrUiKitFallback = (chain: OwnerSsrBundlerChain, installedKit: UiKitShare): void => {
  if (chain.get('target') !== 'async-node') {
    return;
  }
  if (!chain.plugins.has(serverFederation)) {
    throw new Error('The owner SSR Module Federation plugin was not registered');
  }

  chain.plugin(serverFederation).tap(([configuration, ...rest]) => {
    if (!isRecord(configuration) || !isRecord(configuration['shared'])) {
      throw new Error('The owner SSR Module Federation shared configuration was not supplied');
    }
    const shared = { ...configuration['shared'] };
    for (const { file, request } of installedKit.modules) {
      const current = shared[request];
      // Never replace a supplied import or change a dependency's exact version or singleton policy.
      if (
        isRecord(current) &&
        current['import'] === false &&
        current['singleton'] === true &&
        current['strictVersion'] === true &&
        current['requiredVersion'] === installedKit.version
      ) {
        shared[request] = { ...current, import: file, version: installedKit.version };
      }
    }
    return [{ ...configuration, shared }, ...rest];
  });
};

export const ownerSsrUiKitFallback = (from: string) => ({
  name: 'ontos:owner-ssr-ui-kit-fallback',
  pre: ['@modern-js/plugin-module-federation-ssr'],
  setup(api: OwnerSsrModernApi) {
    const installedKit = resolveUiKitShare(from);
    api.modifyBundlerChain((chain) => installOwnerSsrUiKitFallback(chain, installedKit));
  },
});
