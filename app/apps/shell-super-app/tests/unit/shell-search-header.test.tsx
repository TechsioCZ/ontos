// @rstest-environment happy-dom
import { settle, waitUntil } from '@app/admin-ui/testing/module-ui';
import { networkIdle } from '@app/shared-contracts/testing/http-double';
import { act, cleanup, fireEvent, renderHook, screen, within } from '@testing-library/react';
import { Deferred, Effect, Schema } from 'effect';
import { afterEach, expect, it as test } from 'effect-rstest';

import type {
  OntosSearchResult,
  OntosSearchSuggestionsReadInput,
  OntosSearchSuggestionsResponse,
} from '../../shared/browser-api.ts';
import { ModuleIdSchema, ResourceIdSchema, ShellTargetForbiddenProblemSchema } from '../../shared/browser-api.ts';
import { ShellRouteLink } from '../../src/routes/shell-frame.tsx';
import { ShellSearchBar } from '../../src/routes/shell-search-bar.tsx';
import { groupShellSearchSuggestions, useShellSearchSuggestions } from '../../src/routes/shell-search-suggestions.ts';
import type { ShellSearchSuggestionsState } from '../../src/routes/shell-search-suggestions.ts';

import type { ReactNode } from 'react';

import { makeShellBff } from '../support/shell-bff-double.ts';
import type { ShellBffScript } from '../support/shell-bff-double.ts';
import { ShellI18n, shellLocaleCopy } from '../support/shell-i18n.tsx';
import { makeShellRouter, renderShellRoute } from '../support/shell-router.tsx';

const noop = (): void => {};
const english = shellLocaleCopy('en');
const ShellCopy = ({ children }: { readonly children: ReactNode }) => (
  <ShellI18n translations={english}>{children}</ShellI18n>
);
const renderBar = (element: ReactNode) =>
  renderShellRoute(makeShellRouter({ page: { component: () => element, path: '/' }, url: '/en' }), english);

const hit = (moduleId: string, resourceType: string, title: string, opens?: OntosSearchResult['opens']) => {
  const result: OntosSearchResult = {
    kind: 'resource',
    ref: {
      moduleId: Schema.decodeUnknownSync(ModuleIdSchema)(moduleId),
      resourceId: Schema.decodeUnknownSync(ResourceIdSchema)(title),
      resourceType,
    },
    title,
  };
  return opens === undefined ? result : { ...result, opens };
};

const counterparty = hit('party.registry', 'party.registry.counterparty', 'Odběratel', {
  kind: 'page',
  path: '/prodej/zakaznici/odberatel',
});
const task = hit('work.tasks', 'work.tasks.task', 'Úkol', { kind: 'record-view' });
const answer: OntosSearchSuggestionsResponse = { suggestions: [counterparty, task] };

const moduleLabels = new Map([['party.registry', 'Customers and suppliers']]);
const moduleLabel = (moduleId: string) => moduleLabels.get(moduleId);

const readySuggestions = (query = 'dvorak'): ShellSearchSuggestionsState => ({
  groups: groupShellSearchSuggestions(answer.suggestions),
  query,
  status: 'ready',
});

afterEach(cleanup);

const suggestionsBff = (suggestions: NonNullable<ShellBffScript['suggestions']> = () => Effect.succeed(answer)) => {
  const payloads: OntosSearchSuggestionsReadInput[] = [];
  const bff = makeShellBff({
    suggestions: (payload) => {
      payloads.push(payload);
      return suggestions(payload);
    },
  });
  return { ...bff, payloads };
};

test.live('typing asks the typeahead read and groups the answer by module in rank order', () => {
  const bff = suggestionsBff();
  return Effect.gen(function* answeredTypeahead() {
    const { result } = renderHook(() => useShellSearchSuggestions('a'.repeat(64), 'tenant-a/company-a'), {
      wrapper: ShellCopy,
    });
    act(() => result.current.handleQueryChange('  dvorak  '));
    yield* waitUntil(() => result.current.state.status === 'ready');
    expect(bff.payloads).toEqual([{ compositionRevision: 'a'.repeat(64), purpose: 'suggestions', query: 'dvorak' }]);
    expect(result.current.state).toEqual(readySuggestions());
  }).pipe(Effect.provide(bff.browser));
});

test.live('text shorter than two characters asks nothing', () => {
  const bff = suggestionsBff();
  return Effect.gen(function* shortText() {
    const { result } = renderHook(() => useShellSearchSuggestions('a'.repeat(64), 'tenant-a/company-a'), {
      wrapper: ShellCopy,
    });
    act(() => result.current.handleQueryChange(' d '));
    yield* networkIdle;
    yield* settle;
    expect(result.current.state.status).toBe('idle');
    expect(bff.payloads).toEqual([]);
  }).pipe(Effect.provide(bff.browser));
});

test.live('a company/tenant scope change rejects the old header response', () =>
  Effect.gen(function* headerScopeRegression() {
    const deferred = yield* Deferred.make<OntosSearchSuggestionsResponse>();
    const answered = yield* Deferred.make<boolean>();
    const bff = suggestionsBff(() => Deferred.await(deferred).pipe(Effect.tap(() => Deferred.succeed(answered, true))));
    yield* Effect.gen(function* scopeChange() {
      const { rerender, result } = renderHook(
        ({ scopeKey }: { readonly scopeKey: string }) => useShellSearchSuggestions('b'.repeat(64), scopeKey),
        { initialProps: { scopeKey: 'tenant-a/company-a' }, wrapper: ShellCopy },
      );

      act(() => result.current.handleQueryChange('dvorak'));
      yield* waitUntil(() => bff.payloads.length === 1);
      expect(result.current.state.status).toBe('loading');

      rerender({ scopeKey: 'tenant-b/company-b' });
      expect(result.current.state.status).toBe('idle');
      yield* Deferred.succeed(deferred, answer);
      // The stale answer was served and has reached the page before the page is checked.
      yield* Deferred.await(answered);
      yield* networkIdle;
      yield* settle;
      expect(result.current.state.status).toBe('idle');
    }).pipe(Effect.provide(bff.browser));
  }),
);

test.live('missing trusted principal refuses header search', () => {
  const bff = suggestionsBff();
  return Effect.gen(function* missingPrincipal() {
    const missingScope: string | undefined = ['principal'][1];
    const { result } = renderHook(() => useShellSearchSuggestions('a'.repeat(64), missingScope), {
      wrapper: ShellCopy,
    });
    act(() => {
      result.current.handleQueryChange('dvorak');
    });
    yield* networkIdle;
    yield* settle;
    expect(result.current.state.status).toBe('idle');
    yield* networkIdle;
    expect(bff.payloads).toEqual([]);
  }).pipe(Effect.provide(bff.browser));
});

test.live('a person whose Roles exclude search is told so once, and typing asks nothing more', () => {
  const bff = suggestionsBff(() =>
    Effect.fail(
      ShellTargetForbiddenProblemSchema.make({
        detail: 'Search is not granted in this scope.',
        status: 403,
        title: 'Forbidden',
        type: 'about:blank',
      }),
    ),
  );
  return Effect.gen(function* searchNotGranted() {
    const { result } = renderHook(() => useShellSearchSuggestions('a'.repeat(64), 'scope-1'), { wrapper: ShellCopy });
    act(() => result.current.handleQueryChange('dvorak'));
    yield* waitUntil(() => result.current.state.status !== 'loading');
    expect(result.current.state.status).toBe('forbidden');
    act(() => result.current.handleQueryChange('dvorakova'));
    yield* networkIdle;
    yield* settle;
    expect({ calls: bff.payloads.length, status: result.current.state.status }).toEqual({
      calls: 1,
      status: 'forbidden',
    });
  }).pipe(Effect.provide(bff.browser));
});

test.live('the header bar says plainly that search is not granted, not that it is unavailable', () =>
  Effect.gen(function* headerView() {
    yield* renderBar(
      <ShellSearchBar
        moduleLabel={moduleLabel}
        onDismissSuggestions={noop}
        onSearch={noop}
        onValueChange={noop}
        SuggestionLink={ShellRouteLink}
        suggestions={{ query: 'dvorak', status: 'forbidden' }}
        value="dvorak"
      />,
    );
    fireEvent.focus(screen.getByRole('searchbox', { name: 'Search' }));
    expect(screen.getByText("Search isn't part of your access. Ask your administrator for it.")).toBeTruthy();
    expect(screen.queryByText('Search is temporarily unavailable. Try again.')).toBeNull();
  }),
);

test.live('the header bar lists suggestions under their module label, each opening where its owner declared', () =>
  Effect.gen(function* headerView() {
    yield* renderBar(
      <ShellSearchBar
        moduleLabel={moduleLabel}
        onDismissSuggestions={noop}
        onSearch={noop}
        onValueChange={noop}
        SuggestionLink={ShellRouteLink}
        suggestions={readySuggestions()}
        value="dvorak"
      />,
    );

    fireEvent.focus(screen.getByRole('searchbox', { name: 'Search' }));
    const customers = screen.getByRole('list', { name: 'Customers and suppliers' });
    expect(within(customers).getByRole('link', { name: 'Odběratel' }).getAttribute('href')).toBe(
      '/en/prodej/zakaznici/odberatel',
    );
    // A module the navigation does not name is headed by its id.
    const tasks = screen.getByRole('list', { name: 'work.tasks' });
    expect(within(tasks).getByRole('link', { name: 'Úkol' }).getAttribute('href')).toBe(
      '/en/resources/work.tasks/work.tasks.task/%C3%9Akol',
    );
  }),
);

test.live('suggestions of one title are told apart by their context and show a named type, never the raw key', () =>
  Effect.gen(function* headerView() {
    const taskHit = (resourceId: string, context: string): OntosSearchResult => ({
      ...hit('work.tasks', 'work.tasks.task', 'Send the advance invoice', { kind: 'record-view' }),
      context,
      ref: {
        moduleId: Schema.decodeUnknownSync(ModuleIdSchema)('work.tasks'),
        resourceId: Schema.decodeUnknownSync(ResourceIdSchema)(resourceId),
        resourceType: 'work.tasks.task',
      },
    });
    const invoice: OntosSearchResult = {
      ...hit('finance.billing', 'finance.billing.invoice', 'Faktura FV-2026-0003', { kind: 'record-view' }),
      context: 'Alpha s.r.o. · Potvrzená · 12 100 Kč',
    };
    yield* renderBar(
      <ShellSearchBar
        moduleLabel={moduleLabel}
        onDismissSuggestions={noop}
        onSearch={noop}
        onValueChange={noop}
        SuggestionLink={ShellRouteLink}
        suggestions={{
          groups: groupShellSearchSuggestions([
            taskHit('t-1', 'Invoice FV-2026-0003 · Alpha s.r.o. · Due 3. 11. 2026 · New'),
            taskHit('t-2', 'Invoice FV-2026-0009 · Beta a.s. · Due 9. 11. 2026 · In progress'),
            invoice,
          ]),
          query: 'faktu',
          status: 'ready',
        }}
        value="faktu"
      />,
    );

    fireEvent.focus(screen.getByRole('searchbox', { name: 'Search' }));
    const tasks = screen.getByRole('list', { name: 'work.tasks' });
    const rows = within(tasks).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.textContent)).toEqual([
      'Send the advance invoiceInvoice FV-2026-0003 · Alpha s.r.o. · Due 3. 11. 2026 · NewTask',
      'Send the advance invoiceInvoice FV-2026-0009 · Beta a.s. · Due 9. 11. 2026 · In progressTask',
    ]);
    const billing = screen.getByRole('list', { name: 'finance.billing' });
    expect(within(billing).getByText('Alpha s.r.o. · Potvrzená · 12 100 Kč')).toBeTruthy();
    expect(within(billing).getByText('Invoice')).toBeTruthy();
    expect(screen.queryByText('work.tasks.task')).toBeNull();
    expect(screen.queryByText('finance.billing.invoice')).toBeNull();
  }),
);

test.live('Escape on a suggestion closes the panel and returns to the field', () =>
  Effect.gen(function* headerView() {
    const dismissals: true[] = [];
    const onDismissSuggestions = () => {
      dismissals.push(true);
    };
    yield* renderBar(
      <ShellSearchBar
        moduleLabel={moduleLabel}
        onDismissSuggestions={onDismissSuggestions}
        onSearch={noop}
        onValueChange={noop}
        SuggestionLink={ShellRouteLink}
        suggestions={readySuggestions()}
        value="dvorak"
      />,
    );

    const field = screen.getByRole('searchbox', { name: 'Search' });
    fireEvent.focus(field);
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    const first = screen.getByRole('link', { name: 'Odběratel' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'Escape' });
    expect(dismissals).toHaveLength(1);
    expect(document.activeElement).toBe(field);
  }),
);
