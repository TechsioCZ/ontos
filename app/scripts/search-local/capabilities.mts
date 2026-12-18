import { Struct } from 'effect';

/*
 * Every owner capability the harness depends on, with where main publishes it. `missing` names a capability the
 * harness needs and main does not publish as a governed entrypoint today; the step that needs it ends in
 * `CapabilityMissing` with this key, and the README lists the same set. Nothing here is worked around: no SQL, no
 * hand-written relationship, no private owner source.
 */

export interface PresentCapability {
  readonly entrypoint: string;
  readonly owner: string;
  readonly status: 'present';
}

export interface MissingCapability {
  readonly needed: string;
  readonly owner: string;
  readonly status: 'missing';
}

export type HarnessCapability = MissingCapability | PresentCapability;

export const SEARCH_LOCAL_CAPABILITIES = {
  accessAdministration: {
    entrypoint: '/shell-super-app-api/shell/access/{roles,people}/* (apps/shell-super-app/shared/access-admin-api.ts)',
    owner: 'shell-super-app',
    status: 'present',
  },
  assortmentPublication: {
    entrypoint:
      'catalog govern-variant-axes, confirm-variant-combination, update-product (ACTIVE), govern-discovery-authority; assortment create-rule (VISIBILITY ALLOW per Product) + create-applicability-binding (SHARED, B2C + market + storefront)',
    owner: 'assortment + catalog',
    status: 'present',
  },
  categories: {
    entrypoint: 'catalog create-product-category, add-product-category-assignment, rename-product-category',
    owner: 'catalog',
    status: 'present',
  },
  content: {
    entrypoint: 'content create-content, rename-content, create-variant, save-revision, publish-revision',
    owner: 'content',
    status: 'present',
  },
  freshTenant: {
    needed:
      'A development entrypoint that provisions a NEW Tenant with its Legal Entity and owner (local:initialize only reconciles the one fixed Local Tenant; stage:bootstrap-accounts is stage-only). The harness therefore isolates each run inside the Local Tenant by a run-unique token.',
    owner: 'core-runtime (install)',
    status: 'missing',
  },
  localInitialize: {
    entrypoint: 'pnpm local:initialize (scripts/initialize-local-development.mts)',
    owner: 'core-runtime',
    status: 'present',
  },
  markets: {
    entrypoint: 'commerce-market-catalog create-market, associate-storefront',
    owner: 'commerce-market-catalog',
    status: 'present',
  },
  moduleActivation: {
    needed:
      'A governed HTTP entrypoint for core.modules.change-tenant-module-state (the Action exists, no Shell route publishes it), so a run can activate catalog, projects, content, tax, price-group-catalog, storefront-registry, assortment and commerce-search for the Tenant; local:initialize activates only party-registry, commerce-market-catalog and commerce-customer-context.',
    owner: 'core-runtime (modules) + shell-super-app',
    status: 'missing',
  },
  moduleCredentials: {
    needed:
      'Module credentials locally: an owner holds a module key only when its host provisions one, so outside `mise run demo:up` every module-to-module call fails closed (the Commerce Search worker and storefront reads calling Assortment and Customer Context, the edge delegating to Search). The platform provisions them itself (docs/architecture/DEPLOYMENT.md "Module credentials and bindings"): the local demo runs scripts/zerops/provision-module-credentials.mts issue-installed once its composition is published and hands each calling owner its key on file descriptor 3, and the Shell derives the bindings from that attested enrolment. No module key comes from the environment, so the harness itself holds none.',
    owner: 'shell-super-app (gateway) + local demo host',
    status: 'missing',
  },
  parties: { entrypoint: 'party-registry createParty / updateParty', owner: 'party-registry', status: 'present' },
  paymentTerms: {
    entrypoint: 'payment-term-catalog create-payment-term',
    owner: 'payment-term-catalog',
    status: 'present',
  },
  priceGroups: {
    entrypoint: 'price-group-catalog create-price-group',
    owner: 'price-group-catalog',
    status: 'present',
  },
  products: {
    entrypoint:
      'catalog create-product, create-variant, set-{product,variant}-localized-facts, assign-sku, rename-sku, confirm-gtin, correct-gtin',
    owner: 'catalog',
    status: 'present',
  },
  projects: { entrypoint: 'projects create-project, update-project', owner: 'projects', status: 'present' },
  searchProjectionRequester: {
    needed:
      "An integration Principal bound to the commerce.search.discovery-projection workload with a managed API key, the only caller request-search-projection-work admits (Core has no governed writer of an integration Principal's workload binding outside stage bootstrap and local:initialize). Pass its key as SEARCH_LOCAL_PROJECTION_API_KEY.",
    owner: 'core-runtime (identity) + commerce-search',
    status: 'missing',
  },
  searchProjectionWork: {
    entrypoint: 'commerce-search request-search-projection-work + search-projection-status',
    owner: 'commerce-search',
    status: 'present',
  },
  staffSearch: {
    entrypoint: 'POST /shell-super-app-api/shell/search (OntosSearchReadInputSchema)',
    owner: 'shell-super-app (ontos-search)',
    status: 'present',
  },
  storefrontApplication: {
    entrypoint:
      'storefront-registry register-storefront-application + register-storefront-client-binding; commerce-market-catalog associate-storefront',
    owner: 'storefront-registry',
    status: 'present',
  },
  storefrontClientToken: {
    entrypoint: 'POST /shell-super-app-api/auth/oauth2/token (client credentials of a registered Storefront Client)',
    owner: 'shell-super-app',
    status: 'present',
  },
  storefrontSearchEdge: {
    needed:
      "A mounted public route group for search.list / search.full / search.suggestions on the commerce-storefront-api edge (the handlers exist in api/ingress/search-discovery.ts; the routes wait for the REST rework). Until then the harness calls Commerce Search's own storefront reads directly, delegated exactly as the edge delegates.",
    owner: 'commerce-storefront-api',
    status: 'missing',
  },
  taxRules: { entrypoint: 'tax create-tax-rule', owner: 'tax', status: 'present' },
  teamCreation: {
    needed:
      'A governed entrypoint that creates an access Team (access administration publishes only setAccessTeamMembership over existing Teams); without a Team the team-scoped checks are Blocked.',
    owner: 'core-runtime (access) + shell-super-app (access admin)',
    status: 'missing',
  },
} as const satisfies Record<string, HarnessCapability>;

export type SearchLocalCapabilityKey = keyof typeof SEARCH_LOCAL_CAPABILITIES;

export const missingCapabilities = (): readonly (readonly [SearchLocalCapabilityKey, MissingCapability])[] =>
  Struct.keys(SEARCH_LOCAL_CAPABILITIES).flatMap((key) => {
    const capability: HarnessCapability = SEARCH_LOCAL_CAPABILITIES[key];
    return capability.status === 'missing' ? [[key, capability] as const] : [];
  });

/** The owner and the stated need of a missing capability, for a `CapabilityMissing` outcome. */
export const missingCapability = (key: SearchLocalCapabilityKey) => {
  const capability: HarnessCapability = SEARCH_LOCAL_CAPABILITIES[key];
  return {
    capability: `${key}: ${capability.status === 'missing' ? capability.needed : capability.entrypoint}`,
    owner: capability.owner,
  };
};
