import { withDraft } from '../lib/cart-draft.ts';
import { COMPANY, CZ_MARKET } from '../lib/data.ts';
import { required } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';
import { netOfGrossMinor, vatOfNetMinor } from '../lib/money.ts';
import type { ShopCtx } from '../lib/shop.ts';

const { card, excludedCard, order } = COMPANY;
const PRODUCT = `/cs/produkt/${card.slug}?variant=${card.code}`;

/** What the shop's own address answers now: to an anonymous visitor whoever visited before, or to this session. */
const shopAnswers = async (browser: ShopCtx['browser'], credentials: 'omit' | 'same-origin') =>
  browser.evaluate(
    async ({ code, credentials, path }: { code: string; credentials: RequestCredentials; path: string }) => {
      const [home, product] = await Promise.all(
        ['/cs', path].map(async (page) => {
          const response = await fetch(page, { cache: 'no-store', credentials });
          return { cache: response.headers.get('cache-control'), html: await response.text() };
        }),
      );
      const cartImport = await fetch('/api/ontos/cart/import', {
        body: JSON.stringify({ rows: [{ code, quantity: 1, row: 1 }] }),
        credentials,
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });
      const row = new DOMParser()
        .parseFromString(product?.html ?? '', 'text/html')
        .querySelector(`td[aria-label="${code}"]`)
        ?.closest('tr');
      return {
        cache: [home?.cache ?? null, product?.cache ?? null],
        cartImport: cartImport.status,
        html: `${home?.html}${product?.html}`,
        price: row?.querySelector('.sf-variant-table__price')?.textContent ?? null,
      };
    },
    { code: card.code, credentials, path: PRODUCT },
  );

/** Nothing of a company's shop: neither its marks nor, when known, its name. */
const expectRetail = (answer: Awaited<ReturnType<typeof shopAnswers>>, company?: string) => {
  expect(answer.cartImport).toBe(404);
  expect(answer.html).not.toContain('data-sf-header-company');
  expect(answer.html).not.toContain('sf-variant-table__stock-summary');
  if (company !== undefined) expect(answer.html).not.toContain(company);
};

test(
  "a company's buyer gets the company's shop on the normal address, and nobody else does",
  { tags: ['akros-next'], timeout: 420_000 },
  async ({ browser, me, shop }) => {
    await shop.open('/cs');
    // The phone layout keeps the company's name and the sign-out in its menu.
    test.skip(await browser.evaluate(() => innerWidth < 768), 'the desktop target covers the header');
    const before = await shopAnswers(browser, 'omit');
    expectRetail(before);
    expect(before.price, 'the public price').toContain('s DPH');
    expect(before.html).not.toContain('data-sf-your-price');

    await shop.signInCompany(required('AKROS_B2B_TEST_EMAIL'), required('AKROS_B2B_TEST_PASSWORD'));
    await expect(browser.locator('[data-sf-header-company]')).toBeVisible({ timeout: 30_000 });
    const company = ((await browser.locator('[data-sf-header-company]').textContent()) ?? '').trim();
    expect(company).not.toBe('');
    for (const cache of (await shopAnswers(browser, 'same-origin')).cache) expect(cache).toContain('no-store');

    // Home cards name their amounts net first.
    await shop.openHome();
    const homePrices = () =>
      browser.evaluate(() =>
        Array.from(document.querySelectorAll('[data-sf-product-price]'), (price) => price.textContent ?? '').filter(
          (text) => text.includes('DPH'),
        ),
      );
    await expect.poll(async () => (await homePrices()).length, { timeout: 30_000 }).toBeGreaterThan(0);
    for (const text of await homePrices()) expect(text).toMatch(/^(?:(?!s DPH).)*bez DPH/su);

    // A card excluded from discounts keeps the whole class price; the other one is discounted.
    await shop.openVariant(excludedCard);
    await expect
      .poll(() => shop.variantPrice(excludedCard.code), { timeout: 30_000 })
      .toEqual({ minor: excludedCard.classNetMinor, net: true, own: true });
    await shop.openVariant(card);
    await expect
      .poll(() => shop.variantPrice(card.code), { timeout: 30_000 })
      .toEqual({ minor: card.shownNetMinor, net: true, own: true });
    // Exact pieces, and the warehouses that hold them.
    await expect(shop.variantStock(card.code)).toContainText(/Skladem\s\d/u);
    await expect(shop.variantStock(card.code).getByRole('button', 'Sklady')).toBeVisible({ timeout: 30_000 });

    await withDraft(shop, browser, me.token, async () => {
      await shop.openVariant(card);
      await shop.addPieces(card.code, order.quantity);
      await shop.openCart();
      await expect(browser.locator('[data-sf-cart-file-actions]')).toBeVisible();
      await expect(browser.locator('[data-sf-your-price="confirmed"]')).toContainText(/0,58\sKč\sbez DPH/u, {
        timeout: 30_000,
      });
      const goodsVatMinor = vatOfNetMinor(order.goodsNetMinor, CZ_MARKET.vatRate);
      const cart = await shop.readSummary();
      expect({ net: cart.netMinor, total: cart.totalMinor, vat: cart.vatMinor }, 'the cart').toEqual({
        net: order.goodsNetMinor,
        total: order.goodsNetMinor + goodsVatMinor,
        vat: goodsVatMinor,
      });

      await shop.startAccountCheckout();
      await shop.chooseMethod('delivery', CZ_MARKET.shipping.id);
      await shop.chooseMethod('payment', CZ_MARKET.payment.id);
      await shop.toAddresses();
      // An account with a complete billing address is shown it instead of the form.
      if ((await browser.locator('#checkout-email').count()) === 1) await shop.fillAddresses(me);
      // The recap is the last step here: an order would reach production ABRA. What a placed one exports (the company's
      // Party, its discount and 57,75 Kč) is apps/shell-super-app/tests/unit/symmy-order-export-full-path.test.ts.
      await shop.toRecap();
      const netMinor = order.goodsNetMinor + netOfGrossMinor(CZ_MARKET.shipping.grossMinor, CZ_MARKET.shipping.vatRate);
      const vatMinor = vatOfNetMinor(netMinor, CZ_MARKET.vatRate);
      const recap = await shop.readRecap();
      expect(
        { net: recap.netMinor, quantities: recap.quantities, total: recap.totalMinor, vat: recap.vatMinor },
        'the recap',
      ).toEqual({ net: netMinor, quantities: [order.quantity], total: netMinor + vatMinor, vat: vatMinor });
    });

    // A guest asked right after the buyer still gets the public shop at the public price.
    const after = await shopAnswers(browser, 'omit');
    expectRetail(after, company);
    expect(after.html).not.toContain('data-sf-your-price');
    expect(after.price).toBe(before.price);

    // Signing out returns this tab to the retail shop without a reload.
    await browser.locator('[data-sf-header-session="authenticated"] button').first().click();
    await expect(browser.locator('#login-email')).toBeVisible({ timeout: 30_000 });
    await expect(browser.locator('[data-sf-header-company]')).toHaveCount(0);

    // A retail account in the same browser gets the retail shop; only its own retail price may differ from a guest's.
    const retail = await shop.signIn(required('AKROS_CUSTOMER_EMAIL'), required('AKROS_CUSTOMER_PASSWORD'));
    expect(retail.status, 'sign-in of a retail customer').toBe(200);
    await shop.waitForReturningAccount();
    await expect(browser.locator('[data-company-account]')).toHaveCount(0);
    expectRetail(await shopAnswers(browser, 'same-origin'), company);
    await shop.openVariant(card);
    expect((await shop.variantPrice(card.code)).net, 'a retail price is shown with VAT first').toBe(false);
  },
);

test(
  'an invitation opens on the shop, asks for a sign-in and keeps its proof out of registration',
  { tags: ['akros-next'], timeout: 90_000 },
  async ({ browser, shop }) => {
    await shop.open('/cs');
    const origin = await browser.evaluate(() => window.location.origin);
    // Synthetic fragment: the anonymous POST must ask for authentication without redeeming anything.
    await browser.goto(`${origin}/cs/pozvanka/84eb9cb7-1bee-4f25-93e9-29a515946627#proof=test&reference=example`);
    await expect.poll(() => browser.evaluate(() => window.location.hash)).toBe('');
    const claim = browser.waitForResponse({ method: 'POST', url: /\/api\/ontos\/account\/invitation$/u });
    await browser.locator('section:has(h1) button[type="button"]').click();
    expect((await claim).status).toBe(401);
    await expect(browser.locator('#login-email')).toBeVisible();
    await expect(browser.locator('section:has(#login-email) a[target="_blank"][rel~="noreferrer"]')).toHaveAttribute(
      'href',
      '/cs/registrace',
    );
  },
);
