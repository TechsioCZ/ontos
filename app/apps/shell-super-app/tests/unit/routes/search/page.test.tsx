import { cleanup, screen, within } from '@testing-library/react';
import { ShellRecordPageSchema } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { afterEach, expect, it } from 'effect-rstest';

import {
  AppIdSchema,
  EntrypointKeySchema,
  GroupKeySchema,
  LegalEntityIdSchema,
  ModuleIdSchema,
  PrincipalIdSchema,
  ResourceIdSchema,
  TenantIdSchema,
} from '../../../../shared/browser-api.ts';
import type { OntosSearchResult } from '../../../../shared/browser-api.ts';
import type { HomePageModel } from '../../../../src/routes/[lang]/home-page-model.ts';
import { businessShellTheme } from '../../../../src/routes/tenant-theme.ts';
import { searchPageHref } from '../../../../src/routes/[lang]/search/search-page-model.ts';
import { withRecordDestinations } from '../../../../api/modules/shell-record-pages.ts';
import type { ShellRecordCatalog } from '../../../../api/modules/shell-record-pages.ts';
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
  'shell.search.empty': 'No authorized results found.',
  'shell.search.label': 'Search',
  'shell.search.name_hidden': 'Name not visible',
  'shell.search.next_page': 'Next page',
  'shell.search.partial': 'Some search providers are temporarily unavailable.',
  'shell.search.placeholder': 'Search clients, tasks, invoices, contracts…',
  'shell.search.selection_required': 'Select a legal entity first',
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
const recordPage = Schema.decodeUnknownSync(ShellRecordPageSchema);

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
    deniedAppIds: [],
    items: [
      {
        appId: inventoryAppId,
        enabled: true,
        entrypointKey: Schema.decodeUnknownSync(EntrypointKeySchema)('inventory.stock.page.records'),
        groupKey: navigationGroupKey,
        href: '/modules/inventory.stock',
        icon: 'icon-[mdi--warehouse]',
        label: { cs: 'Sklad', en: 'Inventory' },
        moduleId: inventoryModuleId,
        order: 10,
        state: 'read_only',
        unavailable: false,
        writable: false,
      },
    ],
    moduleIds: [inventoryModuleId],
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

/**
 * The release the hits of these tests come from: each Projects resource type says where its records open, and the
 * Shell's resolver (`withRecordDestinations`, as the search endpoint runs it) turns that into each hit's destination.
 */
const release: ShellRecordCatalog = {
  contracts: [
    {
      manifest: {
        module: { id: projectsModuleId },
        publicSurface: {
          resourceTypes: [
            {
              key: 'projects.project',
              recordPage: recordPage({
                page: 'projects.core.page.project',
                parameter: { in: 'path', name: 'projectId' },
              }),
            },
            {
              key: 'projects.milestone',
              recordPage: recordPage({
                page: 'projects.core.page.plan',
                parameter: { in: 'query', name: 'milestone' },
              }),
            },
            { key: 'projects.note', recordPage: recordPage({ none: 'No page; the record view shows it.' }) },
            { key: 'projects.binding', recordPage: recordPage({ none: 'No page for a binding exists yet.' }) },
          ],
          shellContributions: {
            pages: [
              { contributionKey: 'projects.core.page.project', routePath: '/projekty/:projectId' },
              { contributionKey: 'projects.core.page.plan', routePath: '/projekty/plan' },
            ],
            resourceDetails: [{ resourceType: 'projects.note' }],
          },
        },
      },
    },
  ],
};

/** A Projects hit with the destination the resolver gives it. */
const resolvedHit = (resourceType: string, resourceId: typeof plainResourceId, title = 'Unit 1'): OntosSearchResult => {
  const [hit] = withRecordDestinations(release, [
    { kind: 'resource' as const, ref: { moduleId: projectsModuleId, resourceId, resourceType }, title },
  ]);
  if (hit === undefined) {
    throw new Error('the resolver answers every hit');
  }
  return hit;
};

const readyModel = (results: readonly OntosSearchResult[]): Extract<SearchPageModel, { state: 'ready' }> => ({
  query: 'unit',
  response: { partial: false, reports: [], results, total: results.length },
  shell: authenticatedShell(),
  state: 'ready',
});

/** The search route of a real router, loading the given model, in the given language. */
const renderSearch = (model: SearchPageModel, language: ShellLanguage = 'en') =>
  renderShellRoute(
    makeShellRouter({
      page: { component: SearchPage, loaderData: () => model, path: 'search' },
      url: `/${language}/search?q=unit`,
    }),
    shellTestCopy(language, copy),
  );

/** The links the page rendered for its hits: every link of a result row. */
const hitLinks = () => screen.queryAllByRole('link').filter((link) => link.closest('main li') !== null);

const hrefOf = (title: string) => screen.getByRole('link', { name: title }).getAttribute('href') ?? '';

/** The localized href of an owner page destination, exactly as the resolver stated its path and query. */
const ownerPageHref = (hit: OntosSearchResult, language: ShellLanguage) => {
  if (hit.opens?.kind !== 'page') {
    throw new Error(`expected an owner page destination for ${hit.ref.resourceType}`);
  }
  const query = hit.opens.search === undefined ? '' : `?${new URLSearchParams(hit.opens.search).toString()}`;
  return `/${language}${hit.opens.path}${query}`;
};

afterEach(cleanup);

it.effect('each hit opens the record page its resource type declares, as the resolver states it', () =>
  Effect.gen(function* perUnitRecordPages() {
    const project = resolvedHit('projects.project', plainResourceId, 'Project 1');
    const milestone = resolvedHit('projects.milestone', plainResourceId, 'Milestone 1');
    expect([project.opens?.kind, milestone.opens?.kind]).toEqual(['page', 'page']);
    yield* renderSearch(readyModel([project, milestone]));

    expect(hrefOf('Project 1')).toBe(ownerPageHref(project, 'en'));
    expect(hrefOf('Milestone 1')).toBe(ownerPageHref(milestone, 'en'));
    expect(hitLinks()).toHaveLength(2);
  }),
);

it.effect('a Czech reader opens the same owner record page in Czech', () =>
  Effect.gen(function* czechRecordPage() {
    const project = resolvedHit('projects.project', plainResourceId);
    yield* renderSearch(readyModel([project]), 'cs');

    expect(hrefOf('Unit 1')).toBe(ownerPageHref(project, 'cs'));
  }),
);

it.effect('a record ID stays one encoded path segment of its owner page', () =>
  Effect.gen(function* encodedRecordPage() {
    const project = resolvedHit('projects.project', awkwardResourceId);
    expect(project.opens).toMatchObject({ kind: 'page' });
    yield* renderSearch(readyModel([project]));

    expect(hrefOf('Unit 1')).toBe(ownerPageHref(project, 'en'));
    expect(hrefOf('Unit 1').split('/').at(-1)).toBe(encodeURIComponent(awkwardResourceId));
  }),
);

it.effect(
  'a type without a record page opens the record view of its own reference, and a type with neither opens nothing',
  () =>
    Effect.gen(function* recordViewAndNowhere() {
      const note = resolvedHit('projects.note', awkwardResourceId, 'Note 1');
      const binding = resolvedHit('projects.binding', plainResourceId, 'Binding 1');
      expect(note.opens).toEqual({ kind: 'record-view' });
      expect(binding.opens).toBeUndefined();
      yield* renderSearch(readyModel([note, binding]));

      // The record view is addressed by the hit's reference, each segment encoded on its own.
      expect(hrefOf('Note 1').startsWith('/en/')).toBe(true);
      expect(
        hrefOf('Note 1').endsWith(
          ['projects.core', 'projects.note', awkwardResourceId].map((segment) => encodeURIComponent(segment)).join('/'),
        ),
      ).toBe(true);
      expect(screen.getByText('Binding 1').closest('a')).toBeNull();
      expect(hitLinks()).toHaveLength(1);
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

    expect(screen.getByText('No authorized results found.')).toBeTruthy();
    expect(hitLinks()).toHaveLength(0);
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
    expect(hitLinks()).toHaveLength(0);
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
    const model = readyModel([resolvedHit('projects.project', plainResourceId)]);
    yield* renderSearch({ ...model, nextPageHref: searchPageHref('/cs/hledat', 'unit + 1', 'opaque_25') }, 'cs');
    expect(screen.getByRole('link', { name: 'Next page' }).getAttribute('href')).toBe(
      '/cs/hledat?cursor=opaque_25&q=unit+%2B+1',
    );
  }),
);

it.effect('a hit whose title the caller may not see is named as hidden, and an incomplete answer says so', () =>
  Effect.gen(function* hiddenTitle() {
    yield* renderSearch({
      query: 'unit',
      response: {
        partial: true,
        reports: [{ moduleId: projectsModuleId, state: 'not-ready' }],
        results: [
          {
            kind: 'resource',
            ref: { moduleId: projectsModuleId, resourceId: plainResourceId, resourceType: 'projects.project' },
          },
        ],
      },
      shell: authenticatedShell(),
      state: 'ready',
    });

    expect(screen.getByText('Name not visible')).toBeTruthy();
    expect(screen.getByText('Some search providers are temporarily unavailable.')).toBeTruthy();
    expect(hitLinks()).toHaveLength(0);
  }),
);

it.effect("a module group is labelled in the reader's language", () =>
  Effect.gen(function* czechGroupLabel() {
    const model = readyModel([]);
    yield* renderSearch(
      {
        ...model,
        response: {
          ...model.response,
          results: [
            {
              kind: 'resource',
              ref: { moduleId: inventoryModuleId, resourceId: plainResourceId, resourceType: 'stock-item' },
              title: 'Unit 1',
            },
          ],
        },
      },
      'cs',
    );

    expect(screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(['Sklad']);
  }),
);
