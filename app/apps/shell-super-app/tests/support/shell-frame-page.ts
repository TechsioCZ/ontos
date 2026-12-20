import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const sidebar = (page: Page, part: 'content' | 'header') => page.locator(`[data-scope="sidebar"][data-part="${part}"]`);

export const appNavigation = (page: Page) => sidebar(page, 'content').getByRole('navigation');
export const appSwitch = (page: Page) => sidebar(page, 'header').getByRole('combobox');

/** The card choice mirrors its app key into the form's native select. */
export const showApp = (page: Page, app: string) =>
  test.step(`Show the app ${app}`, async () => {
    const selected = sidebar(page, 'header').locator('select[name="app"]');
    await expect(appSwitch(page)).toBeVisible();
    if ((await selected.inputValue()) !== app) {
      await appSwitch(page).click();
      await page
        .getByRole('option')
        .and(page.locator(`[data-value="${app}"]`))
        .click();
    }
    await expect(selected).toHaveValue(app);
  });

export const contextSwitch = (page: Page) => page.locator('nav button[data-scope="popover"][data-part="trigger"]');
export const contextSwitchPanel = (page: Page) => page.getByRole('dialog').filter({ has: page.getByRole('listbox') });
