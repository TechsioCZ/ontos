import { test as base, expect } from '../lib/fixtures.ts';
import { required } from '../lib/env.ts';
import type { Identity } from '../lib/identity.ts';
import { amount, review } from './review.ts';
import { CATALOG } from '../lib/data.ts';
import { parseCzk } from '../lib/money.ts';
import type { Shop, ShopCtx } from '../lib/shop.ts';

export { expect };
export const short = CATALOG.product.variantCode;
export const long = '10093300020008';

// Only the navigation and the controls differ. Both customers see the same DIN 933 fixture.
// Cart rows display a length, not a SKU. Bind it to the code *before* adding, never by row position.
function storefront(ctx: ShopCtx & { shop: Shop }) {
  const { app, browser, screen, shop } = ctx;
  const origin = new URL(app.baseUrl).origin;
  const blood = origin !== new URL(required('AKROS_URL')).origin;
  if (blood && origin !== new URL(required('AKROS_BLOOD_URL')).origin)
    throw new Error('Unrecognized storefront origin');
  const verifyOrigin = async () =>
    expect(await browser.evaluate(() => location.origin), 'no redirects between storefronts').toBe(origin);
  const product = (blood ? '/p/' : '/cs/produkt/') + CATALOG.product.slug;
  const cart = blood ? '/cart' : '/cs/kosik';
  const search = blood ? '/search' : '/cs/vyhledavani';
  const rows = blood
    ? 'main table[aria-label^="Varianty:"] tr[id^="row-"]'
    : 'main table[aria-rowcount] tr[aria-rowindex]';
  const emptyText = blood ? 'Košík je prázdný' : 'Košík je zatím prázdný.';
  const main = screen.getByRole('main');
  const open = async (path: string) => {
    if (blood) await app.open(path);
    else await shop.open(path);
    await verifyOrigin();
    await expect(main).toBeVisible();
  };
  const entries = () =>
    browser.evaluate(
      ({ rows, blood }) =>
        Array.from(document.querySelectorAll(rows), (row) => ({
          displayed: (row as HTMLElement).innerText,
          sku:
            (blood
              ? row.querySelector('td a[href*="?v="]')?.textContent?.trim()
              : row.children[0]?.getAttribute('aria-label')) ?? '',
          label:
            (blood
              ? row.querySelector('th')?.firstChild?.textContent?.trim()
              : row.querySelector('.sf-variant-table__label')?.textContent?.trim()) ?? '',
          net:
            row
              .querySelector(blood ? '.ds-price-block-detail' : '.sf-variant-table__net:not([data-sf-your-price])')
              ?.textContent?.trim() ?? '',
        })),
      { rows, blood },
    );
  const labels = new Map<string, string>();
  const controls = (sku: string) => {
    if (!/^\d+$/u.test(sku)) throw new Error(`Not a DIN fixture code: ${sku}`);
    const row = blood
      ? browser.locator(rows).filter({ has: screen.getByRole('link', sku, { exact: true }) })
      : browser.locator(`${rows}:has(>td[aria-label="${sku}"]).sf-variant-table__order--minimum`);
    return {
      input: blood ? row.getByRole('spinbutton', /^Množství/u) : row.getByRole('spinbutton'),
      buy: blood
        ? row.getByRole('button', /^Koupit:/u)
        : browser.locator(
            `${rows}:has(>td[aria-label="${sku}"]).sf-variant-table__order--minimum .sf-variant-table__buy-button`,
          ),
    };
  };
  const settle = async () => {
    await expect
      .poll(
        () =>
          browser.evaluate(
            ({ cart, emptyText, blood }) => {
              const main = document.querySelector('main');
              return (
                // Blood renders a correction notice and the cart in the POST response itself.
                (location.pathname === cart || (blood && location.pathname === '/cart/lines')) &&
                !!main &&
                (main.innerText.includes(emptyText) ||
                  !!main.querySelector(blood ? 'input[name="quantity"]' : '[data-sf-checkout-summary="ready"]'))
              );
            },
            { cart, emptyText, blood },
          ),
        { timeout: 25_000, message: 'guest cart or explicit empty state' },
      )
      .toBe(true);
    await verifyOrigin();
  };
  const inputSelector = blood
    ? 'main input[name="quantity"]'
    : 'main [data-sf-cart-line-quantity] input[aria-label^="Množství:"]';
  const readLines = async () => {
    const displayed = await browser.evaluate(
      ({ inputSelector, blood }) =>
        Array.from(document.querySelectorAll<HTMLInputElement>(inputSelector), (input) => ({
          label:
            (blood
              ? input.closest('li')?.querySelector('a')?.textContent?.trim()
              : input.getAttribute('aria-label')?.replace(/^Množství: /u, '')) ?? '',
          gross:
            input
              .closest(blood ? 'li' : 'tr')
              ?.querySelector(
                blood ? '.ds-line-item-price .ds-price-block-amount' : '[data-sf-line-price="confirmed"] strong',
              )
              ?.textContent?.trim() ?? null,
          quantity: Number(input.value.replace(/\s/gu, '')),
        })),
      { inputSelector, blood },
    );
    return displayed.map(({ label, quantity, gross }) => {
      const match = [...labels].filter(([, name]) => (blood ? label?.endsWith(` – ${name}`) : name === label));
      if (match.length !== 1) throw new Error(`Unknown or ambiguous cart variant: ${label}`);
      return { sku: match[0]![0], quantity, gross };
    });
  };
  const line = (sku: string) => {
    const label = labels.get(sku);
    if (!label) throw new Error(`No pre-cart label for ${sku}`);
    return blood
      ? main.getByRole('listitem').filter({ has: screen.getByRole('link', ` – ${label}`, { exact: false }) })
      : screen
          .getByRole('table', 'Položky objednávky')
          .getByRole('row')
          .filter({ has: screen.getByText(label, { exact: true }) });
  };
  const add = async (sku: string, count: number, checkRounding = false) => {
    const variants = await entries();
    const matches = variants.filter((v) => v.sku === sku);
    const label = matches[0]?.label;
    if (matches.length !== 1 || !label || variants.filter((v) => v.label === label).length !== 1)
      throw new Error(`No unique label for ${sku}`);
    labels.set(sku, label);
    const { input, buy } = controls(sku);
    await expect(buy).toBeEnabled({ timeout: 15_000 });
    await input.fill(String(count));
    let before = '';
    if (checkRounding) {
      await input.press('Tab');
      before = await notices();
      await expect(buy, `The step correction must let the customer add ${sku} after entering ${count}`).toBeEnabled();
    }
    await buy.click();
    if (!blood) {
      const link = screen.getByRole('status').getByRole('link', 'Zobrazit košík');
      await expect(link).toBeVisible();
      if (checkRounding) before += `\n${await notices()}`;
      await link.click();
    }
    await settle();
    if (checkRounding) return `${before}\n${await notices()}`;
    return '';
  };
  const notices = () =>
    browser.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="alert"], [role="status"], main .ds-toast'))
        .filter((el) => el.checkVisibility())
        .map((el) => el.innerText)
        .join('\n'),
    );
  return {
    async product() {
      await open(product);
      await expect(browser.locator(rows).first()).toBeVisible();
    },
    async codes() {
      return (await entries()).map(({ sku }) => {
        if (!sku) throw new Error('Missing SKU in variant table');
        return sku;
      });
    },
    async nets(): Promise<Record<string, number>> {
      const prices: Record<string, number> = {};
      for (const { sku, net } of await entries()) {
        if (sku && net.includes('Kč')) prices[sku] = parseCzk(net);
      }
      return prices;
    },
    async next() {
      if (blood) await main.getByRole('navigation', 'Stránky').getByRole('link', 'Další').tap();
      else await browser.locator('.sf-variant-pager li:last-child button').click();
      await expect(
        browser.locator(blood ? 'main nav a[aria-label="Stránka 1"]' : `${rows}[aria-rowindex="22"]`),
      ).toBeVisible({ timeout: 25_000 });
    },
    async visibleBuy(sku: string) {
      const { input, buy } = controls(sku);
      return (await input.isVisible()) && (await buy.isVisible()) && (await buy.isEnabled());
    },
    async startingQuantity(sku: string) {
      return Number((await controls(sku).input.inputValue()).replace(/\s/gu, ''));
    },
    async displayed(sku: string) {
      return (await entries()).find((row) => row.sku === sku)?.displayed ?? '';
    },
    add,
    async cart() {
      await open(cart);
      await settle();
    },
    async reload() {
      const inCart = (await browser.evaluate(() => location.pathname)) === cart;
      if (blood) await browser.reload();
      else await shop.reload();
      await verifyOrigin();
      if (inCart) await settle();
    },
    lines: async () => (await readLines()).map(({ sku, quantity }) => ({ sku, quantity })),
    async change(sku: string, count: number) {
      const row = line(sku);
      const input = blood ? row.getByRole('textbox') : row.getByRole('spinbutton');
      await input.fill(String(count));
      await input.press(blood ? 'Enter' : 'Tab');
      await settle();
    },
    async remove(sku: string) {
      await line(sku)
        .getByRole('button', /^Odebrat[: ]/u)
        .click();
      await settle();
    },
    async lineGross(sku: string) {
      const text = (await readLines()).find((row) => row.sku === sku)?.gross;
      if (!text?.includes('Kč')) throw new Error(`Missing confirmed gross for ${sku}`);
      return parseCzk(text);
    },
    async empty() {
      const next = blood
        ? main.getByRole('link', 'Pokračovat k doručení')
        : browser.locator('[aria-labelledby="checkout-choice"] [data-sf-checkout-action]');
      return (await main.getByText(emptyText, { exact: true }).isVisible()) && (await next.count()) === 0;
    },
    total: () => amount(ctx, blood ? 'Zboží včetně DPH' : 'Celkem s DPH'),
    net: () => amount(ctx, blood ? 'Zboží bez DPH' : 'Celkem bez daně'),
    async review(me: Identity, net: number) {
      const outcome = await review(ctx, blood, me, net);
      await verifyOrigin();
      return outcome;
    },
    async search(query: string) {
      await open(blood ? '/' : '/cs');
      const field = blood
        ? screen.getByRole('searchbox', 'Hledat zboží')
        : screen.getByRole('combobox', 'Vyhledat v katalogu');
      await field.fill(query);
      await field.press('Enter');
      await expect
        .poll(() => browser.evaluate(() => location.pathname), { timeout: 25_000, message: 'search destination' })
        .not.toBe(blood ? '/' : '/cs');
      await verifyOrigin();
    },
    onProduct: async () => (await browser.evaluate(() => location.pathname)) === product,
    selection: () =>
      browser.evaluate(
        ({ blood, rows }) => {
          const selected = new URL(location.href).searchParams.get(blood ? 'v' : 'variantIds');
          if (!selected) return null;
          const table = Array.from(document.querySelectorAll<HTMLElement>(rows)).filter((row) => row.checkVisibility());
          if (
            !blood &&
            (table.length !== 1 || !document.querySelector('main [data-shared-variant-selection]')?.checkVisibility())
          )
            return null;
          const matches = table.filter((row) =>
            blood
              ? row.id === `row-${selected}` && row.getAttribute('aria-current') === 'true'
              : row.querySelector('[data-variant-detail-link]')?.getAttribute('data-variant-detail-link') === selected,
          );
          if (matches.length !== 1) return null;
          const row = matches[0]!;
          return (
            (blood
              ? row.querySelector('td a[href*="?v="]')?.textContent?.trim()
              : row.children[0]?.getAttribute('aria-label')) ?? null
          );
        },
        { blood, rows },
      ),
    async results(q: string) {
      let path = `${search}?${new URLSearchParams({ q })}`;
      const results: string[] = [];
      const visited = new Set<string>();
      let advertised: number | undefined;
      for (let page = 1; page <= 30; page++) {
        if (visited.has(path)) throw new Error(`Repeated result page for ${q}`);
        visited.add(path);
        await open(path);
        await expect(browser.locator(blood ? 'main h1' : '#search-results-title')).toBeVisible();
        if (page === 1 && blood) {
          const label = await browser.locator('main > h1 + p.big').textContent();
          const count = label?.replace(/\s/gu, '').match(/^(\d+)výrob/u);
          if (!count) throw new Error(`Missing product count for ${q}`);
          advertised = Number(count[1]);
        }
        const { hits, next } = await browser.evaluate((blood: boolean) => {
          const hits = Array.from(
            document.querySelectorAll<HTMLAnchorElement>(
              blood
                ? 'main h2 a[href^="/p/"]'
                : 'section[aria-labelledby="search-results-title"] a.sf-product-card__name-link',
            ),
            (link) => {
              const ids = new URL(link.href).searchParams.get(blood ? 'v' : 'variantIds');
              return `${link.pathname}:${ids?.split(',').sort().join(',') ?? ''}`;
            },
          );
          const next = document.querySelector<HTMLAnchorElement>(
            blood
              ? 'main .pg a[rel="next"][href]'
              : '.sf-catalog-pagination a[aria-label="Další stránka"][href]:not([aria-disabled="true"])',
          );
          return { hits, next: next?.href ?? null };
        }, blood);
        results.push(...hits);
        if (!next) {
          expect(new Set(results).size, `no duplicate search cards for ${q}`).toBe(results.length);
          if (advertised !== undefined) expect(results.length, `all advertised cards for ${q}`).toBe(advertised);
          return results.sort();
        }
        // Follow the rendered link: a result page may be addressed by a cursor, not a page number.
        const url = new URL(next);
        expect([url.origin, url.pathname, url.searchParams.get('q')]).toEqual([origin, search, q]);
        path = url.pathname + url.search;
      }
      throw new Error(`Search for ${q} exceeded the 30-page fixture limit`);
    },
    async noResults() {
      await expect(
        main.getByText(blood ? 'Nemáme co ukázat' : 'Pro zadaný výraz jsme nenašli žádné produkty.', { exact: true }),
      ).toBeVisible();
      return (
        (await browser.locator(blood ? 'main h2 a[href^="/p/"]' : 'main a.sf-product-card__name-link').count()) === 0
      );
    },
  };
}
export const test = base.extend<{ store: ReturnType<typeof storefront> }>({
  store: async ({ app, screen, browser, shop }, use) => {
    await use(storefront({ app, screen, browser, shop }));
  },
});
