import { expect } from 'e2e';

import { appNavigation, appNavigationLink, showApp } from '../support/shell-frame-page.ts';
import type { ShellPage } from '../support/shell-page.ts';
import type { AuthenticationFixture } from './auth-fixture.ts';
import { test } from './fixtures.ts';

const administrationPages = {
  approvals: '/access/approvals',
  changes: '/access/changes',
  people: '/access/people',
  roles: '/access/roles',
  why: '/access/why',
} as const;

const administrationPageKeys: readonly (keyof typeof administrationPages)[] = [
  'approvals',
  'changes',
  'people',
  'roles',
  'why',
];

const languages = ['cs', 'en'] as const;

type Language = (typeof languages)[number];

const FORM = 'form[data-hydrated]:has(input[name=login])';

const signIn = ({ browser }: ShellPage, language: Language, credentials: AuthenticationFixture['credentials']) =>
  test.step('Sign in', async () => {
    await browser.goto(`/${language}/login`);
    await browser.locator(`${FORM} input[name=login]`).fill(credentials.email);
    await browser.locator(`${FORM} input[name=password]`).fill(credentials.password);
    await browser.locator(`${FORM} button[type=submit]`).click();
    await expect(browser).toHaveURL(new RegExp(`/${language}/?$`, 'u'));
    // The URL changes before the client hands the login screen over to the signed-in frame ("Opening the app…").
    // That hand-off waits on the session's company, composition and context reads, which take seconds on a cold
    // server; the caller's 5 s assertions must measure the rendered frame, not that hand-off.
    await browser.locator('input[name="login"]').waitFor({ state: 'detached' });
  });

for (const language of languages) {
  test(`shows the access administration navigation to the person (${language})`, async ({ authentication, page }) => {
    await signIn(page, language, authentication.credentials);
    // The administration surface is tenant work: its app is offered before any company is selected (O28).
    await showApp(page, 'access');
    const navigation = appNavigation(page);
    await expect(navigation).toBeVisible();
    await expect(navigation.getByRole('link')).toHaveCount(administrationPageKeys.length);
    await Promise.all(
      Object.values(administrationPages).map((path) =>
        expect(appNavigationLink(page, `a[href="/${language}${path}"]`)).toHaveCount(1),
      ),
    );
  });
}

for (const language of languages) {
  for (const pageKey of administrationPageKeys) {
    test(`opens the ${pageKey} administration page from a session with no company selected (${language})`, async ({
      authentication,
      page,
    }) => {
      await signIn(page, language, authentication.credentials);
      await page.browser.goto(`/${language}${administrationPages[pageKey]}`);
      await expect(page.browser).toHaveURL(new RegExp(`/${language}${administrationPages[pageKey]}/?$`, 'u'));
      await expect(page.browser.locator('select[name="app"]')).toHaveValue('access');
      await expect(appNavigationLink(page, 'a[aria-current="page"]')).toHaveAttribute(
        'href',
        `/${language}${administrationPages[pageKey]}`,
      );
      await expect(page.screen.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible();
      // Agent editors and proposal batches belong to separate surfaces, not these tenant pages.
      await expect(
        page.browser.locator(
          'main :is(button:has([class~="icon-[mdi--robot-outline]"]), [id^="agent-"], [data-batch-key], [data-item-key], a[href$="/access/agents"])',
        ),
      ).toHaveCount(0);
    });
  }
}

test('explains one decision or offers retry when the engine is unavailable', async ({ authentication, page }) => {
  await signIn(page, 'en', authentication.credentials);
  await page.browser.goto(`/en${administrationPages.why}`);
  await page.browser.locator('#why-capabilityKey').fill('shell-super-app.access-approvals.list');
  await page.browser.locator('form:has(#why-capabilityKey) button[type="submit"]').click();
  const result = 'section:has(#why-capabilityKey) > [aria-live="polite"][aria-busy="false"]';
  const decision = page.browser.locator(`${result} > section[aria-label]:has(> dl):has(> ul[aria-label])`);
  // Only unavailability has both a status badge and a retry button; conflict has retry alone.
  const unavailable = page.browser.locator(`${result} > div > button:nth-child(3)`);
  await expect(decision.or(unavailable)).toBeVisible();
  await expect(page.browser.locator('button[aria-describedby="why-request-unavailable"]')).toBeDisabled();
});
