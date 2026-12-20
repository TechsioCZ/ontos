import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';

test(
  'a VIES refusal returns the shopper to the invalid DIČ field',
  { tags: ['akros-next'], timeout: 180_000 },
  async ({ shop, me, browser, screen }) => {
    // VIES is checked only at placement. Fail closed: no write except read-only quote requests reaches the server.
    const dic = 'CZ00000000';
    let rejected = false;
    await browser.route(/.*/u, async (route) => {
      const { method, url, postData } = route.request;
      const path = new URL(url).pathname;
      if (method === 'GET' || method === 'HEAD' || path === '/api/ontos/cart' || path === '/api/ontos/checkout') {
        return route.continue();
      }
      if (method === 'POST' && path === '/api/ontos/orders' && postData?.includes(dic)) {
        rejected = true;
        return route.fulfill({ status: 409, json: { issues: [{ code: 'INVALID_VAT_ID' }] } });
      }
      return route.abort();
    });
    await shop.openProduct(CATALOG.product.slug);
    await shop.addPieces(CATALOG.product.variantCode, 3);
    await shop.openCart();
    await shop.startGuestCheckout();
    await shop.chooseMethod('delivery', CZ_MARKET.shipping.id);
    await shop.chooseMethod('payment', CZ_MARKET.payment.id);
    await shop.toAddresses();
    await shop.fillAddresses({ ...me, dic });
    await shop.toRecap();
    await screen.getByRole('button', 'Odeslat objednávku').click();
    await browser.waitForURL(/\/cs\/kosik\/dodaci-udaje/u, { timeout: 30_000 });
    expect(rejected).toBe(true);
    const form = screen.getByRole('region', 'Dodací údaje');
    const field = form.getByRole('textbox', 'DIČ (volitelné)');
    await expect(field).toHaveValue(dic);
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    const error = form.getByText('VIES nepotvrdil registraci DIČ pro obchod v EU. Opravte DIČ nebo ho vynechte.');
    await expect(error).toBeVisible();
    await field.fill('');
    await expect(error).toHaveCount(0);
  },
);
