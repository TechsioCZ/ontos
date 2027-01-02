import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'demo.merchandise.page-homepage-sections.read',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'merchandise', level: 'basic' },
    risk: 'routine',
    selectors: [],
  },
  canonicalPath: '/prodej/sekce-homepage',
  descriptionKey: 'merchandise.pages.homepageSections.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'demo.merchandise.page.homepage-sections',
    moduleKey: 'demo.merchandise',
    role: 'page',
  }),
  id: 'merchandise-homepage-sections',
  indexable: false,
  localisedPaths: {
    cs: '/prodej/sekce-homepage',
    en: '/prodej/sekce-homepage',
  },
  mfBoundaryId: 'verticalMerchandise',
  moduleId: 'demo.merchandise',
  namespace: 'merchandise',
  ownerAppId: 'merchandise',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'merchandise.pages.homepageSections.title',
});

export default routeMeta;
export { routeMeta };
