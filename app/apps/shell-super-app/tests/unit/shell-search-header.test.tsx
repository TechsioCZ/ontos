// @rstest-environment happy-dom
import { settle, waitUntil } from '@app/admin-ui/testing/module-ui';
import { networkIdle } from '@app/shared-contracts/testing/http-double';
import { Link } from '@modern-js/plugin-tanstack/runtime';
import { act, cleanup, fireEvent, renderHook, screen } from '@testing-library/react';
import { Deferred, Effect, Schema } from 'effect';
import { afterEach, expect, it as test } from 'effect-rstest';
import type { ReactNode } from 'react';

import {
  ModuleIdSchema,
  ResourceIdSchema,
  ShellTargetForbiddenProblemSchema,
  TenantIdSchema,
} from '../../shared/browser-api.ts';
import type { OntosSearchResult, OntosSearchSuggestionsResponse } from '../../shared/browser-api.ts';
import { ShellSearchBar } from '../../src/routes/shell-search-bar.tsx';
import { groupShellSearchSuggestions, useShellSearchSuggestions } from '../../src/routes/shell-search-suggestions.ts';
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
const compositionRevision = 'a'.repeat(64);
const hit = (moduleId: string, title: string): OntosSearchResult => ({
  kind: 'resource',
  opens: { kind: 'record-view' },
  ref: {
    moduleId: ModuleIdSchema.make(moduleId),
    resourceId: ResourceIdSchema.make(title),
    resourceType: `${moduleId}.record`,
    tenantId: Schema.decodeUnknownSync(TenantIdSchema)('00000000-0000-4000-8000-000000000101'),
  },
  title,
});
const customer = hit('party.registry', 'Customer');
const task = hit('work.tasks', 'Task');
const answer: OntosSearchSuggestionsResponse = { suggestions: [customer, task] };
const searchBff = (suggestions: NonNullable<ShellBffScript['suggestions']> = () => Effect.succeed(answer)) =>
  makeShellBff({ suggestions });
const searches = (bff: ReturnType<typeof searchBff>) =>
  bff.requests.filter(({ endpoint }) => endpoint === 'suggestions').map(({ body }) => body);

afterEach(cleanup);

test.live('typeahead uses the suggestions endpoint with the current composition and trimmed text', () => {
  const bff = searchBff();
  return Effect.gen(function* suggestionsRequest() {
    const { result } = renderHook(() => useShellSearchSuggestions(compositionRevision, 'scope-1'), {
      wrapper: ShellCopy,
    });
    act(() => result.current.handleQueryChange('  customer  '));
    yield* waitUntil(() => result.current.state.status !== 'loading');
    yield* networkIdle;
    expect(searches(bff)).toEqual([{ compositionRevision, purpose: 'suggestions', query: 'customer' }]);
    expect(result.current.state).toEqual({
      groups: groupShellSearchSuggestions(answer.suggestions),
      query: 'customer',
      status: 'ready',
    });
  }).pipe(Effect.provide(bff.browser));
});

interface SuggestionScopeCase {
  readonly composition?: string;
  readonly query: string;
  readonly scope?: string;
}
const missingScopeCases: readonly SuggestionScopeCase[] = [
  { composition: compositionRevision, query: 'a', scope: 'scope-1' },
  { composition: compositionRevision, query: 'customer' },
  { query: 'customer', scope: 'scope-1' },
];
for (const input of missingScopeCases) {
  test.live(
    `refuses suggestions with scope=${input.scope}, composition=${input.composition}, query=${input.query}`,
    () => {
      const bff = searchBff();
      return Effect.gen(function* missingAuthority() {
        const { result } = renderHook(() => useShellSearchSuggestions(input.composition, input.scope), {
          wrapper: ShellCopy,
        });
        act(() => result.current.handleQueryChange(input.query));
        yield* networkIdle;
        yield* settle;
        expect(result.current.state.status).toBe('idle');
        expect(searches(bff)).toEqual([]);
      }).pipe(Effect.provide(bff.browser));
    },
  );
}

test.live('a scope change drops a pending response before it can be displayed', () =>
  Effect.gen(function* scopedSuggestions() {
    const deferred = yield* Deferred.make<OntosSearchSuggestionsResponse>();
    const bff = searchBff(() => Deferred.await(deferred));
    yield* Effect.gen(function* changeScope() {
      const { rerender, result } = renderHook(
        ({ scope }: { readonly scope: string }) => useShellSearchSuggestions(compositionRevision, scope),
        { initialProps: { scope: 'tenant-a/company-a' }, wrapper: ShellCopy },
      );
      act(() => result.current.handleQueryChange('customer'));
      yield* waitUntil(() => searches(bff).length === 1);
      rerender({ scope: 'tenant-b/company-b' });
      expect(result.current.state.status).toBe('idle');
      yield* Deferred.succeed(deferred, answer);
      yield* networkIdle;
      yield* settle;
      expect(result.current.state.status).toBe('idle');
    }).pipe(Effect.provide(bff.browser));
  }),
);

test.live('a newer query wins even when the previous request was waiting for an answer', () =>
  Effect.gen(function* newestSuggestions() {
    const deferred = yield* Deferred.make<OntosSearchSuggestionsResponse>();
    const bff = searchBff(({ query }) =>
      query === 'old' ? Deferred.await(deferred) : Effect.succeed({ suggestions: [task] }),
    );
    yield* Effect.gen(function* changeQuery() {
      const { result } = renderHook(() => useShellSearchSuggestions(compositionRevision, 'scope-1'), {
        wrapper: ShellCopy,
      });
      act(() => result.current.handleQueryChange('old'));
      yield* waitUntil(() => searches(bff).length === 1);
      act(() => result.current.handleQueryChange('new'));
      yield* waitUntil(() => result.current.state.status === 'ready');
      yield* Deferred.succeed(deferred, answer);
      yield* networkIdle;
      yield* settle;
      expect(result.current.state).toEqual({
        groups: [{ moduleId: 'work.tasks', suggestions: [task] }],
        query: 'new',
        status: 'ready',
      });
    }).pipe(Effect.provide(bff.browser));
  }),
);

test.live('a forbidden scope is asked once and a different scope can try again', () => {
  const bff = searchBff(() =>
    Effect.fail(
      ShellTargetForbiddenProblemSchema.make({
        detail: 'Search is not granted.',
        status: 403,
        title: 'Forbidden',
        type: 'about:blank',
      }),
    ),
  );
  return Effect.gen(function* forbiddenSuggestions() {
    const { rerender, result } = renderHook(
      ({ scope }: { readonly scope: string }) => useShellSearchSuggestions(compositionRevision, scope),
      { initialProps: { scope: 'scope-1' }, wrapper: ShellCopy },
    );
    act(() => result.current.handleQueryChange('customer'));
    yield* waitUntil(() => result.current.state.status === 'forbidden');
    act(() => result.current.handleQueryChange('another'));
    yield* networkIdle;
    expect(searches(bff)).toHaveLength(1);
    rerender({ scope: 'scope-2' });
    act(() => result.current.handleQueryChange('customer'));
    yield* waitUntil(() => result.current.state.status === 'forbidden');
    expect(searches(bff)).toHaveLength(2);
  }).pipe(Effect.provide(bff.browser));
});

test.live('the bar labels modules, links hits and returns keyboard focus on Escape', () =>
  Effect.gen(function* suggestionLinks() {
    const dismissals: true[] = [];
    yield* renderBar(
      <ShellSearchBar
        moduleLabel={(moduleId) => (moduleId === 'party.registry' ? 'Customers' : undefined)}
        onDismissSuggestions={() => {
          dismissals.push(true);
        }}
        onSearch={noop}
        onValueChange={noop}
        SuggestionLink={({ children, onBlur, onClick, onKeyDown, onMouseDown }) => (
          <Link
            data-search-suggestion=""
            onBlur={onBlur}
            onClick={onClick}
            onKeyDown={onKeyDown}
            onMouseDown={onMouseDown}
            to="/suggestion"
          >
            {children}
          </Link>
        )}
        suggestions={{ groups: groupShellSearchSuggestions(answer.suggestions), query: 'customer', status: 'ready' }}
        value="customer"
      />,
    );
    const field = screen.getByRole('searchbox', { name: 'Search' });
    fireEvent.focus(field);
    expect(screen.getByRole('heading', { name: 'Customers' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'work.tasks' })).toBeTruthy();
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    const first = screen.getByRole('link', { name: 'Customer' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    const second = screen.getByRole('link', { name: 'Task' });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: 'Escape' });
    expect(document.activeElement).toBe(field);
    expect(dismissals).toHaveLength(1);
  }),
);

test.live('the bar keeps a result without a destination as text and leaves keyboard focus in the field', () =>
  Effect.gen(function* suggestionWithoutPage() {
    const unlinked: OntosSearchResult = { kind: 'resource', ref: customer.ref, title: 'No record page' };
    yield* renderBar(
      <ShellSearchBar
        moduleLabel={() => 'Customers'}
        onDismissSuggestions={noop}
        onSearch={noop}
        onValueChange={noop}
        SuggestionLink={({ children }) => <Link to="/suggestion">{children}</Link>}
        suggestions={{ groups: groupShellSearchSuggestions([unlinked]), query: 'customer', status: 'ready' }}
        value="customer"
      />,
    );
    const field = screen.getByRole('searchbox', { name: 'Search' });
    fireEvent.focus(field);
    expect(screen.getByText('No record page')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'No record page' })).toBeNull();
    field.focus();
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(field);
  }),
);

test.live('the bar distinguishes forbidden access from temporary unavailability', () =>
  Effect.gen(function* forbiddenMessage() {
    yield* renderBar(
      <ShellSearchBar
        moduleLabel={() => {}}
        onDismissSuggestions={noop}
        onSearch={noop}
        onValueChange={noop}
        SuggestionLink={() => null}
        suggestions={{ query: 'customer', status: 'forbidden' }}
        value="customer"
      />,
    );
    fireEvent.focus(screen.getByRole('searchbox', { name: 'Search' }));
    expect(screen.getByText("Search isn't part of your access. Ask your administrator for it.")).toBeTruthy();
    expect(screen.queryByText('Search is temporarily unavailable. Try again.')).toBeNull();
  }),
);
