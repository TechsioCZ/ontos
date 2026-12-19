import { Duration, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { ownerRefused } from '../search-local/outcomes.mts';
import type { Exchange, JsonBody } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';
import {
  DEFAULTS_STEP,
  DEFAULT_AUTOCOMPLETE,
  GROUPS_STEP,
  NO_PRODUCT_STEP,
  ORDER_STEP,
  PRODUCT_CAP_STEP,
  groupStep,
  groupsWord,
  judgeProductCap,
  runSuggestionGroups,
} from './suggestion-groups.mts';
import type { AutocompleteSettings, SuggestionGroup, SuggestionGroupsOwner } from './suggestion-groups.mts';

/*
 * The suggestion-group checks against a scripted Catalog and Content owner and an in-memory Guest storefront that
 * suggests and searches what the owners made public, cut at the configured limits. A storefront that fills unused
 * room from another group, a refused publication, a configured limit and a turned-off autocomplete must each be
 * reported as what they are, and everything seeded must be retired or withdrawn again in every case.
 */

const token = 'zkabcdefghij';
const word = groupsWord(token);
const wideQuery = 'hrnek';
const CATEGORY_LINK_STEP = 'full search Category link opens that exact Category';
const ARTICLE_LINK_STEP = 'full search article link opens that exact article';
const pageLink = (id: string) => ({ state: 'available', url: `https://shop.example.invalid/${id}` });
const link = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
let ids = 0;
const nextId = () => {
  ids += 1;
  return `00000000-0000-4000-8000-${String(ids).padStart(12, '0')}`;
};
const answer = (body: JsonBody): Exchange => ({ body: JSON.stringify(body), elapsedMs: 1, status: 200 });
/** The question every Guest route of this proof sends: its words in `query`. */
const decodeQuestion = Schema.decodeUnknownSync(Schema.Struct({ query: Schema.String }));
const CATEGORY_STEP = groupStep('CATEGORIES');
const CONTENT_STEP = groupStep('CONTENT');
const SEEDED_STEP = `suggestions name the run Categories and Content for "${word}"`;
const CLEARED_STEP = `retired run Categories and withdrawn run Content leave the suggestions for "${word}"`;
const CLEARED_FULL_STEP = `retired run Categories and withdrawn run Content leave Full Search for "${word}"`;

interface StorefrontOptions {
  /** Full Search groups the storefront reports as turned off. */
  readonly disabledFullGroups?: readonly ('CATEGORIES' | 'CONTENT')[];
  /** A faulty storefront that names a retired Category or withdrawn Content in another hit. */
  readonly echoRetiredName?: boolean;
  /** A faulty storefront that keeps retired Categories and withdrawn Content public. */
  readonly keepRetiredHits?: boolean;
  readonly refusePublication?: boolean;
  readonly settings?: AutocompleteSettings;
  /** Suggestion rows a faulty storefront adds to a group from the room Products did not use. */
  readonly spill?: number;
  /** Products the wide query finds in Full Search. */
  readonly wideProducts?: number;
  /** Product suggestions the storefront gives for the wide query, whatever the limit. */
  readonly wideSuggested?: number;
}

type CategoryState = Map<string, { disclosed: boolean; name: string; retired: boolean }>;
type PageState = Map<string, { name: string; published: boolean; useKey?: string }>;

/** A published page as the scripted Content owner keeps it: selecting it for a use makes it public. */
const scriptedPage = (pages: PageState, calls: string[], name: string) => {
  const id = nextId();
  calls.push(`publish content ${name}`);
  pages.set(id, { name, published: true });
  const unset = (useKey: string) =>
    Effect.sync(() => {
      calls.push(`unset ${useKey}`);
      const page = pages.get(id);
      if (page !== undefined) {
        delete page.useKey;
      }
    });
  return {
    id,
    name,
    select: (useKey: string) =>
      Effect.sync(() => {
        calls.push(`select ${useKey}`);
        const page = pages.get(id);
        if (page !== undefined) {
          page.useKey = useKey;
        }
        return { unset: unset(useKey) };
      }),
    withdraw: Effect.sync(() => {
      calls.push(`withdraw content ${name}`);
      const page = pages.get(id);
      if (page !== undefined) {
        page.published = false;
      }
    }),
  };
};

const scriptedCategory = (categories: CategoryState, calls: string[], name: string) => {
  const id = nextId();
  calls.push(`create category ${name}`);
  categories.set(id, { disclosed: false, name, retired: false });
  return {
    id,
    name,
    retire: Effect.sync(() => {
      calls.push(`retire category ${name}`);
      const category = categories.get(id);
      if (category !== undefined) {
        category.retired = true;
      }
    }),
  };
};

const LIMIT_KEY = { CATEGORIES: 'categories', CONTENT: 'content', PRODUCTS: 'products' } as const;
const limitOf = (settings: AutocompleteSettings, group: SuggestionGroup) => settings.limits[LIMIT_KEY[group]];

/** Catalog, Content and the Guest storefront over one shared state. */
const scriptedStorefront = (options: StorefrontOptions = {}) => {
  const settings = options.settings ?? DEFAULT_AUTOCOMPLETE;
  const calls: string[] = [];
  const categories: CategoryState = new Map();
  const pages: PageState = new Map();
  const products = Array.from({ length: options.wideProducts ?? 0 }, (_, index) => ({
    link,
    matches: [],
    name: `Hrnek ${String(index)}`,
    productId: nextId(),
  }));
  const owner: SuggestionGroupsOwner = {
    createCategory: (name) => Effect.sync(() => scriptedCategory(categories, calls, name)),
    discloseCategories: (seeded) =>
      Effect.sync(() => {
        calls.push(`disclose ${String(seeded.length)} categories`);
        for (const { id } of seeded) {
          const category = categories.get(id);
          if (category !== undefined) {
            category.disclosed = true;
          }
        }
      }),
    publishContent: (name) =>
      options.refusePublication === true
        ? Effect.fail(ownerRefused('seed', 'publish', 'content', 'refused'))
        : Effect.sync(() => scriptedPage(pages, calls, name)),
    settings: Effect.succeed(settings),
  };
  const publicCategories = (query: string) =>
    [...categories.entries()]
      .filter(
        ([, { disclosed, name, retired }]) =>
          disclosed && (options.keepRetiredHits === true || !retired) && name.includes(query),
      )
      .map(([categoryId, { name }]) => ({ categoryId, link: pageLink(categoryId), name }));
  const publicContent = (query: string) =>
    [...pages.entries()].flatMap(([contentId, { name, published, useKey }]) =>
      (options.keepRetiredHits === true || (published && useKey !== undefined)) && name.includes(query)
        ? [{ contentId, language: 'cs', link: pageLink(contentId), name, useKey: useKey ?? 'retired' }]
        : [],
    );
  const retiredName = () =>
    options.echoRetiredName === true
      ? ([...categories.values()].find(({ disclosed, retired }) => disclosed && retired)?.name ??
        [...pages.values()].find(({ published }) => !published)?.name)
      : undefined;
  const productsFor = (query: string) => {
    if (query === wideQuery) {
      return products;
    }
    const leaked = retiredName();
    return leaked === undefined ? [] : [{ link, matches: [], name: `Hrnek ${leaked}`, productId: nextId() }];
  };
  const read: GuestRead = (route, body) =>
    Effect.sync(() => {
      const { query } = decodeQuestion(body);
      if (route === 'full') {
        const categoryRows = publicCategories(query);
        const contentRows = publicContent(query);
        return answer({
          categories:
            options.disabledFullGroups?.includes('CATEGORIES') === true
              ? { state: 'disabled' }
              : { items: categoryRows, state: 'ready' },
          content:
            options.disabledFullGroups?.includes('CONTENT') === true
              ? { state: 'disabled' }
              : { items: contentRows, state: 'ready' },
          groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
          products: { items: productsFor(query), total: productsFor(query).length },
          state: 'results',
        });
      }
      if (!settings.enabled) {
        return answer({ state: 'disabled' });
      }
      const spill = options.spill ?? 0;
      const items = {
        CATEGORIES: publicCategories(query).slice(0, settings.limits.categories + spill),
        CONTENT: publicContent(query).slice(0, settings.limits.content + spill),
        PRODUCTS: productsFor(query).slice(0, options.wideSuggested ?? settings.limits.products),
      };
      return answer({
        groups: settings.groupOrder
          .filter((group) => limitOf(settings, group) > 0)
          .map((group) => ({ group, items: items[group] })),
        state: 'suggestions',
      });
    });
  const http = HttpClient.make((request, address) => {
    const item = [...publicCategories(''), ...publicContent('')].find((row) => row.link.url === address.href);
    return item === undefined
      ? Effect.die(`Unexpected request to ${request.url}`)
      : Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(`<main><h1>${item.name}</h1></main>`, { headers: { 'content-type': 'text/html' } }),
          ),
        );
  });
  return { calls, categories, http, owner, pages, read };
};

const prove = (options: StorefrontOptions = {}, wide: Option.Option<string> = Option.none()) =>
  Effect.gen(function* run() {
    const storefront = scriptedStorefront(options);
    yield* runSuggestionGroups({
      owner: storefront.owner,
      read: storefront.read,
      timeout: Duration.seconds(2),
      token,
      wideQuery: wide,
    }).pipe(Effect.provideService(HttpClient.HttpClient, storefront.http), Effect.provide(SecureRandom.layerWebCrypto));
    const checks = yield* (yield* ProofRecorder).checks;
    const verdict = (step: string) => checks.find((proof) => proof.step === step)?.verdict;
    return { ...storefront, checks, verdict };
  }).pipe(Effect.provide(ProofRecorderLive));

/** Nothing the run seeded is still public: every Category retired, every page withdrawn and its use unset. */
const leftNothingPublic = (result: Effect.Success<ReturnType<typeof prove>>) =>
  [...result.categories.values()].every(({ retired }) => retired) &&
  [...result.pages.values()].every(({ published, useKey }) => !published && useKey === undefined);

it.live('proves the default 5/2/2 groups on three seeded Categories and pages, then retires and withdraws them', () =>
  Effect.gen(function* wellBehaved() {
    const result = yield* prove();
    expect(
      result.checks.filter(({ phase }) => phase === 'storefront').map(({ step, verdict }) => [step, verdict]),
    ).toEqual([
      [DEFAULTS_STEP, 'PASS'],
      [SEEDED_STEP, 'PASS'],
      [ORDER_STEP, 'PASS'],
      [NO_PRODUCT_STEP, 'PASS'],
      [CATEGORY_STEP, 'PASS'],
      [CONTENT_STEP, 'PASS'],
      [CATEGORY_LINK_STEP, 'PASS'],
      [CATEGORY_LINK_STEP, 'PASS'],
      [CATEGORY_LINK_STEP, 'PASS'],
      [ARTICLE_LINK_STEP, 'PASS'],
      [ARTICLE_LINK_STEP, 'PASS'],
      [ARTICLE_LINK_STEP, 'PASS'],
      [PRODUCT_CAP_STEP, 'BLOCKED'],
    ]);
    expect(result.checks.filter(({ phase }) => phase === 'cleanup').every(({ verdict }) => verdict === 'PASS')).toBe(
      true,
    );
    expect(result.verdict(CLEARED_STEP)).toBe('PASS');
    expect(result.verdict(CLEARED_FULL_STEP)).toBe('PASS');
    expect(result.calls.filter((call) => /^(?:retire|withdraw|unset)/u.test(call))).toHaveLength(9);
    expect(leftNothingPublic(result)).toBe(true);
  }),
);

it.live('fails when a retired Category or withdrawn Content still appears in suggestions or Full Search', () =>
  Effect.gen(function* stillThere() {
    const result = yield* prove({ keepRetiredHits: true });
    expect(result.verdict(CLEARED_STEP)).toBe('FAIL');
    expect(result.verdict(CLEARED_FULL_STEP)).toBe('FAIL');
  }),
);

it.live('fails when another hit names a retired Category or withdrawn Content in suggestions or Full Search', () =>
  Effect.gen(function* leakedName() {
    const result = yield* prove({ echoRetiredName: true });
    expect(result.verdict(CLEARED_STEP)).toBe('FAIL');
    expect(result.verdict(CLEARED_FULL_STEP)).toBe('FAIL');
  }),
);

it.live('blocks the Full Search cleanup when Full Search turns the Category or Content group off', () =>
  Effect.gen(function* disabledGroup() {
    for (const group of ['CATEGORIES', 'CONTENT'] as const) {
      const result = yield* prove({ disabledFullGroups: [group] });
      expect(result.verdict(CLEARED_STEP)).toBe('PASS');
      expect(result.verdict(CLEARED_FULL_STEP)).toBe('BLOCKED');
    }
  }),
);

it.live('fails a storefront that fills a group from room Products did not use', () =>
  Effect.gen(function* spill() {
    const result = yield* prove({ spill: 1 });
    expect(result.verdict(CATEGORY_STEP)).toBe('FAIL');
    expect(result.verdict(CONTENT_STEP)).toBe('FAIL');
    expect(leftNothingPublic(result)).toBe(true);
  }),
);

it.live('blocks the groups when Content refuses to publish, and still retires the seeded Categories', () =>
  Effect.gen(function* refused() {
    const result = yield* prove({ refusePublication: true });
    expect(result.verdict(GROUPS_STEP)).toBe('BLOCKED');
    expect(result.verdict(CATEGORY_STEP)).toBeUndefined();
    expect(result.calls.filter((call) => call.startsWith('retire'))).toHaveLength(3);
    expect(result.verdict(CLEARED_STEP)).toBe('PASS');
    expect(leftNothingPublic(result)).toBe(true);
  }),
);

it.live('judges a configured order and limits as configured, and a zero limit as a group left out', () =>
  Effect.gen(function* configured() {
    const result = yield* prove({
      settings: {
        enabled: true,
        groupOrder: ['CONTENT', 'PRODUCTS', 'CATEGORIES'],
        limits: { categories: 1, content: 0, products: 5 },
      },
    });
    expect(result.verdict(DEFAULTS_STEP)).toBe('BLOCKED');
    expect(result.verdict(ORDER_STEP)).toBe('PASS');
    expect(result.verdict(CATEGORY_STEP)).toBe('PASS');
    expect(result.verdict(CONTENT_STEP)).toBe('PASS');
    expect(leftNothingPublic(result)).toBe(true);
  }),
);

it.live('blocks rather than seeds when autocomplete is turned off', () =>
  Effect.gen(function* disabled() {
    const result = yield* prove({ settings: { ...DEFAULT_AUTOCOMPLETE, enabled: false } });
    expect(result.verdict(GROUPS_STEP)).toBe('BLOCKED');
    expect(result.calls).toEqual([]);
  }),
);

it.live('proves the Product limit on a wide word, fails an overfull group and blocks a word with too few', () =>
  Effect.gen(function* products() {
    const wide = Option.some(wideQuery);
    expect((yield* prove({ wideProducts: 7 }, wide)).verdict(PRODUCT_CAP_STEP)).toBe('PASS');
    expect((yield* prove({ wideProducts: 7, wideSuggested: 6 }, wide)).verdict(PRODUCT_CAP_STEP)).toBe('FAIL');
    expect((yield* prove({ wideProducts: 4 }, wide)).verdict(PRODUCT_CAP_STEP)).toBe('BLOCKED');
  }),
);

it('fails Product suggestions out of Full Search order or naming a Product twice', () => {
  const items = Array.from({ length: 7 }, () => ({ link, matches: [], name: 'Hrnek', productId: nextId() }));
  const full = answer({
    categories: { items: [], state: 'ready' },
    content: { items: [], state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: { items, total: items.length },
    state: 'results',
  });
  const suggesting = (rows: readonly (typeof items)[number][]) =>
    answer({ groups: [{ group: 'PRODUCTS', items: rows }], state: 'suggestions' });
  const judge = (rows: readonly (typeof items)[number][]) =>
    judgeProductCap({ full, settings: DEFAULT_AUTOCOMPLETE, suggestions: suggesting(rows) }).verdict;
  const [first, second, third, fourth, fifth] = items;
  if (
    first === undefined ||
    second === undefined ||
    third === undefined ||
    fourth === undefined ||
    fifth === undefined
  ) {
    throw new Error('seven Products expected');
  }
  expect(judge([first, second, third, fourth, fifth])).toBe('PASS');
  expect(judge([second, first, third, fourth, fifth])).toBe('FAIL');
  expect(judge([first, first, third, fourth, fifth])).toBe('FAIL');
  expect(
    judgeProductCap({ full, settings: DEFAULT_AUTOCOMPLETE, suggestions: { body: '', elapsedMs: 1, status: 503 } })
      .verdict,
  ).toBe('FAIL');
});
