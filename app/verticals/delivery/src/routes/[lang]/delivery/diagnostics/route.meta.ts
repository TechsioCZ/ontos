import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'commerce.delivery.diagnostics.view',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'diagnostics', level: 'basic' },
    risk: 'sensitive',
    selectors: [],
  },
  canonicalPath: '/delivery/diagnostics',
  descriptionKey: 'delivery.pages.diagnostics.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'commerce.delivery.page.diagnostics',
    moduleKey: 'commerce.delivery',
    role: 'page',
  }),
  id: 'delivery-diagnostics',
  indexable: false,
  localisedPaths: {
    cs: '/delivery/diagnostics',
    en: '/delivery/diagnostics',
  },
  mfBoundaryId: 'verticalDelivery',
  moduleId: 'commerce.delivery',
  namespace: 'delivery',
  ownerAppId: 'delivery',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'delivery.pages.diagnostics.title',
});

export default routeMeta;
export { routeMeta };
