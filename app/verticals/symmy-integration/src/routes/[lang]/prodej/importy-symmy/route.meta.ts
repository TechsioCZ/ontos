import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'integration.symmy.imports.view',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'integrations', level: 'basic' },
    risk: 'sensitive',
    selectors: [],
  },
  canonicalPath: '/prodej/importy-symmy',
  descriptionKey: 'symmy-integration.pages.imports.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'integration.symmy.page.imports',
    moduleKey: 'integration.symmy',
    role: 'page',
  }),
  id: 'symmy-integration-imports',
  indexable: false,
  localisedPaths: {
    cs: '/prodej/importy-symmy',
    en: '/prodej/importy-symmy',
  },
  mfBoundaryId: 'verticalSymmyIntegration',
  moduleId: 'integration.symmy',
  namespace: 'symmy-integration',
  ownerAppId: 'symmy-integration',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'symmy-integration.pages.imports.title',
});

export default routeMeta;
export { routeMeta };
