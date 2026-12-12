// @rstest-environment happy-dom
import { Effect, Schema } from 'effect';
import { expect, it, test } from 'effect-rstest';

import {
  ModuleIdSchema,
  ResourceIdSchema,
  ShellReloadRequiredProblemSchema,
  ShellTargetForbiddenProblemSchema,
  TenantIdSchema,
} from '../../../../shared/browser-api.ts';
import type { OntosSearchResponse, OntosSearchResult } from '../../../../shared/browser-api.ts';
import { resetBrowserSessionCache } from '../../../../src/routes/[lang]/home-page-model.ts';
import { groupSearchResults, loader } from '../../../../src/routes/[lang]/search/search-page-model.ts';
import {
  adaSelectingCompany,
  adaSignedIn,
  makeShellBff,
  shellCompositionRevision,
  signedInShellReads,
} from '../../../support/shell-bff-double.ts';
import type { ShellBffScript } from '../../../support/shell-bff-double.ts';

const hit = (moduleId: string, title: string): OntosSearchResult => ({
  kind: 'resource',
  ref: {
    moduleId: Schema.decodeUnknownSync(ModuleIdSchema)(moduleId),
    resourceId: Schema.decodeUnknownSync(ResourceIdSchema)(title),
    resourceType: `${moduleId}.record`,
    tenantId: Schema.decodeUnknownSync(TenantIdSchema)('00000000-0000-4000-8000-000000000101'),
  },
  title,
});
const response: OntosSearchResponse = {
  partial: false,
  reports: [],
  results: [hit('demo.crm', 'Morava')],
  total: 1,
};
const searchBff = (
  search: NonNullable<ShellBffScript['search']> = () => Effect.succeed(response),
  session: Parameters<typeof signedInShellReads>[0] = adaSignedIn,
) => makeShellBff({ ...signedInShellReads(session), search });
const request = (query: string) => new Request(`https://ontos.test/en/search?q=${encodeURIComponent(query)}`);

test('groups keep the first-hit ranking and use navigation labels with an id fallback', () => {
  const first = hit('work.tasks', 'First task');
  const second = hit('demo.crm', 'Customer');
  const third = hit('work.tasks', 'Second task');
  expect(groupSearchResults([first, second, third], [{ label: 'Tasks', moduleId: 'work.tasks' }])).toEqual([
    { label: 'Tasks', moduleId: 'work.tasks', results: [first, third] },
    { label: 'demo.crm', moduleId: 'demo.crm', results: [second] },
  ]);
  expect(groupSearchResults([], [{ label: 'Tasks', moduleId: 'work.tasks' }])).toEqual([]);
});

it.live('the browser loader sends the trimmed query and current composition through the real client', () => {
  const bff = searchBff();
  return Effect.gen(function* browserSearch() {
    yield* resetBrowserSessionCache;
    const model = yield* Effect.promise(() => loader({ request: request('  Morava  ') }));
    expect(bff.requests.filter(({ endpoint }) => endpoint === 'search').map(({ body }) => body)).toEqual([
      { compositionRevision: shellCompositionRevision, query: 'Morava' },
    ]);
    expect(model).toMatchObject({ query: 'Morava', response, state: 'ready' });
  }).pipe(Effect.provide(bff.browser));
});

it.live('an empty query returns an empty page without asking search', () => {
  const bff = searchBff();
  return Effect.gen(function* emptySearch() {
    yield* resetBrowserSessionCache;
    const model = yield* Effect.promise(() => loader({ request: request('   ') }));
    expect(model).toMatchObject({
      query: '',
      response: { partial: false, reports: [], results: [], total: 0 },
      state: 'ready',
    });
    expect(bff.requests.filter(({ endpoint }) => endpoint === 'search')).toEqual([]);
  }).pipe(Effect.provide(bff.browser));
});

for (const session of [{ state: 'anonymous' } as const, adaSelectingCompany]) {
  it.live(`a ${session.state} session cannot issue a search`, () => {
    const bff = searchBff(undefined, session);
    return Effect.gen(function* missingContext() {
      yield* resetBrowserSessionCache;
      const model = yield* Effect.promise(() => loader({ request: request('Morava') }));
      expect(model.state).toBe('selection_required');
      expect(bff.requests.filter(({ endpoint }) => endpoint === 'search')).toEqual([]);
    }).pipe(Effect.provide(bff.browser));
  });
}

it.live('a forbidden search fails closed without displaying a ready response', () => {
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
  return Effect.gen(function* forbiddenSearch() {
    yield* resetBrowserSessionCache;
    const model = yield* Effect.promise(() => loader({ request: request('Morava') }));
    expect(model).toMatchObject({ query: 'Morava', state: 'unavailable' });
    expect(model).not.toHaveProperty('response');
  }).pipe(Effect.provide(bff.browser));
});

it.live('a composition change asks for reload instead of presenting stale results', () => {
  const bff = searchBff(() =>
    Effect.fail(
      ShellReloadRequiredProblemSchema.make({
        detail: 'The composition changed.',
        status: 409,
        title: 'Reload required',
        type: 'about:blank',
      }),
    ),
  );
  return Effect.gen(function* changedComposition() {
    yield* resetBrowserSessionCache;
    const model = yield* Effect.promise(() => loader({ request: request('Morava') }));
    expect(model.state).toBe('reload_required');
    expect(model).not.toHaveProperty('response');
  }).pipe(Effect.provide(bff.browser));
});

it.live('partial coverage reports and the exact total survive the browser contract', () => {
  const partial: OntosSearchResponse = {
    ...response,
    partial: true,
    reports: [{ moduleId: ModuleIdSchema.make('work.tasks'), state: 'not-ready' }],
    total: 17,
  };
  const bff = searchBff(() => Effect.succeed(partial));
  return Effect.gen(function* partialSearch() {
    yield* resetBrowserSessionCache;
    const model = yield* Effect.promise(() => loader({ request: request('Morava') }));
    expect(model).toMatchObject({ response: partial, state: 'ready' });
  }).pipe(Effect.provide(bff.browser));
});
