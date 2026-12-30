import { expect } from 'e2e';

import { test } from './shell-page.ts';
import type { ShellPage } from './shell-page.ts';

const SIDEBAR = '[data-scope="sidebar"]';

export const appNavigation = ({ browser }: ShellPage) =>
  browser.locator(`${SIDEBAR}[data-part="content"]`).getByRole('navigation');
/** One link of the app's navigation. */
export const appNavigationLink = ({ browser }: ShellPage, selector: string) =>
  browser.locator(`${SIDEBAR}[data-part="content"] >> role=navigation >> ${selector}`);
export const appSwitch = ({ browser }: ShellPage) =>
  browser.locator(`${SIDEBAR}[data-part="header"]`).getByRole('combobox');

/** The card choice mirrors its app key into the form's native select. */
export const showApp = (page: ShellPage, app: string) =>
  test.step(`Show the app ${app}`, async () => {
    const selected = page.browser.locator(`${SIDEBAR}[data-part="header"] select[name="app"]`);
    await expect(appSwitch(page)).toBeVisible();
    if ((await selected.inputValue()) !== app) {
      await appSwitch(page).click();
      await page.browser.locator(`[role="option"][data-value="${app}"]`).click();
    }
    await expect(selected).toHaveValue(app);
  });

export const contextSwitch = ({ browser }: ShellPage) =>
  browser.locator('nav button[data-scope="popover"][data-part="trigger"]');
export const contextSwitchPanel = ({ screen }: ShellPage) =>
  screen.getByRole('dialog').filter({ has: screen.getByRole('listbox') });
