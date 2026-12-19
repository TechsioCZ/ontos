import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'commerce.content.article-new.view',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'content', level: 'basic' },
    risk: 'routine',
    selectors: [],
  },
  canonicalPath: '/obsah/clanky/novy',
  descriptionKey: 'content.pages.articleEditor.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'commerce.content.page.article-new',
    moduleKey: 'commerce.content',
    role: 'page',
  }),
  id: 'content-article-new',
  indexable: false,
  localisedPaths: {
    cs: '/obsah/clanky/novy',
    en: '/obsah/clanky/novy',
  },
  mfBoundaryId: 'verticalContent',
  moduleId: 'commerce.content',
  namespace: 'content',
  ownerAppId: 'content',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'content.pages.articleEditor.newTitle',
});

export default routeMeta;
export { routeMeta };
