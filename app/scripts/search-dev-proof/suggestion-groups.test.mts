import { Layer, Duration, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { ownerRefused } from '../search-local/outcomes.mts';
import { openShellClient } from '../search-local/session.mts';
import { CART_BASIS_READ_NEED, CART_SELECTIONS_NEED } from './axis-seed.mts';
import type { Exchange, JsonBody } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { ProofRecorder, proofRecorder } from './report.mts';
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
  privateImpactBasis,
  runSuggestionGroups,
} from './suggestion-groups.mts';
import type { AutocompleteSettings, SuggestionGroup, SuggestionGroupsOwner } from './suggestion-groups.mts';

/*
 * The suggestion-group checks against a scripted Catalog and Content owner and an in-memory Guest storefront that
 * suggests and searches what the owners made public, cut at the configured limits. A storefront that fills unused
 * room from another group, a refused publication, a configured limit and a turned-off autocomplete must each be
 * reported as what they are, and everything seeded must be retired or withdrawn again in every case.
 */

const MISSING_EN = 'missing en';
const ENGLISH_CONTROL = 'English Full Search finds the English-only page';
const CLEAR_ATTRIBUTE = 'clear attribute';
const LATE_DRAFT = 'late draft';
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
const decodeQuestion = Schema.decodeUnknownSync(Schema.Struct({ locale: Schema.String, query: Schema.String }));
const CATEGORY_STEP = groupStep('CATEGORIES');
const CONTENT_STEP = groupStep('CONTENT');
const SEEDED_STEP = `suggestions name the run Categories and Content for "${word}"`;
const CLEARED_STEP = `retired run Categories and withdrawn run Content leave the suggestions for "${word}"`;
const CLEARED_FULL_STEP = `retired run Categories and withdrawn run Content leave Full Search for "${word}"`;

interface StorefrontOptions {
  readonly backwards?: boolean;
  /** Full Search groups the storefront reports as turned off. */
  readonly disabledFullGroups?: readonly ('CATEGORIES' | 'CONTENT')[];
  /** A faulty storefront that names a retired Category or withdrawn Content in another hit. */
  readonly echoRetiredName?: boolean;
  readonly fault?:
    | 'empty instead'
    | 'products off'
    | 'short maximum'
    | 'draft'
    | 'late draft'
    | 'late english'
    | 'dead link'
    | 'replace'
    | 'english'
    | 'attribute'
    | 'count'
    | 'header'
    | 'link'
    | 'mask'
    | 'order'
    | 'zero'
    | 'cap'
    | 'ready'
    | 'missing draft'
    | 'not public'
    | typeof MISSING_EN
    | 'missing attribute'
    | 'missing profile';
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
type PageState = Map<string, { draft?: string; language: string; name: string; published: boolean; useKey?: string }>;

/** A published page as the scripted Content owner keeps it: selecting it for a use makes it public. */
const scriptedPage = (
  pages: PageState,
  calls: string[],
  name: string,
  language: string,
  options: StorefrontOptions,
) => {
  const id = nextId();
  calls.push(`publish content ${name}`);
  pages.set(id, { language, name, published: true });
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
    saveDraft: (title: string) =>
      options.fault === 'missing draft'
        ? Effect.fail(ownerRefused('seed', 'draft', 'content', 'refused'))
        : Effect.sync(() => {
            const page = pages.get(id);
            if (page) {
              page.draft = title;
              if (options.fault === 'replace') {
                page.name = title;
              }
            }
          }),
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
  let disabled = false;
  let marker = '';
  let settings = options.settings ?? DEFAULT_AUTOCOMPLETE;
  const calls: string[] = [];
  /** How often each route was asked each word: a late fault leaks only from a route's second answer on. */
  const asked = new Map<string, number>();
  const categories: CategoryState = new Map();
  const pages: PageState = new Map();
  const products = Array.from({ length: options.wideProducts ?? 0 }, (_, index) => ({
    link,
    matches: [],
    name: `Hrnek ${String(index)}`,
    productId: nextId(),
  }));
  const wideCategories = products.map(({ name }) => ({ categoryId: nextId(), link: pageLink(nextId()), name }));
  const widePages = products.map(({ name }) => ({
    contentId: nextId(),
    language: 'cs',
    link: pageLink(nextId()),
    name,
    useKey: 'wide',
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
    privateProduct: (value, _word, cleanups) =>
      Effect.sync(() => {
        if (options.fault === 'missing attribute') {
          return false;
        }
        marker = value;
        cleanups.push({
          run: Effect.sync(() => {
            marker = '';
            calls.push(CLEAR_ATTRIBUTE);
          }),
          step: CLEAR_ATTRIBUTE,
        });
        return true;
      }),
    profile: (label, next, off, observe) =>
      Effect.gen(function* profile() {
        if (options.fault === 'missing profile') {
          return;
        }
        const original = settings;
        yield* observe('original');
        settings = next;
        disabled = off;
        calls.push(`activate ${label}`);
        yield* observe('changed');
        settings = original;
        disabled = false;
        calls.push(`restore ${label}`);
        yield* observe('original');
      }),
    publishContent: (name, _ordinal, language) =>
      options.refusePublication === true || (language === 'en' && options.fault === MISSING_EN)
        ? Effect.fail(ownerRefused('seed', 'publish', 'content', 'refused'))
        : Effect.sync(() => scriptedPage(pages, calls, name, language, options)),
    settings: Effect.succeed(settings),
  };
  const publicCategories = (query: string) =>
    query === wideQuery
      ? wideCategories
      : [...categories.entries()]
          .filter(
            ([, { disclosed, name, retired }]) =>
              disclosed && (options.keepRetiredHits === true || !retired) && name.includes(query),
          )
          .map(([categoryId, { name }]) => ({ categoryId, link: pageLink(categoryId), name }));
  const seededContent = (query: string, late: boolean) =>
    [...pages.entries()].flatMap(([contentId, { draft, language, name, published, useKey }]) =>
      (language === 'cs' || options.fault === 'english' || (options.fault === 'late english' && late)) &&
      (options.keepRetiredHits === true || (published && useKey !== undefined)) &&
      (name.includes(query) ||
        ((options.fault === 'draft' || (options.fault === LATE_DRAFT && late)) && draft?.includes(query) === true))
        ? [{ contentId, language: 'cs', link: pageLink(contentId), name, useKey: useKey ?? 'retired' }]
        : [],
    );
  const publicContent = (query: string, late = false) => (query === wideQuery ? widePages : seededContent(query, late));
  const retiredName = () =>
    options.echoRetiredName === true
      ? ([...categories.values()].find(({ disclosed, retired }) => disclosed && retired)?.name ??
        [...pages.values()].find(({ published }) => !published)?.name)
      : undefined;
  const productsFor = (query: string) => {
    if (
      marker &&
      ((options.fault === 'attribute' && query === marker) || (options.fault === 'count' && query === word))
    ) {
      return [{ link, matches: [], name: 'Sklenice', productId: nextId() }];
    }
    if (query === wideQuery) {
      return !settings.enabled && options.fault === 'products off' ? [] : products;
    }
    const leaked = retiredName();
    return leaked === undefined ? [] : [{ link, matches: [], name: `Hrnek ${leaked}`, productId: nextId() }];
  };
  const localizedContent = (locale: string, query: string, late: boolean) =>
    locale === 'en'
      ? [...pages.entries()].flatMap(([contentId, page]) =>
          page.language === 'en' &&
          page.published &&
          page.useKey !== undefined &&
          page.name.includes(query) &&
          options.fault !== 'not public'
            ? [
                {
                  contentId,
                  language: page.language,
                  link: pageLink(contentId),
                  name: page.name,
                  useKey: page.useKey,
                },
              ]
            : [],
        )
      : publicContent(query, late);
  // `Inspirace <word>` finds the title match and the body-only match, in that order unless `backwards`.
  const fullContent = (locale: string, query: string, late: boolean) => {
    if (!query.startsWith('Inspirace ')) {
      return localizedContent(locale, query, late);
    }
    const rows = publicContent(groupsWord(token)).slice(0, 2);
    return options.backwards === true ? rows.toReversed() : rows;
  };
  const available: GuestRead = (route, body) =>
    Effect.sync(() => {
      const { locale, query } = decodeQuestion(body);
      const times = (asked.get(`${route} ${query}`) ?? 0) + 1;
      asked.set(`${route} ${query}`, times);
      const late = times > 1;
      if (route === 'listing') {
        const items = productsFor(query);
        const response = answer({ items, sort: 'RELEVANCE', state: 'results', total: items.length });
        return options.fault === 'header' && marker
          ? { ...response, headers: [['x-extra', marker]] as const }
          : response;
      }
      if (route === 'full') {
        const categoryRows = publicCategories(query);
        const contentRows = fullContent(locale, query, late);
        const off = options.fault === 'ready' ? { items: [], state: 'ready' } : { state: 'disabled' };
        return answer({
          categories:
            options.disabledFullGroups?.includes('CATEGORIES') === true
              ? { state: 'disabled' }
              : { items: categoryRows, state: 'ready' },
          content:
            disabled || options.disabledFullGroups?.includes('CONTENT') === true
              ? off
              : { items: contentRows, state: 'ready' },
          groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
          products: { items: productsFor(query), total: productsFor(query).length },
          state: 'results',
        });
      }
      if (!settings.enabled && options.fault === 'empty instead') {
        return answer({ groups: [], state: 'suggestions' });
      }
      if (!settings.enabled) {
        return answer({ state: 'disabled' });
      }
      const spill = options.spill ?? 0;
      const items = {
        CATEGORIES: publicCategories(query).slice(0, settings.limits.categories + spill),
        CONTENT: publicContent(query, late).slice(
          0,
          settings.limits.content + spill + (options.fault === 'cap' ? 1 : 0),
        ),
        PRODUCTS: productsFor(query).slice(
          0,
          options.wideSuggested ?? (options.fault === 'short maximum' ? 23 : settings.limits.products),
        ),
      };
      return answer({
        groups: (options.fault === 'order' ? DEFAULT_AUTOCOMPLETE : settings).groupOrder
          .filter((group) => limitOf(settings, group) > 0 || options.fault === 'zero')
          .map((group) => ({ group, items: items[group] })),
        state: 'suggestions',
      });
    });
  const http = HttpClient.make((request, address) => {
    const item = [...publicCategories(''), ...publicContent('')].find((row) => row.link.url === address.href);
    return item === undefined || options.fault === 'dead link'
      ? Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              options.fault === 'mask'
                ? [...pages.values(), ...categories.values()].map((row) => row.name).join(' ')
                : 'gone',
              { status: options.fault === 'link' ? 200 : 404 },
            ),
          ),
        )
      : Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(`<main><h1>${item.name}</h1></main>`, { headers: { 'content-type': 'text/html' } }),
          ),
        );
  });
  return { calls, categories, http, owner, pages, read: available };
};

const prove = (options: StorefrontOptions = {}, wide: Option.Option<string> = Option.none()) =>
  Effect.gen(function* run() {
    const storefront = scriptedStorefront(options);
    yield* runSuggestionGroups({
      englishStorefront: options.fault !== MISSING_EN,
      owner: storefront.owner,
      read: storefront.read,
      timeout: Duration.millis(200),
      token,
      wideQuery: wide,
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, storefront.http),
      Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    const verdict = (step: string) => checks.find((proof) => proof.step === step)?.verdict;
    return { ...storefront, checks, verdict };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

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
      ['full search: Category title before description', 'BLOCKED'],
      ['full search: Content title before body', 'BLOCKED'],
      [ENGLISH_CONTROL, 'PASS'],
      ...['full', 'suggestions'].flatMap((route) =>
        ['shared word', 'unique word'].map((by) => [`cs ${route} excludes English-only page by ${by}`, 'PASS']),
      ),
      ...['listing', 'full', 'suggestions'].map((route) => [
        `ungranted Catalog attribute stays hidden on ${route}`,
        'PASS',
      ]),
      ...['listing', 'full', 'suggestions'].map((route) => [
        `private field leaves shared totals unchanged on ${route}`,
        'PASS',
      ]),
      ...['draft', 'koncept'].flatMap((label) =>
        ['listing', 'full', 'suggestions'].map((route) => [`${label} stays hidden on ${route}`, 'PASS']),
      ),
      ...['full', 'suggestions'].map((route) => [`published title survives draft on ${route}`, 'PASS']),
      [PRODUCT_CAP_STEP, 'BLOCKED'],
    ]);
    expect(result.checks.filter(({ phase }) => phase === 'cleanup').every(({ verdict }) => verdict === 'PASS')).toBe(
      true,
    );
    expect(result.verdict(CLEARED_STEP)).toBe('PASS');
    expect(result.verdict(CLEARED_FULL_STEP)).toBe('PASS');
    expect(result.calls.filter((call) => /^(?:retire|withdraw|unset)/u.test(call))).toHaveLength(11);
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
    expect(result.calls).toContain(`activate ${DEFAULTS_STEP}`);
    expect(result.verdict(DEFAULTS_STEP)).toBe('BLOCKED');
    expect(result.verdict(`${DEFAULTS_STEP}: ${CONTENT_STEP}`)).toBe('PASS');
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

for (const backwards of [true, false]) {
  it.live(`Content order reversed: ${String(backwards)}`, () =>
    Effect.gen(function* test() {
      const result = yield* prove({ backwards, settings: { ...DEFAULT_AUTOCOMPLETE, contentText: true } });
      expect(result.verdict('full search: Content title before body')).toBe(backwards ? 'FAIL' : 'PASS');
      expect(result.verdict(CLEARED_FULL_STEP)).toBe('PASS');
    }),
  );
}

const customLabel = 'Content first 3/0/1';
const offLabel = 'disable Content suggestions';
const disabledLabel = 'disable Full Search Content';
it.live('checks independent limits and order, disabled Content and rollback', () =>
  Effect.gen(function* profiles() {
    const result = yield* prove({ wideProducts: 7 }, Option.some(wideQuery));
    for (const step of [ORDER_STEP, CATEGORY_STEP, CONTENT_STEP, PRODUCT_CAP_STEP]) {
      expect(result.verdict(`${customLabel}: ${step}`)).toBe('PASS');
    }
    expect(result.verdict(`${offLabel}: ${CONTENT_STEP}`)).toBe('PASS');
    expect(result.verdict(`${offLabel}: ${CATEGORY_STEP}`)).toBe('PASS');
    expect(result.calls).toContain(`restore ${offLabel}`);
    expect(result.verdict(`${disabledLabel}: Full Search Content is disabled, not ready-empty`)).toBe('PASS');
    expect(result.verdict(`${disabledLabel}: Content suggestions stay on independently`)).toBe('PASS');
    expect(result.calls).toContain(CLEAR_ATTRIBUTE);
    expect(result.checks.filter((row) => row.step.startsWith('former '))).toHaveLength(6);
  }),
);
it.live('rejects disclosure, replacement, stale links and settings errors and still restores', () =>
  Effect.gen(function* errors() {
    for (const [fault, step] of [
      ['draft', 'draft stays hidden on full'],
      ['draft', 'koncept stays hidden on suggestions'],
      [LATE_DRAFT, 'draft stays hidden on full'],
      [LATE_DRAFT, 'koncept stays hidden on suggestions'],
      ['late english', 'cs suggestions excludes English-only page by unique word'],
      ['replace', 'published title survives draft on full'],
      ['english', 'cs suggestions excludes English-only page by unique word'],
      ['english', 'cs full excludes English-only page by shared word'],
      ['attribute', 'ungranted Catalog attribute stays hidden on full'],
      ['count', 'private field leaves shared totals unchanged on listing'],
      ['header', 'ungranted Catalog attribute stays hidden on listing'],
      ['link', 'former category link masks withdrawn record'],
      ['mask', 'former content link masks withdrawn record'],
      ['order', `${customLabel}: ${ORDER_STEP}`],
      ['zero', `${customLabel}: ${CATEGORY_STEP}`],
      ['zero', `${offLabel}: ${CONTENT_STEP}`],
      ['cap', `${customLabel}: ${CONTENT_STEP}`],
      ['ready', `${disabledLabel}: Full Search Content is disabled, not ready-empty`],
    ] as const) {
      const result = yield* prove({ fault });
      expect([fault, result.verdict(step)]).toEqual([fault, 'FAIL']);
      expect(leftNothingPublic(result)).toBe(true);
      expect(result.calls).toContain(`restore ${disabledLabel}`);
    }
  }),
);
it.live('blocks absent authoring, private Catalog fixture and safe configuration baseline', () =>
  Effect.gen(function* missing() {
    for (const [fault, step] of [
      ['missing draft', 'unpublished Content revision'],
      [MISSING_EN, 'English-only publication'],
      ['missing attribute', 'ungranted Catalog attribute'],
      ['missing profile', customLabel],
      ['dead link', 'former content link masks withdrawn record'],
    ] as const) {
      const result = yield* prove({ fault });
      expect(result.verdict(step)).toBe('BLOCKED');
      expect(leftNothingPublic(result)).toBe(true);
    }
  }),
);

it.live('requires one simultaneous maximum answer, not truncated, reordered or without a wide fixture', () =>
  Effect.gen(function* maxima() {
    const step = 'maximum suggestion limits: all three groups served together at their maxima in configured order';
    for (const [fault, expected] of [
      [undefined, 'PASS'],
      ['short maximum', 'FAIL'],
      ['order', 'FAIL'],
    ] as const) {
      const result = yield* prove(fault ? { fault, wideProducts: 24 } : { wideProducts: 24 }, Option.some(wideQuery));
      expect(result.verdict(step)).toBe(expected);
      expect(result.calls).toContain('restore maximum suggestion limits');
    }
    expect((yield* prove()).verdict(step)).toBe('BLOCKED');
    // One candidate short of the maxima in every group: a fixture gap, never a FAIL of the order or the count.
    for (const options of [{ wideProducts: 23 }, { fault: 'order', wideProducts: 23 }] as const) {
      expect((yield* prove(options, Option.some(wideQuery))).verdict(step)).toBe('BLOCKED');
    }
  }),
);

it.live('distinguishes autocomplete off from empty suggestions and preserves the same live Products', () =>
  Effect.gen(function* off() {
    const disabled = 'autocomplete off: suggestions report disabled';
    const mandatory = 'autocomplete off: Full Search Products stay on';
    const wide = Option.some(wideQuery);
    const result = yield* prove({ wideProducts: 7 }, wide);
    expect(result.verdict(disabled)).toBe('PASS');
    expect(result.verdict(mandatory)).toBe('PASS');
    expect(result.calls).toContain('restore autocomplete off');
    expect((yield* prove({ fault: 'empty instead', wideProducts: 7 }, wide)).verdict(disabled)).toBe('FAIL');
    expect((yield* prove({ fault: 'products off', wideProducts: 7 }, wide)).verdict(mandatory)).toBe('FAIL');
    expect((yield* prove()).verdict(mandatory)).toBe('BLOCKED');
  }),
);

it.live('never credits a Czech absence without a public English positive control', () =>
  Effect.gen(function* english() {
    for (const [fault, expected] of [
      [MISSING_EN, 'BLOCKED'],
      ['not public', 'FAIL'],
    ] as const) {
      const result = yield* prove({ fault });
      expect(result.verdict(ENGLISH_CONTROL)).toBe(expected);
      for (const route of ['suggestions', 'full']) {
        expect(result.verdict(`cs ${route} excludes English-only page by shared word`)).toBe('BLOCKED');
        expect(result.verdict(`cs ${route} excludes English-only page by unique word`)).toBe('BLOCKED');
      }
      expect(leftNothingPublic(result)).toBe(true);
    }
  }),
);

/** Cart's answer to demo-owner's basis read: a token of an empty or an occupied population, or a refusal. */
const BasisAnswerSchema = Schema.Literals(['empty', 'occupied', 'refused']);
const basisTenant = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const emptyDigest = 'a117288688ad59388f308b82aa30755bcd67d6461625521d70a42c11912dcc05';
const scriptedCart =
  (reply: typeof BasisAnswerSchema.Type, asked: string[]): typeof fetch =>
  async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith('gateway-context')) {
      return Response.json({
        apiBaseUrl: '/commerce-cart-api',
        compositionRevision: 'a'.repeat(64),
        expiresAt: 2_000_000_000,
        token: 'x',
      });
    }
    asked.push(pathname);
    if (reply === 'refused') {
      return Response.json(
        {
          _tag: 'OpenSelectionImpactBasisForbiddenProblem',
          detail: 'The principal is not permitted to read this',
          status: 403,
          title: 'Forbidden',
          type: 'https://ontos.dev/problems/forbidden',
        },
        { headers: { 'content-type': 'application/problem+json' }, status: 403 },
      );
    }
    const digest = reply === 'empty' ? emptyDigest : 'd'.repeat(64);
    return Response.json({ revisionToken: `cart:v2:${basisTenant}:7:${digest}`, tenantId: basisTenant });
  };
const askCartBasis = (reply: typeof BasisAnswerSchema.Type) => {
  const asked: string[] = [];
  return Effect.gen(function* basis() {
    const shellOrigin = 'https://shell.invalid';
    const services = yield* Layer.build(Layer.merge(FetchHttpClient.layer, SecureRandom.layerWebCrypto));
    const session = {
      client: yield* openShellClient(shellOrigin).pipe(Effect.provideContext(services)),
      compositionRevision: 'a'.repeat(64),
      email: 'owner@example.invalid',
      principalId: 'owner',
      shellOrigin,
      tenantId: basisTenant,
    };
    const found = yield* privateImpactBasis(session, 'run').pipe(Effect.provideContext(services));
    const checks = yield* (yield* ProofRecorder).checks;
    return { asked, checks: checks.map(({ expected, step, verdict }) => [step, verdict, expected]), found };
  }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, scriptedCart(reply, asked)),
    Effect.provideServiceEffect(ProofRecorder, proofRecorder),
  );
};

it.effect("types the private probe Product on Cart's own basis read, never an operator's value", () =>
  Effect.gen(function* basis() {
    const empty = yield* askCartBasis('empty');
    expect(empty.found).toEqual(Option.some(`cart:v2:${basisTenant}:7:${emptyDigest}`));
    expect(empty.checks).toEqual([]);
    expect(empty.asked).toHaveLength(1);
    expect(empty.asked[0]?.endsWith('/reads/open-selection-impact-basis')).toBe(true);
    const occupied = yield* askCartBasis('occupied');
    expect(Option.isNone(occupied.found)).toBe(true);
    expect(occupied.checks).toEqual([['private Cart impact basis', 'BLOCKED', CART_SELECTIONS_NEED]]);
    const refused = yield* askCartBasis('refused');
    expect(Option.isNone(refused.found)).toBe(true);
    expect(refused.checks).toEqual([['private Cart impact basis', 'BLOCKED', CART_BASIS_READ_NEED]]);
  }),
);
