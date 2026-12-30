import { expect } from 'e2e';

import activities from '../../../../verticals/crm-activities/locales/en/crm-activities.json';
import registry from '../../../../verticals/party-registry/locales/en/party-registry.json';
import pipeline from '../../../../verticals/sales-pipeline/locales/en/sales-pipeline.json';
import { appNavigationLink, showApp } from '../support/shell-frame-page.ts';
import { test } from '../support/shell-page.ts';
import type { ShellPage } from '../support/shell-page.ts';
import { signIn } from '../support/demo/session.ts';

const { customers } = registry['party-registry'].pages;
const { records } = activities['crm-activities'].pages;
const opportunities = pipeline['sales-pipeline'].pages.records;

const pathOf = ({ browser }: ShellPage) => browser.evaluate(() => location.pathname);

const openNavigation = (page: ShellPage, path: string) =>
  test.step(`Open ${path}`, async () => {
    await showApp(page, 'sales');
    await appNavigationLink(page, `a[href="${path}"]`).click();
    await expect.poll(() => pathOf(page)).toBe(path);
  });

test.beforeEach(async ({ page }) => {
  await signIn(page, 'operator@local-demo.example');
});

test('finds a seeded company by registration number and reads its contact details', async ({ page }) => {
  const company = 'Strojírny Vysočina s.r.o.';
  const registration = '25741136';
  await openNavigation(page, '/en/prodej/zakaznici');
  await expect(page.screen.getByRole('heading', { exact: true, name: customers.title })).toBeVisible();
  await page.browser.reload();

  const main = page.screen.getByRole('main');
  await expect(main.getByRole('heading', { exact: true, name: customers.title })).toBeVisible();
  const search = main.getByRole('searchbox', { exact: true, name: customers.table.searchLabel });
  await search.fill(registration);
  const companyCell = main.getByRole('cell', { exact: true, name: company });
  await expect(companyCell).toBeVisible();
  await expect(main.getByRole('cell', { exact: true, name: 'Pekárny Morava a.s.' })).toHaveCount(0);
  await companyCell.click();

  await expect(main.getByRole('heading', { exact: true, name: company })).toBeVisible();
  await expect(main.getByRole('textbox', { exact: true, name: customers.detail.companyId })).toHaveValue(registration);
  await expect(main.getByRole('textbox', { exact: true, name: customers.detail.vatId })).toHaveValue(
    `CZ${registration}`,
  );
  await expect(main.getByRole('textbox', { exact: true, name: customers.detail.email }).first()).toHaveValue(
    'obchod@strojirny-vysocina.cz',
  );
  await expect(main.getByRole('textbox', { exact: true, name: customers.detail.phone }).first()).toHaveValue(
    '+420 567 210 410',
  );
  await main.getByRole('button', { exact: false, name: customers.detail.backToList }).click();
  await expect(main.getByRole('heading', { exact: true, name: customers.title })).toBeVisible();
});

test('opens the person linked to a seeded email in CRM communication history', async ({ page }) => {
  await openNavigation(page, '/en/aktivity');

  const main = page.screen.getByRole('main');
  const history = main.getByRole('table', { name: records.timeline });
  const email = history
    .getByRole('row')
    .filter({ has: page.screen.getByRole('cell', { exact: true, name: 'Připravit prodloužení B201' }) });
  await expect(email.getByRole('cell', { exact: true, name: records.kinds.EMAIL })).toBeVisible();
  await expect(email.getByRole('link', { exact: false, name: records.followUp })).toBeVisible();
  await email.getByRole('button', { exact: false, name: records.contact }).click();

  const card = main.getByRole('article', { exact: false, name: records.contact });
  await expect(card.getByRole('heading', { exact: true, name: 'Petr Dvořák' })).toBeVisible();
  await expect(card.getByText(records.partyTypes.PERSON, { exact: true })).toBeVisible();
  await expect(card.getByText(records.roleTypes.CUSTOMER, { exact: true })).toBeVisible();
});

test('filters seeded opportunities and preserves the customer and owner on the matching row', async ({ page }) => {
  const title = 'Serverovna – rozšíření kapacity';
  await openNavigation(page, '/en/prodej/prilezitosti');

  const main = page.screen.getByRole('main');
  await expect(main.getByRole('heading', { exact: true, name: opportunities.title })).toBeVisible();
  await main.getByRole('textbox', { exact: true, name: opportunities.filters.searchLabel }).fill(title);
  const row = main.getByRole('row').filter({ has: page.screen.getByRole('cell', { exact: true, name: title }) });
  await expect(row.getByRole('cell', { name: /Kroměřížská tiskárna s\.r\.o\./u })).toBeVisible();
  await expect(row.getByRole('cell', { exact: true, name: 'Tomáš Černý' })).toBeVisible();
  await expect(main.getByRole('cell', { exact: true, name: 'Servisní smlouva na podporu' })).toHaveCount(0);
});
