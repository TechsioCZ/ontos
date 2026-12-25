import { defineConfig, presetUltramodernWorkspace } from '@modern-js/ultramodern-app-tools';
import { bffPlugin } from '@modern-js/plugin-bff-build-extensions';
import { i18nPlugin } from '@modern-js/plugin-i18n';
import { tanstackRouterPlugin } from '@modern-js/plugin-tanstack';
import { moduleFederationPlugin } from '@module-federation/modern-js-v3';
import { UI_KIT_PACKAGE } from '../../module-federation.shared.ts';
import type { createSharedRuntimeConfig } from '../../module-federation.shared.ts';
import { SHARED_RUNTIME_IDENTITY } from '../../packages/core-runtime/src/db/database-identity-manifest.ts';
import { createWorkspaceModernConfig } from '../../packages/shared-contracts/tooling/modern-config.ts';

const appId = 'delivery';

const workspaceConfig = createWorkspaceModernConfig({
  appId,
  cloudflareHyperdrives: [SHARED_RUNTIME_IDENTITY.cloudflareHyperdrive],
  moduleUrl: import.meta.url,
});

export default defineConfig(
  presetUltramodernWorkspace(
    {
      ...workspaceConfig,
      bff: {
        effect: {
          entry: './api/index',
          openapi: { path: '/openapi.json' },
          strictEffectApproach: true,
        },
        prefix: '/delivery-api',
        runtimeFramework: 'effect',
      },
      plugins: [
        tanstackRouterPlugin(),
        i18nPlugin({
          backend: {
            enabled: true,
            loadPath: '/locales/{{lng}}/{{ns}}.json',
          },
          localeDetection: {
            fallbackLanguage: 'en',
            ignoreRedirectRoutes: [
              '/.well-known',
              '/@mf-types',
              '/assets',
              '/bundles',
              '/locales',
              '/mf-manifest.json',
              '/mf-stats.json',
              '/delivery-api',
              '/remoteEntry.js',
              '/robots.txt',
              '/site.webmanifest',
              '/sitemap.xml',
              '/static',
              '/zephyr-manifest.json',
            ],
            languages: ['en', 'cs'],
            localePathRedirect: true,
          },
          reactI18next: false,
        }),
        bffPlugin(),
        moduleFederationPlugin(),
      ],
      tools: {
        ...workspaceConfig.tools,
        bundlerChain(chain) {
          // Only the browser consumes Shell's kit. The owner renderer needs its own installed kit.
          const serverPlugin = 'plugin-module-federation-server';
          if (chain.plugins.has(serverPlugin)) {
            chain.plugin(serverPlugin).tap((args) =>
              args.map((config: { shared: ReturnType<typeof createSharedRuntimeConfig> }) => ({
                ...config,
                shared: Object.fromEntries(
                  Object.entries(config.shared).filter(([name]) => !name.startsWith(`${UI_KIT_PACKAGE}/`)),
                ),
              })),
            );
          }
        },
      },
    },
    { appId, from: import.meta.url },
  ),
);
