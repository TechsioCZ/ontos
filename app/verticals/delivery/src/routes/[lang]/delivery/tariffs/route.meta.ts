import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'commerce.delivery.tariffs.view',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'tariffs', level: 'basic' },
    risk: 'sensitive',
    selectors: [],
  },
  canonicalPath: '/delivery/tariffs',
  descriptionKey: 'delivery.pages.tariffs.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'commerce.delivery.page.tariffs',
    moduleKey: 'commerce.delivery',
    role: 'page',
  }),
  id: 'delivery-tariffs',
  indexable: false,
  localisedPaths: {
    cs: '/delivery/tariffs',
    en: '/delivery/tariffs',
  },
  mfBoundaryId: 'verticalDelivery',
  moduleId: 'commerce.delivery',
  namespace: 'delivery',
  ownerAppId: 'delivery',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'delivery.pages.tariffs.title',
});

export default routeMeta;
export { routeMeta };
