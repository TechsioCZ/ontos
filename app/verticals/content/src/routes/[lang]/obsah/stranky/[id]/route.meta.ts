import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'commerce.content.system-editor.view',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'content', level: 'basic' },
    risk: 'routine',
    selectors: [],
  },
  canonicalPath: '/obsah/stranky/:id',
  descriptionKey: 'content.pages.system.editor.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'commerce.content.page.system-editor',
    moduleKey: 'commerce.content',
    role: 'page',
  }),
  id: 'content-system-editor',
  indexable: false,
  localisedPaths: {
    cs: '/obsah/stranky/:id',
    en: '/obsah/stranky/:id',
  },
  mfBoundaryId: 'verticalContent',
  moduleId: 'commerce.content',
  namespace: 'content',
  ownerAppId: 'content',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'content.pages.system.editor.title',
});

export default routeMeta;
export { routeMeta };
