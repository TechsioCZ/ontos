import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { Option, Result, Schema } from 'effect';
import { SEARCH_MEDIA_TYPE, SearchAnswerSchema, SearchQuestionSchema } from '../../src/search/search-wire.ts';
import type { SearchAnswer, SearchQuestion } from '../../src/search/search-wire.ts';
import type { documentOf as renderDocument } from './search-harness-render.tsx';

declare global {
  interface Window {
    __marker?: number;
  }
}

const ORIGIN = 'http://storefront.harness.test';
const require = createRequire(import.meta.url);

/*
 * Playwright compiles every file it loads with its own JSX runtime, which the real components cannot run on. So the
 * server side of the page, the first HTML, is bundled apart by esbuild and loaded from there.
 */
const documentRenderer = async (): Promise<typeof renderDocument> => {
  const bundle = await build({
    alias: { '@modern-js/runtime/head': fileURLToPath(new URL('harness-server-head.tsx', import.meta.url)) },
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    bundle: true,
    entryPoints: [fileURLToPath(new URL('search-harness-render.tsx', import.meta.url))],
    format: 'esm',
    jsx: 'automatic',
    logLevel: 'error',
    platform: 'node',
    write: false,
  });
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'storefront-harness-')), 'render.mjs');
  await writeFile(file, bundle.outputFiles[0]?.text ?? '');
  const loaded: { documentOf: typeof renderDocument } = await import(file);
  return loaded.documentOf;
};

const assets = async () => {
  const client = await build({
    bundle: true,
    entryPoints: [fileURLToPath(new URL('search-harness-client.tsx', import.meta.url))],
    format: 'iife',
    jsx: 'automatic',
    logLevel: 'error',
    platform: 'browser',
    write: false,
  });
  return new Map([
    ['/search-client.js', { body: client.outputFiles[0]?.text ?? '', type: 'text/javascript' }],
    ['/styles.css', { body: await readFile(require.resolve('@techsio/ui-kit/styles.css'), 'utf-8'), type: 'text/css' }],
    ['/theme.css', { body: await readFile(require.resolve('@techsio/ui-kit/theme.css'), 'utf-8'), type: 'text/css' }],
  ]);
};

const audience = { company: Option.none<string>(), market: Option.none<string>(), signedIn: false };
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const link = (url: string) => ({ state: 'available', url }) as const;
const product = (name: string, index: number) => ({
  link: link(`/cs/p/${index + 1}`),
  matches: [],
  name,
  productId: id(index + 1),
});
const categories = ['Nářadí', 'Díly'].map((name, index) => ({
  categoryId: id(index + 4),
  link: link(`/cs/c/${index}`),
  name,
}));
const content = ['Rady', 'Tipy'].map((name, index) => ({
  contentId: id(index + 6),
  language: 'cs-CZ',
  link: link(`/cs/a/${index}`),
  name,
  useKey: 'article',
}));
const answerOf = (question: SearchQuestion): SearchAnswer => {
  const identity = { audience: question.query === 'zmena' ? { ...audience, signedIn: true } : audience, question };
  const { kind, query } = question;
  if (query === 'neplatne') {
    return { identity, outcome: 'REFUSED', reason: 'REQUEST_INVALID' };
  }
  if (query === 'prihlasit') {
    return { identity, outcome: 'REFUSED', reason: 'SIGN_IN_REQUIRED' };
  }
  if (query === 'chyba') {
    return { identity, outcome: 'REFUSED', reason: 'SEARCH_UNAVAILABLE' };
  }
  if (kind === 'full') {
    return {
      answer: {
        categories: { items: categories, state: 'ready' },
        content: { items: content, state: 'ready' },
        groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
        products: { items: [] },
        state: 'results',
      },
      identity,
      kind,
      outcome: 'ANSWER',
    };
  }
  if (kind === 'list' && query === 'ceny') {
    return {
      answer: {
        facets: {
          items: [],
          state: 'ready',
          uncounted: [{ key: { kind: 'brand' }, values: [{ value: { brandId: id(7), kind: 'brand' } }] }],
        },
        items: [
          {
            ...product('A', 0),
            prices: [
              {
                amount: '12.34',
                authority: 'DISPLAY_ONLY',
                currencyCode: 'USD',
                evaluatedAt: '2026-01-01T00:00:00Z',
                outcome: 'PRICED',
                quantity: '1',
                taxBasis: 'PRE_TAX',
                unitId: id(9),
                variantId: id(8),
              },
            ],
          },
        ],
        metricScope: 'PRODUCT_LEVEL',
        sort: 'RELEVANCE',
        state: 'results',
        total: 1,
      },
      identity,
      kind,
      outcome: 'ANSWER',
    };
  }
  const offered = ['TITLE_ASC', 'RELEVANCE'] as const;
  if (kind === 'list' && question.sort !== undefined && !offered.some((sort) => sort === question.sort)) {
    return { identity, outcome: 'REFUSED', reason: 'REQUEST_INVALID' };
  }
  if (kind === 'list') {
    return {
      answer: {
        facets:
          question.filters.stock === undefined
            ? {
                items: [
                  {
                    key: { kind: 'category' },
                    kind: 'values',
                    values: categories.map(({ categoryId }) => ({
                      count: 12,
                      value: { categoryId, kind: 'category' },
                    })),
                  },
                  { count: 3, key: { kind: 'stock' }, kind: 'in_stock' },
                ],
                state: 'ready',
              }
            : { state: 'unavailable' },
        items: ['C', 'A', 'B'].map(product),
        sort: question.sort ?? (query === 'razeni' ? 'TITLE_ASC' : 'RELEVANCE'),
        sorts: offered,
        state: 'results',
        total: 57,
      },
      identity,
      kind,
      outcome: 'ANSWER',
    };
  }
  const items =
    query === 'drz'
      ? [
          { ...product('Držák', 0), exactTarget: { kind: 'variant' as const, variantId: id(8) } },
          product('Držadlo', 1),
          { ...product('Bez odkazu', 2), link: { reason: 'NO_ROUTE', state: 'unavailable' } as const },
        ]
      : [product(query, 0)];
  return {
    answer: {
      groups: [
        { group: 'PRODUCTS', items },
        { group: 'CATEGORIES', items: categories },
        { group: 'CONTENT', items: content },
      ],
      state: 'suggestions',
    },
    identity,
    kind,
    outcome: 'ANSWER',
  };
};
const encode = Schema.encodeResult(Schema.fromJsonString(SearchAnswerSchema));
const decode = Schema.decodeUnknownResult(SearchQuestionSchema);
const serve = async (page: Page) => {
  const files = await assets();
  const documentOf = await documentRenderer();
  const slow = Promise.withResolvers<boolean>();
  const asked: SearchQuestion[] = [];
  const answered: string[] = [];
  await page.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const file = files.get(url.pathname);
    if (file !== undefined) {
      await route.fulfill({ body: file.body, contentType: file.type });
      return;
    }
    if (
      url.pathname === '/search' &&
      request.method() === 'POST' &&
      request.headers()['accept'] === SEARCH_MEDIA_TYPE
    ) {
      const question = Result.getOrThrow(decode(request.postDataJSON()));
      asked.push(question);
      if (question.query === 'šroub') {
        await slow.promise;
      }
      await route
        .fulfill({ body: Result.getOrThrow(encode(answerOf(question))), contentType: SEARCH_MEDIA_TYPE })
        .catch(() => null);
      answered.push(question.query);
      return;
    }
    await route.fulfill({
      body: documentOf(url.pathname === '/search' || url.pathname === '/category' ? 'search' : 'home', {
        audience,
        search: url.href,
      }),
      contentType: 'text/html; charset=utf-8',
    });
  });
  return { answered, asked, release: () => slow.resolve(true) };
};
const search = `${ORIGIN}/search?q=drz&lang=cs-CZ`;
const open = async (page: Page) => {
  await serve(page);
  await page.goto(ORIGIN);
  const box = page.getByRole('combobox');
  await box.fill('drz');
  await expect(page.getByRole('option')).toHaveCount(7);
  return box;
};
test('native search submits the first HTML', async ({ page }, info) => {
  test.skip(info.project.name !== 'no-javascript', 'native form');
  await serve(page);
  await page.goto(ORIGIN);
  const input = page.getByRole('search').locator('input[name=q]');
  await input.fill('drz');
  await input.press('Enter');
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/search' && url.searchParams.get('q') === 'drz' && url.searchParams.get('lang') === 'cs-CZ',
  );
});
test.describe('interactive search', () => {
  test.skip(({ javaScriptEnabled }) => !javaScriptEnabled);
  test('whitespace asks nothing and shows no empty result message', async ({ page }) => {
    const { asked } = await serve(page);
    await page.clock.install();
    await page.goto(ORIGIN);
    await page.getByRole('combobox').fill('   ');
    await page.clock.runFor(1000);
    await expect(page.locator('body')).not.toContainText('No results');
    await expect(page.locator('body')).not.toContainText('Žádné návrhy');
    expect(asked).toEqual([]);
  });
  test('moves across groups and opens the chosen product', async ({ page }) => {
    const box = await open(page);
    const list = page.getByRole('listbox');
    await expect(box).toHaveAttribute('aria-expanded', 'true');
    await expect(list).toHaveAttribute('id', (await box.getAttribute('aria-controls')) ?? '');
    await expect(list).toHaveText(
      /Produkty.*Držák.*Přesná varianta.*Držadlo.*Bez odkazu.*Kategorie.*Nářadí.*Díly.*Obsah.*Rady.*Tipy/su,
    );
    const options = list.getByRole('option');
    const move = async (key: string, index: number) => {
      await box.press(key);
      await expect(options.nth(index)).toHaveAttribute('data-highlighted', '');
    };
    await move('ArrowDown', 0);
    await move('ArrowDown', 1);
    await move('ArrowDown', 3);
    await move('ArrowDown', 4);
    await move('ArrowDown', 5);
    await move('ArrowUp', 4);
    await move('ArrowUp', 3);
    await move('ArrowUp', 1);
    await move('ArrowUp', 0);
    await box.press('Enter');
    await expect(page).toHaveURL(`${ORIGIN}/cs/p/1`);
  });
  test('Enter without a choice searches', async ({ page }) => {
    const box = await open(page);
    await expect(box).toHaveAttribute('aria-expanded', 'true');
    await expect(box).not.toHaveAttribute('aria-activedescendant', /.+/u);
    await box.press('Enter');
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === '/search' && url.searchParams.get('q') === 'drz' && url.searchParams.get('lang') === 'cs-CZ',
    );
  });
  test('Escape keeps focus until Tab', async ({ page }) => {
    const box = await open(page);
    await box.press('Escape');
    await expect(box).toHaveAttribute('aria-expanded', 'false');
    await expect(box).toBeFocused();
    await box.press('Tab');
    await expect(box).not.toBeFocused();
  });
  test('late answers cannot replace the current query', async ({ page }) => {
    const harness = await serve(page);
    await page.goto(ORIGIN);
    const box = page.getByRole('combobox');
    await box.fill('šroub');
    await expect.poll(() => harness.asked.map((q) => q.query)).toContain('šroub');
    await box.clear();
    await box.fill('matice');
    const list = page.getByRole('listbox');
    await expect(list).toContainText('matice');
    harness.release();
    await expect.poll(() => harness.answered).toContain('šroub');
    await expect(list).not.toContainText('šroub');
    await expect(list).toContainText('matice');
  });
  for (const [query, message] of [
    ['chyba', 'Návrhy teď nejsou k dispozici'],
    ['neplatne', 'Požadavek na vyhledávání není platný.'],
    ['prihlasit', 'Pro vyhledávání se přihlaste.'],
  ] as const) {
    test(`suggestion refusal: ${query}`, async ({ page }) => {
      const box = await open(page);
      await box.fill(query);
      await expect(page.getByText(message, { exact: true })).toBeVisible();
      await expect(page.getByRole('option')).toHaveCount(0);
      await expect(page.getByText('Žádné návrhy')).toHaveCount(0);
    });
  }
  test('unavailable options have no destination', async ({ page }) => {
    await open(page);
    const option = page.getByRole('option').filter({ hasText: 'Bez odkazu' });
    await expect(option).toContainText('Tato položka nemá stránku');
    await expect(option).not.toHaveAttribute('href', /.+/u);
    await expect(option.locator('a')).toHaveCount(0);
    await option.evaluate((node) => node.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })));
    await expect(page).toHaveURL(`${ORIGIN}/`);
  });
  test('filters and orders in place', async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
    await serve(page);
    await page.goto(search);
    const main = page.getByRole('main');
    await expect(main.getByRole('link')).toHaveText([
      'C',
      'A',
      'B',
      'Nářadí',
      'Produkty',
      'Díly',
      'Produkty',
      'Rady',
      'Tipy',
    ]);
    await expect(main).toContainText('Počet produktů: 57');
    await page.evaluate(() => {
      window.__marker = 1;
      window.scrollTo(0, 300);
    });
    const facet = page.getByRole('checkbox').first();
    await facet.click();
    await expect(page).toHaveURL(/filters=/u);
    await expect(facet).toBeChecked();
    await expect(facet).toBeFocused();
    expect(await page.evaluate(() => window.__marker)).toBe(1);
    expect(await page.evaluate(() => Math.abs(window.scrollY - 300))).toBeLessThanOrEqual(2);
    const beforeSort = await page.evaluate(() => window.scrollY);
    const sort = main.getByRole('combobox');
    await sort.click();
    const choice = page.getByRole('option', { name: 'Název A–Z' });
    // A visitor clicks an option they see once the list has opened. Playwright, when the option is still animating, retries its
    // click with the page scrolled to put the option at the end, centre or top: that is its scrolling, not the page's.
    await choice.evaluate((node) =>
      Promise.all(
        (node.closest('[data-part="content"]')?.getAnimations({ subtree: true }) ?? []).map(
          (animation) => animation.finished,
        ),
      ),
    );
    await expect(choice).toBeInViewport();
    expect(await page.evaluate((prior) => Math.abs(window.scrollY - prior), beforeSort)).toBeLessThanOrEqual(2);
    await choice.click();
    await expect(page).toHaveURL(/sort=TITLE_ASC/u);
    expect(await page.evaluate(() => window.__marker)).toBe(1);
    expect(await page.evaluate((prior) => Math.abs(window.scrollY - prior), beforeSort)).toBeLessThanOrEqual(2);
    await expect(sort).toBeFocused();
  });
  test('removes stock even after facets become unavailable', async ({ page }) => {
    await serve(page);
    await page.goto(search);
    await page.evaluate(() => {
      window.__marker = 1;
    });
    const stock = page.getByRole('checkbox', { name: /Skladem/u });
    await stock.click();
    await expect(page).toHaveURL(/stock/u);
    await expect(page.getByRole('main')).toContainText('Počty u filtrů nyní nelze určit');
    await expect(stock).toBeChecked();
    await stock.click();
    await expect(page).not.toHaveURL(/stock/u);
    expect(await page.evaluate(() => window.__marker)).toBe(1);
  });
  test('withholds products when the current answer echoes a different audience', async ({ page }) => {
    await serve(page);
    await page.goto(search.replace('drz', 'zmena'));
    const main = page.getByRole('main');
    await expect(main).toContainText('Změnilo se přihlášení nebo firma. Načtěte stránku znovu.');
    await expect(main.getByRole('link')).toHaveCount(0);
  });
  test('uses the configured default and only the offered orders', async ({ page }) => {
    await serve(page);
    await page.goto(search.replace('drz', 'razeni'));
    const menu = page.getByRole('main').getByRole('combobox');
    await expect(menu).toContainText('Název A–Z');
    await menu.click();
    await expect(page.getByRole('option')).toHaveText(['Název A–Z', 'Relevance']);
    await page.goto(`${search}&sort=TITLE_DESC`);
    await expect(page.getByRole('main')).toContainText('Požadavek na vyhledávání není platný.');
  });
  test('shows product pricing and selectable values without counts', async ({ page }) => {
    await serve(page);
    await page.goto(search.replace('drz', 'ceny'));
    const main = page.getByRole('main');
    await expect(main).toContainText('Cena produktu od');
    const brands = main.getByRole('group', { name: 'Značka Počty produktů nejsou k dispozici' });
    await expect(brands.getByRole('checkbox', { exact: true, name: id(7) })).toBeVisible();
  });
  test('unavailable is not empty', async ({ page }) => {
    await serve(page);
    await page.goto(search.replace('drz', 'chyba'));
    await expect(page.getByRole('main')).toContainText('Vyhledávání nyní není dostupné.');
    await expect(page.getByRole('main')).not.toContainText('Nic nebylo nalezeno');
  });
});

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? 'touch category' : 'desktop category', () => {
    test.use({ hasTouch });
    test.describe('native category', () => {
      test.skip(({ javaScriptEnabled }) => javaScriptEnabled);
      test('renders selected stock and rejects conflicting category scope in the first HTML', async ({ page }) => {
        const { asked } = await serve(page);
        const url = new URL(`${ORIGIN}/category?category=${id(4)}&lang=cs-CZ`);
        url.searchParams.set('filters', JSON.stringify({ stock: { inStock: true } }));
        await page.goto(url.href);
        const main = page.getByRole('main');
        await expect(main.getByRole('heading', { level: 1, name: 'Produkty' })).toBeVisible();
        await expect(main.getByRole('checkbox', { name: /Skladem/u })).toBeChecked();
        url.searchParams.append('category', id(5));
        await page.goto(url.href);
        await expect(main).toContainText('Požadavek na vyhledávání není platný.');
        await expect(main.getByRole('checkbox')).toHaveCount(0);
        expect(asked).toEqual([]);
      });
    });
    test.describe('interactive category', () => {
      test.skip(({ javaScriptEnabled }) => !javaScriptEnabled);
      test('auto-applies stock and sort in the same category', async ({ page }) => {
        const { asked } = await serve(page);
        await page.goto(`${ORIGIN}/category?category=${id(4)}&lang=cs-CZ`);
        const stock = page.getByRole('checkbox', { name: /Skladem/u });
        if (hasTouch) {
          await stock.tap();
        } else {
          await stock.click();
          await expect(stock).toBeFocused();
        }
        await expect(stock).toBeChecked();
        await expect(page.getByRole('main')).toContainText('Počty u filtrů nyní nelze určit');
        const sort = page.getByRole('main').getByRole('combobox');
        const choice = page.getByRole('option', { name: 'Název A–Z' });
        if (hasTouch) {
          await sort.tap();
          await choice.tap();
        } else {
          await sort.click();
          await choice.click();
        }
        await expect
          .poll(() => asked.at(-1))
          .toEqual({
            filters: { categoryIds: [id(4)], stock: { inStock: true } },
            kind: 'list',
            language: 'cs-CZ',
            query: '',
            sort: 'TITLE_ASC',
          });
        expect(asked.every((question) => question.kind === 'list')).toBe(true);
      });
    });
  });
}
