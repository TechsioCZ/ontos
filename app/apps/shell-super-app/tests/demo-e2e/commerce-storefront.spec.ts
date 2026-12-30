import { expect } from 'e2e';

import { test } from '../support/shell-page.ts';

const origin = 'http://localhost:3070';
const productPath = '/cs/produkt/vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2';

test('ŠroubShop guest sees a verified cart and can select delivery and payment', async ({ page }) => {
  await page.browser.goto(new URL(productPath, origin).href);
  const addPack = page.screen.getByRole('button', { name: /Koupit celé balení vrut 4 x 30/u });
  await expect(addPack).toBeEnabled();
  await addPack.click();
  await page.screen.getByRole('link', { exact: true, name: 'Košík, 1 položka' }).click();
  const line = page.screen
    .getByRole('table', { exact: false, name: 'Položky objednávky' })
    .getByRole('row', { name: /vrut 4 x 30/u });
  await expect(line).toContainText('Po 200 ks');
  await expect(line).toContainText('318 Kč');
  await expect(page.screen.getByRole('region', { exact: false, name: 'Ověření košíku v OntOS' })).toContainText(
    'Ceny, množství a dostupnost byly ověřeny v OntOS.',
  );
  await page.screen.getByRole('button', { exact: false, name: 'Objednat bez registrace' }).click();
  const shipping = page.screen.getByRole('region', { exact: true, name: 'Doprava' });
  await expect(shipping).toContainText(/PPL – doručení na adresu\s*129 Kč/u);
  await expect(shipping).toContainText(/Česká pošta – doručení na adresu\s*119 Kč/u);
  const payment = page.screen.getByRole('region', { exact: true, name: 'Platba' });
  await payment.getByRole('radio', { exact: false, name: 'Bankovní převod' }).click();
  await expect(payment.getByRole('radio', { exact: false, name: 'Bankovní převod' })).toBeChecked();
  await shipping.getByText('PPL – doručení na adresu', { exact: true }).click();
  await expect(shipping.getByRole('radio', { exact: false, name: 'PPL – doručení na adresu' })).toBeChecked();
  await page.screen
    .getByRole('group', { exact: true, name: 'Doprava a platba' })
    .getByRole('button', { exact: false, name: 'Dodací údaje' })
    .click();
  await expect(page.screen.getByRole('heading', { exact: true, name: 'Dodací údaje' })).toBeVisible();
});
