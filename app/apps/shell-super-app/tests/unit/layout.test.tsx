import { settle, waitUntil } from '@app/admin-ui/testing/module-ui';
import { browserNetwork, networkIdle, serveApi } from '@app/shared-contracts/testing/http-double';
import { HttpApi } from '@modern-js/bff-effect/effect-client';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { I18nNavigationProvider, useI18nRouterAdapter } from '@modern-js/plugin-i18n/runtime';
import { RouterContextProvider } from '@modern-js/plugin-tanstack/runtime';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AppThemeProvider } from '@techsio/ui-kit/theme/theme-provider';
import { Effect, Layer } from 'effect';
import { afterEach, beforeEach, expect, it, rstest, test } from 'effect-rstest';
import type { ComponentProps, ReactNode } from 'react';

import { accessAdminNavigationGroup } from '../../shared/access-admin-api.ts';
import type { AccessAdministrationPage } from '../../shared/access-admin-api.ts';
import { AppIdSchema, shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { useAccessAdministrationPages } from '../../src/routes/access-administration-pages.ts';
import { resetSessionScope } from '../../src/routes/session-scope.ts';
import { ultramodernUiMarker } from '../../shared/ultramodern-build.ts';
import Layout from '../../src/routes/layout';
import { AuthenticatedDashboardLayout, buildShellNavigation, shellSearchScopeKey } from '../../src/routes/shell-frame';
import { businessShellTheme } from '../../src/routes/tenant-theme.ts';
import { ShellI18n, shellLocaleCopy, shellTestCopy } from '../support/shell-i18n.tsx';
import { makeShellRouter, renderShellRoute } from '../support/shell-router.tsx';
import type { ShellRouter } from '../support/shell-router.tsx';

const copy = shellLocaleCopy('en');
/**
 * The Shell's real i18n context over the English catalog, in the theme the Shell layout provides, under the router
 * the dashboard frame reads. */
const ShellContext = ({ children, router }: { readonly children: ReactNode; readonly router: ShellRouter }) => (
  <ShellI18n translations={copy}>
    <AppThemeProvider brand={businessShellTheme.brand.key} brands={[businessShellTheme.brand]}>
      <RouterContextProvider router={router}>{children}</RouterContextProvider>
    </AppThemeProvider>
  </ShellI18n>
);
/**
 * Renders the dashboard frame on the page the test document stands on, under a real router at that page: the frame
 * reads the current and pending location from it and clears its cache when the workspace changes.
 */
const renderCopy = (ui: Parameters<typeof render>[0]) => {
  const router = makeShellRouter({ page: { component: () => null, path: '$' }, url: window.location.pathname });
  const DashboardContext = ({ children }: { readonly children: ReactNode }) => (
    <ShellContext router={router}>{children}</ShellContext>
  );
  return { ...render(ui, { wrapper: DashboardContext }), router };
};
/** The text a person perceives in the document body: everything but the theme's pre-paint script. */
const perceivableBodyText = () => {
  const scripts = [...document.body.querySelectorAll('script')].map((script) => script.textContent).join('');
  return document.body.textContent?.replace(scripts, '').trim();
};
/** Puts the test document on the page the dashboard is rendered for, as the browser would be. */
const visit = (path: string) => window.history.replaceState(null, '', path);
/** The theme the theme provider put on the document's html element. */
const documentTheme = () =>
  Effect.promise(() =>
    waitFor(() => {
      expect(document.documentElement.classList.contains('light')).toBe(true);
      return document.documentElement.dataset['theme'];
    }),
  );
/** The Shell layout as the router renders it around the current route. */
const renderLayout = () =>
  renderShellRoute(
    makeShellRouter({
      page: { component: () => <main>Current route</main>, path: '/' },
      root: Layout,
      url: '/en/',
    }),
    copy,
  );

const identity = {
  displayName: 'Ada Lovelace',
  email: 'ada@example.test',
  principalId: 'principal-1',
  tenantId: 'tenant-1',
};

/** A composition navigation entry of a fixture module; the label is English in this test's language. */
const entry = (
  moduleId: string,
  page: string,
  groupKey: string,
  label: string,
  { enabled = true, href = `/${moduleId.replaceAll('.', '-')}/${page}` }: { enabled?: boolean; href?: string } = {},
) => ({
  enabled,
  entrypointKey: `${moduleId}.page.${page}`,
  groupKey,
  href,
  icon: 'icon-[mdi--view-grid-outline]' as const,
  label: { cs: `${label} (cs)`, en: label },
  moduleId,
  state: 'active' as const,
  unavailable: false,
});

const navigation = [
  entry('future-generated', 'records', 'shell.navigation.unlisted', 'Future generated', {
    href: '/modules/future-generated',
  }),
  entry('testing.one', 'records', 'shell.navigation.unlisted', 'Testing one', { href: '/modules/testing.one' }),
];
const homeTitle = 'Home';
const homeOverviewTitle = 'Home overview';
const noopLogout = rstest.fn();
const noopTenantChange = rstest.fn();
const unavailableDeploymentAppIds = {
  legacyCenter: AppIdSchema.make('legacy-center'),
  propertyRegistry: AppIdSchema.make('property-registry'),
  reportingCenter: AppIdSchema.make('reporting-center'),
};
const tenantProps = {
  currentLegalEntityId: 'legal-entity-1',
  currentTenantId: 'tenant-1',
  legalEntityChoices: [{ legalEntityId: 'legal-entity-1', legalName: 'Alpha entity' }],
  legalEntityState: 'available' as const,
  legalEntitySwitchFailed: false,
  legalEntitySwitchPending: false,
  onLegalEntityChange: rstest.fn(),
  onSearch: rstest.fn(),
  onTenantChange: noopTenantChange,
  tenantChoices: [
    { name: 'Alpha tenant', tenantId: 'tenant-1' },
    { name: 'Zeta tenant', tenantId: 'tenant-2' },
  ],
  tenantState: 'available' as const,
  tenantSwitchFailed: false,
  tenantSwitchPending: false,
  unavailableDeployments: [],
};
const testingWorkspaceTitle = 'Testing workspace';
const approvalsTitle = copy.t('shell.accessAdmin.navigation.approvals');

const contextSwitch = () =>
  screen.getByRole('button', { name: new RegExp(`^${copy.t('shell.dashboard.contextSwitch.label')}`, 'u') });
/** Opens the tenant and company switcher of the breadcrumb and returns its panel. */
const openContextSwitch = (user: ReturnType<typeof userEvent.setup>) =>
  Effect.promise(async () => {
    await user.click(contextSwitch());
    return within(await screen.findByRole('dialog', { name: copy.t('shell.dashboard.contextSwitch.label') }));
  });
const appSwitch = () => screen.getByRole('combobox', { name: copy.t('shell.dashboard.apps.label') });
const pickApp = (user: ReturnType<typeof userEvent.setup>, name: string) =>
  Effect.promise(async () => {
    await user.click(appSwitch());
    await user.click(await screen.findByRole('option', { name: new RegExp(`^${name}`, 'u') }));
  });
const menuLinks = () => [
  ...screen.getByRole('navigation', { name: copy.t('shell.dashboard.navigation.label') }).querySelectorAll('a'),
];
const currentLinkPaths = () =>
  menuLinks()
    .filter((link) => link.getAttribute('aria-current') === 'page')
    .map((link) => link.getAttribute('href'));

beforeEach(() => {
  window.localStorage.clear();
  visit('/en/');
});
afterEach(cleanup);

it.effect('renders a page without a session in the light Business theme', () =>
  Effect.gen(function* businessTheme() {
    yield* renderLayout();
    yield* Effect.promise(() => screen.findByRole('main'));

    expect(yield* documentTheme()).toBe('business');
  }),
);

it.effect('leaves route content free of global user-perceivable UI', () =>
  Effect.gen(function* routeContentOnly() {
    yield* renderLayout();

    expect((yield* Effect.promise(() => screen.findByRole('main'))).textContent).toBe('Current route');
    expect(screen.queryByRole('region')).toBeNull();
    expect(perceivableBodyText()).toBe('Current route');
  }),
);

it.effect('marks every server-rendered Shell route with its UI release marker', () =>
  Effect.gen(function* releaseMarker() {
    const { container } = yield* renderLayout();
    yield* Effect.promise(() => screen.findByRole('main'));

    const root = container.querySelector<HTMLElement>('[data-app-id="shell-super-app"]');
    expect(root?.dataset['buildMarker']).toBe(ultramodernUiMarker.build);
  }),
);

test('renders the default Home dashboard contract and preserves page children', () => {
  renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
      title={homeOverviewTitle}
    >
      <section>Page-specific content</section>
    </AuthenticatedDashboardLayout>,
  );

  expect(screen.getByRole('complementary', { name: copy.t('shell.dashboard.sidebar.label') })).toBeTruthy();
  expect(
    screen.getByRole('link', {
      name: `${copy.t('shell.dashboard.brand')} – ${copy.t('shell.dashboard.breadcrumb.home')}`,
    }),
  ).toBeTruthy();
  expect(screen.getByRole('heading', { level: 1, name: homeOverviewTitle })).toBeTruthy();
  expect(screen.getByText('Page-specific content')).toBeTruthy();

  expect(contextSwitch().textContent).toContain('Alpha tenant');
  expect(contextSwitch().textContent).toContain('Alpha entity');
  expect(
    screen.getByRole('link', { name: copy.t('shell.dashboard.navigation.home') }).getAttribute('aria-current'),
  ).toBe('page');

  expect(menuLinks().map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
    ['Future generated', '/en/modules/future-generated'],
    ['Testing one', '/en/modules/testing.one'],
  ]);
  expect(menuLinks().every((link) => link.tabIndex === 0)).toBe(true);
});

const accessPagesApi = HttpApi.make('accessPagesDouble')
  .add(accessAdminNavigationGroup)
  .prefix(shellAuthenticationApiContract.apiPrefix);
let accessPagesAsked = 0;
/** The Shell answering which access administration pages the signed-in person may open. */
const accessPagesNetwork = (pages: readonly AccessAdministrationPage[]) =>
  browserNetwork(
    serveApi(
      accessPagesApi,
      HttpApiBuilder.group(accessPagesApi, 'accessAdminNavigation', (group) =>
        group.handle('listAccessPages', () =>
          Effect.sync(() => {
            accessPagesAsked += 1;
            return { pages };
          }),
        ),
      ),
    ),
  );
const everyAccessPage: readonly AccessAdministrationPage[] = ['roles', 'people', 'changes', 'approvals', 'why'];
/** How many access pages the Shell answered for the test person, as the navigation reads them. */
const KnownAccessPages = () => (
  <output>{useAccessAdministrationPages(identity.principalId, tenantProps.currentTenantId).length}</output>
);
/**
 * The Shell has already answered which access pages the person may open on this document, so the sidebar's background
 * preload knows every destination from its first run, in the order the Shell answered them.
 */
const accessPagesAnswered = Effect.gen(function* accessPagesAnswered() {
  yield* resetSessionScope;
  render(<KnownAccessPages />);
  yield* Effect.promise(() => screen.findByText(String(everyAccessPage.length)));
  cleanup();
});

const SidebarDashboard = () => (
  <I18nNavigationProvider
    value={{ ...useI18nRouterAdapter(), createLinkProps: ({ pathname, prefetch }) => ({ prefetch, to: pathname }) }}
  >
    <AuthenticatedDashboardLayout
      {...tenantProps}
      identity={identity}
      logoutPending={false}
      navigation={[
        ...navigation,
        {
          ...entry('blocked', 'records', 'shell.navigation.unlisted', 'Blocked', { enabled: false, href: '/blocked' }),
          unavailable: true,
        },
      ]}
      onLogout={noopLogout}
    >
      Content
    </AuthenticatedDashboardLayout>
  </I18nNavigationProvider>
);

const holdFirstPreload = (router: ShellRouter) => {
  const first = Promise.withResolvers<[]>();
  const started = Promise.withResolvers<true>();
  const finished = Promise.withResolvers<true>();
  const preload = rstest
    .spyOn(router, 'preloadRoute')
    .mockImplementation(async ({ to }) => {
      if (to?.endsWith('/access/why') === true) {
        finished.resolve(true);
      }
      return [];
    })
    .mockImplementationOnce(async () => {
      started.resolve(true);
      return await first.promise;
    });
  return {
    finished: finished.promise,
    first,
    paths: () => preload.mock.calls.map(([options]) => options.to),
    started: started.promise,
  };
};

it.effect('preloads every available localized destination serially while focus bypasses a stalled preload', () =>
  Effect.gen(function* sidebarPreload() {
    yield* Layer.build(accessPagesNetwork(everyAccessPage));
    yield* accessPagesAnswered;
    // The frame stands in the root route: the Shell renders each page route component once, detached and without
    // providers, to resolve its lazy chunk (use-idle-route-preload.ts); a page needing the i18n context fails there.
    const router = makeShellRouter({
      page: { component: () => null, path: '/' },
      root: SidebarDashboard,
      url: '/cs/',
    });
    const { finished, first, paths, started } = holdFirstPreload(router);
    yield* renderShellRoute(router, shellTestCopy('cs', {}));
    // The background preload opens only once the page and its primary reads have settled.
    yield* Effect.promise(() => started);
    try {
      expect(paths()).toEqual(['/cs/modules/future-generated']);
      fireEvent.focus(screen.getByRole('link', { name: 'Testing one (cs)' }));
      yield* Effect.promise(() =>
        waitFor(() => expect(paths()).toEqual(['/cs/modules/future-generated', '/cs/modules/testing.one'])),
      );
    } finally {
      first.reject(new Error('Module unavailable'));
    }
    yield* Effect.promise(() => finished);
    expect(paths().slice(2)).toEqual([
      '/cs/access/roles',
      '/cs/access/people',
      '/cs/access/changes',
      '/cs/pristupy/ke-schvaleni',
      '/cs/access/why',
    ]);
  }),
);

it.effect('keeps navigation immediate and only one background preload in flight across sidebar remounts', () =>
  Effect.gen(function* leaveSidebar() {
    yield* Layer.build(accessPagesNetwork(everyAccessPage));
    yield* accessPagesAnswered;
    const router = makeShellRouter({
      page: { component: SidebarDashboard, path: 'access/roles' },
      url: '/en/access/roles',
    });
    const { finished, first, paths, started } = holdFirstPreload(router);
    yield* renderShellRoute(router, copy);
    yield* Effect.promise(() => started);
    try {
      yield* Effect.promise(() => router.navigate({ to: '/en/' }));
      expect(screen.queryByRole('complementary')).toBeNull();
      yield* Effect.promise(() => router.navigate({ to: '/en/access/roles' }));
      yield* Effect.promise(() => screen.findByRole('complementary'));
      expect(paths()).toHaveLength(1);
    } finally {
      first.resolve([]);
    }
    yield* Effect.promise(() => finished);
    expect(paths()).not.toContain('/en/access/roles');
    expect(paths().filter((path) => path === '/en/modules/testing.one')).toHaveLength(1);
  }),
);

test('supports an alternate title and current MicroVertical without changing children', () => {
  visit('/en/modules/testing.one');
  renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      currentModuleId="testing.one"
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
      title={testingWorkspaceTitle}
    >
      <p>Stable child content</p>
    </AuthenticatedDashboardLayout>,
  );

  expect(screen.getByRole('heading', { level: 1, name: testingWorkspaceTitle })).toBeTruthy();
  expect(screen.getByText('Stable child content')).toBeTruthy();
  expect(
    screen.getByRole('link', { name: copy.t('shell.dashboard.navigation.home') }).hasAttribute('aria-current'),
  ).toBe(false);
  expect(screen.getByRole('link', { name: 'Testing one' }).getAttribute('aria-current')).toBe('page');
});

test('supports module pages with their own heading and preserves their content', () => {
  visit('/en/modules/testing.one');
  renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      currentModuleId="testing.one"
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
    >
      <section>Module content</section>
    </AuthenticatedDashboardLayout>,
  );

  expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  expect(screen.getByText('Module content')).toBeTruthy();
});

const renderAccessPage = () => {
  visit('/en/access/approvals');
  renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      currentAccessPage="approvals"
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
      title={approvalsTitle}
    >
      <section>Page-specific content</section>
    </AuthenticatedDashboardLayout>,
  );
};
const accessLinks = () =>
  menuLinks().map((link) => [link.textContent, link.getAttribute('href'), link.getAttribute('aria-current')]);
const accessAppShown = Effect.promise(() =>
  waitFor(() => expect(appSwitch().textContent).toContain(copy.t('shell.accessAdmin.navigation.label'))),
);

it.effect('offers access administration as its own app and marks the current page', () =>
  Effect.gen(function* allAccessPages() {
    yield* Layer.build(accessPagesNetwork(everyAccessPage));
    yield* resetSessionScope;
    renderAccessPage();
    yield* accessAppShown;
    expect(accessLinks()).toEqual([
      [copy.t('shell.accessAdmin.navigation.roles'), '/en/access/roles', null],
      [copy.t('shell.accessAdmin.navigation.people'), '/en/access/people', null],
      [copy.t('shell.accessAdmin.navigation.changes'), '/en/access/changes', null],
      [approvalsTitle, '/en/access/approvals', 'page'],
      [copy.t('shell.accessAdmin.navigation.why'), '/en/access/why', null],
    ]);
    expect(screen.getAllByRole('heading', { name: approvalsTitle })).toHaveLength(1);
  }),
);

it.effect('offers only the access administration pages the person may open', () =>
  Effect.gen(function* someAccessPages() {
    yield* Layer.build(accessPagesNetwork(['why']));
    yield* resetSessionScope;
    renderAccessPage();
    yield* accessAppShown;
    expect(accessLinks()).toEqual([[copy.t('shell.accessAdmin.navigation.why'), '/en/access/why', null]]);
  }),
);

it.live('shows no access administration to a person who may open none of its pages', () =>
  Effect.gen(function* noAccessPages() {
    yield* Layer.build(accessPagesNetwork([]));
    yield* resetSessionScope;
    renderAccessPage();
    yield* waitUntil(() => accessPagesAsked > 0);
    yield* networkIdle;
    yield* settle;
    expect(appSwitch().textContent).not.toContain(copy.t('shell.accessAdmin.navigation.label'));
    expect(screen.getByText('Page-specific content')).toBeTruthy();
  }),
);

test('keeps Home as the only navigation link when no active modules are supplied', () => {
  renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      identity={identity}
      logoutPending={false}
      navigation={[]}
      onLogout={noopLogout}
      title={homeTitle}
    >
      Content
    </AuthenticatedDashboardLayout>,
  );

  expect(screen.queryByRole('navigation', { name: copy.t('shell.dashboard.navigation.label') })).toBeNull();
  expect(screen.queryByRole('combobox', { name: copy.t('shell.dashboard.apps.label') })).toBeNull();
  expect(screen.getByRole('link', { name: copy.t('shell.dashboard.navigation.home') })).toBeTruthy();
});

test('shows failed installed deployments as disabled identities with typed reasons', () => {
  renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
      title={homeTitle}
      unavailableDeployments={[
        {
          appId: unavailableDeploymentAppIds.propertyRegistry,
          reason: 'timeout',
          status: 'unavailable',
        },
        {
          appId: unavailableDeploymentAppIds.reportingCenter,
          reason: 'incompatible',
          status: 'unavailable',
        },
        { appId: unavailableDeploymentAppIds.legacyCenter, status: 'revoked' },
      ]}
    >
      Content
    </AuthenticatedDashboardLayout>,
  );

  // Each failed deployment stays visible with its reason, under a neutral name instead of its technical app id.
  expect(screen.getAllByText(copy.t('shell.modules.deploymentEntry'))).toHaveLength(3);
  expect(screen.getByText(copy.t('shell.modules.discovery.timeout'))).toBeTruthy();
  expect(screen.getByText(copy.t('shell.modules.discovery.incompatible'))).toBeTruthy();
  expect(screen.getByText(copy.t('shell.modules.discovery.revoked'))).toBeTruthy();
  for (const appId of ['property-registry', 'reporting-center', 'legacy-center']) {
    expect(screen.queryByText(appId)).toBeNull();
  }
  for (const unavailable of screen.getAllByRole('link', { name: copy.t('shell.modules.deploymentEntry') })) {
    expect(unavailable.getAttribute('aria-disabled')).toBe('true');
    expect(unavailable.hasAttribute('href')).toBe(false);
  }
});

it.effect('renders the account Menu last and dispatches only the logout command by keyboard', () =>
  Effect.gen(function* accountKeyboardLogout() {
    const onLogout = rstest.fn();
    const user = userEvent.setup();
    const { router } = renderCopy(
      <AuthenticatedDashboardLayout
        {...tenantProps}
        identity={identity}
        logoutPending={false}
        navigation={navigation}
        onLogout={onLogout}
        title={homeTitle}
      >
        Content
      </AuthenticatedDashboardLayout>,
    );
    const clearCache = rstest.spyOn(router, 'clearCache');

    const header = document.querySelector('header[aria-label="Dashboard header"]');
    const trigger = screen.getByRole('button', { name: 'Ada Lovelace' });
    expect(header?.lastElementChild?.contains(trigger)).toBe(true);
    const accountMenu = header?.querySelector<HTMLElement>(':scope > :last-child');
    expect(accountMenu?.dataset['position']).toBe('end');

    trigger.focus();
    yield* Effect.promise(() => user.keyboard('{Enter}'));
    expect(
      yield* Effect.promise(() => screen.findByRole('menuitem', { name: copy.t('shell.profile.menu') })),
    ).toBeTruthy();
    const logout = screen.getByRole('menuitem', { name: copy.t('shell.auth.logout.action') });
    yield* Effect.promise(() => user.keyboard('{End}'));
    expect(screen.getByRole('menu').getAttribute('aria-activedescendant')).toBe(logout.id);
    yield* Effect.promise(() => user.keyboard('{Enter}'));
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(clearCache).toHaveBeenCalledTimes(1);
  }),
);

it.effect('retains the account trigger and profile item while disabling logout when pending', () =>
  Effect.gen(function* pendingLogoutCommand() {
    const onLogout = rstest.fn();
    const user = userEvent.setup();
    const { router } = renderCopy(
      <AuthenticatedDashboardLayout
        {...tenantProps}
        identity={identity}
        logoutPending
        navigation={navigation}
        onLogout={onLogout}
        title={homeTitle}
      >
        Content
      </AuthenticatedDashboardLayout>,
    );

    const trigger = screen.getByRole('button', { name: 'Ada Lovelace' });
    yield* Effect.promise(() => user.click(trigger));
    const clearCache = rstest.spyOn(router, 'clearCache');
    const command = yield* Effect.promise(() =>
      screen.findByRole('menuitem', { name: copy.t('shell.auth.logout.pending') }),
    );
    expect(screen.getByRole('menuitem', { name: copy.t('shell.profile.menu') }).getAttribute('aria-disabled')).not.toBe(
      'true',
    );
    expect(command.getAttribute('aria-disabled')).toBe('true');
    yield* Effect.promise(() => user.click(command));
    expect(onLogout).not.toHaveBeenCalled();
    expect(clearCache).not.toHaveBeenCalled();
  }),
);

it.effect('renders complete ordered tenant items and dispatches keyboard selection once', () =>
  Effect.gen(function* tenantKeyboardSelection() {
    const onTenantChange = rstest.fn();
    const user = userEvent.setup();
    const { router } = renderCopy(
      <AuthenticatedDashboardLayout
        {...tenantProps}
        identity={identity}
        logoutPending={false}
        navigation={navigation}
        onLogout={noopLogout}
        onTenantChange={onTenantChange}
        title={homeTitle}
      >
        Content
      </AuthenticatedDashboardLayout>,
    );

    const clearCache = rstest.spyOn(router, 'clearCache');
    const panel = yield* openContextSwitch(user);
    const tenants = [
      panel.getByRole('button', { name: /Alpha tenant/u }),
      panel.getByRole('button', { name: /Zeta/u }),
    ];
    expect(panel.getByText(`${copy.t('shell.dashboard.contextSwitch.tenants')} · 2`)).toBeTruthy();
    expect(tenants[0]?.getAttribute('aria-current')).toBe('true');
    tenants[0]?.focus();
    yield* Effect.promise(() => user.keyboard('{ArrowDown}{Enter}'));
    expect(onTenantChange).toHaveBeenCalledWith('tenant-2');
    expect(onTenantChange).toHaveBeenCalledTimes(1);
    expect(clearCache).toHaveBeenCalledTimes(1);

    // Choosing the tenant the session already has is not a switch.
    const reopened = yield* openContextSwitch(user);
    yield* Effect.promise(() => user.click(reopened.getByRole('button', { name: /Alpha tenant/u })));
    expect(onTenantChange).toHaveBeenCalledTimes(1);
    expect(clearCache).toHaveBeenCalledTimes(1);
  }),
);

it.effect('switches the company, or to no company, and asks for one while none is chosen', () =>
  Effect.gen(function* companySelection() {
    const onLegalEntityChange = rstest.fn();
    const onTenantContextChange = rstest.fn();
    const user = userEvent.setup();
    const { currentLegalEntityId: _selected, ...unselected } = tenantProps;
    const { router } = renderCopy(
      <AuthenticatedDashboardLayout
        {...unselected}
        identity={identity}
        logoutPending={false}
        navigation={navigation}
        onLegalEntityChange={onLegalEntityChange}
        onLogout={noopLogout}
        onTenantContextChange={onTenantContextChange}
        tenantContextAvailable
      >
        Content
      </AuthenticatedDashboardLayout>,
    );
    const clearCache = rstest.spyOn(router, 'clearCache');
    expect(contextSwitch().textContent).toContain(copy.t('shell.dashboard.legalEntity.placeholder'));

    const panel = yield* openContextSwitch(user);
    expect(
      panel.getByText(`${copy.t('shell.dashboard.contextSwitch.companiesOf', { tenant: 'Alpha tenant' })} · 1`),
    ).toBeTruthy();
    yield* Effect.promise(() => user.click(panel.getByRole('option', { name: /Alpha entity/u })));
    expect(onLegalEntityChange.mock.calls).toEqual([['legal-entity-1']]);

    const reopened = yield* openContextSwitch(user);
    yield* Effect.promise(() =>
      user.click(reopened.getByRole('option', { name: copy.t('shell.dashboard.legalEntity.tenantContext') })),
    );
    expect(onTenantContextChange).toHaveBeenCalledTimes(1);
    expect(clearCache).toHaveBeenCalledTimes(2);
  }),
);

type SwitchState = Partial<
  Pick<
    ComponentProps<typeof AuthenticatedDashboardLayout>,
    | 'legalEntityState'
    | 'legalEntitySwitchFailed'
    | 'legalEntitySwitchPending'
    | 'tenantState'
    | 'tenantSwitchFailed'
    | 'tenantSwitchPending'
  >
>;
interface ContextSwitchStateCase {
  /** Whether another tenant and another company can be picked in this state. */
  readonly choices: { readonly company: boolean; readonly tenant: boolean };
  readonly name: string;
  readonly overrides: SwitchState;
  readonly statusText: string;
}

const contextSwitchStateCases: ContextSwitchStateCase[] = [
  {
    choices: { company: true, tenant: false },
    name: 'the tenants are unavailable',
    overrides: { tenantState: 'unavailable' },
    statusText: copy.t('shell.dashboard.tenant.unavailable'),
  },
  {
    choices: { company: false, tenant: false },
    name: 'a tenant switch is pending',
    overrides: { tenantSwitchPending: true },
    statusText: copy.t('shell.dashboard.tenant.pending'),
  },
  {
    choices: { company: true, tenant: true },
    name: 'a tenant switch failed',
    overrides: { tenantSwitchFailed: true },
    statusText: copy.t('shell.dashboard.tenant.failed'),
  },
  {
    choices: { company: false, tenant: true },
    name: 'the legal entities are unavailable',
    overrides: { legalEntityState: 'unavailable' },
    statusText: copy.t('shell.dashboard.legalEntity.unavailable'),
  },
  {
    choices: { company: false, tenant: false },
    name: 'a legal-entity switch is pending',
    overrides: { legalEntitySwitchPending: true },
    statusText: copy.t('shell.dashboard.legalEntity.pending'),
  },
  {
    choices: { company: true, tenant: true },
    name: 'a legal-entity switch failed',
    overrides: { legalEntitySwitchFailed: true },
    statusText: copy.t('shell.dashboard.legalEntity.failed'),
  },
];

it.effect.each(contextSwitchStateCases)(
  'says why and offers only the choices that work when $name',
  ({ choices, overrides, statusText }) =>
    Effect.gen(function* contextSwitchState() {
      const user = userEvent.setup();
      renderCopy(
        <AuthenticatedDashboardLayout
          {...tenantProps}
          {...overrides}
          identity={identity}
          logoutPending={false}
          navigation={navigation}
          onLogout={noopLogout}
          title={homeTitle}
        >
          Content
        </AuthenticatedDashboardLayout>,
      );
      // Announced without opening the panel; a failed switch is also written on the page.
      expect(screen.getAllByText(statusText).some((element) => element.closest('[aria-live="polite"]'))).toBe(true);
      const failed = overrides.tenantSwitchFailed === true || overrides.legalEntitySwitchFailed === true;
      expect(within(screen.getByText('Content')).queryByText(statusText) !== null).toBe(failed);

      const panel = yield* openContextSwitch(user);
      expect(panel.getByText(statusText)).toBeTruthy();
      const tenant = panel.queryByRole('button', { name: /Zeta tenant/u });
      expect(tenant !== null && !tenant.hasAttribute('disabled')).toBe(choices.tenant);
      const company = panel.queryByRole('option', { name: /Alpha entity/u });
      expect(company !== null && company.getAttribute('aria-disabled') !== 'true').toBe(choices.company);
    }),
);

const estate = entry('fixture.estate', 'records', 'shell.navigation.real-estate', 'Properties');
const leases = entry('fixture.leases', 'records', 'shell.navigation.real-estate', 'Leases and stays');
const agreements = entry('fixture.agreements', 'records', 'shell.navigation.sales', 'Contracts and signatures');
const orders = entry('fixture.shop', 'orders', 'shell.navigation.commerce', 'Orders');
const products = entry('fixture.shop', 'products', 'shell.navigation.commerce', 'Products and stock');
const tasks = entry('fixture.tasks', 'records', 'shell.navigation.team', 'Tasks');
const invoices = entry('fixture.invoices', 'records', 'shell.navigation.finance', 'Invoices');

const renderShop = () => {
  visit('/en/fixture-shop/products');
  return renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      currentEntrypointKey="fixture.shop.page.products"
      currentModuleId="fixture.shop"
      identity={identity}
      logoutPending={false}
      navigation={[estate, agreements, leases, ...navigation, orders, products, tasks, { ...invoices, enabled: false }]}
      onLogout={noopLogout}
    >
      <section>Products</section>
    </AuthenticatedDashboardLayout>,
  );
};

it.effect('offers the Shell sections as apps and shows the menu of the current page app', () =>
  Effect.gen(function* appsOfTheShell() {
    const user = userEvent.setup();
    renderShop();
    expect(appSwitch().textContent).toContain(copy.t('shell.dashboard.navigation.groups.commerce'));
    expect(menuLinks().map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Orders', '/en/fixture-shop/orders'],
      ['Products and stock', '/en/fixture-shop/products'],
    ]);
    expect(currentLinkPaths()).toEqual(['/en/fixture-shop/products']);
    const breadcrumb = screen.getByRole('navigation', { name: copy.t('shell.dashboard.breadcrumb.label') });
    expect(breadcrumb.querySelector('a[href="/en/fixture-shop/orders"]')).not.toBeNull();
    expect(breadcrumb.querySelector('[aria-current="page"]')?.textContent).toBe(products.label.en);

    yield* Effect.promise(() => user.click(appSwitch()));
    yield* Effect.promise(() => screen.findAllByRole('option'));
    expect(
      screen.getAllByRole('group').map((group) => {
        const heading = document.querySelector(`[id="${group.getAttribute('aria-labelledby')}"]`)?.textContent;
        return [
          heading,
          ...within(group)
            .getAllByRole('option')
            .map((option) => option.textContent),
        ];
      }),
    ).toEqual([
      [
        copy.t('shell.dashboard.apps.groups.operations'),
        copy.t('shell.dashboard.navigation.groups.realEstate'),
        copy.t('shell.dashboard.navigation.groups.finance'),
      ],
      [
        copy.t('shell.dashboard.apps.groups.business'),
        copy.t('shell.dashboard.navigation.groups.sales'),
        copy.t('shell.dashboard.navigation.groups.commerce'),
      ],
      [copy.t('shell.dashboard.apps.groups.team'), copy.t('shell.dashboard.navigation.groups.team')],
      [copy.t('shell.dashboard.apps.groups.administration'), copy.t('shell.dashboard.navigation.groups.other')],
    ]);
  }),
);

it.effect('opens the first page of a picked app and keeps the page when the app has none to open', () =>
  Effect.gen(function* pickedApp() {
    const user = userEvent.setup();
    const { router } = renderShop();
    const navigate = rstest.spyOn(router, 'navigate').mockResolvedValue();

    yield* pickApp(user, copy.t('shell.dashboard.navigation.groups.finance'));
    expect(navigate).not.toHaveBeenCalled();
    expect(appSwitch().textContent).toContain(copy.t('shell.dashboard.navigation.groups.finance'));
    expect(menuLinks()).toEqual([]);
    expect(screen.getByText('Invoices')).toBeTruthy();

    // Back to the app the page belongs to: only its menu returns.
    yield* pickApp(user, copy.t('shell.dashboard.navigation.groups.commerce'));
    expect(navigate).not.toHaveBeenCalled();
    expect(currentLinkPaths()).toEqual(['/en/fixture-shop/products']);

    yield* pickApp(user, copy.t('shell.dashboard.navigation.groups.realEstate'));
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ href: '/en/fixture-estate/records' }));
    expect(menuLinks().map((link) => link.getAttribute('href'))).toEqual(
      [estate, leases].map((item) => `/en${item.href}`),
    );
  }),
);

test('keeps the app used last on Home and offers the ones before it as recent', () => {
  const first = renderShop();
  first.unmount();
  const props = { ...tenantProps, identity, logoutPending: false, navigation: [estate, orders, tasks] };
  visit('/en/fixture-tasks/records');
  const second = renderCopy(
    <AuthenticatedDashboardLayout {...props} currentModuleId="fixture.tasks" onLogout={noopLogout}>
      Tasks page
    </AuthenticatedDashboardLayout>,
  );
  second.unmount();
  visit('/en/');
  const home = renderCopy(
    <AuthenticatedDashboardLayout {...props} onLogout={noopLogout}>
      Home page
    </AuthenticatedDashboardLayout>,
  );
  expect(appSwitch().textContent).toContain(copy.t('shell.dashboard.navigation.groups.team'));
  const recent = screen.getByRole('region', { name: copy.t('shell.dashboard.apps.recentLabel') });
  expect(
    within(recent)
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label')),
  ).toEqual([copy.t('shell.dashboard.navigation.groups.commerce')]);

  // The list belongs to one person.
  home.rerender(
    <AuthenticatedDashboardLayout
      {...props}
      identity={{ ...identity, principalId: 'principal-2' }}
      onLogout={noopLogout}
    >
      Home page
    </AuthenticatedDashboardLayout>,
  );
  expect(appSwitch().textContent).toContain(copy.t('shell.dashboard.navigation.groups.realEstate'));
  expect(screen.queryByRole('region', { name: copy.t('shell.dashboard.apps.recentLabel') })).toBeNull();
});

test('shows the Czech label a module declares for a Czech page', () => {
  const model = buildShellNavigation(
    { language: 'cs', navigation: [estate], unavailableDeployments: [] },
    (key) => key,
  );
  expect(model.groups.flatMap(({ links }) => links.map(({ label }) => label))).toEqual(['Properties (cs)']);
});

test('selects only the addressed view when destinations share an entrypoint', () => {
  const lists = { ...products, href: '/fixture-shop/lists', label: { cs: 'Ceníky', en: 'Price lists' } };
  for (const currentHref of [lists.href, `${lists.href}/item-1`]) {
    const model = buildShellNavigation(
      {
        currentEntrypointKey: products.entrypointKey,
        currentHref,
        currentModuleId: 'fixture.shop',
        language: 'cs',
        navigation: [products, lists],
        unavailableDeployments: [],
      },
      (key) => key,
    );
    expect(model.groups.flatMap(({ links }) => links.filter((link) => link.current).map((link) => link.label))).toEqual(
      ['Ceníky'],
    );
  }
});

test("marks a record page's destination current by its path when no destination names the page", () => {
  const model = buildShellNavigation(
    {
      currentEntrypointKey: 'fixture.shop.page.product-detail',
      currentHref: '/fixture-shop/products/product-1',
      currentModuleId: 'fixture.shop',
      language: 'en',
      navigation: [orders, products],
      unavailableDeployments: [],
    },
    (key) => key,
  );
  expect(model.current?.link.label).toBe('Products and stock');
  expect(model.groups.flatMap(({ links }) => links.filter((link) => link.current))).toHaveLength(1);
  const unrelated = buildShellNavigation(
    {
      currentEntrypointKey: 'fixture.shop.page.product-detail',
      currentHref: '/fixture-shop/products-archive',
      currentModuleId: 'fixture.shop',
      language: 'en',
      navigation: [orders, products],
      unavailableDeployments: [],
    },
    (key) => key,
  );
  expect(unrelated.current).toBeUndefined();
});

test('names an unavailable deployment neutrally instead of by its technical app id', () => {
  const model = buildShellNavigation(
    {
      language: 'cs',
      navigation: [],
      unavailableDeployments: [{ appId: AppIdSchema.make('work-tasks'), status: 'revoked' }],
    },
    (key) => key,
  );
  expect(model.groups.flatMap(({ links }) => links.map(({ label, notice }) => [label, notice]))).toEqual([
    ['shell.modules.deploymentEntry', 'shell.modules.discovery.revoked'],
  ]);
});

test('replaces apps and destinations when the selected entity composition changes', () => {
  const props = { ...tenantProps, identity, logoutPending: false, onLogout: noopLogout };
  const { rerender, router } = renderCopy(
    <AuthenticatedDashboardLayout {...props} navigation={[orders, products, agreements]}>
      Content
    </AuthenticatedDashboardLayout>,
  );
  const clearCache = rstest.spyOn(router, 'clearCache');
  expect(menuLinks().map((link) => link.getAttribute('href'))).toEqual([agreements].map((item) => `/en${item.href}`));
  rerender(
    <AuthenticatedDashboardLayout
      {...props}
      currentLegalEntityId="legal-entity-rental"
      navigation={[estate, agreements, invoices]}
    >
      Content
    </AuthenticatedDashboardLayout>,
  );
  expect(menuLinks().map((link) => link.getAttribute('href'))).toEqual([estate].map((item) => `/en${item.href}`));
  expect(clearCache).toHaveBeenCalledTimes(1);
});

test('keeps unavailable destinations visible without links', () => {
  renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      identity={identity}
      logoutPending={false}
      navigation={[{ ...invoices, enabled: false }]}
      onLogout={noopLogout}
    >
      <section>Current content</section>
    </AuthenticatedDashboardLayout>,
  );
  expect(menuLinks()).toEqual([]);
  expect(screen.getByText('Invoices')).toBeTruthy();
  expect(appSwitch().textContent).toContain(copy.t('shell.dashboard.navigation.groups.finance'));
});

const customersAndContacts = [
  entry('fixture.parties', 'customers', 'shell.navigation.sales', 'Customers'),
  entry('fixture.parties', 'contacts', 'shell.navigation.sales', 'Contacts'),
  entry('fixture.staff', 'records', 'shell.navigation.team', 'Employees'),
];

test('marks only the page own destination current when two links share its module', () => {
  visit('/en/fixture-parties/contacts');
  renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      currentEntrypointKey="fixture.parties.page.contacts"
      currentModuleId="fixture.parties"
      identity={identity}
      logoutPending={false}
      navigation={customersAndContacts}
      onLogout={noopLogout}
    >
      <section>Contacts</section>
    </AuthenticatedDashboardLayout>,
  );

  expect(currentLinkPaths()).toEqual(['/en/fixture-parties/contacts']);
});

test('marks the sole destination of a module current on its other pages', () => {
  visit('/en/fixture-staff/detail');
  renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      currentEntrypointKey="fixture.staff.page.detail"
      currentModuleId="fixture.staff"
      identity={identity}
      logoutPending={false}
      navigation={customersAndContacts}
      onLogout={noopLogout}
    >
      <section>Employee</section>
    </AuthenticatedDashboardLayout>,
  );

  expect(currentLinkPaths()).toEqual(['/en/fixture-staff/records']);
});

it.effect(
  'keeps the previous page visible without a progress bar and marks the destination while the next page loads',
  () =>
    Effect.gen(function* pendingNavigation() {
      visit('/en/fixture-staff/records');
      const employeesOverviewTitle = 'Employees overview';
      // The contacts page's loader is still preparing its code and data when the router moves to it.
      const nextPage = Promise.withResolvers<null>();
      const router = makeShellRouter({
        page: { component: () => null, loaderData: () => nextPage.promise, path: 'fixture-parties/contacts' },
        url: '/en/fixture-staff/records',
      });
      yield* Effect.promise(async () => await router.load());
      // The browser's address already shows the destination while its page loads.
      router.history.push('/en/fixture-parties/contacts');
      visit('/en/fixture-parties/contacts');
      const loading = router.load();
      const PendingContext = ({ children }: { readonly children: ReactNode }) => (
        <ShellContext router={router}>{children}</ShellContext>
      );
      render(
        <AuthenticatedDashboardLayout
          {...tenantProps}
          currentEntrypointKey="fixture.staff.page.records"
          currentModuleId="fixture.staff"
          identity={identity}
          logoutPending={false}
          navigation={customersAndContacts}
          onLogout={noopLogout}
          title={employeesOverviewTitle}
        >
          <section>Employee list</section>
        </AuthenticatedDashboardLayout>,
        { wrapper: PendingContext },
      );

      expect(screen.queryByRole('progressbar')).toBeNull();
      expect(screen.queryByText(copy.t('shell.dashboard.navigation.pending'))).toBeNull();
      expect(screen.getByText('Employee list').closest('.hidden')).toBeNull();
      expect(screen.getByText('Employee list').closest('[aria-busy="true"]')).not.toBeNull();
      expect(screen.getByRole('heading', { level: 1, name: employeesOverviewTitle })).toBeTruthy();
      expect(currentLinkPaths()).toEqual(['/en/fixture-parties/contacts']);
      const breadcrumb = screen.getByRole('navigation', { name: copy.t('shell.dashboard.breadcrumb.label') });
      expect(breadcrumb.querySelector('a[href="/en/fixture-parties/customers"]')).not.toBeNull();
      expect(breadcrumb.querySelector('[aria-current="page"]')?.textContent).toBe(customersAndContacts[1]?.label.en);
      nextPage.resolve(null);
      yield* Effect.promise(async () => await loading);
    }),
);

test('keeps the page visible when only search parameters or loader data refresh', () => {
  visit('/en/fixture-staff/records');
  renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      currentEntrypointKey="fixture.staff.page.records"
      currentModuleId="fixture.staff"
      identity={identity}
      logoutPending={false}
      navigation={customersAndContacts}
      onLogout={noopLogout}
    >
      <section>Employee list</section>
    </AuthenticatedDashboardLayout>,
  );

  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.getByText('Employee list').closest('.hidden')).toBeNull();
  expect(currentLinkPaths()).toEqual(['/en/fixture-staff/records']);
});

test('the header search scope key follows tenant, company, principal, composition, language and pending switches', () => {
  const base = {
    compositionRevision: 'a'.repeat(64),
    currentLegalEntityId: 'legal-entity-1',
    currentTenantId: 'tenant-1',
    identity,
    language: 'en',
    legalEntitySwitchPending: false,
    tenantContextActive: true,
    tenantSwitchPending: false,
  } as const;
  const key = shellSearchScopeKey(base);
  expect(shellSearchScopeKey({ ...base, currentTenantId: 'tenant-2' })).not.toBe(key);
  expect(shellSearchScopeKey({ ...base, currentLegalEntityId: 'legal-entity-2' })).not.toBe(key);
  expect(shellSearchScopeKey({ ...base, identity: { ...identity, principalId: 'principal-2' } })).not.toBe(key);
  expect(shellSearchScopeKey({ ...base, compositionRevision: 'b'.repeat(64) })).not.toBe(key);
  expect(shellSearchScopeKey({ ...base, language: 'cs' })).not.toBe(key);
  expect(shellSearchScopeKey({ ...base, tenantSwitchPending: true })).not.toBe(key);
  expect(shellSearchScopeKey({ ...base, legalEntitySwitchPending: true })).not.toBe(key);
  expect(
    shellSearchScopeKey({ ...base, identity: { displayName: 'Ada Lovelace', email: 'ada@example.test' } }),
  ).toBeUndefined();
});
