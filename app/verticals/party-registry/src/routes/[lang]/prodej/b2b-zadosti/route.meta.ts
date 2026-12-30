import { defineTenantModuleEntrypoint } from '@app/core-runtime/module-entrypoint';

const routeMeta = {
  canonicalPath: '/prodej/b2b-zadosti',
  descriptionKey: 'party-registry.pages.b2bRequests.description',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'party.registry.page.b2b-requests',
    moduleKey: 'party.registry',
    role: 'page',
  }),
  id: 'party-registry-b2b-requests',
  indexable: false,
  localisedPaths: {
    cs: '/prodej/b2b-zadosti',
    en: '/prodej/b2b-zadosti',
  },
  mfBoundaryId: 'verticalPartyRegistry',
  moduleId: 'party.registry',
  namespace: 'party-registry',
  ownerAppId: 'party-registry',
  public: false,
  publicSurface: 'private-app-screen',
  titleKey: 'party-registry.pages.b2bRequests.title',
} as const;

export default routeMeta;
export { routeMeta };
