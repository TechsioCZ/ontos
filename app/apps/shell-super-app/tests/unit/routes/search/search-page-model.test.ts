// @rstest-environment happy-dom
import { Effect, Layer, Schema } from 'effect';
import { expect, it, test } from 'effect-rstest';

import {
  ModuleIdSchema,
  ResourceIdSchema,
  ShellReloadRequiredProblemSchema,
  ShellTargetForbiddenProblemSchema,
} from '../../../../shared/browser-api.ts';
import type { OntosSearchReadInput, OntosSearchResponse, OntosSearchResult } from '../../../../shared/browser-api.ts';
import { resetBrowserSessionCache } from '../../../../src/routes/[lang]/home-page-model.ts';
import {
  groupSearchResults,
  incompleteSearchNotice,
  loader,
  searchPageHref,
} from '../../../../src/routes/[lang]/search/search-page-model.ts';
import {
  adaSignedIn,
  makeShellBff,
  shellCompositionRevision,
  signedInShellReads,
} from '../../../support/shell-bff-double.ts';
import type { ShellBffScript } from '../../../support/shell-bff-double.ts';

const hit = (moduleId: string, resourceId: string, title: string): OntosSearchResult => ({
  kind: 'resource',
  opens: { kind: 'record-view' },
  ref: {
    moduleId: Schema.decodeUnknownSync(ModuleIdSchema)(moduleId),
    resourceId: Schema.decodeUnknownSync(ResourceIdSchema)(resourceId),
    resourceType: `${moduleId}.record`,
  },
  title,
});

const answered = (results: readonly OntosSearchResult[], next?: string): OntosSearchResponse =>
  next === undefined
    ? { partial: false, reports: [], results, total: results.length }
    : { next, partial: false, reports: [], results, total: results.length + 1 };

test('hits group by kind of record in the order their first hit ranks, each named in the reader language', () => {
  const task = (resourceId: string, title: string): OntosSearchResult => ({
    ...hit('work.tasks', resourceId, title),
    ref: {
      moduleId: Schema.decodeUnknownSync(ModuleIdSchema)('work.tasks'),
      resourceId: Schema.decodeUnknownSync(ResourceIdSchema)(resourceId),
      resourceType: 'work.tasks.task',
    },
  });
  const groups = groupSearchResults(
    [
      hit('demo.crm', 'c-1', 'Client'),
      task('t-1', 'Task'),
      hit('demo.crm', 'c-2', 'Second client'),
      task('t-2', 'Next'),
    ],
    'cs',
  );
  expect(groups.map(({ label, results }) => [label, results.map(({ title }) => title)])).toEqual([
    [undefined, ['Client', 'Second client']],
    ['Úkol', ['Task', 'Next']],
  ]);
  expect(groupSearchResults([task('t-1', 'Task')], 'en').map(({ label }) => label)).toEqual(['Task']);
});

const labelOf = (moduleId: string) => (moduleId === 'finance.billing' ? 'Fakturace' : undefined);
const moduleOf = (id: string) => Schema.decodeUnknownSync(ModuleIdSchema)(id);

test('an incomplete answer names the agendas it did not cover and says when they are only being prepared', () => {
  expect(
    incompleteSearchNotice(
      [
        { moduleId: moduleOf('finance.billing'), state: 'not-ready' },
        { moduleId: moduleOf('work.tasks'), resourceType: 'work.tasks.task', state: 'not-ready' },
        { moduleId: moduleOf('demo.crm'), state: 'nothing-to-search' },
      ],
      'cs',
      labelOf,
    ),
  ).toEqual({ names: ['Fakturace', 'Úkol'], preparing: true });
  expect(
    incompleteSearchNotice(
      [{ moduleId: moduleOf('crm.x'), resourceType: 'crm.x.y', state: 'exact-lookup-only' }],
      'cs',
      labelOf,
    ),
  ).toEqual({ names: ['crm.x'], preparing: false });
});

test('the next-page href keeps the query and carries the opaque continuation', () => {
  expect(searchPageHref('/en/search', 'novák & co', 'opaque_1')).toBe('/en/search?cursor=opaque_1&q=nov%C3%A1k+%26+co');
});

/** A signed-in browser whose BFF answers each search with `answer` and records the payloads it received, in order. */
const searchBff = (answer: ShellBffScript['search']) => {
  const payloads: OntosSearchReadInput[] = [];
  const bff = makeShellBff({
    ...signedInShellReads(adaSignedIn),
    search: (payload) =>
      Effect.suspend(() => {
        payloads.push(payload);
        return answer === undefined ? Effect.die('unscripted search') : answer(payload);
      }),
  });
  return { ...bff, payloads };
};

const load = (url: string) =>
  Effect.gen(function* loadSearchPage() {
    yield* resetBrowserSessionCache;
    return yield* Effect.promise(() => loader({ request: new Request(url) }));
  });

it.live('a query is searched once and the answer is shown with its next-page link', () => {
  const bff = searchBff(() => Effect.succeed(answered([hit('demo.crm', 'c-1', 'Morava a.s.')], 'opaque_2')));
  return Effect.gen(function* browserSearch() {
    yield* Layer.build(bff.browser);
    const model = yield* load('https://ontos.test/en/search?q=%20Morava%20');
    expect(bff.payloads).toEqual([{ compositionRevision: shellCompositionRevision, query: 'Morava' }]);
    expect(model).toMatchObject({
      nextPageHref: '/en/search?cursor=opaque_2&q=Morava',
      query: 'Morava',
      state: 'ready',
    });
    expect(model.state === 'ready' ? model.response.results.map(({ title }) => title) : []).toEqual(['Morava a.s.']);
  });
});

it.live('the continuation of the URL is sent with the same query', () => {
  const bff = searchBff(() => Effect.succeed(answered([])));
  return Effect.gen(function* continuedSearch() {
    yield* Layer.build(bff.browser);
    const model = yield* load('https://ontos.test/en/search?q=Morava&cursor=opaque_2');
    expect(bff.payloads).toEqual([
      { compositionRevision: shellCompositionRevision, cursor: 'opaque_2', query: 'Morava' },
    ]);
    expect(model).toMatchObject({ query: 'Morava', state: 'ready' });
    expect(model).not.toHaveProperty('nextPageHref');
  });
});

it.live('a page without a query asks nothing and is ready with an empty answer', () => {
  const bff = searchBff(() => Effect.die('a blank query must not search'));
  return Effect.gen(function* blankSearch() {
    yield* Layer.build(bff.browser);
    const model = yield* load('https://ontos.test/en/search?q=%20%20');
    expect(bff.payloads).toEqual([]);
    expect(model).toMatchObject({
      query: '',
      response: { partial: false, reports: [], results: [], total: 0 },
      state: 'ready',
    });
  });
});

it.live('a stale release asks for a reload and a refused search is unavailable, never an empty answer', () => {
  const reload = Schema.decodeUnknownSync(ShellReloadRequiredProblemSchema)({
    _tag: 'ShellReloadRequiredProblem',
    detail: 'The composition changed.',
    status: 409,
    title: 'Reload required',
    type: 'https://ontos.dev/problems/reload-required',
  });
  const forbidden = Schema.decodeUnknownSync(ShellTargetForbiddenProblemSchema)({
    _tag: 'ShellTargetForbiddenProblem',
    detail: 'The principal cannot search here.',
    status: 403,
    title: 'Shell target forbidden',
    type: 'https://ontos.dev/problems/shell-target-forbidden',
  });
  const failures = [reload, forbidden];
  const bff = searchBff(() => Effect.fail(failures.shift() ?? forbidden));
  return Effect.gen(function* refusedSearch() {
    yield* Layer.build(bff.browser);
    expect(yield* load('https://ontos.test/en/search?q=Morava')).toMatchObject({ state: 'reload_required' });
    expect(yield* load('https://ontos.test/en/search?q=Morava')).toMatchObject({ state: 'unavailable' });
    expect(bff.payloads).toHaveLength(2);
  });
});
