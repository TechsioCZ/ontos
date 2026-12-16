import type { DeploymentFixture } from './fixtures.ts';

/*
 * The deployment profile of each storefront deployment of the composed world: what the application states about itself
 * when it starts (`ONTOS_STOREFRONT_DEPLOYMENT_PROFILE`), built from the fixture and from what the seeded world holds.
 * The foundation's own schema decides whether a profile is valid; a unit test decodes every profile built here with it,
 * so a profile this file cannot build correctly fails before a deployment ever starts.
 */

/** What the world seeded for one deployment: the Registry's application, its Tenant and the Market it reads. */
export interface DeploymentIdentity {
  readonly applicationUuid: string;
  readonly marketId: string;
  readonly sellingLegalEntityId: string;
  readonly tenantId: string;
}

/** Where the deployment reaches the Storefront API edge and the Shell's token endpoint, both on loopback. */
export interface DeploymentEndpoints {
  /** The edge's base URL below which `/storefront/v1/...` is served, e.g. `http://localhost:41234/commerce-storefront-api-api`. */
  readonly apiBaseUrl: string;
  readonly tokenUrl: string;
}

const catalogLocaleOf = { cs: 'cs-CZ', en: 'en-US', sk: 'sk-SK' } as const;

/** The Content use a Tenant A deployment reads on its homepage; Tenant B publishes no Content. */
export const HOMEPAGE_USE_KEY = 'about-us';
/** The use every Tenant A homepage reads for the storefront application that serves it. */
export const SCOPED_NOTICE_USE_KEY = 'shop-notice';
/** An optional block every Tenant A Product page reads and no text is selected for: its absence breaks no page. */
export const PRODUCT_NOTE_USE_KEY = 'product-note';
/** The use the path-language homepage places a Content collection in: a collection is placed, never routed. */
export const COLLECTION_USE_KEY = 'featured-collection';
/** The sales Channel every deployment of the run states. */
export const DEPLOYMENT_CHANNEL = 'B2C';

export const routesOf = (fixture: DeploymentFixture) =>
  fixture.languages.map(({ language, preferredHost, urlSegment }) => {
    const entry = {
      catalogLocale: catalogLocaleOf[language],
      language,
      namespaces: {
        content: `${language}-content`,
        product: `${language}-product`,
        productCategory: `${language}-category`,
      },
      preferredHost,
    };
    // A language that has a path segment states it; one that has none leaves the property out.
    return urlSegment === undefined ? entry : { ...entry, urlSegment };
  });

/**
 * What the homepage of a Tenant A deployment places: the storefront's own notice beside one Tenant text, which on the
 * path-language deployment is a collection. A page fits its call budget with two uses, so it takes that one's place.
 */
const homepageUsesOf = ({ appId, id, tenant }: DeploymentFixture) =>
  tenant === 'A'
    ? [
        { scope: { kind: 'TENANT' }, useKey: id === 'dep-paths' ? COLLECTION_USE_KEY : HOMEPAGE_USE_KEY },
        {
          scope: { channel: DEPLOYMENT_CHANNEL, kind: 'STOREFRONT', storefrontAppId: appId },
          useKey: SCOPED_NOTICE_USE_KEY,
        },
      ]
    : [];

/**
 * The profile of a deployment as a JSON-encodable value. The origin of every approved host is `https`: the profile admits
 * `http` origins only for `localhost` and `127.0.0.1`, never for a `*.localhost` name, so the deployment states the origin
 * a browser would send once it is served over TLS. The local server is plain http; no scenario sends a state-changing
 * request through the browser origin check until that is solved (see the evidence of the harness).
 */
export const deploymentProfileOf = (
  fixture: DeploymentFixture,
  identity: DeploymentIdentity,
  endpoints: DeploymentEndpoints,
) => {
  const profile = {
    application: {
      storefrontAppId: fixture.appId,
      storefrontApplicationId: identity.applicationUuid,
      tenantId: identity.tenantId,
    },
    approvedHosts: fixture.hosts.map((host) => ({ host, origin: `https://${host}` })),
    contentUses: {
      homepage: homepageUsesOf(fixture),
      product: fixture.tenant === 'A' ? [{ scope: { kind: 'TENANT' }, useKey: PRODUCT_NOTE_USE_KEY }] : [],
    },
    d24: {
      apiBaseUrl: endpoints.apiBaseUrl,
      channel: DEPLOYMENT_CHANNEL,
      marketId: identity.marketId,
      sellingLegalEntityId: identity.sellingLegalEntityId,
      tokenUrl: endpoints.tokenUrl,
    },
    ingress: { hostSource: 'HOST' },
    languages: routesOf(fixture),
    profileVersion: 1,
    queryClasses: {
      measurementParameters: ['gclid', 'fbclid'],
      measurementPrefixes: ['utm_'],
      variantParameter: 'variant',
    },
    reservedPaths: ['/health'],
  };
  const [first] = fixture.languages;
  // A profile of one language has no default to choose; a profile of several names the first.
  return fixture.languages.length > 1 && first !== undefined
    ? { ...profile, defaultLanguage: first.language }
    : profile;
};
