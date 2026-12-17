import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { appNavigation, showApp } from '../support/shell-frame-page';
import { demoUiTest } from './session';

const openNavigation = (page: Page, name: string) =>
  demoUiTest.step(`Open ${name}`, async () => {
    await showApp(page, 'Sales and CRM');
    await appNavigation(page).getByRole('link', { exact: true, name }).click();
  });

demoUiTest.beforeEach(async ({ signIn }) => {
  await signIn('operator@local-demo.example');
});

demoUiTest('finds a seeded company by registration number and reads its contact details', async ({ page }) => {
  const company = 'Strojírny Vysočina s.r.o.';
  const registration = '25741136';
  await openNavigation(page, 'Customers');
  await expect(page.getByRole('heading', { exact: true, name: 'Customers' })).toBeVisible();
  await page.reload();

  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { exact: true, name: 'Customers' })).toBeVisible();
  const search = main.getByRole('searchbox', { exact: true, name: 'Search' });
  await search.fill(registration);
  const companyCell = main.getByRole('cell', { exact: true, name: company });
  await expect(companyCell).toBeVisible();
  await expect(main.getByRole('cell', { exact: true, name: 'Pekárny Morava a.s.' })).toHaveCount(0);
  await companyCell.click();

  await expect(main.getByRole('heading', { exact: true, name: company })).toBeVisible();
  await expect(main.getByRole('textbox', { exact: true, name: 'IČO' })).toHaveValue(registration);
  await expect(main.getByRole('textbox', { exact: true, name: 'DIČ' })).toHaveValue(`CZ${registration}`);
  await expect(main.getByRole('textbox', { exact: true, name: 'E-mail' }).first()).toHaveValue(
    'obchod@strojirny-vysocina.cz',
  );
  await expect(main.getByRole('textbox', { exact: true, name: 'Phone' }).first()).toHaveValue('+420 567 210 410');
  await main.getByRole('button', { name: 'Back to customers' }).click();
  await expect(main.getByRole('heading', { exact: true, name: 'Customers' })).toBeVisible();
});

demoUiTest('opens the person linked to a seeded email in CRM communication history', async ({ page }) => {
  await openNavigation(page, 'Activities');

  const main = page.getByRole('main');
  const history = main.getByRole('table', { name: 'Communication history' });
  const email = history
    .getByRole('row')
    .filter({ has: page.getByRole('cell', { exact: true, name: 'Připravit prodloužení B201' }) });
  await expect(email.getByRole('cell', { exact: true, name: 'Email' })).toBeVisible();
  await expect(email.getByRole('link', { name: 'Follow-up Task' })).toBeVisible();
  await email.getByRole('button', { name: 'Contact card' }).click();

  const card = main.getByRole('article', { name: 'Contact card' });
  await expect(card.getByRole('heading', { exact: true, name: 'Petr Dvořák' })).toBeVisible();
  await expect(card.getByText('Person', { exact: true })).toBeVisible();
  await expect(card.getByText('Customer', { exact: true })).toBeVisible();
});

demoUiTest(
  'filters seeded opportunities and preserves the customer and owner on the matching row',
  async ({ page }) => {
    const title = 'Serverovna – rozšíření kapacity';
    await openNavigation(page, 'Opportunities');

    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { exact: true, name: 'Opportunities' })).toBeVisible();
    await main.getByRole('textbox', { exact: true, name: 'Search' }).fill(title);
    const row = main.getByRole('row').filter({ has: page.getByRole('cell', { exact: true, name: title }) });
    await expect(row.getByRole('cell', { name: /Kroměřížská tiskárna s\.r\.o\./u })).toBeVisible();
    await expect(row.getByRole('cell', { exact: true, name: 'Tomáš Černý' })).toBeVisible();
    await expect(main.getByRole('cell', { exact: true, name: 'Servisní smlouva na podporu' })).toHaveCount(0);
  },
);
