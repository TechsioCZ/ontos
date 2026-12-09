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
    needed:
      'A governed way to put the seeded Products on the storefront for the market (Assortment rule + applicability binding with a published Catalog selection) that a run can drive end to end; the Assortment action clients exist but need Catalog selection evidence the harness cannot obtain through a published read.',
    owner: 'assortment + catalog',
    status: 'missing',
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
  searchProjectionWork: {
    entrypoint: 'commerce-search request-search-projection-work + search-projection-status',
    owner: 'commerce-search',
    status: 'present',
  },
  secondLegalEntity: {
    needed:
      'A governed entrypoint that adds a second Legal Entity to the local Tenant; without it the company-scoped "not visible in the other company" checks are Blocked.',
    owner: 'core-runtime (identity)',
    status: 'missing',
  },
  staffSearch: {
    entrypoint: 'POST /shell-super-app-api/shell/search (OntosSearchReadInputSchema)',
    owner: 'shell-super-app (ontos-search)',
    status: 'present',
  },
  staffUserProvisioning: {
    needed:
      'A governed development entrypoint that creates further staff humans (Better Auth user + Principal + staff binding + Tenant membership); only the fixed demo@test.com owner exists locally. Until then the harness signs in as staff accounts named in --staff-accounts.',
    owner: 'core-runtime (identity) + shell-super-app (auth)',
    status: 'missing',
  },
  storefrontApplication: {
    needed:
      'A published HTTP action client for commerce.storefront-registry.register-storefront-application (the Action is registered in verticals/storefront-registry/vertical.registration.ts; only the client-binding actions have generated clients), so a run can register its storefront application through the owner.',
    owner: 'storefront-registry',
    status: 'missing',
  },
  storefrontClientToken: {
    entrypoint: 'POST /shell-super-app-api/auth/oauth2/token (client credentials of a registered Storefront Client)',
    owner: 'shell-super-app',
    status: 'present',
  },
  storefrontSearchEdge: {
    needed:
      'A published public HttpApi group (paths) for search.list / search.full / search.suggestions in @app/commerce-storefront-api-contracts/search mounted by the commerce-storefront-api edge; the handlers exist (api/ingress/search-discovery.ts) but no route is mounted. Until then pass the paths with --storefront-*-path.',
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
