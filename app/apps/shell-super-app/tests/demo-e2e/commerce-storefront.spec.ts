import { expect, test } from '@playwright/test';

const origin = 'http://localhost:3070';
const productPath = '/cs/produkt/vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2';

test('ŠroubShop guest sees a verified cart and can select delivery and payment', async ({ page }) => {
  await page.goto(new URL(productPath, origin).href);
  const addPack = page.getByRole('button', { name: /Koupit celé balení vrut 4 x 30/u });
  await expect(addPack).toBeEnabled();
  await addPack.click();
  await page.getByRole('link', { exact: true, name: 'Košík, 1 položka' }).click();
  const line = page.getByRole('table', { name: 'Položky objednávky' }).getByRole('row', { name: /vrut 4 x 30/u });
  await expect(line).toContainText('Po 200 ks');
  await expect(line).toContainText('318 Kč');
  await expect(page.getByRole('region', { name: 'Ověření košíku v OntOS' })).toContainText(
    'Ceny, množství a dostupnost byly ověřeny v OntOS.',
  );
  await page.getByRole('button', { name: 'Objednat bez registrace' }).click();
  const shipping = page.getByRole('region', { exact: true, name: 'Doprava' });
  await expect(shipping).toContainText(/PPL – doručení na adresu\s*129 Kč/u);
  await expect(shipping).toContainText(/Česká pošta – doručení na adresu\s*119 Kč/u);
  const payment = page.getByRole('region', { exact: true, name: 'Platba' });
  await payment.getByRole('radio', { name: 'Bankovní převod' }).click();
  await expect(payment.getByRole('radio', { name: 'Bankovní převod' })).toBeChecked();
  await shipping.getByText('PPL – doručení na adresu', { exact: true }).click();
  await expect(shipping.getByRole('radio', { name: 'PPL – doručení na adresu' })).toBeChecked();
  await page
    .getByRole('group', { exact: true, name: 'Doprava a platba' })
    .getByRole('button', { name: 'Dodací údaje' })
    .click();
  await expect(page.getByRole('heading', { exact: true, name: 'Dodací údaje' })).toBeVisible();
});
