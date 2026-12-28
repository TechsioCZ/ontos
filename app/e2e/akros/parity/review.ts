import type { Locator } from '@e2e-dev/core';
import { CZ_MARKET } from '../lib/data.ts';
import { expect } from '../lib/fixtures.ts';
import type { Identity } from '../lib/identity.ts';
import { netOfGrossMinor, parseCzk } from '../lib/money.ts';
import type { Shop, ShopCtx } from '../lib/shop.ts';

// A pending quote, a missing control and an unrelated refusal must never pass a minimum test.
async function decision(action: Locator, reason: Locator) {
  const read = async () => {
    if ((await action.isVisible()) && (await action.isEnabled())) return 'allowed';
    if (
      (await reason.isVisible()) &&
      /(?:minimum|minimální|nejmenší|alespoň|nejméně|chybí).*?\b50(?:,00)?\s*Kč/isu.test(
        (await reason.textContent()) ?? '',
      )
    )
      return 'minimum';
    return 'pending';
  };
  await expect
    .poll(read, { timeout: 30_000, message: 'settled checkout action or explicit 50 Kč refusal' })
    .not.toBe('pending');
  return read();
}

export async function amount({ browser }: ShopCtx, label: string) {
  const values = await browser.evaluate(
    (key: string) =>
      Array.from(document.querySelectorAll('main dt'))
        .filter((dt) => dt.textContent?.trim() === key)
        .map((dt) => dt.nextElementSibling?.textContent?.trim() ?? ''),
    label,
  );
  if (values.length !== 1 || !values[0]?.includes('Kč'))
    throw new Error(`Missing unique CZK amount for ${label}: ${values}`);
  return parseCzk(values[0]);
}

// Both journeys choose paid home delivery with a bank transfer. The last button is read, never clicked.
export async function review(ctx: ShopCtx & { shop: Shop }, blood: boolean, me: Identity, goodsNet: number) {
  const { browser, screen, shop } = ctx;
  if (blood) {
    const next = screen.getByRole('main').getByRole('link', 'Pokračovat k doručení');
    if ((await decision(next, browser.locator('main .ck > div > .go .ds-toast'))) === 'minimum') return 'minimum';
    await next.click();
    await screen.getByRole('radio', /^Doručení na adresu/u).press('Space');
    await screen.getByRole('button', 'Pokračovat', { exact: true }).click();
    const form = browser.locator('form[action="/checkout/details"]');
    await form.getByRole('textbox', 'E-mail').fill(me.email);
    await form.getByRole('textbox', 'Jméno a příjmení, nebo název firmy').fill(me.company);
    await form.getByRole('combobox', 'Ulice a číslo domu').fill(me.billing.street);
    await form.getByRole('combobox', 'PSČ').fill(me.billing.postalCode);
    await form.getByRole('combobox', 'Město nebo obec').fill(me.billing.city);
    await form.getByRole('radio', 'Bankovní převod').press('Space');
    await form.getByRole('button', 'Zkontrolovat objednávku').click();
    await expect(screen.getByRole('heading', 'Kontrola objednávky')).toBeVisible();
    expect(await amount(ctx, 'Zboží bez DPH')).toBe(goodsNet);
    expect(await amount(ctx, 'Doprava včetně DPH')).toBeGreaterThan(0);
    return decision(
      screen.getByRole('button', 'Objednat s povinností platby'),
      browser.locator('main .ds-toast').filter({ hasText: /nejmenší|minimální/iu }),
    );
  }
  const next = browser.locator('[aria-labelledby="checkout-choice"] button[data-sf-checkout-action]');
  if ((await decision(next, browser.locator('#checkout-choice-blocked'))) === 'minimum') return 'minimum';
  await shop.startGuestCheckout();
  await shop.chooseMethod('delivery', CZ_MARKET.shipping.id);
  await shop.chooseMethod('payment', CZ_MARKET.payment.id);
  await shop.toAddresses();
  await shop.fillAddresses(me);
  await shop.openRecap();
  const recap = await shop.readRecap();
  expect(recap.shippingMinor).toBeGreaterThan(0);
  expect(recap.netMinor - netOfGrossMinor(recap.shippingMinor, CZ_MARKET.shipping.vatRate)).toBe(goodsNet);
  return decision(
    browser.locator('form[data-sf-checkout-review] button[data-sf-checkout-action][type="submit"]'),
    browser.locator('#review-blocked'),
  );
}
