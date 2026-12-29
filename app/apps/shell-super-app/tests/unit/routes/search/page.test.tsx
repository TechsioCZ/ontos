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
    shellTestCopy(language, {}),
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

it.effect('groups records by kind and keeps same-title records independently navigable', () =>
  Effect.gen(function* groupedResults() {
    const crmModuleId = yield* Schema.decodeUnknownEffect(ModuleIdSchema)('work.tasks');
    const hit = (resourceId: string, title: string, context: string): OntosSearchResult => ({
      context,
      kind: 'resource',
      opens: { kind: 'record-view' },
      ref: {
        moduleId: crmModuleId,
        resourceId: Schema.decodeUnknownSync(ResourceIdSchema)(resourceId),
        resourceType: 'work.tasks.task',
      },
      title,
    });
    yield* renderSearch({
      query: 'faktu',
      response: {
        partial: false,
        reports: [],
        results: [
          hit('t-1', 'Send the advance invoice', 'Invoice FV-2026-0003 · Alpha s.r.o. · Due 3. 11. 2026'),
          hit('t-2', 'Send the advance invoice', 'Invoice FV-2026-0009 · Beta a.s. · Due 9. 11. 2026'),
          {
            kind: 'resource',
            opens: { kind: 'record-view' },
            ref: {
              moduleId: inventoryModuleId,
              resourceId: yield* Schema.decodeUnknownEffect(ResourceIdSchema)('unit-1'),
              resourceType: 'commerce.catalog.product',
            },
            title: 'Invoice stand',
          },
        ],
        total: 3,
      },
      shell: authenticatedShell(),
      state: 'ready',
    });

    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(2);
    const tasks = screen.getByRole('region', {
      name: (_name, element) => element.querySelector('a[href$="/work.tasks.task/t-1"]') !== null,
    });
    expect(
      within(tasks)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/en/resources/work.tasks/work.tasks.task/t-1', '/en/resources/work.tasks/work.tasks.task/t-2']);
    expect(hitLinks()).toHaveLength(3);
  }),
);

it.effect('an incomplete answer keeps returned records navigable', () =>
  Effect.gen(function* incompleteAnswer() {
    yield* renderSearch({
      query: 'faktu',
      response: {
        partial: true,
        reports: [{ moduleId: projectsModuleId, resourceType: 'projects.project', state: 'not-ready' }],
        results: [
          {
            kind: 'resource',
            opens: { kind: 'record-view' },
            ref: { moduleId: inventoryModuleId, resourceId: plainResourceId, resourceType: 'unknown.module.thing' },
            title: 'Thing',
          },
        ],
      },
      shell: authenticatedShell(),
      state: 'ready',
    });

    expect(hitLinks()).toHaveLength(1);
    expect(hrefOf('Thing')).toContain('/unknown.module.thing/');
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

    expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0);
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

    expect(screen.queryAllByRole('link')).toHaveLength(0);
  }),
);

it.effect('a stale search release offers no links', () =>
  Effect.gen(function* staleRelease() {
    yield* renderSearch({
      query: 'unit',
      shell: { state: 'reload_required' },
      state: 'reload_required',
    });

    expect(screen.queryAllByRole('link')).toHaveLength(0);
  }),
);

it.effect('the next-page link keeps the query and carries the opaque continuation', () =>
  Effect.gen(function* nextSearchPage() {
    const model = readyModel([resolvedHit('projects.project', plainResourceId)]);
    yield* renderSearch({ ...model, nextPageHref: searchPageHref('/cs/hledat', 'unit + 1', 'opaque_25') }, 'cs');
    expect(
      screen
        .getByRole('link', { name: (name, element) => name.length > 0 && element.matches('a[href*="cursor="]') })
        .getAttribute('href'),
    ).toBe('/cs/hledat?cursor=opaque_25&q=unit+%2B+1');
  }),
);

it.effect('a hidden hit in an incomplete result has no destination', () =>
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

    expect(hitLinks()).toHaveLength(0);
  }),
);
