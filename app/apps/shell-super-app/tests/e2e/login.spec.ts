import { createHash } from 'node:crypto';

import { expect } from 'e2e';
import { Config, Effect, Schema } from 'effect';

import { decodeActiveApplicationCompositionSnapshot } from '../../../../scripts/active-application-composition.mts';
import {
  ResolveModuleTargetPayloadSchema,
  ResolvedModuleTargetSchema,
  ShellAuthenticationApi,
  ShellCapabilityUnavailableProblemSchema,
  ShellReloadRequiredProblemSchema,
  ShellTargetForbiddenProblemSchema,
  shellAuthenticationApiContract,
} from '../../shared/browser-api.ts';
import en from '../../locales/en/shell.json';
import { appNavigationLink, contextSwitch, contextSwitchPanel, showApp } from '../support/shell-frame-page.ts';
import { documentOf, expectNewDocument, signedIn } from '../support/shell-page.ts';
import type { ShellPage } from '../support/shell-page.ts';
import type { AuthenticationFixture } from './auth-fixture.ts';
import { test } from './fixtures.ts';

// Only the committed client tree has both the Shell's hydration marker and the credential fields.
const LOGIN_FORM = 'form[data-hydrated="true"]:has(input[name="login"]):has(input[name="password"])';
const loginForm = ({ browser }: ShellPage) => browser.locator(LOGIN_FORM);
const loginField = ({ browser }: ShellPage, name: 'login' | 'password') =>
  browser.locator(`${LOGIN_FORM} input[name="${name}"]`);
const submitLogin = ({ browser }: ShellPage) => browser.locator(`${LOGIN_FORM} button[type="submit"]`);

const accountMenu = ({ screen }: ShellPage) => screen.getByRole('button', { name: /E2E user/u });
const logoutItem = ({ browser }: ShellPage) => browser.locator('[role="menuitem"][data-value="logout"]');

// SSR already exposes a visible trigger. Zag's menu becomes interactive after its account action item
// reports hydration and the matching content portal has moved to document.body.
const waitForInteractiveAccountMenu = ({ browser }: ShellPage) =>
  test.step('The account menu is interactive', async () => {
    await expect
      .poll(
        async () =>
          await browser.evaluate(() => {
            const trigger = document.querySelector<HTMLButtonElement>('button[data-scope="menu"][data-part="trigger"]');
            const positioner = document.querySelector('[data-scope="menu"][data-part="positioner"]');
            const content = positioner?.querySelector('[data-scope="menu"][data-part="content"]');
            return (
              trigger !== null &&
              trigger.closest('[data-hydrated]') !== null &&
              positioner?.parentElement === document.body &&
              content?.getAttribute('id') === trigger.getAttribute('aria-controls')
            );
          }),
        { timeout: 30_000 },
      )
      .toBe(true);
  });

const gotoHydratedLogin = (page: ShellPage, language: 'cs' | 'en') =>
  test.step('Open the sign-in page', async () => {
    await page.browser.goto(`/${language}/login`);
    await loginForm(page).waitFor({ state: 'visible' });
  });

const submitCredentials = (page: ShellPage, credentials: AuthenticationFixture['credentials']) =>
  test.step('Submit the credentials', async () => {
    await loginField(page, 'login').fill(credentials.email);
    await loginField(page, 'password').fill(credentials.password);
    await submitLogin(page).click();
  });

const login = (page: ShellPage, language: 'cs' | 'en', credentials: AuthenticationFixture['credentials']) =>
  test.step('Sign in', async () => {
    await gotoHydratedLogin(page, language);
    await submitCredentials(page, credentials);
    await expect(page.browser).toHaveURL(new RegExp(`/${language}/?$`, 'u'));
    // The URL changes while the sign-in form still says it is opening the app. A slow runner then needs seconds for the
    // composition and the Home chunks, so the caller's first assertion starts only once the signed-in Shell is there.
    await accountMenu(page).waitFor({ state: 'visible' });
  });

/** The uncaught errors of every document this tab shows: session storage outlives a document, `window` does not. */
const recordPageErrors = ({ browser }: ShellPage) =>
  test.step('Record uncaught page errors', async () => {
    await browser.addInitScript(() => {
      addEventListener('error', ({ message }) => {
        sessionStorage.setItem('e2e-page-errors', `${sessionStorage.getItem('e2e-page-errors') ?? ''}${message}\n`);
      });
      addEventListener('unhandledrejection', ({ reason }) => {
        sessionStorage.setItem(
          'e2e-page-errors',
          `${sessionStorage.getItem('e2e-page-errors') ?? ''}${String(reason)}\n`,
        );
      });
    });
  });
const pageErrors = async ({ browser }: ShellPage) =>
  await browser.evaluate(() => sessionStorage.getItem('e2e-page-errors') ?? '');

const HOME_LINK = 'a:is([href="/en/"], [href="/en"])';
const sessionPath = `${shellAuthenticationApiContract.apiPrefix}/auth/session`;

// The dashboard no longer prints e-mail or internal identifiers. Existing test
// callbacks check the cookie-backed public session endpoint against this value.
const expectedAuthenticatedSession = (
  authentication: AuthenticationFixture,
  tenant: AuthenticationFixture['tenants']['first'],
) => ({
  identity: {
    email: authentication.credentials.email,
    legalEntityId: tenant.legalEntityId,
    principalId: tenant.principalId,
    tenantId: tenant.tenantId,
  },
  state: 'authenticated',
});

test('preserves a validated return destination query and fragment after sign-in', async ({ authentication, page }) => {
  await page.browser.goto(`/cs/login?returnTo=${encodeURIComponent('/cs/profile?q=100%25#matched')}`);
  await submitCredentials(page, authentication.credentials);
  await expect
    .poll(async () => {
      const { hash, pathname, searchParams } = new URL(await page.browser.url());
      return [pathname, searchParams.get('q'), hash];
    })
    .toEqual(['/cs/profile', '100%', '#matched']);
});

test('redirects anonymous English and Czech home requests to localized login without dashboard chrome', async ({
  page,
}) => {
  const expectAnonymousHome = async (language: string) => {
    await page.browser.goto(`/${language}/`);
    await expect(page.browser).toHaveURL(new RegExp(`/${language}/login/?(?:\\?.*)?$`, 'u'));
    await Promise.all([
      expect(page.screen.getByRole('heading', { level: 1 })).toBeVisible(),
      expect(page.browser.locator('form button[type=submit]')).toBeVisible(),
      expect(page.browser.locator('input[name="login"]')).toBeVisible(),
      expect(page.browser.locator('input[name="password"]')).toBeVisible(),
      expect(page.screen.getByRole('checkbox')).toHaveCount(0),
      expect(page.browser.locator('header[aria-label]')).toHaveCount(0),
      expect(page.screen.getByRole('complementary')).toHaveCount(0),
      expect(page.browser.locator('button[aria-haspopup="menu"]')).toHaveCount(0),
    ]);
  };
  await expectAnonymousHome('en');
  await expectAnonymousHome('cs');
});

test('keeps English and Czech login pages free of authenticated dashboard chrome', async ({ page }) => {
  const expectDashboardAbsent = async () =>
    await Promise.all([
      expect(page.browser.locator('header[aria-label]')).toHaveCount(0),
      expect(page.screen.getByRole('complementary')).toHaveCount(0),
      expect(page.browser.locator('button[aria-haspopup="menu"]')).toHaveCount(0),
    ]);

  await gotoHydratedLogin(page, 'en');
  await expectDashboardAbsent();
  await gotoHydratedLogin(page, 'cs');
  await expectDashboardAbsent();
});

test('shows one generic error for invalid English credentials', async ({ authentication, page }) => {
  await gotoHydratedLogin(page, 'en');
  await submitCredentials(page, { ...authentication.credentials, password: 'wrong-password' });
  await Promise.all([
    expect(page.browser.locator(`${LOGIN_FORM} > [role="alert"]`)).toHaveCount(1),
    expect(loginField(page, 'login')).toHaveValue(authentication.credentials.email),
    expect(loginField(page, 'password')).toBeFocused(),
  ]);
});

/** What the browser timed of one document and everything it asked for. */
const LoadedResourcesSchema = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String, responseStatus: Schema.Number })),
);

test('logs a user in without any server-error response', async ({ authentication, page, request }) => {
  await page.browser.addInitScript(() => {
    performance.setResourceTimingBufferSize(10_000);
  });
  await gotoHydratedLogin(page, 'en');
  const signIn = page.browser.waitForResponse(
    (response) =>
      new URL(response.url).pathname === shellAuthenticationApiContract.signInPath &&
      response.request.method === 'POST',
  );
  await submitCredentials(page, authentication.credentials);
  const signInResponse = await signIn;
  expect(signInResponse.status, 'The sign-in endpoint should accept valid credentials').toBe(200);
  await expect(page.browser).toHaveURL(/\/en\/?$/u);
  await expect(accountMenu(page)).toBeVisible();
  const sessionResponse = await request.get(sessionPath, await signedIn(page));
  expect(sessionResponse.status).toBe(200);
  expect(await sessionResponse.json()).toMatchObject(
    expectedAuthenticatedSession(authentication, authentication.tenants.first),
  );
  await expect(page.screen.getByRole('complementary')).toBeVisible();
  await expect(page.browser.locator('header[aria-label]')).toBeVisible();
  const loaded = await page.browser.evaluate(() =>
    JSON.stringify(
      [...performance.getEntriesByType('navigation'), ...performance.getEntriesByType('resource')].filter(
        ({ name }) => new URL(name).origin === location.origin,
      ),
    ),
  );
  const serverErrors = Schema.decodeUnknownSync(LoadedResourcesSchema)(loaded).filter(
    ({ responseStatus }) => responseStatus >= 500,
  );
  expect(serverErrors, 'Login and the authenticated page must not return HTTP 5xx').toEqual([]);
});

test('loads localized English and Czech Contacts pages only after login', async ({ authentication, page }) => {
  // Login, navigation, the 15 s sidebar-read poll and a script-blocked reload: the 30 s default is too short in CI.
  test.setTimeout(90_000);
  await recordPageErrors(page);

  await page.browser.goto('/en/contacts');
  await expect(page.browser).toHaveURL(/\/en\/login(?:\?.*)?$/u);
  await expect(page.browser.locator('#contacts-heading')).toHaveCount(0);
  await page.browser.goto('/cs/contacts');
  await expect(page.browser).toHaveURL(/\/cs\/login(?:\?.*)?$/u);
  await expect(page.browser.locator('#contacts-heading')).toHaveCount(0);

  const accessReads: string[] = [];
  await page.browser.route(`**${shellAuthenticationApiContract.apiPrefix}/shell/access/**`, async (route) => {
    accessReads.push(new URL(route.request.url).pathname);
    await route.fallback();
  });
  await login(page, 'cs', authentication.credentials);
  // Party Registry contributes Customers and the protected Contacts destination to navigation.
  await showApp(page, 'sales');
  const customersLink = appNavigationLink(page, 'a[href="/cs/prodej/zakaznici"]');
  await expect(customersLink).toBeVisible();
  await expect(customersLink).toHaveAttribute('href', '/cs/prodej/zakaznici');
  await page.browser.goto('/cs/contacts');

  const expectContacts = async (url: RegExp) => {
    await expect(page.browser).toHaveURL(url);
    await expect(
      page.browser.locator('[data-module-ready=true] section[aria-labelledby="contacts-heading"] #contacts-heading'),
    ).toBeVisible();
    await expect(page.screen.getByRole('main').getByRole('alert')).toHaveCount(0);
  };
  await expectContacts(/\/cs\/contacts\/?$/u);
  await expect(page.screen.getByRole('complementary')).toBeVisible();

  // Check background reads only after Contacts is usable: navigation must not wait for them.
  const { accessAdminApprovals, accessAdminChanges, accessAdminPeople, accessAdminRoles } =
    ShellAuthenticationApi.groups;
  const sidebarReads = [
    accessAdminRoles.endpoints.listAccessRoles.path,
    accessAdminPeople.endpoints.listAccessPeople.path,
    accessAdminChanges.endpoints.listAccessChanges.path,
    accessAdminApprovals.endpoints.listAccessApprovals.path,
  ].map((path) => `${shellAuthenticationApiContract.apiPrefix}${path}`);
  await expect.poll(() => accessReads, { timeout: 15_000 }).toEqual(expect.arrayContaining(sidebarReads));

  const scripts = Promise.withResolvers<true>();
  await page.browser.route('**/*.js', async (route) => {
    await scripts.promise;
    await route.continue();
  });
  try {
    // The deferred scripts are held back, so the document never finishes loading and `goto` would wait for it.
    await page.browser.evaluate(() => {
      setTimeout(() => {
        location.assign('/en/contacts');
      }, 0);
      return null;
    });
    await expect(page.browser).toHaveURL(/\/en\/contacts\/?$/u);
    await expect(page.browser.locator('#contacts-heading')).toBeVisible();
    await page.browser.evaluate(() => {
      const heading = document.querySelector<HTMLElement>('#contacts-heading');
      if (heading !== null) {
        heading.dataset['e2eServerRendered'] = '';
      }
      return null;
    });
    scripts.resolve(true);
    await waitForInteractiveAccountMenu(page);
    await expect(page.browser.locator('[data-module-ready=true]')).toBeVisible();
    // Hydration keeps the server-rendered heading: a replaced one would not carry the mark.
    await expect(page.browser.locator('#contacts-heading')).toHaveAttribute('data-e2e-server-rendered', '');
  } finally {
    scripts.resolve(true);
  }
  await expectContacts(/\/en\/contacts\/?$/u);
  const dashboardSidebar = page.screen.getByRole('complementary');
  await expect(dashboardSidebar).toBeVisible();
  const [sidebarBox, mainBox] = await Promise.all([
    dashboardSidebar.boundingBox(),
    page.browser.locator('main').boundingBox(),
  ]);
  expect(sidebarBox?.width).toBe(272);
  expect(mainBox?.x).toBe(272);
  expect(await pageErrors(page)).toBe('');
});

test('keeps authenticated Shell chrome on search and guarded direct-target routes', async ({
  authentication,
  page,
}) => {
  await login(page, 'en', authentication.credentials);

  // The top-bar search is controlled: typed text reaches the query only through the renderer's change event.
  await waitForInteractiveAccountMenu(page);
  const searchbox = page.browser.locator('header[aria-label]').getByRole('searchbox');
  await searchbox.fill('Unit 1');
  // The authorized search is answered, not refused: OntOS Search reads the tenant's provisioned staff corpus and
  // finds no record named "Unit 1".
  const answered = page.browser.waitForResponse(
    ({ request, url }) => request.method === 'POST' && new URL(url).pathname.endsWith('/shell/search'),
  );
  await searchbox.press('Enter');
  const searched = await answered;
  expect(searched.status).toBe(200);
  expect(await searched.json()).toMatchObject({ results: [] });
  await expect(page.browser).toHaveURL(/\/en\/search\?q=Unit%201$/u);
  await expect(page.browser.locator('main li a')).toHaveCount(0);

  const expectGuarded = async (path: string) => {
    await page.browser.goto(path);
    await expect(page.screen.getByRole('complementary')).toBeVisible();
    await expect(page.browser.locator('header[aria-label]')).toBeVisible();
    await expect(
      page.browser.locator(
        'main section[aria-live="polite"] a[href="/en/"] , main section[aria-live="polite"] a[href="/en"]',
      ),
    ).toBeVisible();
  };
  await expectGuarded('/en/modules/not-installed');
  await expectGuarded('/en/resources/not-installed/example/missing');
});

const contactsRenderInitializationFault = 'ontos-e2e-contacts-render-initialization-fault';
const contactsSectionSelector = 'section[aria-labelledby="contacts-heading"]';
const compositionRevisionSelector = 'meta[name="ontos-composition-revision"]';
const moduleTargetPath = `${shellAuthenticationApiContract.apiPrefix}${ShellAuthenticationApi.groups.composition.endpoints.resolveModuleTarget.path}`;
const searchPath = `${shellAuthenticationApiContract.apiPrefix}${ShellAuthenticationApi.groups.resources.endpoints.search.path}`;
const ApprovedRemoteManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    exposes: Schema.Array(
      Schema.Struct({
        assets: Schema.Struct({ js: Schema.Struct({ sync: Schema.Array(Schema.String) }) }),
        path: Schema.String,
      }),
    ),
    metaData: Schema.Struct({ publicPath: Schema.String }),
  }),
);

// Redact initializes a newly created detached host inside its guarded renderNode call:
// renderHost -> applyHostProps -> setAttribute. This exact Contacts attribute injects a
// RENDER-PHASE HOST INITIALIZATION failure without rewriting approved remote bytes/exports.
// Unit tests separately cover component-function throws. Raw DOM commits, async errors,
// CPU stalls and tab crashes are outside this browser assertion's protection claim.
const installContactsRenderInitializationFault = ({ browser }: ShellPage) =>
  test.step('Make the next Contacts render fail', async () => {
    await browser.evaluate((marker) => {
      const setAttributeDescriptor: TypedPropertyDescriptor<Element['setAttribute']> | undefined =
        Object.getOwnPropertyDescriptor(Element.prototype, 'setAttribute');
      const originalSetAttribute = setAttributeDescriptor?.value;
      if (setAttributeDescriptor === undefined || originalSetAttribute === undefined) {
        throw new Error('Native DOM setAttribute descriptor is unavailable');
      }
      let fired = false;
      const restore = () => {
        Object.defineProperty(Element.prototype, 'setAttribute', setAttributeDescriptor);
      };
      Object.defineProperty(Element.prototype, 'setAttribute', {
        ...setAttributeDescriptor,
        value(this: Element, name: string, value: string): void {
          originalSetAttribute.call(this, name, value);
          if (
            !fired &&
            !this.isConnected &&
            this.localName === 'section' &&
            name === 'aria-labelledby' &&
            value === 'contacts-heading'
          ) {
            fired = true;
            restore();
            document.documentElement.dataset['e2eContactsRenderInitializationFault'] = 'fired';
            throw new Error(marker);
          }
        },
      });
      Object.assign(globalThis, { e2eRestoreSetAttribute: restore });
      return null;
    }, contactsRenderInitializationFault);
  });
const removeContactsRenderInitializationFault = ({ browser }: ShellPage) =>
  test.step('Let Contacts render again', async () => {
    await browser.evaluate(() => {
      dispatchEvent(new Event('e2e-restore-set-attribute'));
      return null;
    });
  });
/** Whether this document fetched one of the scripts; a preload that finished before the click counts. */
const fetchedAny = ({ browser }: ShellPage, scripts: readonly string[]) =>
  browser.evaluate(
    (urls) => {
      const wanted = new Set(urls);
      return performance.getEntriesByType('resource').some(({ name }) => wanted.has(name));
    },
    [...scripts],
  );

test('contains a Contacts render-phase failure and rechecks revoked access across real document reloads', async ({
  authentication,
  page,
  request,
}) => {
  // The only test in this file that runs a real access-projection write inside its body, so
  // a browser-scale deadline is the wrong one for it. Measured failure chain
  // (job 132655517964): the SpiceDB projection call returned without a gRPC status under the load of
  // every parallel worker, the writer retried under the same fence as it is designed to, and a 30 s
  // deadline cut that retry, surfacing the fence hold instead of the real cause. The budget is the
  // fixture's own 25 s access-operation bound, the same bound again for its one in-fence retry, and
  // 30 s for the browser work that follows. `retries` stays 0.
  test.setTimeout(80_000);
  await login(page, 'en', authentication.credentials);
  const revision = await page.browser.locator(compositionRevisionSelector).getAttribute('content');
  const payload = Schema.decodeUnknownSync(ResolveModuleTargetPayloadSchema)({
    canonicalPath: '/contacts',
    compositionRevision: revision,
  });
  const requestOptions = { headers: { origin: new URL(await page.browser.url()).origin }, json: payload };
  const approvedResponse = await request.post(moduleTargetPath, await signedIn(page, requestOptions));
  expect(approvedResponse.status).toBe(200);
  const approved = Schema.decodeUnknownSync(ResolvedModuleTargetSchema)(await approvedResponse.json());
  expect<string>(approved.appId).toBe('party-registry');
  expect<string>(approved.componentKey).toBe('party.registry.page-contacts');
  expect(approved.federation.expose).toBe('./PageContacts');
  const expectApprovedManifestBytes = async () => {
    const manifest = await request.get(approved.federation.manifest.url, await signedIn(page));
    expect(manifest.status).toBe(200);
    const manifestBytes = await manifest.body();
    expect(createHash('sha256').update(manifestBytes).digest('hex')).toBe(approved.federation.manifest.sha256);
    return manifestBytes;
  };
  const approvedManifestBytes = await expectApprovedManifestBytes();
  const approvedManifest = Schema.decodeUnknownSync(ApprovedRemoteManifestSchema)(
    approvedManifestBytes.toString('utf-8'),
  );
  const approvedPublicPath = new URL(approvedManifest.metaData.publicPath, approved.federation.manifest.url);
  const approvedExposeChunks = approvedManifest.exposes
    .filter(({ path }) => path === approved.federation.expose)
    .flatMap(({ assets }) => assets.js.sync.map((asset) => new URL(asset, approvedPublicPath).href));
  // Demo's Contacts expose loads its own chunk and one shared Core chunk.
  expect(approvedExposeChunks.length).toBeGreaterThan(0);
  const sidebar = page.screen.getByRole('complementary');
  await installContactsRenderInitializationFault(page);
  try {
    // A background preload can finish before the click; observe the entire authenticated document.
    // Contacts is the only page of its app, so choosing the app opens it.
    await showApp(page, 'other');
    await expect.poll(async () => await fetchedAny(page, approvedExposeChunks)).toBe(true);
    const localFailure = page.screen.getByRole('alert');
    await expect(localFailure).toBeVisible();
    await expect(localFailure).not.toContainText(contactsRenderInitializationFault);
    await expect(page.browser.locator('html')).toHaveAttribute(
      'data-e2e-contacts-render-initialization-fault',
      'fired',
    );
    await expect(page.browser.locator(contactsSectionSelector)).toHaveCount(0);
    await expect(page.browser.locator('main [role=alert] + button')).toBeEnabled();
    await expect(page.browser.locator('header[aria-label]')).toBeVisible();
    await expect(sidebar).toBeVisible();
    await page.screen.getByRole('searchbox').fill('still usable');
    await expect(page.screen.getByRole('searchbox')).toHaveValue('still usable');
    await page.screen.getByRole('searchbox').clear();
    await waitForInteractiveAccountMenu(page);
  } finally {
    await removeContactsRenderInitializationFault(page);
  }
  // This is same-Composition browser evidence. A genuine R1 -> R2 browser publication
  // remains the separately isolated #1297 joint acceptance; observation renewal is not R2.
  await Effect.runPromise(
    Effect.gen(function* useScopedContactsRevocation() {
      yield* authentication.acquireFirstTenantContactsAccessRevocation();
      const deniedBody: unknown = yield* Effect.tryPromise(async () => {
        const failedDocument = await documentOf(page);
        await page.browser.locator('main [role=alert] + button').click();
        await expectNewDocument(page, failedDocument);
        await expect(page.browser.locator('main section[aria-live="polite"]')).toBeVisible();
        await expect(page.browser.locator(compositionRevisionSelector)).toHaveAttribute(
          'content',
          approved.compositionRevision,
        );
        await expect(page.browser.locator(contactsSectionSelector)).toHaveCount(0);
        await expect(page.browser.locator('main [role=alert] + button')).toHaveCount(0);
        const deniedResponse = await request.post(moduleTargetPath, await signedIn(page, requestOptions));
        expect(deniedResponse.status).toBe(403);
        return await deniedResponse.json();
      });
      yield* Schema.decodeUnknownEffect(ShellTargetForbiddenProblemSchema)(deniedBody);
      const secondBody: unknown = yield* Effect.tryPromise(async () => {
        expect(deniedBody).not.toHaveProperty('federation');
        // The revoked Contacts right narrows the person's search instead of breaking it: the search still answers.
        const narrowedSearch = await request.post(
          searchPath,
          await signedIn(page, {
            headers: requestOptions.headers,
            json: { compositionRevision: approved.compositionRevision, query: 'Unit 1' },
          }),
        );
        expect(narrowedSearch.status).toBe(200);
        expect(await narrowedSearch.json()).toMatchObject({ results: [] });
        await expect(page.browser.locator('header[aria-label]')).toBeVisible();
        await expect(sidebar).toBeVisible();
        // Everything above already holds for the server's HTML of the reloaded document, where a click does nothing yet.
        await waitForInteractiveAccountMenu(page);
        const tenant = contextSwitch(page);
        await expect(tenant).toContainText(authentication.tenants.first.name);
        await tenant.click();
        const switchedResponse = page.browser.waitForResponse(
          (response) =>
            new URL(response.url).pathname === shellAuthenticationApiContract.switchTenantPath &&
            response.request.method === 'POST',
        );
        const deniedDocument = await documentOf(page);
        await contextSwitchPanel(page)
          .getByRole('button', { exact: false, name: authentication.tenants.second.name })
          .click();
        await expectNewDocument(page, deniedDocument);
        const switchResult = await switchedResponse;
        expect(switchResult.status).toBe(200);
        await expect(tenant).toContainText(authentication.tenants.second.name);
        await expect(page.screen.getByRole('button', { exact: false, name: 'E2E user second tenant' })).toBeVisible();
        await expect(page.browser.locator(compositionRevisionSelector)).toHaveAttribute(
          'content',
          approved.compositionRevision,
        );
        await expect(page.browser.locator(contactsSectionSelector)).toBeVisible();
        await expect(page.browser.locator('#contacts-heading')).toBeVisible();
        await expect(page.screen.getByRole('alert')).toHaveCount(0);
        await expect(page.browser.locator('header[aria-label]')).toBeVisible();
        await expect(sidebar).toBeVisible();
        const secondTargetResponse = await request.post(moduleTargetPath, await signedIn(page, requestOptions));
        expect(secondTargetResponse.status).toBe(200);
        return await secondTargetResponse.json();
      });
      const secondTarget = yield* Schema.decodeUnknownEffect(ResolvedModuleTargetSchema)(secondBody);
      yield* Effect.tryPromise(async () => {
        expect(secondTarget.federation).toEqual(approved.federation);
        await expectApprovedManifestBytes();
        // The independent Tenant/Principal retains its own grant while the first remains revoked.
        await page.browser.locator(`role=complementary >> ${HOME_LINK}`).click();
        await expect(page.browser).toHaveURL(/\/en\/?$/u);
        await expect(page.screen.getByRole('button', { exact: false, name: 'E2E user second tenant' })).toBeVisible();
      });
    }).pipe(Effect.scoped),
  );
});

const RetainedPartyPromotionSchema = Schema.Struct({
  compositionRevision: ResolvedModuleTargetSchema.fields.compositionRevision,
  previousRevision: ResolvedModuleTargetSchema.fields.compositionRevision,
});

test('reloads failed Contacts into a genuinely published R2 with exact retained artifacts', async ({
  authentication,
  compositionUrl,
  page,
  request,
}) => {
  const promotionEnabled = await Effect.runPromise(
    Config.Boolean('ONTOS_E2E_RETAINED_PARTY_R2').pipe(Config.withDefault(false)),
  );
  // Publishing R2 replaces the shared composition, so only the isolated single-worker driver can run this test.
  test.skip(!promotionEnabled, 'Requires the exclusive isolated R2 browser driver');
  test.setTimeout(90_000);
  await login(page, 'en', authentication.credentials);
  const observePublishedSnapshot = async () => {
    const response = await request.get(compositionUrl);
    expect(response.status).toBe(200);
    return await Effect.runPromise(decodeActiveApplicationCompositionSnapshot(await response.text()));
  };
  const originalSnapshot = await observePublishedSnapshot();
  const originalRevision = originalSnapshot.composition.revision;
  await expect(page.browser.locator(compositionRevisionSelector)).toHaveAttribute('content', originalRevision);
  expect(originalSnapshot.composition.modules.map(({ deployment }) => deployment.appId).toSorted()).toEqual([
    'inventory',
    'party-registry',
  ]);
  const { origin } = new URL(await page.browser.url());
  const originalPayload = Schema.decodeUnknownSync(ResolveModuleTargetPayloadSchema)({
    canonicalPath: '/contacts',
    compositionRevision: originalRevision,
  });
  const originalResponse = await request.post(
    moduleTargetPath,
    await signedIn(page, {
      headers: { origin },
      json: originalPayload,
    }),
  );
  expect(originalResponse.status).toBe(200);
  const originalTarget = Schema.decodeUnknownSync(ResolvedModuleTargetSchema)(await originalResponse.json());
  expect<string>(originalTarget.componentKey).toBe('party.registry.page-contacts');
  expect(originalTarget.federation.expose).toBe('./PageContacts');
  const originalPartyPins = originalSnapshot.composition.modules.filter(
    ({ deployment }) => deployment.appId === 'party-registry',
  );
  expect(originalPartyPins).toHaveLength(1);
  await installContactsRenderInitializationFault(page);
  try {
    // Contacts is the only page of its app, so choosing the app opens it.
    await showApp(page, 'other');
    await expect(page.screen.getByRole('alert')).toBeVisible();
    await expect(page.screen.getByRole('alert')).not.toContainText(contactsRenderInitializationFault);
    await expect(page.browser.locator('html')).toHaveAttribute(
      'data-e2e-contacts-render-initialization-fault',
      'fired',
    );
    await expect(page.browser.locator(contactsSectionSelector)).toHaveCount(0);
    await expect(page.browser.locator('header[aria-label]')).toBeVisible();
    await expect(page.screen.getByRole('complementary')).toBeVisible();
    await waitForInteractiveAccountMenu(page);
  } finally {
    await removeContactsRenderInitializationFault(page);
  }
  // This fixed test control uses real Core publication authority and current executable
  // artifacts. It is not staging-wrapper evidence or permission to replace a live document.
  const promotionResponse = await request.post(new URL('/promote-retained-party', compositionUrl).href, {
    headers: { origin },
  });
  expect(promotionResponse.status).toBe(200);
  const promotion = Schema.decodeUnknownSync(RetainedPartyPromotionSchema)(await promotionResponse.json());
  expect(promotion.previousRevision).toBe(originalRevision);
  expect(promotion.compositionRevision).not.toBe(originalRevision);
  const promotedSnapshot = await observePublishedSnapshot();
  expect(promotedSnapshot.composition.revision).toBe(promotion.compositionRevision);
  expect(promotedSnapshot.composition.modules.map(({ deployment }) => deployment.appId)).toEqual(['party-registry']);
  expect(promotedSnapshot.composition.modules).toEqual(originalPartyPins);
  expect(promotedSnapshot.composition.shell).toEqual(originalSnapshot.composition.shell);
  const promotedPayload = Schema.decodeUnknownSync(ResolveModuleTargetPayloadSchema)({
    canonicalPath: '/contacts',
    compositionRevision: promotion.compositionRevision,
  });
  const admissionStatuses: number[] = [];
  // The native source may hold a successful R1 read for 30s; allow its bounded
  // fetch/validation latency as well, without a fixed sleep or cache bypass.
  await expect
    .poll(
      async () => {
        const response = await request.post(
          moduleTargetPath,
          await signedIn(page, {
            headers: { origin },
            json: promotedPayload,
          }),
        );
        admissionStatuses.push(response.status);
        if (response.status !== 200) {
          Schema.decodeUnknownSync(
            Schema.Union([ShellReloadRequiredProblemSchema, ShellCapabilityUnavailableProblemSchema]),
          )(await response.json());
          return null;
        }
        const target = Schema.decodeUnknownSync(ResolvedModuleTargetSchema)(await response.json());
        expect(target.federation).toEqual(originalTarget.federation);
        expect(target.componentKey).toBe(originalTarget.componentKey);
        expect(target.entrypointKey).toBe(originalTarget.entrypointKey);
        return target.compositionRevision;
      },
      { intervals: [250, 1000, 2500], timeout: 45_000 },
    )
    .toBe(promotion.compositionRevision);
  expect(admissionStatuses.every((status) => status === 200 || status === 409 || status === 503)).toBe(true);
  // Admission was observed through HTTP only. The failed original document remains R1;
  // no R2 component is inserted into it and no SDK identity is forced or relabeled.
  await expect(page.browser.locator(compositionRevisionSelector)).toHaveAttribute('content', originalRevision);
  await expect(page.screen.getByRole('alert')).toBeVisible();
  await expect(page.browser.locator(contactsSectionSelector)).toHaveCount(0);
  const obsoleteTargetResponse = await request.post(
    moduleTargetPath,
    await signedIn(page, {
      headers: { origin },
      json: originalPayload,
    }),
  );
  expect(obsoleteTargetResponse.status).toBe(409);
  Schema.decodeUnknownSync(ShellReloadRequiredProblemSchema)(await obsoleteTargetResponse.json());
  const originalDocument = await documentOf(page);
  await page.browser.locator('main [role=alert] + button').click();
  await expectNewDocument(page, originalDocument);
  await expect(page.browser.locator(compositionRevisionSelector)).toHaveAttribute(
    'content',
    promotion.compositionRevision,
  );
  await expect(page.browser.locator(contactsSectionSelector)).toBeVisible();
  await expect(page.browser.locator('#contacts-heading')).toBeVisible();
  await expect(page.screen.getByRole('alert')).toHaveCount(0);
  await expect(page.browser.locator('header[aria-label]')).toBeVisible();
  await expect(page.screen.getByRole('complementary')).toBeVisible();
  const freshTargetResponse = await request.post(
    moduleTargetPath,
    await signedIn(page, {
      headers: { origin },
      json: promotedPayload,
    }),
  );
  expect(freshTargetResponse.status).toBe(200);
  const freshTarget = Schema.decodeUnknownSync(ResolvedModuleTargetSchema)(await freshTargetResponse.json());
  expect(freshTarget.compositionRevision).toBe(promotion.compositionRevision);
  expect(freshTarget.federation).toEqual(originalTarget.federation);
  expect(freshTarget.componentKey).toBe(originalTarget.componentKey);
  const manifestResponse = await request.get(freshTarget.federation.manifest.url, await signedIn(page));
  expect(manifestResponse.status).toBe(200);
  expect(
    createHash('sha256')
      .update(await manifestResponse.body())
      .digest('hex'),
  ).toBe(originalTarget.federation.manifest.sha256);
});

test('persists an English session, logs out, clears the cookie, and stays anonymous', async ({
  authentication,
  page,
  request,
}) => {
  await login(page, 'en', authentication.credentials);
  const sessionResponse = await request.get(sessionPath, await signedIn(page));
  expect(sessionResponse.status).toBe(200);
  expect(await sessionResponse.json()).toMatchObject(
    expectedAuthenticatedSession(authentication, authentication.tenants.first),
  );
  await expect(page.browser.locator(`role=complementary >> ${HOME_LINK}`)).toHaveCount(1);

  await page.browser.reload();
  await waitForInteractiveAccountMenu(page);
  await accountMenu(page).click();
  await logoutItem(page).click();
  await expect(page.browser).toHaveURL(/\/en\/login\/?$/u);
  await Promise.all([
    expect(page.browser.locator('form:has(input[name=login])')).toBeVisible(),
    expect(page.browser.locator('button[type=submit]')).toBeVisible(),
    expect(page.browser.locator('header[aria-label]')).toHaveCount(0),
    expect(page.screen.getByRole('complementary')).toHaveCount(0),
  ]);

  await page.browser.reload();
  await expect(page.browser.locator('form:has(input[name=login])')).toBeVisible();
  const anonymousResponse = await request.get(sessionPath, await signedIn(page));
  expect(anonymousResponse.status).toBe(200);
  expect(await anonymousResponse.json()).toEqual({ state: 'anonymous' });
  await page.browser.goto('/en/');
  await expect(page.browser).toHaveURL(/\/en\/login(?:\?.*)?$/u);
  await expect(accountMenu(page)).toHaveCount(0);
});

test('ends the Home another tab of the same browser shows when the account signs out', async ({
  authentication,
  page,
}) => {
  await login(page, 'en', authentication.credentials);
  const [signedInTab] = page.browser.tabs();
  const otherTab = await page.browser.newTab();
  await page.browser.goto('/en/');
  await expect(accountMenu(page)).toBeVisible();

  await signedInTab?.activate();
  await waitForInteractiveAccountMenu(page);
  await accountMenu(page).click();
  await logoutItem(page).click();
  await expect(page.browser).toHaveURL(/\/en\/login\/?$/u);

  // The open tab reloads to the sign-in page: it never keeps showing the account that just signed out.
  await otherTab.activate();
  await expect(page.browser).toHaveURL(/\/en\/login(?:\?.*)?$/u);
  await expect(accountMenu(page)).toHaveCount(0);
});

test('switches tenant by pointer, fully reloads, and persists the selected context', async ({
  authentication,
  page,
  request,
}) => {
  await login(page, 'en', authentication.credentials);

  const tenant = contextSwitch(page);
  await expect(tenant).toContainText(authentication.tenants.first.name);
  const firstSessionResponse = await request.get(sessionPath, await signedIn(page));
  expect(firstSessionResponse.status).toBe(200);
  expect(await firstSessionResponse.json()).toMatchObject(
    expectedAuthenticatedSession(authentication, authentication.tenants.first),
  );
  await tenant.click();
  const switchResponsePromise = page.browser.waitForResponse(
    (response) =>
      new URL(response.url).pathname === shellAuthenticationApiContract.switchTenantPath &&
      response.request.method === 'POST',
  );
  const firstDocument = await documentOf(page);
  await contextSwitchPanel(page)
    .getByRole('button', { exact: false, name: authentication.tenants.second.name })
    .click();
  await expectNewDocument(page, firstDocument);
  const switchResponse = await switchResponsePromise;
  expect(switchResponse.status).toBe(200);
  await expect(contextSwitch(page)).toContainText(authentication.tenants.second.name);
  await expect(page.screen.getByRole('button', { exact: false, name: 'E2E user second tenant' })).toBeVisible();
  const secondSessionResponse = await request.get(sessionPath, await signedIn(page));
  expect(secondSessionResponse.status).toBe(200);
  expect(await secondSessionResponse.json()).toMatchObject(
    expectedAuthenticatedSession(authentication, authentication.tenants.second),
  );

  await page.browser.reload();
  await expect(contextSwitch(page)).toContainText(authentication.tenants.second.name);
  await expect(page.screen.getByRole('button', { exact: false, name: 'E2E user second tenant' })).toBeVisible();
  const reloadedSessionResponse = await request.get(sessionPath, await signedIn(page));
  expect(reloadedSessionResponse.status).toBe(200);
  expect(await reloadedSessionResponse.json()).toMatchObject(
    expectedAuthenticatedSession(authentication, authentication.tenants.second),
  );
});

test('retains Czech tenant context after one failed switch and supports keyboard retry', async ({
  authentication,
  page,
  request,
}) => {
  let failSwitch = true;
  await login(page, 'cs', authentication.credentials);
  await page.browser.route(`**${shellAuthenticationApiContract.switchTenantPath}`, async (route) => {
    if (failSwitch) {
      failSwitch = false;
      await route.abort();
      return;
    }
    await route.continue();
  });

  const tenant = contextSwitch(page);
  await expect(tenant).toContainText(authentication.tenants.first.name);
  await tenant.click();
  const secondTenantChoice = contextSwitchPanel(page).getByRole('button', {
    exact: false,
    name: authentication.tenants.second.name,
  });
  await secondTenantChoice.click();
  await expect(page.browser.locator('main [aria-busy] > [role=alert]:first-child')).toBeVisible();
  await expect(tenant).toContainText(authentication.tenants.first.name);
  const retainedSessionResponse = await request.get(sessionPath, await signedIn(page));
  expect(retainedSessionResponse.status).toBe(200);
  expect(await retainedSessionResponse.json()).toMatchObject(
    expectedAuthenticatedSession(authentication, authentication.tenants.first),
  );

  await tenant.focus();
  await page.browser.keyboard.press('Enter');
  await expect(secondTenantChoice).toBeVisible();
  // The search takes the focus first; the organizations come before it.
  await page.browser.keyboard.press('Shift+Tab');
  await page.browser.keyboard.press('End');
  await expect(secondTenantChoice).toBeFocused();
  const failedSwitchDocument = await documentOf(page);
  await page.browser.keyboard.press('Enter');
  await expectNewDocument(page, failedSwitchDocument);
  await waitForInteractiveAccountMenu(page);
  await expect(contextSwitch(page)).toContainText(authentication.tenants.second.name);
  const switchedSessionResponse = await request.get(sessionPath, await signedIn(page));
  expect(switchedSessionResponse.status).toBe(200);
  expect(await switchedSessionResponse.json()).toMatchObject(
    expectedAuthenticatedSession(authentication, authentication.tenants.second),
  );
});

test('keeps keyboard logout operable after a Czech failure and succeeds on retry', async ({ authentication, page }) => {
  await login(page, 'cs', authentication.credentials);
  let failedSignOuts = 0;
  await page.browser.route('**/shell-super-app-api/auth/sign-out', async (route) => {
    if (failedSignOuts === 0) {
      failedSignOuts += 1;
      await route.abort();
      return;
    }
    await route.continue();
  });
  const signOutByKeyboard = async () => {
    await page.browser.keyboard.press('Enter');
    // Profile precedes Logout. End selects the last menu item without a pointer.
    await page.screen.getByRole('menu').press('End');
    await expect(logoutItem(page)).toHaveAttribute('data-highlighted', '');
    await page.screen.getByRole('menu').press('Enter');
  };
  await waitForInteractiveAccountMenu(page);
  await accountMenu(page).focus();
  await signOutByKeyboard();
  await expect.poll(() => failedSignOuts).toBe(1);
  await expect(accountMenu(page)).toBeFocused();
  await signOutByKeyboard();
  await expect(page.browser).toHaveURL(/\/cs\/login\/?$/u);
});

test('keeps the login form keyboard- and mobile-usable', async ({ page }) => {
  await page.browser.setViewport({ height: 667, width: 375 });
  await gotoHydratedLogin(page, 'cs');
  const loginInput = loginField(page, 'login');
  const invalid = (name: 'login' | 'password') =>
    page.browser.locator(`${LOGIN_FORM} input[name="${name}"][aria-invalid="true"]`);
  await expect(async () => {
    await loginInput.fill('hydration-probe');
    await submitLogin(page).click();
    await expect(invalid('password')).toBeInViewport({
      timeout: 1000,
    });
  }).toPass({ timeout: 5000 });
  await loginInput.clear();
  await loginInput.focus();
  await page.browser.keyboard.press('Enter');
  await Promise.all([
    expect(loginInput).toBeFocused(),
    expect(invalid('login')).toBeInViewport(),
    expect(invalid('password')).toBeInViewport(),
  ]);
});

test('keeps the authenticated dashboard reachable without horizontal overflow at 375px', async ({
  authentication,
  page,
  request,
}) => {
  await page.browser.setViewport({ height: 667, width: 375 });
  await login(page, 'en', authentication.credentials);
  await page.browser.route(
    `**${shellAuthenticationApiContract.switchTenantPath}`,
    async (route) => await route.abort(),
  );

  const dashboardHeader = page.browser.locator('header[aria-label]');
  await expect(dashboardHeader).toBeInViewport();
  await expect(accountMenu(page)).toBeInViewport();
  const initialSessionResponse = await request.get(sessionPath, await signedIn(page));
  expect(initialSessionResponse.status).toBe(200);
  expect(await initialSessionResponse.json()).toMatchObject(
    expectedAuthenticatedSession(authentication, authentication.tenants.first),
  );
  const navigationToggle = page.screen.getByRole('button', {
    exact: false,
    name: en.shell.dashboard.navigation.toggle,
  });
  await expect(navigationToggle).toHaveAttribute('aria-expanded', 'false');
  await navigationToggle.click();
  const dashboardSidebar = page.screen.getByRole('complementary');
  await expect(dashboardSidebar).toBeInViewport();
  await expect(page.browser.locator(`role=complementary >> ${HOME_LINK}`)).toBeInViewport();
  const tenant = contextSwitch(page);
  await dashboardSidebar.getByRole('button', { exact: false, name: en.shell.dashboard.navigation.close }).click();
  await expect(dashboardSidebar).not.toBeVisible();
  // On a phone the breadcrumb keeps only the switcher, with its names for assistive technology.
  await expect(tenant).toBeInViewport();
  await tenant.click();
  const secondTenant = contextSwitchPanel(page).getByRole('button', {
    exact: false,
    name: authentication.tenants.second.name,
  });
  await expect(secondTenant).toBeInViewport();
  await secondTenant.click();
  await expect(page.browser.locator('main [aria-busy] > [role=alert]:first-child')).toBeInViewport();
  await expect(tenant).toContainText(authentication.tenants.first.name);
  const retainedSessionResponse = await request.get(sessionPath, await signedIn(page));
  expect(retainedSessionResponse.status).toBe(200);
  expect(await retainedSessionResponse.json()).toMatchObject(
    expectedAuthenticatedSession(authentication, authentication.tenants.first),
  );
  expect(
    await page.browser.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
  ).toBe(true);
  await expect(dashboardHeader).toBeInViewport();
  await expect(accountMenu(page)).toBeInViewport();
  expect(
    await page.browser.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
  ).toBe(true);
});
