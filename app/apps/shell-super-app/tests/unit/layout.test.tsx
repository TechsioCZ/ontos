import { I18nNavigationProvider, useI18nRouterAdapter } from '@modern-js/plugin-i18n/runtime';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AppThemeProvider } from '@techsio/ui-kit/theme/theme-provider';
import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, rstest, test } from 'effect-rstest';
import type { ComponentProps, ReactNode } from 'react';

import { AppIdSchema } from '../../shared/browser-api.ts';
import { ultramodernUiMarker } from '../../shared/ultramodern-build.ts';
import Layout from '../../src/routes/layout';
import { AuthenticatedDashboardLayout } from '../../src/routes/shell-frame';
import { businessShellTheme } from '../../src/routes/tenant-theme.ts';
import { ShellI18n, shellTestCopy } from '../support/shell-i18n.tsx';
import { makeShellRouter, renderShellRoute } from '../support/shell-router.tsx';
import type { ShellRouter } from '../support/shell-router.tsx';

const copy = shellTestCopy('en', {
  'shell.accessAdmin.accessible.navigation': 'Access administration',
  'shell.accessAdmin.navigation.approvals': 'Approvals',
  'shell.accessAdmin.navigation.changes': 'Permission changes',
  'shell.accessAdmin.navigation.label': 'Access administration',
  'shell.accessAdmin.navigation.people': 'People',
  'shell.accessAdmin.navigation.roles': 'Roles',
  'shell.accessAdmin.navigation.why': 'Why?',
  'shell.auth.logout.action': 'Logout',
  'shell.auth.logout.pending': 'Logging out…',
  'shell.dashboard.account.label': 'Account menu',
  'shell.dashboard.brand': 'OntOS',
  'shell.dashboard.header.label': 'Dashboard header',
  'shell.dashboard.legalEntity.accessibleLabel': 'Current legal entity',
  'shell.dashboard.legalEntity.failed': 'Legal entity switching failed. Try again.',
  'shell.dashboard.legalEntity.pending': 'Switching legal entity…',
  'shell.dashboard.legalEntity.placeholder': 'Select a legal entity',
  'shell.dashboard.legalEntity.unavailable': 'Legal entity choices are temporarily unavailable.',
  'shell.dashboard.navigation.home': 'Home',
  'shell.dashboard.navigation.label': 'Dashboard navigation',
  'shell.dashboard.sidebar.label': 'Dashboard sidebar',
  'shell.dashboard.tenant.accessibleLabel': 'Current tenant',
  'shell.dashboard.tenant.failed': 'Tenant switching failed. Try again.',
  'shell.dashboard.tenant.pending': 'Switching tenant…',
  'shell.dashboard.tenant.unavailable': 'Tenant choices are temporarily unavailable.',
  'shell.modules.discovery.incompatible': 'Incompatible module deployment',
  'shell.modules.discovery.revoked': 'Module revoked',
  'shell.modules.discovery.timeout': 'Module deployment timed out',
  'shell.modules.discovery.unavailable': 'Module deployment unavailable',
});
/** The Shell's real i18n context over this file's English copy, in the theme the Shell layout provides. */
const ShellCopy = ({ children }: { readonly children: ReactNode }) => (
  <ShellI18n translations={copy}>
    <AppThemeProvider brand={businessShellTheme.brand.key} brands={[businessShellTheme.brand]}>
      {children}
    </AppThemeProvider>
  </ShellI18n>
);
const renderCopy = (ui: Parameters<typeof render>[0]) => render(ui, { wrapper: ShellCopy });
/** The text a person perceives in the document body: everything but the theme's pre-paint script. */
const perceivableBodyText = () => {
  const scripts = [...document.body.querySelectorAll('script')].map((script) => script.textContent).join('');
  return document.body.textContent?.replace(scripts, '').trim();
};
/** Puts the test document on the page the dashboard is rendered for, as the browser would be. */
const visit = (path: string) => window.history.replaceState(null, '', path);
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

const navigation = [
  {
    enabled: true,
    href: '/modules/future-generated',
    label: 'Future generated',
    moduleId: 'future-generated',
    state: 'active' as const,
    unavailable: false,
  },
  {
    enabled: true,
    href: '/modules/testing.one',
    label: 'Testing one',
    moduleId: 'testing.one',
    state: 'active' as const,
    unavailable: false,
  },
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
const approvalsTitle = 'Approvals';

beforeEach(() => {
  visit('/en/');
});
afterEach(cleanup);

it.effect('leaves route content free of global user-perceivable UI', () =>
  Effect.gen(function* routeContentOnly() {
    yield* renderLayout();

    expect((yield* Effect.promise(() => screen.findByRole('main'))).textContent).toBe('Current route');
    // The kit's one toast region waits, empty, for toasts from the Shell or any module.
    expect(screen.getByRole('region').id).toMatch(/^toast-group:/u);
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

  expect(screen.getByRole('complementary', { name: 'Dashboard sidebar' })).toBeTruthy();
  expect(screen.getByText('OntOS')).toBeTruthy();
  expect(screen.getByRole('heading', { level: 1, name: 'Home overview' })).toBeTruthy();
  expect(screen.getByText('Page-specific content')).toBeTruthy();

  const tenantSelect = screen.getByRole('combobox', { name: 'Current tenant' });
  expect(tenantSelect.hasAttribute('disabled')).toBe(false);
  expect(screen.getAllByText('Alpha tenant').length).toBeGreaterThan(0);

  const navigationElement = screen.getByRole('navigation', {
    name: 'Dashboard navigation',
  });
  const links = [...navigationElement.querySelectorAll('a')];
  expect(links.map((link) => link.textContent)).toEqual(['Home', 'Future generated', 'Testing one']);
  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    '/en',
    '/en/modules/future-generated',
    '/en/modules/testing.one',
  ]);
  expect(links[0]?.getAttribute('aria-current')).toBe('page');
  expect(links.slice(1).every((link) => link.tabIndex === 0)).toBe(true);
  expect(navigationElement.textContent).not.toContain('inactive');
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
        { enabled: false, href: '/blocked', label: 'Blocked', moduleId: 'blocked', state: 'active', unavailable: true },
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
    const router = makeShellRouter({ page: { component: SidebarDashboard, path: '/' }, url: '/cs/' });
    const { finished, first, paths, started } = holdFirstPreload(router);
    yield* renderShellRoute(router, shellTestCopy('cs', {}));
    yield* Effect.promise(() => started);
    try {
      expect(paths()).toEqual(['/cs/modules/future-generated']);
      fireEvent.focus(screen.getByRole('link', { name: 'Testing one' }));
      expect(paths()).toEqual(['/cs/modules/future-generated', '/cs/modules/testing.one']);
    } finally {
      first.reject(new Error('Module unavailable'));
    }
    yield* Effect.promise(() => finished);
    expect(paths().slice(2)).toEqual([
      '/cs/modules/testing.one',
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
      expect(paths()).toEqual(['/en']);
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

  expect(screen.getByRole('heading', { level: 1, name: 'Testing workspace' })).toBeTruthy();
  expect(screen.getByText('Stable child content')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Home' }).hasAttribute('aria-current')).toBe(false);
  expect(screen.getByRole('link', { name: 'Testing one' }).getAttribute('aria-current')).toBe('page');
});

test('supports module pages without a shell heading and keeps reduced horizontal content padding', () => {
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
  const content = screen.getByText('Module content').parentElement;
  expect(content?.classList.contains('px-150')).toBe(true);
  expect(content?.classList.contains('py-200')).toBe(true);
});

test('offers access administration in its own landmark and marks the current page', () => {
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

  expect(screen.getByRole('region', { name: 'Access administration' })).toBeTruthy();
  const links = [...screen.getByRole('navigation', { name: 'Access administration' }).querySelectorAll('a')];
  expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
    ['Roles', '/en/access/roles'],
    ['People', '/en/access/people'],
    ['Permission changes', '/en/access/changes'],
    ['Approvals', '/en/access/approvals'],
    ['Why?', '/en/access/why'],
  ]);
  expect(links.map((link) => link.getAttribute('aria-current'))).toEqual([null, null, null, 'page', null]);
  expect(screen.getByRole('link', { name: 'Home' }).hasAttribute('aria-current')).toBe(false);
  expect(screen.getAllByRole('heading', { name: approvalsTitle })).toHaveLength(1);
});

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

  expect(screen.getByRole('navigation', { name: 'Dashboard navigation' }).querySelectorAll('a')).toHaveLength(1);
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

  expect(screen.getByText('property-registry')).toBeTruthy();
  expect(screen.getByText('Module deployment timed out')).toBeTruthy();
  expect(screen.getByText('reporting-center')).toBeTruthy();
  expect(screen.getByText('Incompatible module deployment')).toBeTruthy();
  expect(screen.getByText('legacy-center')).toBeTruthy();
  expect(screen.getByText('Module revoked')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'property-registry' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'reporting-center' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'legacy-center' })).toBeNull();
});

it.effect('renders the account Menu last and dispatches only the logout command by keyboard', () =>
  Effect.gen(function* accountKeyboardLogout() {
    const onLogout = rstest.fn();
    const user = userEvent.setup();
    renderCopy(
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

    const header = document.querySelector('header[aria-label="Dashboard header"]');
    const trigger = screen.getByRole('button', { name: 'Ada Lovelace' });
    expect(header?.lastElementChild?.contains(trigger)).toBe(true);
    const accountMenu = header?.querySelector<HTMLElement>(':scope > :last-child');
    expect(accountMenu?.dataset['position']).toBe('end');

    trigger.focus();
    yield* Effect.promise(() => user.keyboard('{Enter}'));
    const commands = yield* Effect.promise(() => screen.findAllByRole('menuitem'));
    expect(commands).toHaveLength(1);
    expect(commands[0]?.textContent).toBe('Logout');
    yield* Effect.promise(() => user.keyboard('{ArrowDown}{Enter}'));
    expect(onLogout).toHaveBeenCalledTimes(1);
  }),
);

it.effect('retains the account trigger and disables the sole command while logout is pending', () =>
  Effect.gen(function* pendingLogoutCommand() {
    const onLogout = rstest.fn();
    const user = userEvent.setup();
    renderCopy(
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
    const command = yield* Effect.promise(() => screen.findByRole('menuitem', { name: 'Logging out…' }));
    expect(command.getAttribute('aria-disabled')).toBe('true');
    yield* Effect.promise(() => user.click(command));
    expect(onLogout).not.toHaveBeenCalled();
  }),
);

it.effect('renders complete ordered tenant items and dispatches keyboard selection once', () =>
  Effect.gen(function* tenantKeyboardSelection() {
    const onTenantChange = rstest.fn();
    const user = userEvent.setup();
    renderCopy(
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

    const trigger = screen.getByRole('combobox', { name: 'Current tenant' });
    yield* Effect.promise(() => user.click(trigger));
    const options = yield* Effect.promise(() => screen.findAllByRole('option'));
    expect(options.map((option) => option.textContent)).toEqual(['Alpha tenant', 'Zeta tenant']);
    expect(options.map((option) => option.dataset['value'])).toEqual(['tenant-1', 'tenant-2']);
    expect(options.every((option) => option.querySelector('span') !== null)).toBe(true);
    yield* Effect.promise(() => user.keyboard('{ArrowDown}{Enter}'));
    expect(onTenantChange).toHaveBeenCalledWith('tenant-2');
    expect(onTenantChange).toHaveBeenCalledTimes(1);

    // Choosing the tenant the session already has is not a switch.
    yield* Effect.promise(() => user.click(trigger));
    yield* Effect.promise(() => user.click(screen.getByRole('option', { name: 'Alpha tenant' })));
    expect(onTenantChange).toHaveBeenCalledTimes(1);
  }),
);

test('disables unavailable, one-choice, and pending tenant states with associated feedback', () => {
  const { rerender } = renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
      tenantChoices={tenantProps.tenantChoices.slice(0, 1)}
      title={homeTitle}
    >
      Content
    </AuthenticatedDashboardLayout>,
  );
  expect(screen.getByRole('combobox', { name: 'Current tenant' }).hasAttribute('disabled')).toBe(true);

  rerender(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
      tenantChoices={[]}
      title={homeTitle}
    >
      Content
    </AuthenticatedDashboardLayout>,
  );
  expect(screen.getByRole('combobox', { name: 'Current tenant' }).hasAttribute('disabled')).toBe(true);

  rerender(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
      tenantState="unavailable"
      title={homeTitle}
    >
      Content
    </AuthenticatedDashboardLayout>,
  );
  const unavailable = screen.getByRole('combobox', { name: 'Current tenant' });
  expect(unavailable.hasAttribute('disabled')).toBe(true);
  expect(unavailable.getAttribute('aria-describedby')).toBe('tenant-switch-status');
  expect(screen.getByText('Tenant choices are temporarily unavailable.')).toBeTruthy();

  rerender(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
      tenantSwitchPending
      title={homeTitle}
    >
      Content
    </AuthenticatedDashboardLayout>,
  );
  expect(screen.getByRole('combobox', { name: 'Current tenant' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByText('Switching tenant…')).toBeTruthy();
});

test('associates failed tenant feedback and keeps multiple choices operable', () => {
  renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
      tenantSwitchFailed
      title={homeTitle}
    >
      Content
    </AuthenticatedDashboardLayout>,
  );
  const trigger = screen.getByRole('combobox', { name: 'Current tenant' });
  expect(trigger.hasAttribute('disabled')).toBe(false);
  expect(trigger.getAttribute('aria-describedby')).toBe('tenant-switch-status');
  expect(trigger.getAttribute('aria-invalid')).toBe('true');
  expect(screen.getByText('Tenant switching failed. Try again.')).toBeTruthy();
});

test('names the legal-entity selector by its own label and keeps a sole choice operable', () => {
  const { rerender } = renderCopy(
    <AuthenticatedDashboardLayout
      {...tenantProps}
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
      title={homeTitle}
    >
      Content
    </AuthenticatedDashboardLayout>,
  );

  const legalEntity = screen.getByRole('combobox', {
    name: 'Current legal entity',
  });
  expect(legalEntity.hasAttribute('aria-label')).toBe(false);
  expect(legalEntity.hasAttribute('aria-describedby')).toBe(false);
  expect(legalEntity.hasAttribute('disabled')).toBe(false);
  expect(screen.getByRole('combobox', { name: 'Current tenant' })).toBeTruthy();
  expect(screen.queryByText('Select a legal entity')).toBeNull();

  const { currentLegalEntityId: _selectedLegalEntityId, ...unselectedLegalEntityProps } = tenantProps;
  rerender(
    <AuthenticatedDashboardLayout
      {...unselectedLegalEntityProps}
      identity={identity}
      logoutPending={false}
      navigation={navigation}
      onLogout={noopLogout}
      title={homeTitle}
    >
      Content
    </AuthenticatedDashboardLayout>,
  );

  expect(screen.getByText('Select a legal entity')).toBeTruthy();
});

interface LegalEntitySelectorStateCase {
  readonly disabled: boolean;
  readonly name: string;
  readonly overrides: Partial<
    Pick<
      ComponentProps<typeof AuthenticatedDashboardLayout>,
      'legalEntityState' | 'legalEntitySwitchFailed' | 'legalEntitySwitchPending'
    >
  >;
  readonly statusText: string;
}

const legalEntitySelectorStateCases: LegalEntitySelectorStateCase[] = [
  {
    disabled: true,
    name: 'the legal entities are unavailable',
    overrides: { legalEntityState: 'unavailable' },
    statusText: 'Legal entity choices are temporarily unavailable.',
  },
  {
    disabled: true,
    name: 'a legal-entity switch is pending',
    overrides: { legalEntitySwitchPending: true },
    statusText: 'Switching legal entity…',
  },
  {
    disabled: false,
    name: 'a legal-entity switch failed',
    overrides: { legalEntitySwitchFailed: true },
    statusText: 'Legal entity switching failed. Try again.',
  },
];

test.each(legalEntitySelectorStateCases)(
  'associates legal-entity feedback with its own selector when $name',
  ({ disabled, overrides, statusText }) => {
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

    const legalEntity = screen.getByRole('combobox', {
      name: 'Current legal entity',
    });
    expect(legalEntity.hasAttribute('disabled')).toBe(disabled);
    expect(legalEntity.getAttribute('aria-describedby')).toBe('legal-entity-switch-status');
    expect(screen.getByText(statusText)).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Current tenant' }).getAttribute('aria-describedby')).toBeNull();
  },
);
