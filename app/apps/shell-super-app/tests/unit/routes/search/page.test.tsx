import { cleanup, screen } from '@testing-library/react';
import { Effect } from 'effect';
import { afterEach, expect, it } from 'effect-rstest';

import {
  AppIdSchema,
  EntrypointKeySchema,
  GroupKeySchema,
  ModuleIdSchema,
  ResourceIdSchema,
} from '../../../../shared/browser-api.ts';
import type { OntosSearchResult } from '../../../../shared/browser-api.ts';
import type { SearchPageModel } from '../../../../src/routes/[lang]/search/search-page-model.ts';
import type { AuthenticatedHomePageModel } from '../../../../src/routes/[lang]/home-page-model.ts';
import SearchPage from '../../../../src/routes/[lang]/search/page.tsx';
import { shellLocaleCopy } from '../../../support/shell-i18n.tsx';
import { makeShellRouter, renderShellRoute } from '../../../support/shell-router.tsx';
import { authenticatedShellFixture } from '../authenticated-shell-fixture.ts';

const translations = shellLocaleCopy('en');
const moduleId = ModuleIdSchema.make('inventory.stock');
const shell = (): AuthenticatedHomePageModel => {
  const base = authenticatedShellFixture();
  return {
    ...base,
    navigation: {
      ...base.navigation,
      deniedAppIds: [],
      items: [
        {
          appId: AppIdSchema.make('inventory-app'),
          enabled: true,
          entrypointKey: EntrypointKeySchema.make('inventory.stock.page.records'),
          groupKey: GroupKeySchema.make('shell.navigation.modules'),
          href: '/modules/inventory.stock',
          icon: 'icon-[mdi--warehouse]',
          label: { cs: 'Sklad', en: 'Inventory' },
          moduleId,
          order: 10,
          state: 'read_only' as const,
          unavailable: false,
          writable: false,
        },
      ],
      moduleIds: [moduleId],
      state: 'available',
    },
  };
};
const hit = (title?: string): OntosSearchResult => {
  const resource = {
    kind: 'resource' as const,
    opens: { kind: 'record-view' as const },
    ref: { moduleId, resourceId: ResourceIdSchema.make('unit #1/2'), resourceType: 'inventory.stock.item' },
  };
  return title === undefined ? resource : { ...resource, title };
};
const ready = (results: readonly OntosSearchResult[], partial = false): SearchPageModel => ({
  query: 'unit',
  response: { partial, reports: [], results, total: results.length },
  shell: shell(),
  state: 'ready',
});
const renderSearch = (model: SearchPageModel) =>
  renderShellRoute(
    makeShellRouter({
      page: { component: SearchPage, loaderData: () => model, path: 'search' },
      url: '/en/search?q=unit',
    }),
    translations,
  );

afterEach(cleanup);

it.live('shows the released resource under its module navigation label and encodes the resource link', () =>
  Effect.gen(function* releasedResource() {
    yield* renderSearch(ready([hit('Unit 1')]));
    expect(screen.getByRole('heading', { level: 3, name: 'Inventory' })).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Unit 1' });
    expect(link.getAttribute('href')).toBe('/en/resources/inventory.stock/inventory.stock.item/unit%20%231%2F2');
    expect(screen.getByText('inventory.stock.item')).toBeTruthy();
  }),
);

it.live('uses the localized hidden-name label when the field grant omitted the title', () =>
  Effect.gen(function* withheldTitle() {
    yield* renderSearch(ready([hit()]));
    expect(screen.getByRole('link', { name: translations.t('shell.search.name_hidden') })).toBeTruthy();
    expect(screen.queryByText('Unit 1')).toBeNull();
  }),
);

it.live('shows partial coverage separately from an empty authorized result', () =>
  Effect.gen(function* partialCoverage() {
    yield* renderSearch(ready([], true));
    expect(screen.getByText(translations.t('shell.search.partial'))).toBeTruthy();
    expect(screen.getByText(translations.t('shell.search.empty'))).toBeTruthy();
  }),
);

it.live('shows a released result without a destination as text without inventing a record link', () =>
  Effect.gen(function* resourceWithoutPage() {
    yield* renderSearch(ready([{ kind: 'resource', ref: hit().ref, title: 'No record page' }]));
    expect(screen.getByText('No record page')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'No record page' })).toBeNull();
    expect(document.querySelector('a[href*="/resources/"]')).toBeNull();
  }),
);

for (const state of ['unavailable', 'selection_required', 'reload_required'] as const) {
  it.live(`a ${state} page displays its state and no resource result`, () =>
    Effect.gen(function* unavailableResults() {
      yield* renderSearch({ query: 'unit', shell: shell(), state });
      expect(screen.queryByRole('link', { name: 'Unit 1' })).toBeNull();
      const key = state === 'reload_required' ? 'shell.moduleTarget.reload_required' : `shell.search.${state}`;
      expect(screen.getByText(translations.t(key))).toBeTruthy();
    }),
  );
}

it.live('an anonymous shell asks for context and displays no authenticated result', () =>
  Effect.gen(function* anonymousResults() {
    yield* renderSearch({ query: 'unit', shell: { state: 'anonymous' }, state: 'selection_required' });
    expect(screen.getByText(translations.t('shell.search.selection_required'))).toBeTruthy();
    expect(screen.queryByRole('heading', { name: translations.t('shell.search.title') })).toBeNull();
  }),
);
