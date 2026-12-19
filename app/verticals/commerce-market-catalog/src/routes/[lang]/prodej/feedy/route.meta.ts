import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'commerce.market-catalog.feeds.read',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'markets', level: 'basic' },
    risk: 'sensitive',
    selectors: [],
  },
  canonicalPath: '/prodej/feedy',
  descriptionKey: 'commerce-market-catalog.pages.feeds.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'commerce.market-catalog.page.feeds',
    moduleKey: 'commerce.market-catalog',
    role: 'page',
  }),
  id: 'commerce-market-catalog-feeds',
  indexable: false,
  localisedPaths: {
    cs: '/prodej/feedy',
    en: '/prodej/feedy',
  },
  mfBoundaryId: 'verticalCommerceMarketCatalog',
  moduleId: 'commerce.market-catalog',
  namespace: 'commerce-market-catalog',
  ownerAppId: 'commerce-market-catalog',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'commerce-market-catalog.pages.feeds.title',
});

export default routeMeta;
export { routeMeta };
