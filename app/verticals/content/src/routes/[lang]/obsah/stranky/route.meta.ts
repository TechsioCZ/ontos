import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'commerce.content.system.view',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'content', level: 'basic' },
    risk: 'routine',
    selectors: [],
  },
  canonicalPath: '/obsah/stranky',
  descriptionKey: 'content.pages.system.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'commerce.content.page.system',
    moduleKey: 'commerce.content',
    role: 'page',
  }),
  id: 'content-system',
  indexable: false,
  localisedPaths: {
    cs: '/obsah/stranky',
    en: '/obsah/stranky',
  },
  mfBoundaryId: 'verticalContent',
  moduleId: 'commerce.content',
  namespace: 'content',
  ownerAppId: 'content',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'content.pages.system.title',
});

export default routeMeta;
export { routeMeta };
