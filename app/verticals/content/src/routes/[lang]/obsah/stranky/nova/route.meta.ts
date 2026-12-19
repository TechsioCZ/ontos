import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'commerce.content.system-new.view',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'content', level: 'basic' },
    risk: 'routine',
    selectors: [],
  },
  canonicalPath: '/obsah/stranky/nova',
  descriptionKey: 'content.pages.system.editor.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'commerce.content.page.system-new',
    moduleKey: 'commerce.content',
    role: 'page',
  }),
  id: 'content-system-new',
  indexable: false,
  localisedPaths: {
    cs: '/obsah/stranky/nova',
    en: '/obsah/stranky/nova',
  },
  mfBoundaryId: 'verticalContent',
  moduleId: 'commerce.content',
  namespace: 'content',
  ownerAppId: 'content',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'content.pages.system.editor.newTitle',
});

export default routeMeta;
export { routeMeta };
