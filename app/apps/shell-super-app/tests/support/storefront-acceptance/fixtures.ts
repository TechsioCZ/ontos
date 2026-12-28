import { Schema } from 'effect';

/*
 * The composed world's fixtures as data: what exists in it, under which id, and which host reaches it. A scenario names
 * the ids it reads; `world.ts` builds exactly this catalog through the owners' own contracts, and the registry's unit
 * test fails a scenario that names an id this file does not declare.
 *
 * Hosts are distinct `*.localhost` names per deployment, never `127.0.0.1` and never a name with a port: a
 * NormalizedHost drops the port, and `127.0.0.1` is not a NormalizedHost, so two deployments would otherwise both end up
 * on the host `localhost`.
 */

const depMultiId = 'dep-multi';
const depPathsId = 'dep-paths';
const depSingleId = 'dep-single';
export const DeploymentFixtureIdSchema = Schema.Literals([depMultiId, depPathsId, depSingleId]);
export type DeploymentFixtureId = typeof DeploymentFixtureIdSchema.Type;

export interface DeploymentFixture {
  /** The Storefront Application id the Registry holds for the deployment. */
  readonly appId: string;
  readonly hosts: readonly string[];
  readonly id: DeploymentFixtureId;
  readonly languages: readonly {
    readonly language: 'cs' | 'en' | 'sk';
    readonly preferredHost: string;
    /** Absent for the one language of an explicit single-language application, whose paths carry no prefix. */
    readonly urlSegment?: string;
  }[];
  /** `A` is the Tenant whose Catalog and Content the world seeds; `B` is the foreign Tenant. */
  readonly tenant: 'A' | 'B';
}

export const shopCz = 'shop-cz';
const shopCsHost = 'shop-cs.localhost';
const shopSkHost = 'shop-sk.localhost';
const shopEnHost = 'shop-en.localhost';
const otherTenantHost = 'other-tenant.localhost';

const multiDeployment: DeploymentFixture = {
  appId: shopCz,
  hosts: [shopCsHost, shopSkHost],
  id: depMultiId,
  languages: [
    { language: 'cs', preferredHost: shopCsHost, urlSegment: 'cs' },
    { language: 'sk', preferredHost: shopSkHost, urlSegment: 'sk' },
  ],
  tenant: 'A',
};

const pathsDeployment: DeploymentFixture = {
  appId: 'shop-paths',
  hosts: [shopEnHost],
  id: depPathsId,
  languages: [
    { language: 'cs', preferredHost: shopEnHost, urlSegment: 'cs' },
    { language: 'en', preferredHost: shopEnHost, urlSegment: 'en' },
  ],
  tenant: 'A',
};

const singleDeployment: DeploymentFixture = {
  appId: 'shop-sk',
  hosts: [otherTenantHost],
  id: depSingleId,
  languages: [{ language: 'cs', preferredHost: otherTenantHost }],
  tenant: 'B',
};

export const deploymentFixtures: readonly DeploymentFixture[] = [multiDeployment, pathsDeployment, singleDeployment];

/** The deployment of an id: every id has exactly one. */
export const deploymentOf = {
  [depMultiId]: multiDeployment,
  [depPathsId]: pathsDeployment,
  [depSingleId]: singleDeployment,
} satisfies Record<DeploymentFixtureId, DeploymentFixture>;

/** The fixture ids a scenario may name, by the name scenarios use for them. */
export const fixture = {
  assortmentGuestVisible: 'assortment-guest-visible',
  assortmentHiddenProduct: 'assortment-hidden-product',
  categoriesTwo: 'categories-two',
  clientRevoked: 'client-revoked',
  contentDraft: 'content-draft',
  contentMissingLanguage: 'content-missing-language',
  contentPublished: 'content-published',
  contentWithdrawn: 'content-withdrawn',
  depMulti: depMultiId,
  depPaths: depPathsId,
  depSingle: depSingleId,
  hostsCsSkEn: 'hosts-cs-sk-en',
  ownerOutage: 'owner-outage',
  productNoUnit: 'product-no-unit',
  productRetiredVariant: 'product-retired-variant',
  productSecond: 'product-second',
  productV1V2: 'product-v1-v2',
  signedInCustomer: 'signed-in-customer',
  tenants: 'tenants',
  urlConsumer: 'url-consumer',
} as const;
export const fixtureIds: readonly string[] = Object.values(fixture);

/** Whether a host is one the world admits, in the one spelling the profile takes: lower case, no port. */
export const isLocalHostName = (host: string): boolean =>
  /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.localhost$/u.test(host);

/**
 * Seeds the world makes with SQL because the owner publishes no operation for them that the world can call, or because the
 * read has no operation at all. Each is a stand-in: a composed PASS that reads one of the fixtures below rests on it,
 * and its report row says so. `fixtures` names the scenario fixtures that depend on the seed.
 */
export interface SubstitutedSeed {
  /** What the seed does, with the exact tables it touches. */
  readonly description: string;
  /** The scenario fixtures whose world rests on the seed. */
  readonly fixtures: readonly string[];
  /** Why no owner operation is used instead. */
  readonly why: string;
}

const everyDeployment = [fixture.depMulti, fixture.depPaths, fixture.depSingle, fixture.tenants, fixture.hostsCsSkEn];
const everyProduct = [
  ...everyDeployment,
  fixture.assortmentGuestVisible,
  fixture.assortmentHiddenProduct,
  fixture.categoriesTwo,
  fixture.productSecond,
  fixture.productV1V2,
];

export const substitutedSeeds = {
  'assortment-policy-fixture': {
    description:
      'the ALLOW and DENY policy of each Tenant is written by an Assortment test fixture straight into the owner persistence over the administrative connection (commerce-storefront-products.ts)',
    fixtures: everyProduct,
    why: 'No Assortment Action publishes a policy the world can call; Assortment reads and evaluates the policy with its own code, but no owner Action accepted it',
  },
  'catalog-and-core-reads': {
    description:
      'SQL reads of catalog.product_variants (the ACTIVE Variants of a Product), catalog.product_category_assignments (the Category of a Product) and core.legal_entities (the company of Tenant B)',
    fixtures: [fixture.productV1V2, fixture.categoriesTwo, fixture.tenants],
    why: 'The Storefront API lists no Variant ids outside a Product detail and publishes no Category read at all (#451, #700, #1422); the seeds are read back by SQL to name them',
  },
  'catalog-category-assignment-sql': {
    description:
      'the row E1-05 inserts a second Category assignment of one Product into catalog.product_category_assignments',
    fixtures: [fixture.categoriesTwo],
    why: 'No Catalog Action is driven by the world, and the seeded Products are each in one Category',
  },
  'catalog-products-fixture': {
    description:
      'the Products, their Variants and their names in each language come from Catalog test fixture producers with the staff writers stubbed (commerce-storefront-products.ts)',
    fixtures: everyProduct,
    why: 'The world drives no Catalog staff Action; Catalog reads them with its own code, but no owner Action accepted them',
  },
  'catalog-variant-retirement-sql': {
    description:
      'the world retires one Variant of one Product in catalog.product_variants (world.ts), so that the link of a retired Variant can be asked for',
    fixtures: [fixture.productRetiredVariant],
    why: 'No Catalog Action is driven by the world',
  },
  'market-catalog-sql': {
    description:
      'seedMarket (commerce-storefront-world.ts) inserts into commerce_market_catalog.markets, market_definition_revisions, market_lifecycle_periods, storefront_associations, storefront_association_revisions and market_catalog_completeness_generations',
    fixtures: [...everyDeployment, fixture.assortmentGuestVisible, fixture.productV1V2],
    why: "The Market Catalog Actions (create-market, activate-market, associate-storefront) validate the storefront evidence between owners and are not driven by the world; the existing D24 helper writes the rows directly. A world started with `seedByActions` creates the Market and its association through them as the Tenant's staff instead (owner-seeds.ts)",
  },
  'portal-customer-and-price-sql': {
    description:
      'the signed-in customer (commerce_auth, core.principals, its Retail profile and grants) and the Current price with its currency policy are written by the D24 world helpers and Pricing test fixtures (commerce-storefront-customer.ts, commerce-storefront-price.ts)',
    fixtures: [fixture.signedInCustomer],
    why: 'No Action of the world registers a customer or publishes a price; sign-in, the price decision and the profile read are the owners own code',
  },
  'principals-and-bindings-sql': {
    description:
      'SQL inserts of the Principals, their auth and workload bindings, the module activations and the trust grants (commerce-storefront-world.ts)',
    fixtures: [...everyDeployment, fixture.clientRevoked],
    why: 'The platform Actions that provision them are not driven by the world',
  },
  'registry-application-read': {
    description:
      'SQL read of storefront_registry.storefront_applications for the Registry id of the application of Tenant B (the world does not return it)',
    fixtures: [fixture.depSingle, fixture.tenants],
    why: 'The profile of a deployment states the Registry id of its application; the world returns it only for Tenant A, and the Registry read needs a staff Principal the world does not hold for Tenant B',
  },
  'registry-sql': {
    description:
      'seedStorefront (commerce-storefront-world.ts) inserts into storefront_registry.storefront_applications, storefront_application_revisions, storefront_client_bindings, storefront_client_binding_revisions and storefront_registry_generations',
    fixtures: [...everyDeployment, fixture.clientRevoked],
    why: "The Registry Actions (register-storefront-application, register-storefront-client-binding) are not driven by the world; the existing D24 helper writes the rows directly. A world started with `seedByActions` registers the application and its client binding through them as the Tenant's staff instead (owner-seeds.ts); the acceptance and browser worlds still seed by SQL",
  },
  'shell-doubles': {
    description:
      'the Shell of the world runs with an authentication service double and a fixture Application Composition snapshot (commerce-storefront-world.ts)',
    fixtures: [...everyDeployment, fixture.clientRevoked],
    why: 'The composed world has no identity provider and no released Composition',
  },
} satisfies Record<string, SubstitutedSeed>;

/** The substituted seeds a scenario's world rests on, by the fixtures the scenario reads. */
export const substitutionsOfFixtures = (fixtures: readonly string[]): readonly string[] => {
  const read = new Set(fixtures);
  return Object.entries(substitutedSeeds)
    .filter(([, seed]) => seed.fixtures.some((name) => read.has(name)))
    .map(([key]) => key);
};
