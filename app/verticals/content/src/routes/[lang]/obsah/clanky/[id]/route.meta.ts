import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'commerce.content.article-editor.view',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'content', level: 'basic' },
    risk: 'routine',
    selectors: [],
  },
  canonicalPath: '/obsah/clanky/:id',
  descriptionKey: 'content.pages.articleEditor.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'commerce.content.page.article-editor',
    moduleKey: 'commerce.content',
    role: 'page',
  }),
  id: 'content-article-editor',
  indexable: false,
  localisedPaths: {
    cs: '/obsah/clanky/:id',
    en: '/obsah/clanky/:id',
  },
  mfBoundaryId: 'verticalContent',
  moduleId: 'commerce.content',
  namespace: 'content',
  ownerAppId: 'content',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'content.pages.articleEditor.title',
});

export default routeMeta;
export { routeMeta };
