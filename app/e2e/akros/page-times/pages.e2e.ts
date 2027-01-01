import path from 'node:path';
import { launch } from '@e2e-dev/core';
import type { SessionState } from '@e2e-dev/core';
import type { Browser } from '@e2e-dev/web';
import { web } from '@e2e-dev/web';
import { withDraft } from '../lib/cart-draft.ts';
import { CATALOG } from '../lib/data.ts';
import { b2bUrl, required, shopUrl } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';
import { newIdentity } from '../lib/identity.ts';
import type { Layout } from '../lib/layouts.ts';
import { LAYOUTS } from '../lib/layouts.ts';
import { addMinimumGoods } from '../lib/minimum-goods.ts';
import { Shop } from '../lib/shop.ts';
import type { PageKind } from './clock.ts';
import { startPageClock, visit } from './clock.ts';
import { TIME_TAG } from './report.ts';
import { readSamples, saveSamples } from './store.ts';
import type { Audience, Sample } from './verdict.ts';
import { asksDocumentEnd, asksParts, AUDIENCES, notMeasured, notShown, roundsOf, rowsOf } from './verdict.ts';

const PATHS: Record<PageKind, string> = {
  home: '/cs',
  category: `/cs/kategorie/${CATALOG.category.slug}`,
  product: `/cs/produkt/${CATALOG.product.slug}`,
  search: `/cs/vyhledavani?q=${encodeURIComponent(CATALOG.filter.query)}`,
  cart: '/cs/kosik',
  checkout: '/cs/kosik/doprava-platba',
  orders: '/cs/historie-objednavek',
  account: '/cs/muj-ucet/prehled',
};
/** They need goods in the cart. Preparing those opens the product page, so everything else is measured before. */
const NEEDS_GOODS: readonly PageKind[] = ['cart', 'checkout'];

const outputDir = path.join(import.meta.dirname, '..', '.e2e');
const rounds = roundsOf(process.env.AKROS_PAGE_TIME_ROUNDS);

/**
 * How long one customer kind is measured. A shop so slow that this is not enough leaves pages unmeasured, which fails the
 * coverage check. Running into the test's own limit instead would look like a broken shop.
 */
const MEASURE_MS = 360_000;
const TEST_LIMIT_MS = 480_000;
const isOver = (stopAt: number) => performance.now() >= stopAt;

const open = (layout: Layout, origin: string) => launch(web(LAYOUTS[layout]), { app: { url: origin } });

/** What a returning browser brings along. It stays in memory: the state holds the session of a real account. */
interface Visitor {
  state?: SessionState;
  /** The guest's choice to order without an account lives in the tab, which the state leaves out. */
  tab?: Record<string, string>;
}

/** Measures pages one visit at a time. The two layouts take turns in opening a page first. */
async function measure(
  audience: Audience,
  origin: string,
  pages: readonly PageKind[],
  visitor: Visitor,
  samples: Sample[],
  stopAt: number,
): Promise<void> {
  const hosts = { desktop: await open('desktop', origin), mobile: await open('mobile', origin) };
  try {
    for (let round = 0; round < rounds; round += 1) {
      for (const [index, page] of pages.entries()) {
        const order: Layout[] = (round + index) % 2 === 0 ? ['desktop', 'mobile'] : ['mobile', 'desktop'];
        for (const layout of order) {
          if (isOver(stopAt)) return;
          // A new session has an empty cache, also when it belongs to a customer who is signed in.
          const session = await hosts[layout].newSession(visitor.state ? { state: visitor.state } : {});
          try {
            await session.browser.addInitScript(startPageClock, page);
            if (visitor.tab) {
              await session.browser.addInitScript((tab: Record<string, string>) => {
                for (const [key, value] of Object.entries(tab)) sessionStorage.setItem(key, value);
              }, visitor.tab);
            }
            for (const kind of ['first', 'repeat'] as const) {
              const address = new URL(PATHS[page], origin).href;
              const withEnd = asksDocumentEnd({ audience, page, visit: kind });
              const result = await visit(session.browser, address, undefined, withEnd, asksParts({ audience, page }));
              samples.push({ audience, page, layout, visit: kind, round, openedFirst: layout === order[0], ...result });
              saveSamples(outputDir, audience, samples);
              // Opening the same address again would be a reload, which asks the server about cached files.
              if (kind === 'first') await session.browser.goto('about:blank');
            }
          } finally {
            await session.close();
          }
        }
      }
    }
  } finally {
    await Promise.all([hosts.desktop.close(), hosts.mobile.close()]);
  }
}

const split = (audience: Audience) => {
  const pages: readonly PageKind[] = AUDIENCES[audience].pages;
  return {
    plain: pages.filter((page) => !NEEDS_GOODS.includes(page)),
    withGoods: pages.filter((page) => NEEDS_GOODS.includes(page)),
  };
};

async function measureGuest(samples: Sample[], stopAt: number): Promise<void> {
  const origin = shopUrl();
  const { plain, withGoods } = split('guest');
  await measure('guest', origin, plain, {}, samples, stopAt);
  if (isOver(stopAt)) return;
  const visitor: Visitor = {};
  const host = await open('desktop', origin);
  try {
    const session = await host.newSession();
    const shop = new Shop(session);
    await addMinimumGoods(shop);
    await shop.openCart();
    await shop.readSummary();
    await shop.startGuestCheckout();
    visitor.state = await session.saveState();
    visitor.tab = await session.browser.evaluate(() => Object.fromEntries(Object.entries(sessionStorage)));
  } finally {
    await host.close();
  }
  await measure('guest', origin, withGoods, visitor, samples, stopAt);
}

/** Signs in once. The goods go into a draft of this run, which is removed again; the checkout is opened, never sent. */
async function measureSignedIn(
  audience: 'customer' | 'company',
  origin: string,
  signIn: (shop: Shop) => Promise<void>,
  samples: Sample[],
  stopAt: number,
): Promise<void> {
  const { plain, withGoods } = split(audience);
  const host = await open('desktop', origin);
  try {
    const session = await host.newSession();
    const shop = new Shop(session);
    await signIn(shop);
    await measure(audience, origin, plain, { state: await session.saveState() }, samples, stopAt);
    if (isOver(stopAt)) return;
    await withDraft(shop, session.browser, newIdentity().token, async () => {
      await addMinimumGoods(shop);
      await measure(audience, origin, withGoods, { state: await session.saveState() }, samples, stopAt);
    });
  } finally {
    await host.close();
  }
}

const RUNS: Record<Audience, (samples: Sample[], stopAt: number) => Promise<void>> = {
  guest: measureGuest,
  customer: (samples, stopAt) =>
    measureSignedIn(
      'customer',
      shopUrl(),
      async (shop) => {
        const { status } = await shop.signIn(required('AKROS_CUSTOMER_EMAIL'), required('AKROS_CUSTOMER_PASSWORD'));
        expect(status, 'sign-in of a verified customer').toBe(200);
        await shop.waitForReturningAccount();
      },
      samples,
      stopAt,
    ),
  company: (samples, stopAt) =>
    measureSignedIn(
      'company',
      b2bUrl(),
      (shop) => shop.signInCompany(b2bUrl(), required('AKROS_B2B_TEST_EMAIL'), required('AKROS_B2B_TEST_PASSWORD')),
      samples,
      stopAt,
    ),
};

/** The runner starts every test once per target. Both layouts are measured in one go, so the second start has nothing to do. */
const onlyOnce = async (browser: Browser) => {
  // This browser stays on an empty page, so a failure's screenshot cannot show an account.
  await browser.goto('about:blank');
  test.skip(
    await browser.evaluate(() => innerWidth < 768),
    'the desktop target measures both layouts, so that they can take turns',
  );
};

for (const audience of Object.keys(AUDIENCES) as Audience[]) {
  const { label } = AUDIENCES[audience];
  const tags = audience === 'company' ? ['akros-next'] : [];

  test(
    `${label}: every page shows what the customer came for`,
    { tags, timeout: TEST_LIMIT_MS },
    async ({ browser }) => {
      await onlyOnce(browser);
      const samples: Sample[] = [];
      await RUNS[audience](samples, performance.now() + MEASURE_MS);
      expect(notShown(rowsOf(audience, samples)), 'pages whose content did not appear').toEqual([]);
    },
  );

  // Coverage is required. The reporter warns about slow visits without failing this test.
  test(
    `${label}: PAGE TIME, every page measured on both layouts and visits`,
    { tags: [...tags, TIME_TAG] },
    async ({ browser }) => {
      await onlyOnce(browser);
      expect(notMeasured(rowsOf(audience, readSamples(outputDir, audience))), 'pages not measured').toEqual([]);
    },
  );
}
