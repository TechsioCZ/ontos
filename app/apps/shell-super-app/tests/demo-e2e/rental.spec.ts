import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { appNavigation, contextSwitch, contextSwitchPanel, showApp } from '../support/shell-frame-page';
import { demoUiTest } from './session';

const openNavigation = (page: Page, app: string, name: string) =>
  demoUiTest.step(`Open ${name}`, async () => {
    await showApp(page, app);
    await appNavigation(page).getByRole('link', { exact: true, name }).click();
  });

demoUiTest.beforeEach(async ({ page, signIn }) => {
  await signIn('management@najempark.demo');
  await contextSwitch(page).click();
  await contextSwitchPanel(page).getByRole('option', { name: 'Nájempark' }).click();
  await expect(contextSwitch(page)).toHaveText(/Nájempark$/u);
});

const prospect = 'Kavárna Na Nábřeží s.r.o.';

demoUiTest('finds the rental prospect and reads its space requirements and primary contact', async ({ page }) => {
  await openNavigation(page, 'Sales and CRM', 'Clients');
  const main = page.getByRole('main');
  await main.getByRole('searchbox', { exact: true, name: 'Search' }).fill('91000211');
  await main.getByRole('cell', { name: /^Kavárna Na Nábřeží s\.r\.o\./u }).click();
  const client = page.getByRole('dialog', { name: prospect });
  await expect(
    client.getByText('Hledá obchodní prostor v přízemí s výlohou, 60–80 m², nástup od ledna 2027.', { exact: true }),
  ).toBeVisible();
  await expect(client.getByRole('link', { name: 'jana.koubkova@kavarna-nabrezi.demo' })).toBeVisible();
});

demoUiTest('reads the R101 viewing and floor-plan email and opens the linked prospect', async ({ page }) => {
  await openNavigation(page, 'Sales and CRM', 'Activities');
  const history = page.getByRole('table', { name: 'Communication history' });
  const viewing = history
    .getByRole('row')
    .filter({ hasText: 'R101: prohlídka s kavárnou, ověřit odvětrání a přístup do skladu.' });
  const email = history
    .getByRole('row')
    .filter({ hasText: 'R101: kavárně zaslán půdorys prostoru a návrh termínu dalšího jednání.' });
  await expect(viewing.getByRole('cell', { exact: true, name: 'Meeting' })).toBeVisible();
  await expect(email.getByRole('cell', { exact: true, name: 'Email' })).toBeVisible();
  await email.getByRole('button', { name: 'Contact card' }).click();
  const card = page.getByRole('article', { name: 'Contact card' });
  await expect(card.getByRole('heading', { exact: true, name: prospect })).toBeVisible();
  await expect(card.getByText('Organization', { exact: true })).toBeVisible();
});

demoUiTest('finds facility equipment assigned to Riverside R101', async ({ page }) => {
  await openNavigation(page, 'Facility operations', 'Operations overview');
  await page
    .getByRole('main')
    .getByRole('link', { name: /^Assets and depreciation/u })
    .click();
  const assets = page.getByRole('main');
  await expect(assets.getByRole('heading', { name: 'Assets and depreciation' })).toBeVisible();
  const desk = assets.getByRole('row').filter({ has: page.getByRole('cell', { exact: true, name: 'VYB-005' }) });
  await expect(desk.getByRole('cell', { name: /^Recepční pult a vybavení vstupní haly/u })).toBeVisible();
  await expect(
    desk.getByRole('cell', { exact: true, name: 'Riverside Office Park › Obchodní prostor R101' }),
  ).toBeVisible();
});

demoUiTest('keeps the rental open pipeline unchanged when the reporting period changes', async ({ page }) => {
  await openNavigation(page, 'Sales and CRM', 'Statistics');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'Open pipeline' })).toBeVisible();
  const stages = main.locator('dl[aria-label="Open pipeline by stage"]');
  const assertStages = () =>
    demoUiTest.step('Read the open pipeline stages', async () => {
      await expect(stages.getByRole('definition').filter({ hasText: /^1 opportunity$/u })).toHaveCount(4);
      await expect(stages.getByText(/^624\s000\sKč$/u)).toBeVisible();
    });
  await assertStages();
  const month = main.getByRole('button', { exact: true, name: '30 days' });
  await month.click();
  await expect(month).toHaveAttribute('aria-pressed', 'true');
  await assertStages();
});

demoUiTest('opens Riverside unit R101 and retains its capacity on reload', async ({ page }) => {
  await openNavigation(page, 'Real estate and leases', 'Properties');
  const portfolio = page.getByRole('region', { name: 'Properties' });
  await portfolio.getByRole('button', { exact: true, name: 'Riverside Office Park' }).click();
  const hierarchy = portfolio.getByRole('navigation', { name: 'Properties and units' });
  const unit = hierarchy.getByRole('button', { exact: true, name: 'R101 · Obchodní prostor R101' });
  await unit.click();
  await expect(portfolio.getByRole('heading', { exact: true, name: 'Obchodní prostor R101' })).toBeVisible();
  await page.reload();
  await expect(hierarchy.getByRole('button', { exact: true, name: 'RIVERSIDE · Riverside Office Park' })).toBeVisible();
  await expect(unit).toHaveAttribute('aria-current', 'page');
  await expect(portfolio.getByRole('definition').filter({ hasText: /^40$/u })).toBeVisible();
});
