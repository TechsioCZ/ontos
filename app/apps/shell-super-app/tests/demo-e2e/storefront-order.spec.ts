import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { Schema } from 'effect';

import { allowStorefrontOrder } from './demo-config';
import { demoTest } from './demo-runtime';

const storefront = 'http://localhost:3070';
const mailpit = 'http://localhost:8026';
const productPath = '/cs/produkt/vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2';
const draftSchema = Schema.Struct({
  deliveryId: Schema.Literal('PPL'),
  email: Schema.String,
  paymentMethodId: Schema.Literal('CASH_ON_DELIVERY'),
});
const checkout = Schema.Struct({ draft: draftSchema });
const readDraft = Schema.decodeUnknownSync(checkout);

const readPlacedOrder = Schema.decodeUnknownSync(
  Schema.Struct({
    orderNumber: Schema.String.check(Schema.isMinLength(1)),
    outcome: Schema.Literal('PLACED'),
    payment: Schema.Struct({
      method: Schema.Literal('CASH_ON_DELIVERY'),
      status: Schema.Literal('UNPAID'),
    }),
  }),
);
const readSearch = Schema.decodeUnknownSync(
  Schema.Struct({ messages: Schema.Array(Schema.Struct({ ID: Schema.String, Subject: Schema.String })) }),
);
const readMessage = Schema.decodeUnknownSync(
  Schema.Struct({
    Subject: Schema.String,
    Text: Schema.String,
    To: Schema.Array(Schema.Struct({ Address: Schema.String })),
  }),
);

demoTest.beforeEach(async ({ demoRuntime }) => {
  // This writes a persistent order to the local demo stack, so it requires ONTOS_DEMO_ALLOW_STOREFRONT_ORDER=1.
  test.skip(
    !(await demoRuntime.runPromise(allowStorefrontOrder)),
    'Opt in to creating an order on the local demo stack',
  );
});

demoTest(
  'ŠroubShop guest places an order with a selected payment method and receives its confirmation in test Mailpit',
  async ({ page, request }) => {
    test.setTimeout(90_000);

    // The local part routes to test Mailpit. Unlike .test, .example is not skipped by the SMTP dispatcher.
    const recipient = `test-storefront-order-${randomUUID()}@qa.example`;
    const search = new URL('/api/v1/search', mailpit);
    search.searchParams.set('query', `to:${recipient}`);
    const findMail = async () => {
      const response = await request.get(search.href, { maxRedirects: 0, timeout: 5000 });
      await expect(response).toBeOK();
      return readSearch(await response.json()).messages;
    };

    const dispatcher = await request.get('http://localhost:3096/healthz', { maxRedirects: 0 });
    await expect(dispatcher).toBeOK();
    expect(await dispatcher.json()).toMatchObject({ ok: true, provider: { configured: true } });
    expect(await findMail()).toEqual([]);

    await expect(await request.get(`${storefront}${productPath}`, { maxRedirects: 0 })).toBeOK();
    await page.goto(`${storefront}${productPath}`);
    await expect(page).toHaveURL(`${storefront}${productPath}`);
    const variants = page.locator(
      'tr:has(td:is([aria-label="10799700035030"], [aria-label="10799700040020"], [aria-label="10799700040045"]))',
    );
    await variants.locator('button.sf-variant-table__buy-button--package:enabled').first().click();
    await page.locator('a[href="/cs/kosik"]:has([aria-live="polite"])').click();
    await expect(page.locator('[data-sf-cart-line-quantity]')).toHaveCount(1);
    await page.locator('button[data-sf-checkout-action][type="button"]').click();
    const choose = async (kind: string, value: string) => {
      const method = page.locator(`[data-sf-checkout-method="${kind}"]:has(input[value="${value}"])`);
      await method.locator('[data-sf-checkout-method-name]').click();
      await expect(method.locator('input[type="radio"]')).toBeChecked();
    };
    await choose('payment', 'CASH_ON_DELIVERY');
    await choose('delivery', 'PPL');
    await page.locator('form:has([data-sf-checkout-methods]) button[type="submit"]').click();
    const details = page.locator('form[data-sf-checkout-address]');
    await details.locator('#checkout-email').fill(recipient);
    await details.locator('#billing-firstName').fill('Test');
    await details.locator('#billing-lastName').fill('Objednávka');
    await details.locator('[data-address-field="billing-street"]').getByRole('combobox').fill('Bakalovo nábřeží 8');
    await details.locator('#billing-city').fill('Brno');
    await details.locator('#billing-postalCode').fill('639 00');
    await details.locator('input[type="tel"]').fill('777000000');
    await details.locator('button[type="submit"]').click();

    await expect(page).toHaveURL(`${storefront}/cs/kosik/shrnuti`);
    const review = page.locator('form[data-sf-checkout-review]');
    await expect(review.locator('#review-title')).toBeVisible();
    const expectedDraft = { deliveryId: 'PPL', email: recipient, paymentMethodId: 'CASH_ON_DELIVERY' };
    const stored = (key: string) => page.evaluate((item) => sessionStorage.getItem(item), key);
    const drafts = await page.evaluate(() =>
      Object.keys(sessionStorage)
        .filter((key) => key.startsWith('sf-checkout-v2:') && key.endsWith(':default'))
        .map((key) => sessionStorage.getItem(key)),
    );
    expect(Schema.decodeUnknownSync(Schema.Array(Schema.fromJsonString(checkout)))(drafts)).toEqual([
      { draft: expectedDraft },
    ]);
    const [submitted] = await Promise.all([
      page.waitForResponse(
        (response) => response.url() === `${storefront}/api/ontos/orders` && response.request().method() === 'POST',
      ),
      review.locator('button[type="submit"]').click(),
    ]);
    expect(submitted.ok(), `Order submission returned HTTP ${submitted.status()}`).toBe(true);
    expect(readDraft(submitted.request().postDataJSON()).draft).toEqual(expectedDraft);
    const { orderNumber } = readPlacedOrder(await submitted.json());
    await expect(page.locator('[data-sf-checkout] header h1')).toBeVisible();
    await expect(page.locator('[data-sf-checkout] a[href="/cs/registrace"]')).toBeVisible();
    const receipt = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ email: Schema.String, orderNumber: Schema.String })),
    );
    expect(receipt(await stored('sf-guest-order'))).toEqual({ email: recipient, orderNumber });

    const subject = `ŠroubShop – přijali jsme vaši objednávku ${orderNumber}`;
    await expect.poll(findMail, { timeout: 30_000 }).toEqual([expect.objectContaining({ Subject: subject })]);
    const [captured] = await findMail();
    if (!captured) {
      throw new Error(`Mailpit confirmation disappeared for order ${orderNumber}`);
    }
    const message = await request.get(`${mailpit}/api/v1/message/${encodeURIComponent(captured.ID)}`, {
      maxRedirects: 0,
    });
    await expect(message).toBeOK();
    expect(readMessage(await message.json())).toMatchObject({
      Subject: subject,
      Text: expect.stringContaining(`Děkujeme za vaši objednávku č. ${orderNumber}.`),
      To: [{ Address: recipient }],
    });
  },
);
