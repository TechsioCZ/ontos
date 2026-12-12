import { cleanup, screen, within } from '@testing-library/react';
import { Effect, Schema } from 'effect';
import { afterEach, expect, it } from 'effect-rstest';

import {
  AppIdSchema,
  GroupKeySchema,
  LegalEntityIdSchema,
  ModuleIdSchema,
  PrincipalIdSchema,
  ResourceIdSchema,
  TenantIdSchema,
} from '../../../../shared/browser-api.ts';
import type { ShellRecordDestination } from '../../../../shared/browser-api.ts';
import type { HomePageModel } from '../../../../src/routes/[lang]/home-page-model.ts';
import { businessShellTheme } from '../../../../src/routes/tenant-theme.ts';
import { searchPageHref } from '../../../../src/routes/[lang]/search/search-page-model.ts';
import type { SearchPageModel } from '../../../../src/routes/[lang]/search/search-page-model.ts';
import SearchPage from '../../../../src/routes/[lang]/search/page.tsx';
import { shellTestCopy } from '../../../support/shell-i18n.tsx';
import type { ShellLanguage } from '../../../support/shell-i18n.tsx';
import { makeShellRouter, renderShellRoute } from '../../../support/shell-router.tsx';

const copy = {
  'shell.auth.identity.title': 'Authenticated identity',
  'shell.auth.logout.action': 'Logout',
  'shell.auth.logout.failed': 'Logout failed',
  'shell.dashboard.account.label': 'Account menu',
  'shell.dashboard.brand': 'OntOS',
  'shell.dashboard.header.label': 'Dashboard header',
  'shell.dashboard.legalEntity.accessibleLabel': 'Current legal entity',
  'shell.dashboard.navigation.home': 'Home',
  'shell.dashboard.navigation.label': 'Dashboard navigation',
  'shell.dashboard.sidebar.label': 'Dashboard sidebar',
  'shell.dashboard.tenant.accessibleLabel': 'Current tenant',
  'shell.dashboard.unavailable': 'Dashboard unavailable',
  'shell.modules.state.readOnly': 'Read only',
  'shell.moduleTarget.reload_required': 'Reload this page to continue',
  'shell.search.empty': 'No results',
  'shell.search.label': 'Search this legal entity',
  'shell.search.next_page': 'Next page',
  'shell.search.selection_required': 'Select a legal entity first',
  'shell.search.submit': 'Search',
  'shell.search.title': 'Search',
  'shell.search.unavailable': 'Search unavailable',
};

const principalId = Schema.decodeUnknownSync(PrincipalIdSchema)('00000000-0000-4000-8000-000000000001');
const tenantId = Schema.decodeUnknownSync(TenantIdSchema)('00000000-0000-4000-8000-000000000101');
const legalEntityId = Schema.decodeUnknownSync(LegalEntityIdSchema)('00000000-0000-4000-8000-000000000201');
const inventoryAppId = Schema.decodeUnknownSync(AppIdSchema)('inventory-app');
const navigationGroupKey = Schema.decodeUnknownSync(GroupKeySchema)('shell.navigation.modules');
const inventoryModuleId = Schema.decodeUnknownSync(ModuleIdSchema)('inventory.stock');
const plainResourceId = Schema.decodeUnknownSync(ResourceIdSchema)('unit-1');
const awkwardResourceId = Schema.decodeUnknownSync(ResourceIdSchema)('unit #1/2');
const projectsModuleId = Schema.decodeUnknownSync(ModuleIdSchema)('projects.core');

const authenticatedShell = (): HomePageModel => ({
  compositionRevision: '1'.repeat(64),
  contextState: 'authenticated',
  identity: {
    displayName: 'Ada Lovelace',
    email: 'ada@example.test',
    principalId,
    tenantId,
  },
  legalEntities: {
    items: [{ legalEntityId, legalName: 'Alpha company' }],
    state: 'available',
  },
  navigation: {
    items: [
      {
        appId: inventoryAppId,
        enabled: true,
        groupKey: navigationGroupKey,
        href: '/modules/inventory.stock',
        label: 'Inventory',
        moduleId: inventoryModuleId,
        order: 10,
        state: 'read_only',
        unavailable: false,
        writable: false,
      },
    ],
    state: 'available',
    unavailableDeployments: [],
  },
  selectedLegalEntityId: legalEntityId,
  state: 'authenticated',
  tenants: {
    items: [{ name: 'Alpha tenant', tenantId }],
    state: 'available',
  },
  theme: businessShellTheme,
});

const recordView = { kind: 'record-view' } as const;

const readyModel = (
  resourceType: string,
  resourceId: typeof plainResourceId,
  opens: ShellRecordDestination | null = recordView,
): Extract<SearchPageModel, { state: 'ready' }> => {
  const hit = {
    kind: 'resource' as const,
    ref: { moduleId: projectsModuleId, resourceId, resourceType },
    title: 'Unit 1',
  };
  return {
    query: 'unit',
    response: { partial: false, reports: [], results: [opens === null ? hit : { ...hit, opens }], total: 1 },
    shell: authenticatedShell(),
    state: 'ready',
  };
};

/** The search route of a real router, loading the given model, in the given language. */
const renderSearch = (model: SearchPageModel, language: ShellLanguage = 'en') =>
  renderShellRoute(
    makeShellRouter({
      page: { component: SearchPage, loaderData: () => model, path: 'search' },
      url: `/${language}/search?q=unit`,
    }),
    shellTestCopy(language, copy),
  );

/** Links the page rendered into a resource route, in any language. */
const resourceLinks = () =>
  screen
    .queryAllByRole('link')
    .filter((link) => /^\/(?:en\/resources|cs\/zdroje)\//u.test(link.getAttribute('href') ?? ''));

afterEach(cleanup);

it.effect('a search result opens the record page its owner declared, with the record in its path', () =>
  Effect.gen(function* pathRecordPage() {
    yield* renderSearch(
      readyModel('projects.project', plainResourceId, { kind: 'page', path: '/prodej/strany/unit-1' }),
      'cs',
    );

    expect(resourceLinks()).toHaveLength(0);
    expect(screen.getByRole('link', { name: 'Unit 1' }).getAttribute('href')).toBe('/cs/prodej/strany/unit-1');
  }),
);

it.effect('a search result opens the record page its owner declared, with the record in its query', () =>
  Effect.gen(function* queryRecordPage() {
    yield* renderSearch(
      readyModel('projects.project', plainResourceId, {
        kind: 'page',
        path: '/finance',
        search: { documentId: 'unit-1' },
      }),
      'cs',
    );

    expect(screen.getByRole('link', { name: 'Unit 1' }).getAttribute('href')).toBe('/cs/finance?documentId=unit-1');
  }),
);

it.effect('a search result its owner opens nowhere is shown without a link', () =>
  Effect.gen(function* noRecordPage() {
    yield* renderSearch(readyModel('projects.project', plainResourceId, null));

    expect(screen.queryByRole('link', { name: 'Unit 1' })).toBeNull();
    expect(screen.getByText('Unit 1')).toBeTruthy();
  }),
);

it.effect('a search result links to the localised resource route of its own reference', () =>
  Effect.gen(function* resultLink() {
    yield* renderSearch(readyModel('projects.project', plainResourceId));

    expect(resourceLinks()).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Unit 1' }).getAttribute('href')).toBe(
      '/en/resources/projects.core/projects.project/unit-1',
    );
  }),
);

it.effect('a search result resolves the Czech resource route from the same canonical target', () =>
  Effect.gen(function* czechResultLink() {
    yield* renderSearch(readyModel('projects.project', plainResourceId), 'cs');

    expect(screen.getByRole('link', { name: 'Unit 1' }).getAttribute('href')).toBe(
      '/cs/zdroje/projects.core/projects.project/unit-1',
    );
  }),
);

it.effect('resource path segments stay percent-encoded per segment', () =>
  Effect.gen(function* encodedSegments() {
    yield* renderSearch(readyModel('projects.project', awkwardResourceId));

    expect(screen.getByRole('link', { name: 'Unit 1' }).getAttribute('href')).toBe(
      '/en/resources/projects.core/projects.project/unit%20%231%2F2',
    );
  }),
);

it.effect('hits are grouped by module under its navigation label, each with its record type', () =>
  Effect.gen(function* groupedResults() {
    const crmModuleId = Schema.decodeUnknownSync(ModuleIdSchema)('crm.contacts');
    const hit = (moduleId: typeof inventoryModuleId, resourceType: string, id: string, title: string) => ({
      kind: 'resource' as const,
      ref: { moduleId, resourceId: Schema.decodeUnknownSync(ResourceIdSchema)(id), resourceType },
      title,
    });
    yield* renderSearch({
      query: 'unit',
      response: {
        partial: false,
        reports: [],
        results: [
          hit(inventoryModuleId, 'stock-item', 'unit-1', 'Unit 1'),
          hit(crmModuleId, 'contact', 'contact-1', 'Unit contact'),
          hit(inventoryModuleId, 'warehouse', 'unit-2', 'Unit warehouse'),
        ],
        total: 3,
      },
      shell: authenticatedShell(),
      state: 'ready',
    });

    const groups = screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);
    expect(groups).toEqual(['Inventory', 'crm.contacts']);
    const inventory = screen.getByRole('region', { name: 'Inventory' });
    expect(within(inventory).queryAllByRole('link')).toEqual([]);
    expect(within(inventory).getByText('Unit 1')).toBeTruthy();
    expect(within(inventory).getByText('Unit warehouse')).toBeTruthy();
    expect(within(inventory).getByText('warehouse')).toBeTruthy();
    const crm = screen.getByRole('region', { name: 'crm.contacts' });
    expect(within(crm).queryAllByRole('link')).toEqual([]);
    expect(within(crm).getByText('Unit contact')).toBeTruthy();
    expect(within(crm).getByText('contact')).toBeTruthy();
  }),
);

it.effect('an empty result set exposes no resource affordance', () =>
  Effect.gen(function* emptyResults() {
    yield* renderSearch({
      query: 'unit',
      response: { partial: false, reports: [], results: [], total: 0 },
      shell: authenticatedShell(),
      state: 'ready',
    });

    expect(screen.getByText('No results')).toBeTruthy();
    expect(resourceLinks()).toHaveLength(0);
  }),
);

it.effect('an unavailable search exposes no resource affordance', () =>
  Effect.gen(function* unavailableSearch() {
    yield* renderSearch({
      query: 'unit',
      shell: authenticatedShell(),
      state: 'unavailable',
    });

    expect(screen.getByText('Search unavailable')).toBeTruthy();
    expect(resourceLinks()).toHaveLength(0);
  }),
);

it.effect('a closed shell state exposes no navigable affordance at all', () =>
  Effect.gen(function* closedShell() {
    yield* renderSearch({
      query: 'unit',
      shell: { state: 'unavailable' },
      state: 'unavailable',
    });

    expect(screen.getByText('Dashboard unavailable')).toBeTruthy();
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  }),
);

it.effect('a stale search release exposes only the reload message', () =>
  Effect.gen(function* staleRelease() {
    yield* renderSearch({
      query: 'unit',
      shell: { state: 'reload_required' },
      state: 'reload_required',
    });

    expect(screen.getByText('Reload this page to continue')).toBeTruthy();
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  }),
);

it.effect('the next-page link keeps the query and carries the opaque continuation', () =>
  Effect.gen(function* nextSearchPage() {
    const model = readyModel('projects.project', plainResourceId);
    yield* renderSearch({ ...model, nextPageHref: searchPageHref('/cs/hledat', 'unit + 1', 'opaque_25') }, 'cs');
    expect(screen.getByRole('link', { name: 'Next page' }).getAttribute('href')).toBe(
      '/cs/hledat?cursor=opaque_25&q=unit+%2B+1',
    );
  }),
);
