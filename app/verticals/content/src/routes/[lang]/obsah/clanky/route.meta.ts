import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';
import { defineRouteMeta } from '@app/core-runtime/route-meta';

const routeMeta = defineRouteMeta({
  accessDeclaration: {
    key: 'commerce.content.articles.view',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'content', level: 'basic' },
    risk: 'routine',
    selectors: [],
  },
  canonicalPath: '/obsah/clanky',
  descriptionKey: 'content.pages.articles.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'commerce.content.page.articles',
    moduleKey: 'commerce.content',
    role: 'page',
  }),
  id: 'content-articles',
  indexable: false,
  localisedPaths: {
    cs: '/obsah/clanky',
    en: '/obsah/clanky',
  },
  mfBoundaryId: 'verticalContent',
  moduleId: 'commerce.content',
  namespace: 'content',
  ownerAppId: 'content',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'content.pages.articles.title',
});

export default routeMeta;
export { routeMeta };
