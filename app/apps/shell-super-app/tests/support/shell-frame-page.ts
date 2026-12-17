import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/** Names of the Shell frame's controls in the language a browser test runs in. */
const frameNames = {
  cs: { app: 'Aplikace', context: 'Organizace a firma', navigation: 'Navigace přehledu' },
  en: { app: 'App', context: 'Tenant and company', navigation: 'Dashboard navigation' },
} as const;
type FrameLanguage = keyof typeof frameNames;

/** The shown app's menu. */
export const appNavigation = (page: Page, language: FrameLanguage = 'en') =>
  page.getByRole('navigation', { exact: true, name: frameNames[language].navigation });

/** The app switch on top of the menu; it names the shown app. */
export const appSwitch = (page: Page, language: FrameLanguage = 'en') =>
  page.getByRole('combobox', { exact: true, name: frameNames[language].app });

/** Shows an app's menu. Picking another app on a desktop also opens its first page. */
export const showApp = (page: Page, app: string, language: FrameLanguage = 'en') =>
  test.step(`Show the app ${app}`, async () => {
    const trigger = appSwitch(page, language);
    await expect(trigger).toBeVisible();
    const shown = await trigger.textContent();
    if (shown?.endsWith(app) === true) {
      return;
    }
    await trigger.click();
    // An option is named by its app and then its description, which can mention another app.
    await page.getByRole('option', { name: new RegExp(`^${app}`, 'u') }).click();
    await expect(trigger).toContainText(app);
  });

/** The breadcrumb button that names the session's tenant and company and opens their switcher. */
export const contextSwitch = (page: Page, language: FrameLanguage = 'en') =>
  page.getByRole('button', { name: new RegExp(`^${frameNames[language].context}`, 'u') });

/** The open tenant and company switcher. */
export const contextSwitchPanel = (page: Page, language: FrameLanguage = 'en') =>
  page.getByRole('dialog', { exact: true, name: frameNames[language].context });
