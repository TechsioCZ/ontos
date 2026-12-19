import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';

const pendingRelease = { tags: ['akros-next'], timeout: 120_000 };

test(
  'cart explains the ERP minimum and rounds loose pieces up to the next multiple',
  pendingRelease,
  async ({ shop, browser }) => {
    // DIN 933 A2 M3 × 6: MINIMUM_MULTIPLE, minimumQuantity = quantityStep = 10 on the product page.
    const code = '10093300030006';
    await shop.openProduct(CATALOG.product.slug);
    const { label } = await shop.readVariant(code);
    await shop.addPieces(code, 20);
    await shop.openCart();
    const hint = browser.locator('[data-sf-cart-line-quantity]');
    await expect(hint).toContainText('Po 10 ks');
    for (const [requested, accepted] of [
      [3, 10],
      [13, 20],
    ] as const) {
      await shop.setCartQuantity(label, requested);
      await expect(hint).toContainText(`Upraveno na ${accepted} ks`);
      await expect.poll(() => shop.storedQuantity(code)).toBe(accepted);
      expect(await shop.cartQuantity(label)).toBe(accepted);
    }
  },
);

test('guest checkout offers only AKROS carriers and compatible payments', pendingRelease, async ({ shop, browser }) => {
  await shop.openProduct(CATALOG.product.slug);
  await shop.addPieces(CATALOG.product.variantCode, 3);
  await shop.openCart();
  await shop.startGuestCheckout();
  const carriers = ['DPD', 'OSOBNI_ODBER', 'PPL', 'TOPTRANS'];
  const methods = (name: string) =>
    browser.evaluate(
      (kind: string) =>
        Array.from(document.querySelectorAll<HTMLInputElement>(`input[name="${kind}"]`), (input) => input.value).sort(),
      name,
    );
  await expect.poll(() => methods('delivery')).toEqual(carriers);
  for (const carrier of carriers) {
    await shop.chooseMethod('delivery', carrier);
    // The demo gateway is optional; its availability elsewhere is not a checkout requirement.
    await expect
      .poll(
        async () => {
          const payments = (await methods('payment')) as string[];
          return {
            bank: payments.includes('BANK_TRANSFER_ADVANCE'),
            store: payments.includes('CASH_AT_STORE'),
            forbiddenGateway: carrier === 'TOPTRANS' && payments.includes('ONLINE_GATEWAY'),
          };
        },
        { message: carrier },
      )
      .toEqual({ bank: true, store: carrier === 'OSOBNI_ODBER', forbiddenGateway: false });
  }
});

test('blog opens a listed article or shows the published empty state', pendingRelease, async ({ shop, browser }) => {
  await shop.open('/cs/blog');
  await expect(browser.locator('.sf-blog-page h1')).toHaveText('Blog');
  const card = browser.locator('.sf-blog-card').first();
  if (!(await card.count())) {
    await expect(browser.locator('.sf-blog-page section > p')).toHaveText('Zatím zde nejsou žádné články.');
    return;
  }
  const title = (await card.getByRole('heading').textContent())?.trim();
  if (!title) throw new Error('Missing article title');
  await card.getByRole('link').click();
  await expect(browser.locator('article.sf-article h1')).toHaveText(title);
});

for (const [path, selector] of [
  ['/api/feeds/cs/heureka.xml', 'SHOP > SHOPITEM > URL'],
  ['/api/feeds/cs/zbozi.xml', 'SHOP > SHOPITEM > URL'],
  ['/api/feeds/cs/google.xml', 'rss > channel > item > link'],
  ['/sitemap.xml', 'urlset > url > loc'],
] as const) {
  test(`${path} serves valid XML with products`, pendingRelease, async ({ shop, browser }) => {
    await shop.openHome();
    const result = await browser.evaluate(
      async ({ path, selector }: { path: string; selector: string }) => {
        const response = await fetch(path, { redirect: 'error' });
        const xml = new DOMParser().parseFromString(await response.text(), 'application/xml');
        return {
          status: response.status,
          malformed: Boolean(xml.querySelector('parsererror')),
          product: Array.from(xml.querySelectorAll(selector)).some((node) =>
            /\/cs\/produkt\/[^/?]+/u.test(node.textContent ?? ''),
          ),
        };
      },
      { path, selector },
    );
    expect(result).toEqual({ status: 200, malformed: false, product: true });
  });
}
