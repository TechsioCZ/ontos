import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { Schema } from 'effect';

import { allowStorefrontOrder } from './demo-config';
import { demoTest } from './demo-runtime';

const storefront = 'http://localhost:3070';
const mailpit = 'http://localhost:8026';
const productPath = '/cs/produkt/vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2';
const shippingMethod = 'PPL – doručení na adresu';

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
    const addPack = page
      .getByRole('button', { name: /Koupit celé balení vrut (?:3\.5x 30|4 x 20|4 x 45)/u })
      .and(page.locator('button:enabled'))
      .first();
    await expect(addPack).toBeEnabled();
    await addPack.click();
    await page.getByRole('link', { exact: true, name: 'Košík, 1 položka' }).click();
    await page.getByRole('button', { exact: true, name: 'Objednat bez registrace' }).click();
    const payment = page.getByRole('region', { exact: true, name: 'Platba' });
    await payment.getByRole('radio', { name: 'Dobírka (platba při převzetí)' }).click();
    await expect(payment.getByRole('radio', { name: 'Dobírka (platba při převzetí)' })).toBeChecked();
    const shipping = page.getByRole('region', { exact: true, name: 'Doprava' });
    await shipping.getByText(shippingMethod, { exact: true }).click();
    await expect(shipping.getByRole('radio', { name: shippingMethod })).toBeChecked();
    await page
      .getByRole('group', { exact: true, name: 'Doprava a platba' })
      .getByRole('button', { exact: true, name: 'Dodací údaje' })
      .click();
    await expect(page.getByRole('heading', { exact: true, name: 'Dodací údaje' })).toBeVisible();

    const details = page.getByRole('group', { exact: true, name: 'Dodací údaje' });
    await details.getByRole('textbox', { exact: true, name: 'E-mail (povinné)' }).fill(recipient);
    await details.getByRole('textbox', { exact: true, name: 'Jméno (povinné)' }).fill('Test');
    await details.getByRole('textbox', { exact: true, name: 'Příjmení (povinné)' }).fill('Objednávka');
    await details.getByRole('combobox', { exact: true, name: 'Ulice, č.p. (povinné)' }).fill('Bakalovo nábřeží 8');
    await details.getByRole('textbox', { exact: true, name: 'Město (povinné)' }).fill('Brno');
    await details.getByRole('textbox', { exact: true, name: 'PSČ (povinné)' }).fill('639 00');
    await details.getByRole('textbox', { exact: true, name: 'Telefon (povinné)' }).fill('777000000');
    await details.getByRole('button', { exact: true, name: 'Souhrn objednávky' }).click();

    await expect(page).toHaveURL(`${storefront}/cs/kosik/shrnuti`);
    await expect(page.getByRole('heading', { exact: true, name: 'Shrnutí objednávky' })).toBeVisible();
    await expect(
      page.getByText(`Objednáváte bez registrace. Potvrzení a změny stavu pošleme na ${recipient}.`),
    ).toBeVisible();
    const [submitted] = await Promise.all([
      page.waitForResponse(
        (response) => response.url() === `${storefront}/api/ontos/orders` && response.request().method() === 'POST',
      ),
      page.getByRole('button', { exact: true, name: 'Odeslat objednávku' }).click(),
    ]);
    expect(submitted.ok(), `Order submission returned HTTP ${submitted.status()}`).toBe(true);
    const submittedBody = Schema.decodeUnknownSync(
      Schema.Struct({ draft: Schema.Struct({ paymentMethodId: Schema.Literal('CASH_ON_DELIVERY') }) }),
    )(submitted.request().postDataJSON());
    expect(submittedBody.draft.paymentMethodId).toBe('CASH_ON_DELIVERY');
    const { orderNumber } = readPlacedOrder(await submitted.json());
    await expect(
      page.getByRole('heading', { name: `Objednávka č. ${orderNumber} byla uložena do OntOS` }),
    ).toBeVisible();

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
