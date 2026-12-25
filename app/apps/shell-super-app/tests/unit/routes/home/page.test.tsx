import { getDocumentCompositionRevision } from '@app/shared-contracts';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Deferred, Effect, Schema } from 'effect';
import { afterEach, expect, it, rstest } from 'effect-rstest';

import {
  AppIdSchema,
  EntrypointKeySchema,
  GroupKeySchema,
  LegalEntityAccessForbiddenProblemSchema,
  LegalEntityIdSchema,
  ModuleIdSchema,
  PrincipalIdSchema,
  ResourceIdSchema,
  SignOutResponseSchema,
  SwitchLegalEntityResponseSchema,
  SwitchTenantResponseSchema,
  TenantAccessForbiddenProblemSchema,
  TenantAuthenticationRequiredProblemSchema,
  TenantIdSchema,
} from '../../../../shared/browser-api.ts';
import type { OntosSearchSuggestionsResponse } from '../../../../shared/browser-api.ts';
import type { HomePageModel } from '../../../../src/routes/[lang]/home-page-model.ts';
import { businessShellTheme } from '../../../../src/routes/tenant-theme.ts';
import { useSearchSuggestions } from '../../../../src/routes/use-search-suggestions.ts';
import ShellHome from '../../../../src/routes/[lang]/page.tsx';
import { browserRuntime } from '../../../../src/runtime/browser-effect-runtime.ts';
import { makeShellBff } from '../../../support/shell-bff-double.ts';
import type { ShellBffEndpoint, ShellBffScript } from '../../../support/shell-bff-double.ts';
import { shellLocaleCopy, shellTestCopy } from '../../../support/shell-i18n.tsx';
import type { ShellLanguage } from '../../../support/shell-i18n.tsx';
import { makeShellRouter, renderShellRoute } from '../../../support/shell-router.tsx';

const copy = {
  'shell.auth.identity.displayName': 'Name',
  'shell.auth.identity.email': 'Email',
  'shell.auth.identity.legalEntity': 'Legal entity',
  'shell.auth.identity.principal': 'Principal',
  'shell.auth.identity.tenant': 'Tenant',
  'shell.auth.identity.title': 'Authenticated identity',
  'shell.auth.loginLink': 'Login',
  'shell.auth.logout.action': 'Logout',
  'shell.auth.logout.failed': 'Logout failed',
  'shell.dashboard.account.label': 'Account menu',
  'shell.dashboard.brand': 'OntOS',
  'shell.dashboard.header.label': 'Dashboard header',
  'shell.dashboard.home.title': 'Home',
  'shell.dashboard.legalEntity.accessibleLabel': 'Current legal entity',
  'shell.dashboard.legalEntity.failed': 'Legal entity switching failed',
  'shell.dashboard.legalEntity.pending': 'Switching legal entity',
  'shell.dashboard.legalEntity.unavailable': 'Legal entities unavailable',
  'shell.dashboard.navigation.home': 'Home',
  'shell.dashboard.navigation.label': 'Dashboard navigation',
  'shell.dashboard.sidebar.label': 'Dashboard sidebar',
  'shell.dashboard.tenant.accessibleLabel': 'Current tenant',
  'shell.dashboard.tenant.failed': 'Tenant switching failed',
  'shell.dashboard.tenant.pending': 'Switching tenant',
  'shell.dashboard.tenant.unavailable': 'Tenants unavailable',
  'shell.modules.discovery.timeout': 'Module deployment timed out',
  'shell.modules.state.active': 'Active',
  'shell.modules.state.readOnly': 'Read only',
  'shell.modules.unavailable': 'Module access unavailable',
  'shell.moduleTarget.reload_required': 'Reload this page to continue',
  'shell.search.label': 'Search this legal entity',
  'shell.search.submit': 'Search',
  'shell.search.suggestions': 'Suggestions',
};

const principalId = Schema.decodeUnknownSync(PrincipalIdSchema)('00000000-0000-4000-8000-000000000001');
const tenantId1 = Schema.decodeUnknownSync(TenantIdSchema)('00000000-0000-4000-8000-000000000101');
const tenantId2 = Schema.decodeUnknownSync(TenantIdSchema)('00000000-0000-4000-8000-000000000102');
const legalEntityId1 = Schema.decodeUnknownSync(LegalEntityIdSchema)('00000000-0000-4000-8000-000000000201');
const legalEntityId2 = Schema.decodeUnknownSync(LegalEntityIdSchema)('00000000-0000-4000-8000-000000000202');
const inventoryAppId = Schema.decodeUnknownSync(AppIdSchema)('inventory-app');
const navigationGroupKey = Schema.decodeUnknownSync(GroupKeySchema)('shell.navigation.modules');
const inventoryModuleId = Schema.decodeUnknownSync(ModuleIdSchema)('inventory.stock');
const compositionRevision = '1'.repeat(64);

const authenticatedModel = (options?: { readonly moduleEnabled?: boolean }): HomePageModel => ({
  compositionRevision,
  contextState: 'authenticated',
  identity: {
    displayName: 'Ada Lovelace',
    email: 'ada@example.test',
    principalId,
    tenantId: tenantId1,
  },
  legalEntities: {
    items: [
      { legalEntityId: legalEntityId1, legalName: 'Alpha company' },
      { legalEntityId: legalEntityId2, legalName: 'Beta company' },
    ],
    state: 'available',
  },
  navigation: {
    items: [
      {
        appId: inventoryAppId,
        enabled: options?.moduleEnabled ?? true,
        groupKey: navigationGroupKey,
        href: '/modules/inventory.stock',
        label: 'Inventory',
        moduleId: inventoryModuleId,
        order: 10,
        state: 'read_only',
        unavailable: false,
        writable: false,
      },
    ],
    state: 'available',
    unavailableDeployments: [],
  },
  selectedLegalEntityId: legalEntityId1,
  state: 'authenticated',
  tenants: {
    items: [
      { name: 'Alpha tenant', tenantId: tenantId1 },
      { name: 'Zeta tenant', tenantId: tenantId2 },
    ],
    state: 'available',
  },
  theme: businessShellTheme,
});

/**
 * The localised home route of a real router, loading whatever model the holder carries. Changing
 * the holder and calling `router.invalidate()` re-renders the page with the new loader data.
 */
const renderHome = (model: HomePageModel, language: ShellLanguage = 'en') =>
  Effect.gen(function* renderHomeRoute() {
    const holder = { current: model };
    const router = makeShellRouter({
      page: { component: ShellHome, loaderData: () => holder.current, path: '/' },
      url: `/${language}/`,
    });
    // A full document reload leaves the page; the test records that it was asked for.
    const navigations = rstest.spyOn(router, 'navigate').mockResolvedValue(undefined);
    const runs = rstest.spyOn(browserRuntime, 'runPromise');
    const view = yield* renderShellRoute(router, shellTestCopy(language, copy));
    return { holder, navigations, router, runs, view };
  });

/** Every Effect the page has handed to the browser runtime, settled. */
const pageEffectsSettled = (runs: { readonly mock: { readonly results: readonly { readonly value: unknown }[] } }) =>
  Effect.promise(() => Promise.allSettled(runs.mock.results.map((result) => result.value)));

/** The Shell BFF that accepts tenant and company switches and sign-out, unless a test scripts otherwise. */
const switchingBff = (overrides: ShellBffScript = {}) =>
  makeShellBff({
    signOut: () => Effect.succeed(Schema.decodeUnknownSync(SignOutResponseSchema)({ signedOut: true })),
    switchLegalEntity: () =>
      Effect.succeed(
        Schema.decodeUnknownSync(SwitchLegalEntityResponseSchema)({ selectedLegalEntityId: legalEntityId2 }),
      ),
    switchTenant: () =>
      Effect.succeed(Schema.decodeUnknownSync(SwitchTenantResponseSchema)({ selectedTenantId: tenantId2 })),
    ...overrides,
  });
const sent = (bff: ReturnType<typeof switchingBff>, endpoint: ShellBffEndpoint) =>
  bff.requests
    .filter((received) => received.endpoint === endpoint)
    .map(({ acceptLanguage, body }) => ({ acceptLanguage, body }));

const suggestionAnswer = (resourceId: string, title: string): OntosSearchSuggestionsResponse => ({
  suggestions: [
    {
      kind: 'resource',
      ref: {
        moduleId: inventoryModuleId,
        resourceId: Schema.decodeUnknownSync(ResourceIdSchema)(resourceId),
        resourceType: 'stock-item',
      },
      title,
    },
  ],
});

const SuggestionProbe = ({
  locale,
  revision,
  value,
}: {
  readonly locale: string;
  readonly revision: string;
  readonly value: string;
}) => {
  const suggestions = useSearchSuggestions(revision, value, locale);
  return (
    <ul>
      {suggestions.map((suggestion) => (
        <li key={`${suggestion.ref.resourceId}:${suggestion.title ?? ''}`}>{suggestion.title ?? 'hidden'}</li>
      ))}
    </ul>
  );
};

const suggestionProbe = (revision: string, locale: string) => (
  <SuggestionProbe locale={locale} revision={revision} value="Unit" />
);

afterEach(cleanup);

it.effect('anonymous home exposes only the localized login action', () =>
  Effect.gen(function* anonymousHome() {
    yield* renderHome({ state: 'anonymous' });
    expect(screen.getByRole('link', { name: 'Login' }).getAttribute('href')).toBe('/en/login');
    expect(screen.queryByRole('banner')).toBeNull();
  }),
);

it.effect('the anonymous login action resolves Czech from the same canonical target', () =>
  Effect.gen(function* czechLogin() {
    yield* renderHome({ state: 'anonymous' }, 'cs');
    expect(screen.getByRole('link', { name: 'Login' }).getAttribute('href')).toBe('/cs/login');
  }),
);

it.effect('the unavailable dashboard exposes no navigable affordance', () =>
  Effect.gen(function* unavailableDashboard() {
    yield* renderHome({ state: 'unavailable' });
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  }),
);

it.effect('the reload-required dashboard exposes no navigable affordance', () =>
  Effect.gen(function* reloadRequiredDashboard() {
    yield* renderHome({ state: 'reload_required' });
    expect(screen.getByText('Reload this page to continue')).toBeTruthy();
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  }),
);

it.effect('pins the server-rendered release during authenticated hydration', () =>
  Effect.gen(function* serverRenderedReleaseIsPinnedDuringHydration() {
    yield* renderHome(authenticatedModel());
    expect(yield* getDocumentCompositionRevision()).toBe(compositionRevision);
    expect(document.head.querySelectorAll('meta[name="ontos-composition-revision"]')).toHaveLength(1);
    expect(document.head.querySelector('meta[name="ontos-composition-revision"]')?.getAttribute('content')).toBe(
      compositionRevision,
    );
  }),
);

it.effect('keeps the hydrated document pinned when another release is rendered', () =>
  Effect.gen(function* hydrationKeepsTheOriginalRelease() {
    const model = authenticatedModel();
    if (model.state !== 'authenticated') {
      throw new Error('Expected the authenticated dashboard fixture.');
    }
    const { holder, router } = yield* renderHome(model);
    holder.current = { ...model, compositionRevision: '2'.repeat(64) };
    yield* Effect.promise(() => router.invalidate());
    yield* Effect.promise(() => screen.findByText('Reload this page to continue'));
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(yield* getDocumentCompositionRevision()).toBe(compositionRevision);
  }),
);

it.effect('a disabled module affordance stays non-interactive text', () =>
  Effect.gen(function* disabledModule() {
    yield* renderHome(authenticatedModel({ moduleEnabled: false }));
    expect(screen.queryByRole('link', { name: 'Inventory' })).toBeNull();
    expect(screen.getByText('Inventory')).toBeTruthy();
    expect(document.querySelector('a[href="/en/modules/inventory.stock"]')).toBeNull();
  }),
);

it.effect('authenticated home renders server-composed navigation and selected legal context', () =>
  Effect.gen(function* authenticatedHome() {
    yield* renderHome(authenticatedModel());
    expect(screen.getByRole('link', { name: 'Inventory' }).getAttribute('href')).toBe('/en/modules/inventory.stock');
    expect(screen.getByText('Read only')).toBeTruthy();
    expect(screen.getByText(legalEntityId1)).toBeTruthy();
    expect(screen.queryByText('inventory.stock')).toBeNull();
  }),
);

it.live('successful tenant switch performs a full document reload', () => {
  const bff = switchingBff();
  return Effect.gen(function* successfulTenantSwitchPerformsAFull() {
    const user = userEvent.setup();
    const { navigations, runs } = yield* renderHome(authenticatedModel());
    yield* Effect.promise(() => user.click(screen.getByRole('combobox', { name: 'Current tenant' })));
    const tenantOption = yield* Effect.promise(() => screen.findByRole('option', { name: 'Zeta tenant' }));
    yield* Effect.promise(() => user.click(tenantOption));
    yield* pageEffectsSettled(runs);
    expect(sent(bff, 'switchTenant')).toEqual([{ acceptLanguage: 'en', body: { tenantId: tenantId2 } }]);
    expect(navigations).toHaveBeenCalledWith(expect.objectContaining({ reloadDocument: true, to: '.' }));
  }).pipe(Effect.provide(bff.browser));
});

it.live('successful legal-entity switch performs a full document reload', () => {
  const bff = switchingBff();
  return Effect.gen(function* successfulLegalEntitySwitchPerformsA() {
    const user = userEvent.setup();
    const { navigations, runs } = yield* renderHome(authenticatedModel());
    yield* Effect.promise(() => user.click(screen.getByRole('combobox', { name: 'Current legal entity' })));
    const legalEntityOption = yield* Effect.promise(() => screen.findByRole('option', { name: 'Beta company' }));
    yield* Effect.promise(() => user.click(legalEntityOption));
    yield* pageEffectsSettled(runs);
    expect(sent(bff, 'switchLegalEntity')).toEqual([{ acceptLanguage: 'en', body: { legalEntityId: legalEntityId2 } }]);
    expect(navigations).toHaveBeenCalledWith(expect.objectContaining({ reloadDocument: true, to: '.' }));
  }).pipe(Effect.provide(bff.browser));
});

it.live('search submission navigates to the localized Shell search route', () =>
  Effect.gen(function* searchSubmissionNavigatesToTheLocalized() {
    const user = userEvent.setup();
    const { navigations } = yield* renderHome(authenticatedModel());
    yield* Effect.promise(() => user.type(screen.getByLabelText('Search this legal entity'), 'Unit 1'));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: 'Search' })));
    expect(navigations).toHaveBeenCalledWith(expect.objectContaining({ to: '/en/search?q=Unit%201' }));
  }),
);

it.live('typing in the search bar shows caller-visible suggestions without unsupported destinations', () => {
  const unitId = Schema.decodeUnknownSync(ResourceIdSchema)('unit-1');
  const bff = makeShellBff({
    suggestions: () =>
      Effect.succeed({
        suggestions: [
          {
            kind: 'resource' as const,
            ref: { moduleId: inventoryModuleId, resourceId: unitId, resourceType: 'stock-item' },
            title: 'Unit 1',
          },
        ],
      }),
  });
  return Effect.gen(function* typeaheadSuggestions() {
    const user = userEvent.setup();
    yield* renderHome(authenticatedModel());
    yield* Effect.promise(() => user.type(screen.getByLabelText('Search this legal entity'), 'Uni'));
    yield* Effect.promise(() => screen.findByText('Unit 1'));
    expect(screen.queryByRole('link', { name: 'Unit 1' })).toBeNull();
    expect(screen.getByRole('list', { name: 'Suggestions' })).toBeTruthy();
    expect(screen.getByText('stock-item')).toBeTruthy();
    yield* Effect.promise(() => user.keyboard('{Escape}'));
    expect(screen.queryByRole('list', { name: 'Suggestions' })).toBeNull();
    expect(sent(bff, 'suggestions').at(-1)).toEqual({
      acceptLanguage: 'en',
      body: { compositionRevision, purpose: 'suggestions', query: 'Uni' },
    });
  }).pipe(Effect.provide(bff.browser));
});

it.live('a late answer for an older text never reaches the current suggestions panel', () => {
  const older = Deferred.makeUnsafe<OntosSearchSuggestionsResponse>();
  const newer = Deferred.makeUnsafe<OntosSearchSuggestionsResponse>();
  let requested = 0;
  const bff = makeShellBff({
    suggestions: () => {
      requested += 1;
      return Deferred.await(requested === 1 ? older : newer);
    },
  });
  return Effect.gen(function* lateOlderQuery() {
    const user = userEvent.setup();
    yield* renderHome(authenticatedModel());
    const input = screen.getByLabelText('Search this legal entity');
    yield* Effect.promise(() => user.type(input, 'Uni'));
    yield* Effect.promise(() => waitFor(() => expect(sent(bff, 'suggestions')).toHaveLength(1)));
    yield* Effect.promise(() => user.type(input, 't'));
    yield* Effect.promise(() => waitFor(() => expect(sent(bff, 'suggestions')).toHaveLength(2)));
    yield* Deferred.succeed(newer, suggestionAnswer('unit-new', 'Unit new'));
    yield* Effect.promise(() => screen.findByText('Unit new'));
    yield* Deferred.succeed(older, suggestionAnswer('unit-old', 'Unit old'));
    yield* Effect.sleep('50 millis');
    expect(screen.queryByText('Unit old')).toBeNull();
    expect(screen.getByText('Unit new')).toBeTruthy();
  }).pipe(Effect.provide(bff.browser));
});

it.live('a late answer for the same text in an older composition or locale never reaches the panel', () => {
  const olderComposition = Deferred.makeUnsafe<OntosSearchSuggestionsResponse>();
  const olderLocale = Deferred.makeUnsafe<OntosSearchSuggestionsResponse>();
  const current = Deferred.makeUnsafe<OntosSearchSuggestionsResponse>();
  const gates = [olderComposition, olderLocale, current] as const;
  let requested = 0;
  const bff = makeShellBff({
    suggestions: () => {
      const gate = gates[requested];
      requested += 1;
      return gate === undefined ? Effect.die('Unexpected suggestion request') : Deferred.await(gate);
    },
  });
  return Effect.gen(function* lateOlderContext() {
    const view = render(suggestionProbe('1'.repeat(64), 'en'));
    yield* Effect.promise(() => waitFor(() => expect(sent(bff, 'suggestions')).toHaveLength(1)));
    view.rerender(suggestionProbe('2'.repeat(64), 'en'));
    yield* Effect.promise(() => waitFor(() => expect(sent(bff, 'suggestions')).toHaveLength(2)));
    view.rerender(suggestionProbe('2'.repeat(64), 'cs'));
    yield* Effect.promise(() => waitFor(() => expect(sent(bff, 'suggestions')).toHaveLength(3)));
    yield* Deferred.succeed(current, suggestionAnswer('unit-current', 'Unit current'));
    yield* Effect.promise(() => screen.findByText('Unit current'));
    yield* Deferred.succeed(olderLocale, suggestionAnswer('unit-old-locale', 'Unit old locale'));
    yield* Deferred.succeed(olderComposition, suggestionAnswer('unit-old-composition', 'Unit old composition'));
    yield* Effect.sleep('50 millis');
    expect(screen.queryByText('Unit old locale')).toBeNull();
    expect(screen.queryByText('Unit old composition')).toBeNull();
    expect(screen.getByText('Unit current')).toBeTruthy();
    expect(sent(bff, 'suggestions')).toEqual([
      { acceptLanguage: 'en', body: { compositionRevision: '1'.repeat(64), purpose: 'suggestions', query: 'Unit' } },
      { acceptLanguage: 'en', body: { compositionRevision: '2'.repeat(64), purpose: 'suggestions', query: 'Unit' } },
      { acceptLanguage: 'cs', body: { compositionRevision: '2'.repeat(64), purpose: 'suggestions', query: 'Unit' } },
    ]);
  }).pipe(Effect.provide(bff.browser));
});

it.live('a suggestion answered under an older composition or locale leaves the panel when the context changes', () => {
  const first = Deferred.makeUnsafe<OntosSearchSuggestionsResponse>();
  const second = Deferred.makeUnsafe<OntosSearchSuggestionsResponse>();
  const third = Deferred.makeUnsafe<OntosSearchSuggestionsResponse>();
  const gates = [first, second, third] as const;
  let requested = 0;
  const bff = makeShellBff({
    suggestions: () => {
      const gate = gates[requested];
      requested += 1;
      return gate === undefined ? Effect.die('Unexpected suggestion request') : Deferred.await(gate);
    },
  });
  return Effect.gen(function* contextSwitch() {
    const view = render(suggestionProbe('1'.repeat(64), 'en'));
    yield* Effect.promise(() => waitFor(() => expect(sent(bff, 'suggestions')).toHaveLength(1)));
    yield* Deferred.succeed(first, suggestionAnswer('unit-first', 'Unit first'));
    yield* Effect.promise(() => screen.findByText('Unit first'));
    view.rerender(suggestionProbe('2'.repeat(64), 'en'));
    yield* Effect.promise(() => waitFor(() => expect(sent(bff, 'suggestions')).toHaveLength(2)));
    // The answer of the previous composition is not shown while the new composition asks.
    yield* Effect.promise(() => waitFor(() => expect(screen.queryByText('Unit first')).toBeNull()));
    yield* Deferred.succeed(second, suggestionAnswer('unit-second', 'Unit second'));
    yield* Effect.promise(() => screen.findByText('Unit second'));
    view.rerender(suggestionProbe('2'.repeat(64), 'cs'));
    yield* Effect.promise(() => waitFor(() => expect(sent(bff, 'suggestions')).toHaveLength(3)));
    // Neither is the answer of the previous locale shown while the new locale asks.
    yield* Effect.promise(() => waitFor(() => expect(screen.queryByText('Unit second')).toBeNull()));
    yield* Deferred.succeed(third, suggestionAnswer('unit-third', 'Unit third'));
    yield* Effect.promise(() => screen.findByText('Unit third'));
  }).pipe(Effect.provide(bff.browser));
});

it.live('a suggestion opens the record page its owner declared', () => {
  const unitId = Schema.decodeUnknownSync(ResourceIdSchema)('unit-1');
  const bff = makeShellBff({
    suggestions: () =>
      Effect.succeed({
        suggestions: [
          {
            kind: 'resource' as const,
            opens: { kind: 'page' as const, path: '/sklad/polozky', search: { item: 'unit-1' } },
            ref: { moduleId: inventoryModuleId, resourceId: unitId, resourceType: 'stock-item' },
            title: 'Unit 1',
          },
        ],
      }),
  });
  return Effect.gen(function* typeaheadRecordPage() {
    const user = userEvent.setup();
    yield* renderHome(authenticatedModel());
    yield* Effect.promise(() => user.type(screen.getByLabelText('Search this legal entity'), 'Uni'));
    const link = yield* Effect.promise(() => screen.findByRole('link', { name: 'Unit 1' }));
    expect(link.getAttribute('href')).toBe('/en/sklad/polozky?item=unit-1');
  }).pipe(Effect.provide(bff.browser));
});

it.live('pressing a project suggestion keeps search focused until the link can activate', () => {
  const bff = makeShellBff({
    suggestions: () =>
      Effect.succeed({
        suggestions: [
          {
            kind: 'resource' as const,
            opens: { kind: 'record-view' as const },
            ref: {
              moduleId: Schema.decodeUnknownSync(ModuleIdSchema)('projects.core'),
              resourceId: Schema.decodeUnknownSync(ResourceIdSchema)('project-1'),
              resourceType: 'projects.project',
            },
            title: 'Project One',
          },
        ],
      }),
  });
  return Effect.gen(function* pressSuggestion() {
    const user = userEvent.setup();
    yield* renderHome(authenticatedModel());
    const input = screen.getByRole('searchbox');
    yield* Effect.promise(() => user.type(input, 'Pro'));
    const link = yield* Effect.promise(() => screen.findByRole('link', { name: 'Project One' }));
    yield* Effect.promise(() => user.pointer({ keys: '[MouseLeft>]', target: link }));
    expect(document.activeElement).toBe(input);
    expect(link.getAttribute('href')).toBe('/en/resources/projects.core/projects.project/project-1');
    yield* Effect.promise(() => user.pointer('[/MouseLeft]'));
  }).pipe(Effect.provide(bff.browser));
});

it.live('logout clears the authenticated composition together', () => {
  const bff = switchingBff();
  return Effect.gen(function* logoutClearsTheAuthenticatedCompositionTogether() {
    const user = userEvent.setup();
    const { navigations, runs } = yield* renderHome(authenticatedModel());
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: 'Ada Lovelace' })));
    const logoutItem = yield* Effect.promise(() => screen.findByRole('menuitem', { name: 'Logout' }));
    // Happy DOM has no layout. Give pointer movement distinct coordinates so
    // the menu can distinguish it from virtual focus after a prior selection.
    yield* Effect.promise(() => user.pointer({ coords: { x: 10, y: 10 }, target: logoutItem }));
    yield* Effect.promise(() => user.click(logoutItem));
    yield* pageEffectsSettled(runs);
    // `toEqual` treats an absent body and an undefined one alike: sign-out sends none.
    expect(sent(bff, 'signOut')).toEqual([{ acceptLanguage: 'en' }]);
    expect(navigations).toHaveBeenCalledWith(expect.objectContaining({ reloadDocument: true, to: '/en/login' }));
  }).pipe(Effect.provide(bff.browser));
});

const tenantAuthenticationRequired = Schema.decodeUnknownSync(TenantAuthenticationRequiredProblemSchema)({
  _tag: 'TenantAuthenticationRequiredProblem',
  detail: 'The tenant session expired.',
  status: 401,
  title: 'Tenant authentication required',
  type: 'https://ontos.dev/problems/tenant-authentication-required',
});
const tenantAccessForbidden = Schema.decodeUnknownSync(TenantAccessForbiddenProblemSchema)({
  _tag: 'TenantAccessForbiddenProblem',
  detail: 'The principal cannot use this tenant.',
  status: 403,
  title: 'Tenant access forbidden',
  type: 'https://ontos.dev/problems/tenant-access-forbidden',
});
const legalEntityAccessForbidden = Schema.decodeUnknownSync(LegalEntityAccessForbiddenProblemSchema)({
  _tag: 'LegalEntityAccessForbiddenProblem',
  detail: 'The principal cannot use this legal entity.',
  status: 403,
  title: 'Legal entity access forbidden',
  type: 'https://ontos.dev/problems/legal-entity-access-forbidden',
});

interface SwitchFailureCase {
  readonly comboboxName: string;
  readonly endpoint: 'switchLegalEntity' | 'switchTenant';
  readonly failedText: string;
  readonly name: string;
  readonly optionName: string;
  readonly pendingText: string;
  readonly reloads: boolean;
  readonly script: ShellBffScript;
}

const switchFailureCases: SwitchFailureCase[] = [
  {
    comboboxName: 'Current tenant',
    endpoint: 'switchTenant',
    failedText: 'Tenant switching failed',
    name: 'a forbidden tenant switch',
    optionName: 'Zeta tenant',
    pendingText: 'Switching tenant',
    reloads: false,
    script: { switchTenant: () => Effect.fail(tenantAccessForbidden) },
  },
  {
    comboboxName: 'Current legal entity',
    endpoint: 'switchLegalEntity',
    failedText: 'Legal entity switching failed',
    name: 'a forbidden legal-entity switch',
    optionName: 'Beta company',
    pendingText: 'Switching legal entity',
    reloads: false,
    script: { switchLegalEntity: () => Effect.fail(legalEntityAccessForbidden) },
  },
  {
    comboboxName: 'Current tenant',
    endpoint: 'switchTenant',
    failedText: 'Tenant switching failed',
    name: 'an unauthenticated tenant switch',
    optionName: 'Zeta tenant',
    pendingText: 'Switching tenant',
    reloads: true,
    script: { switchTenant: () => Effect.fail(tenantAuthenticationRequired) },
  },
  {
    comboboxName: 'Current legal entity',
    endpoint: 'switchLegalEntity',
    failedText: 'Legal entity switching failed',
    name: 'an unauthenticated legal-entity switch',
    optionName: 'Beta company',
    pendingText: 'Switching legal entity',
    reloads: true,
    script: { switchLegalEntity: () => Effect.fail(tenantAuthenticationRequired) },
  },
];

it.live.each(switchFailureCases)(
  'settles $name into its own selector without leaving it pending',
  ({ comboboxName, endpoint, failedText, optionName, pendingText, reloads, script }) => {
    const bff = switchingBff(script);
    return Effect.gen(function* settlesTheSwitchFailureIntoItsOwnSelector() {
      const user = userEvent.setup();
      const { navigations, runs } = yield* renderHome(authenticatedModel());

      yield* Effect.promise(() => user.click(screen.getByRole('combobox', { name: comboboxName })));
      const option = yield* Effect.promise(() => screen.findByRole('option', { name: optionName }));
      yield* Effect.promise(() => user.click(option));
      yield* pageEffectsSettled(runs);
      expect(sent(bff, endpoint)).toHaveLength(1);

      if (reloads) {
        expect(navigations).toHaveBeenCalledWith(expect.objectContaining({ reloadDocument: true, to: '.' }));
        yield* Effect.promise(() => waitFor(() => expect(screen.queryByText(pendingText)).toBeNull()));
        expect(screen.queryByText(failedText)).toBeNull();
      } else {
        yield* Effect.promise(() => waitFor(() => expect(screen.getByText(failedText)).toBeTruthy()));
        expect(navigations).not.toHaveBeenCalled();
        expect(screen.queryByText(pendingText)).toBeNull();
      }

      expect(screen.getByRole('combobox', { name: comboboxName }).hasAttribute('disabled')).toBe(false);
    }).pipe(Effect.provide(bff.browser));
  },
);

it.effect('shows distinct localized links for two authorized Delivery pages in the same module', () =>
  Effect.gen(function* deliveryNavigation() {
    const home = authenticatedModel();
    if (home.state !== 'authenticated' || home.navigation.state !== 'available') {
      yield* Effect.die('expected an authenticated home');
      return;
    }
    const items = ['tariffs', 'diagnostics'].map((page) => ({
      appId: Schema.decodeUnknownSync(AppIdSchema)('delivery'),
      enabled: true,
      entrypointKey: Schema.decodeUnknownSync(EntrypointKeySchema)(`commerce.delivery.page.${page}`),
      groupKey: navigationGroupKey,
      href: `/delivery/${page}`,
      label: 'Delivery',
      moduleId: Schema.decodeUnknownSync(ModuleIdSchema)('commerce.delivery'),
      order: 100,
      state: 'active' as const,
      unavailable: false,
      writable: true,
    }));
    const model: HomePageModel = { ...home, navigation: { ...home.navigation, items } };
    const router = makeShellRouter({ page: { component: ShellHome, loaderData: () => model, path: '/' }, url: '/cs/' });
    yield* renderShellRoute(router, shellLocaleCopy('cs'));
    expect(screen.getByRole('link', { name: 'Tarify dopravy' }).getAttribute('href')).toBe('/cs/delivery/tariffs');
    expect(screen.getByRole('link', { name: 'Diagnostika dopravy' }).getAttribute('href')).toBe(
      '/cs/delivery/diagnostics',
    );
  }),
);
