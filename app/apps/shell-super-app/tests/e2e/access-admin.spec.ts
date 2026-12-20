import { expect, test as base } from '@playwright/test';
import type { Page } from '@playwright/test';
import { Effect, Schema } from 'effect';

import { appNavigation, showApp } from '../support/shell-frame-page.ts';
import { CompositionFixtureMetadataSchema, createAuthenticationFixture } from './auth-fixture.ts';
import type { AuthenticationFixture } from './auth-fixture.ts';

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

const waitForHydratedLogin = async (page: Page, language: Language) => {
  await page.goto(`/${language}/login`);
  await page.waitForFunction(() => {
    const forms = [...document.querySelectorAll<HTMLFormElement>('form')].filter(
      (form) => form.querySelector('input[name="login"]') !== null,
    );
    return forms.some((form) => Object.hasOwn(form.dataset, 'hydrated'));
  });
};

const signIn = async (page: Page, language: Language, credentials: AuthenticationFixture['credentials']) => {
  await waitForHydratedLogin(page, language);
  const form = page.locator('form[data-hydrated]:has(input[name=login])');
  await form.locator('input[name=login]').fill(credentials.email);
  await form.locator('input[name=password]').fill(credentials.password);
  await form.locator('button[type=submit]').click();
  await expect(page).toHaveURL(new RegExp(`/${language}/?$`, 'u'));
  // The URL changes before the client hands the login screen over to the signed-in frame ("Opening the app…").
  // That hand-off waits on the session's company, composition and context reads, which take seconds on a cold
  // server; the caller's 5 s assertions must measure the rendered frame, not that hand-off.
  await page.locator('input[name="login"]').waitFor({ state: 'detached' });
};

/** The browser person this suite drives: the E2E login fixture's own human, in its own tenant. */
const test = base.extend<object, { authentication: AuthenticationFixture }>({
  authentication: [
    async ({ browserName: _browserName }, use, workerInfo) => {
      await Effect.runPromise(
        Effect.gen(function* useAuthenticationFixture() {
          const fixture = yield* Effect.timeout(
            createAuthenticationFixture(
              Schema.decodeUnknownSync(CompositionFixtureMetadataSchema)(workerInfo.config.metadata)
                .activeApplicationCompositionUrl.href,
            ),
            '25 seconds',
          );
          yield* Effect.tryPromise(async () => await use(fixture));
        }).pipe(Effect.scoped),
      );
    },
    { scope: 'worker', timeout: 0 },
  ],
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
        expect(navigation.locator(`a[href="/${language}${path}"]`)).toHaveCount(1),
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
      await page.goto(`/${language}${administrationPages[pageKey]}`);
      await expect(page).toHaveURL(new RegExp(`/${language}${administrationPages[pageKey]}/?$`, 'u'));
      await expect(page.locator('select[name="app"]')).toHaveValue('access');
      await expect(appNavigation(page).locator('a[aria-current="page"]')).toHaveAttribute(
        'href',
        `/${language}${administrationPages[pageKey]}`,
      );
      const main = page.getByRole('main');
      await expect(main.getByRole('heading', { level: 1 })).toBeVisible();
      // Agent editors and proposal batches belong to separate surfaces, not these tenant pages.
      await expect(
        main.locator(
          'button:has([class~="icon-[mdi--robot-outline]"]), [id^="agent-"], [data-batch-key], [data-item-key], a[href$="/access/agents"]',
        ),
      ).toHaveCount(0);
    });
  }
}

test('explains one decision or offers retry when the engine is unavailable', async ({ authentication, page }) => {
  await signIn(page, 'en', authentication.credentials);
  await page.goto(`/en${administrationPages.why}`);
  const capability = page.locator('#why-capabilityKey');
  await capability.fill('shell-super-app.access-approvals.list');
  await page.locator('form').filter({ has: capability }).locator('button[type="submit"]').click();
  const result = page.locator('section:has(#why-capabilityKey) > [aria-live="polite"][aria-busy="false"]');
  const decision = result.locator(':scope > section[aria-label]:has(> dl):has(> ul[aria-label])');
  // Only unavailability has both a status badge and a retry button; conflict has retry alone.
  const unavailable = result.locator(':scope > div > button:nth-child(3)');
  await expect(decision.or(unavailable)).toBeVisible();
  await expect(page.locator('button[aria-describedby="why-request-unavailable"]')).toBeDisabled();
});
