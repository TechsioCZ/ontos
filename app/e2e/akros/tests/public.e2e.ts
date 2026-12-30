import { expect, test } from '../lib/fixtures.ts';

declare global {
  interface Window {
    feedXml: Promise<string>;
  }
}

const next = { tags: ['akros-next'], timeout: 180_000 };
const pages = [
  'o-nas',
  'partnersky-program',
  'kontakty',
  'obchodni-podminky',
  'obchodni-podminky-rozcestnik',
  'formular-pro-odstoupeni',
  'moznosti-vyroby',
  'reklamace',
  'gdpr',
  'doprava-a-platba',
  'faq',
].map((slug) => `/cs/${slug}`);

test('published Czech information pages load with a heading', next, async ({ shop, browser }) => {
  for (const path of pages) {
    const response = browser.waitForResponse({ method: 'GET', url: new RegExp(`${path}$`, 'u') });
    await shop.open(path);
    expect((await response).status, path).toBe(200);
    const title = browser.locator('h1').first();
    await expect(title, path).toBeVisible();
  }
});

test(
  'only Czech is offered, old addresses move to it and unknown pages are not found',
  next,
  async ({ shop, browser, me }) => {
    await shop.openHome();
    expect(await browser.locator('[data-sf-market-switcher]').count()).toBe(0);
    const unknown = await browser.evaluate(async (url: string) => (await fetch(url)).status, `/cs/nezname-${me.token}`);
    expect(unknown).toBe(404);
    for (const [path, czech] of [
      ['/sk', '/cs'],
      ['/en/cart/summary', '/cs/kosik/shrnuti'],
    ] as const) {
      const moved = await browser.evaluate(async (url: string) => new URL((await fetch(url)).url).pathname, path);
      expect(moved, path).toBe(czech);
    }
  },
);

test('the sitemap includes products and all published information pages', next, async ({ shop, browser }) => {
  await shop.openHome();
  const sitemap = await browser.evaluate(async (paths: string[]) => {
    const response = await fetch('/sitemap.xml', { redirect: 'error' });
    const xml = new DOMParser().parseFromString(await response.text(), 'application/xml');
    const urls = new Set(Array.from(xml.querySelectorAll('urlset > url > loc'), (loc) => loc.textContent));
    return {
      status: response.status,
      malformed: Boolean(xml.querySelector('parsererror')),
      product: [...urls].some((url) => /\/cs\/produkt\/[^/?]+/u.test(url ?? '')),
      missing: paths.filter((path) => !urls.has(new URL(path, location.origin).href)),
    };
  }, pages);
  expect(sitemap).toEqual({ status: 200, malformed: false, product: true, missing: [] });
});

for (const provider of ['google', 'zbozi', 'heureka']) {
  test(`${provider} XML includes the full catalogue and a working offer link`, next, async ({ shop, browser }) => {
    await shop.openHome();
    // Cold generation walks the whole catalogue. Give that one request its own deadline, not every UI action.
    const path = `/api/feeds/cs/${provider}.xml`;
    const response = browser.waitForResponse((result) => new URL(result.url).pathname === path, { timeout: 120_000 });
    await browser.evaluate((url: string) => {
      window.feedXml = fetch(url, { redirect: 'error' }).then((result) => result.text());
      return true;
    }, path);
    expect((await response).status).toBe(200);
    const feed = await browser.evaluate(async (name: string) => {
      const xml = new DOMParser().parseFromString(await window.feedXml, 'application/xml');
      const offers = xml.querySelectorAll(name === 'google' ? 'rss > channel > item > link' : 'SHOP > SHOPITEM > URL');
      const sample = offers.item(0)?.textContent;
      const url = sample ? new URL(sample) : undefined;
      const product = url?.origin === location.origin && url.pathname.startsWith('/cs/produkt/');
      return {
        malformed: Boolean(xml.querySelector('parsererror')),
        offers: offers.length,
        productStatus: product ? (await fetch(url.href)).status : null,
      };
    }, provider);
    expect(feed.malformed).toBe(false);
    expect(feed.offers, 'must not stop at the first page of 200 offers').toBeGreaterThan(10_000);
    expect(feed.productStatus).toBe(200);
  });
}
