import { getDocumentCompositionRevision } from '@app/shared-contracts';
import { browserNetwork, networkIdle } from '@app/shared-contracts/testing/http-double';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Deferred, Effect, Layer, Queue, Schema } from 'effect';
import { afterEach, expect, it, rstest } from 'effect-rstest';

import {
  AppIdSchema,
  EntrypointKeySchema,
  GroupKeySchema,
  LegalEntityAccessForbiddenProblemSchema,
  LegalEntityIdSchema,
  ModuleIdSchema,
  PrincipalIdSchema,
  ResolvedModuleTargetSchema,
  ResourceIdSchema,
  OntosSearchSuggestionsResponseSchema,
  SignOutResponseSchema,
  SwitchLegalEntityResponseSchema,
  SwitchTenantResponseSchema,
  SwitchToTenantContextResponseSchema,
  TenantAccessForbiddenProblemSchema,
  TenantAuthenticationRequiredProblemSchema,
  TenantIdSchema,
} from '../../../../shared/browser-api.ts';
import type { ModulePageProps } from '@app/shared-contracts/page-data';
import type { OntosSearchSuggestionsResponse, ResolvedModuleTarget } from '../../../../shared/browser-api.ts';
import type { AuthenticatedHomePageModel, HomePageModel } from '../../../../src/routes/[lang]/home-page-model.ts';
import { businessShellTheme } from '../../../../src/routes/tenant-theme.ts';
import { useSearchSuggestions } from '../../../../src/routes/use-search-suggestions.ts';
import ShellHome from '../../../../src/routes/[lang]/page.tsx';
import { registerSessionScopedReset } from '../../../../src/routes/session-scope.ts';
import { makeShellBff } from '../../../support/shell-bff-double.ts';
import type { ShellBffEndpoint, ShellBffScript } from '../../../support/shell-bff-double.ts';
import { shellTestCopy } from '../../../support/shell-i18n.tsx';
import type { ShellLanguage } from '../../../support/shell-i18n.tsx';
import { makeShellRouter, renderShellRoute } from '../../../support/shell-router.tsx';
import { assetHost, makeFederationHost } from '../modules/federation-host.ts';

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
  'shell.dashboard.apps.label': 'App',
  'shell.dashboard.brand': 'OntOS',
  'shell.dashboard.contextSwitch.label': 'Tenant and company',
  'shell.dashboard.header.label': 'Dashboard header',
  'shell.dashboard.home.noAreas': 'You have not been assigned a role yet — ask your company administrator.',
  'shell.dashboard.home.title': 'Home',
  'shell.dashboard.legalEntity.accessBlocked': 'No legal entity is available for this account.',
  'shell.dashboard.legalEntity.accessibleLabel': 'Current legal entity',
  'shell.dashboard.legalEntity.failed': 'Legal entity switching failed',
  'shell.dashboard.legalEntity.pending': 'Switching legal entity',
  'shell.dashboard.legalEntity.tenantContext': 'Organization (no company)',
  'shell.dashboard.legalEntity.tenantContextActive': 'Organization scope is active',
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
  'shell.search.archived': 'Archived',
  'shell.search.clear': 'Clear search',
  'shell.search.groups.counterparty': 'Customers and suppliers',
  'shell.search.groups.party': 'Contacts',
  'shell.search.label': 'Search',
  'shell.search.placeholder': 'Search customers and suppliers…',
  'shell.search.roles.CUSTOMER': 'Customer',
  'shell.search.suggestions.all': 'Show all results',
  'shell.search.suggestions.label': 'Search suggestions',
  'shell.search.suggestions.loading': 'Searching…',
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

const authenticatedModel = (options?: { readonly moduleEnabled?: boolean }): AuthenticatedHomePageModel => ({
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
    deniedAppIds: [],
    items: [
      {
        appId: inventoryAppId,
        enabled: options?.moduleEnabled ?? true,
        entrypointKey: Schema.decodeUnknownSync(EntrypointKeySchema)('inventory.stock.page.records'),
        groupKey: navigationGroupKey,
        href: '/modules/inventory.stock',
        icon: 'icon-[mdi--warehouse]',
        label: { cs: 'Sklad', en: 'Inventory' },
        moduleId: inventoryModuleId,
        order: 10,
        state: 'read_only',
        unavailable: false,
        writable: false,
      },
    ],
    moduleIds: [inventoryModuleId],
    search: true,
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

const emptyRouteComponent = () => null;

/**
 * The localised home route of a real router, loading whatever model the holder carries. Changing
 * the holder and calling `router.invalidate()` re-renders the page with the new loader data.
 */
const renderHome = (model: HomePageModel, language: ShellLanguage = 'en') =>
  Effect.gen(function* renderHomeRoute() {
    const holder = { current: model };
    // The dashboard's idle preload renders each route component of the menu and Home once in a detached root,
    // where it fails without route context. Under `act` React rethrows that expected failure, so Home renders from
    // the root route here and its own route keeps an empty component; it still reads the route's loader data.
    const router = makeShellRouter({
      page: { component: emptyRouteComponent, loaderData: () => holder.current, path: '/' },
      root: ShellHome,
      url: `/${language}/`,
    });
    // A full document reload leaves the page; the test records that it was asked for, in order.
    const navigated = yield* Queue.unbounded<unknown>();
    const navigations = rstest.spyOn(router, 'navigate').mockImplementation((options) => {
      Queue.offerUnsafe(navigated, options);
      return Promise.resolve();
    });
    const view = yield* renderShellRoute(router, shellTestCopy(language, copy));
    /** Resolves with the next navigation the page asked for: a switch or sign-out has its answer by then. */
    const nextNavigation = Queue.take(navigated);
    return { holder, navigations, nextNavigation, router, view };
  });

/** Resets of this document's session scope, counted through the same registry the Shell's caches reset through. */
const sessionResets = { count: 0 };
registerSessionScopedReset(
  Effect.sync(() => {
    sessionResets.count += 1;
  }),
);
const sessionAnnouncementKey = 'ontos.session-scope.v1';

/** From now on: how often this document forgot its session scope, and whether the other documents were told. */
const sessionBoundary = () => {
  const resetsBefore = sessionResets.count;
  const announcementBefore = globalThis.localStorage.getItem(sessionAnnouncementKey);
  return () => ({
    announced: globalThis.localStorage.getItem(sessionAnnouncementKey) !== announcementBefore,
    resets: sessionResets.count - resetsBefore,
  });
};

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
    switchToTenantContext: () =>
      Effect.succeed(Schema.decodeUnknownSync(SwitchToTenantContextResponseSchema)({ selectedContext: 'tenant' })),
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

it.effect('an anonymous dashboard goes straight to sign-in instead of a bare login button', () =>
  Effect.gen(function* anonymousGoesToSignIn() {
    const { navigations } = yield* renderHome({ state: 'anonymous' });
    expect(navigations).toHaveBeenCalledWith({ href: '/en/login', replace: true });
    expect(screen.getByRole('link', { name: 'Login' }).getAttribute('href')).toBe('/en/login');
  }),
);

it.effect('a dead session on the dashboard goes to Czech sign-in with the reason', () =>
  Effect.gen(function* deadSessionGoesToCzechSignIn() {
    const { navigations } = yield* renderHome({ reason: 'account_forbidden', state: 'anonymous' }, 'cs');
    expect(navigations).toHaveBeenCalledWith({ href: '/cs/login?reason=account_forbidden', replace: true });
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
    for (const affordance of screen.queryAllByRole('link', { name: /^Inventory/u })) {
      expect(affordance.getAttribute('aria-disabled')).toBe('true');
      expect(affordance.hasAttribute('href')).toBe(false);
    }
    expect(screen.getAllByText('Inventory').length).toBeGreaterThan(0);
    expect(document.querySelector('a[href="/en/modules/inventory.stock"]')).toBeNull();
  }),
);

const contextSwitch = () => screen.getByRole('button', { name: /^Tenant and company/u });
/** Opens the tenant and company switcher of the breadcrumb and picks one of its choices. */
const switchContext = (
  user: ReturnType<typeof userEvent.setup>,
  choice: { readonly name: string; readonly role: 'button' | 'option' },
) =>
  Effect.promise(async () => {
    await user.click(contextSwitch());
    const panel = within(await screen.findByRole('dialog', { name: 'Tenant and company' }));
    await user.click(panel.getByRole(choice.role, { name: new RegExp(RegExp.escape(choice.name), 'u') }));
  });

it.effect('authenticated home renders server-composed navigation and selected legal context', () =>
  Effect.gen(function* authenticatedHome() {
    yield* renderHome(authenticatedModel());
    expect(screen.getByRole('link', { name: /^Inventory/u }).getAttribute('href')).toBe('/en/modules/inventory.stock');
    expect(screen.getByText('Read only')).toBeTruthy();
    expect(screen.getAllByText('Alpha company').length).toBeGreaterThan(0);
    expect(screen.queryByText(legalEntityId1)).toBeNull();
    expect(screen.queryByText(tenantId1)).toBeNull();
    expect(screen.queryByText('inventory.stock')).toBeNull();
  }),
);

it.live('successful tenant switch performs a full document reload', () => {
  const bff = switchingBff();
  return Effect.gen(function* successfulTenantSwitchPerformsAFull() {
    const user = userEvent.setup();
    const { nextNavigation } = yield* renderHome(authenticatedModel());
    const boundary = sessionBoundary();
    yield* switchContext(user, { name: 'Zeta tenant', role: 'button' });
    expect(yield* nextNavigation).toEqual({ reloadDocument: true, to: '.' });
    yield* networkIdle;
    expect(sent(bff, 'switchTenant')).toEqual([{ acceptLanguage: 'en', body: { tenantId: tenantId2 } }]);
    expect(boundary()).toEqual({ announced: true, resets: 1 });
  }).pipe(Effect.provide(bff.browser));
});

it.live('successful legal-entity switch performs a full document reload', () => {
  const bff = switchingBff();
  return Effect.gen(function* successfulLegalEntitySwitchPerformsA() {
    const user = userEvent.setup();
    const { nextNavigation } = yield* renderHome(authenticatedModel());
    const boundary = sessionBoundary();
    yield* switchContext(user, { name: 'Beta company', role: 'option' });
    expect(yield* nextNavigation).toEqual({ reloadDocument: true, to: '.' });
    yield* networkIdle;
    expect(sent(bff, 'switchLegalEntity')).toEqual([{ acceptLanguage: 'en', body: { legalEntityId: legalEntityId2 } }]);
    expect(boundary()).toEqual({ announced: true, resets: 1 });
  }).pipe(Effect.provide(bff.browser));
});

it.effect('offers no header search to a person the composition does not admit to it', () =>
  Effect.gen(function* noSearchWithoutTheRight() {
    const model = authenticatedModel();
    const { navigation } = model;
    yield* renderHome({
      ...model,
      navigation:
        navigation.state === 'available'
          ? {
              deniedAppIds: navigation.deniedAppIds,
              items: navigation.items,
              moduleIds: navigation.moduleIds,
              state: 'available',
              unavailableDeployments: navigation.unavailableDeployments,
            }
          : navigation,
    });
    const header = screen.getByRole('banner', { name: 'Dashboard header' });
    expect(within(header).queryByRole('searchbox')).toBeNull();
  }),
);

it.live('top-bar search submits on Enter to the localized Shell search route', () =>
  Effect.gen(function* topBarSearchSubmitsOnEnter() {
    const user = userEvent.setup();
    const { navigations } = yield* renderHome(authenticatedModel());
    const header = screen.getByRole('banner', { name: 'Dashboard header' });
    const searchbox = within(header).getByRole('searchbox', { name: 'Search' });
    expect(searchbox.getAttribute('placeholder')).toBe('Search customers and suppliers…');
    expect(
      within(screen.getByRole('complementary', { name: 'Dashboard sidebar' })).queryByRole('searchbox'),
    ).toBeNull();
    yield* Effect.promise(() => user.type(searchbox, 'Unit 1{Enter}'));
    expect(navigations).toHaveBeenCalledWith({ to: '/en/search?q=Unit%201' });
  }),
);

const partyRef = {
  moduleId: 'party.registry',
  resourceId: '00000000-0000-4000-8000-000000000301',
  resourceType: 'party.registry.party',
};
const counterpartyRef = {
  ...partyRef,
  resourceId: '00000000-0000-4000-8000-000000000302',
  resourceType: 'party.registry.counterparty',
};
const suggestionsAnswer = Schema.decodeUnknownSync(OntosSearchSuggestionsResponseSchema)({
  suggestions: [
    { kind: 'resource', opens: { kind: 'record-view' }, ref: counterpartyRef, title: 'Jana Dvořáková' },
    { kind: 'resource', opens: { kind: 'record-view' }, ref: partyRef, title: 'Dvořák Stavby' },
  ],
});

/** An answer for an earlier keystroke's text: one contact of its own, so it would be visible if it were applied. */
const earlierAnswer = (title: string) =>
  Schema.decodeUnknownSync(OntosSearchSuggestionsResponseSchema)({
    suggestions: [
      {
        kind: 'resource',
        opens: { kind: 'record-view' },
        ref: { ...partyRef, resourceId: '00000000-0000-4000-8000-000000000304' },
        title,
      },
    ],
  });

/** A typeahead read the BFF receives and then holds open until the test releases its answer. */
const heldSuggestions = Effect.gen(function* makeHeldSuggestions() {
  const received = yield* Deferred.make<boolean>();
  const release = yield* Deferred.make<OntosSearchSuggestionsResponse>();
  const answered = yield* Deferred.make<boolean>();
  const answer = Deferred.succeed(received, true).pipe(
    Effect.andThen(Deferred.await(release)),
    Effect.tap(() => Deferred.succeed(answered, true)),
  );
  return { answer, answered, received, release };
});

it.live('top-bar typeahead searches each typed text, shows only the latest answer and moves by keyboard', () =>
  Effect.gen(function* topBarTypeahead() {
    const dv = yield* heldSuggestions;
    const dvo = yield* heldSuggestions;
    const held = new Map([
      ['dv', dv.answer],
      ['dvo', dvo.answer],
    ]);
    const bff = switchingBff({
      suggestions: ({ query }) => held.get(query) ?? Effect.succeed(suggestionsAnswer),
    });
    yield* Effect.gen(function* typeAndRead() {
      const user = userEvent.setup();
      yield* renderHome(authenticatedModel());
      const searchbox = screen.getByRole('searchbox', { name: 'Search' });
      // Every change searches at once, so each keystroke's search reaches the BFF before the next key is pressed.
      yield* Effect.promise(() => user.type(searchbox, 'dv'));
      yield* Deferred.await(dv.received);
      yield* Effect.promise(() => user.keyboard('o'));
      yield* Deferred.await(dvo.received);
      yield* Effect.promise(() => user.keyboard('r'));
      // A module the navigation does not name is headed by its id.
      const party = yield* Effect.promise(() => screen.findByRole('list', { name: 'party.registry' }));
      const customer = within(party).getByRole('link', { name: 'Jana Dvořáková' });

      // The answers for the earlier texts arrive only now, after the answer for the final text is on screen.
      yield* Deferred.succeed(dv.release, earlierAnswer('Answer for dv'));
      yield* Deferred.succeed(dvo.release, earlierAnswer('Answer for dvo'));
      yield* Deferred.await(dv.answered);
      yield* Deferred.await(dvo.answered);
      // Both late answers have travelled back to the page, and anything sent after them has reached the BFF.
      yield* networkIdle;
      expect(sent(bff, 'suggestions').map(({ body }) => body)).toEqual([
        { compositionRevision, purpose: 'suggestions', query: 'dv' },
        { compositionRevision, purpose: 'suggestions', query: 'dvo' },
        { compositionRevision, purpose: 'suggestions', query: 'dvor' },
      ]);
      expect(
        within(screen.getByRole('list', { name: 'party.registry' }))
          .getAllByRole('link')
          .map(({ textContent }) => textContent),
      ).toEqual(['Jana Dvořáková', 'Dvořák Stavby']);
      expect(screen.queryByText(/Answer for dv/u)).toBeNull();

      yield* Effect.promise(() => user.keyboard('{ArrowDown}'));
      expect(document.activeElement).toBe(customer);
      yield* Effect.promise(() => user.keyboard('{ArrowDown}{ArrowDown}'));
      expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search' }));
      yield* Effect.promise(() => user.keyboard('{Escape}'));
      expect(screen.queryByRole('list', { name: 'party.registry' })).toBeNull();
    }).pipe(Effect.provide(bff.browser));
  }),
);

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
    const input = screen.getByRole('searchbox', { name: 'Search' });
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
  return Effect.gen(function* suggestionContextSwitch() {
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

it.live('"/" focuses the top-bar search outside text fields', () =>
  Effect.gen(function* slashFocusesTopBarSearch() {
    const user = userEvent.setup();
    yield* renderHome(authenticatedModel());
    yield* Effect.promise(() => user.keyboard('/'));
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search' }));
  }),
);

it.live('logout clears the authenticated composition together', () => {
  const bff = switchingBff();
  return Effect.gen(function* logoutClearsTheAuthenticatedCompositionTogether() {
    const user = userEvent.setup();
    const { nextNavigation } = yield* renderHome(authenticatedModel());
    const boundary = sessionBoundary();
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: 'Ada Lovelace' })));
    const logoutItem = yield* Effect.promise(() => screen.findByRole('menuitem', { name: 'Logout' }));
    // Happy DOM has no layout. Give pointer movement distinct coordinates so
    // the menu can distinguish it from virtual focus after a prior selection.
    yield* Effect.promise(() => user.pointer({ coords: { x: 10, y: 10 }, target: logoutItem }));
    yield* Effect.promise(() => user.click(logoutItem));
    expect(yield* nextNavigation).toEqual({ reloadDocument: true, to: '/en/login' });
    yield* networkIdle;
    // `toEqual` treats an absent body and an undefined one alike: sign-out sends none.
    expect(sent(bff, 'signOut')).toEqual([{ acceptLanguage: 'en' }]);
    expect(boundary()).toEqual({ announced: true, resets: 1 });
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
  readonly choice: { readonly name: string; readonly role: 'button' | 'option' };
  readonly endpoint: 'switchLegalEntity' | 'switchTenant';
  readonly failedText: string;
  readonly name: string;
  readonly pendingText: string;
  readonly reloads: boolean;
  readonly script: ShellBffScript;
}

const switchFailureCases: SwitchFailureCase[] = [
  {
    choice: { name: 'Zeta tenant', role: 'button' },
    endpoint: 'switchTenant',
    failedText: 'Tenant switching failed',
    name: 'a forbidden tenant switch',
    pendingText: 'Switching tenant',
    reloads: false,
    script: { switchTenant: () => Effect.fail(tenantAccessForbidden) },
  },
  {
    choice: { name: 'Beta company', role: 'option' },
    endpoint: 'switchLegalEntity',
    failedText: 'Legal entity switching failed',
    name: 'a forbidden legal-entity switch',
    pendingText: 'Switching legal entity',
    reloads: false,
    script: { switchLegalEntity: () => Effect.fail(legalEntityAccessForbidden) },
  },
  {
    choice: { name: 'Zeta tenant', role: 'button' },
    endpoint: 'switchTenant',
    failedText: 'Tenant switching failed',
    name: 'an unauthenticated tenant switch',
    pendingText: 'Switching tenant',
    reloads: true,
    script: { switchTenant: () => Effect.fail(tenantAuthenticationRequired) },
  },
  {
    choice: { name: 'Beta company', role: 'option' },
    endpoint: 'switchLegalEntity',
    failedText: 'Legal entity switching failed',
    name: 'an unauthenticated legal-entity switch',
    pendingText: 'Switching legal entity',
    reloads: true,
    script: { switchLegalEntity: () => Effect.fail(tenantAuthenticationRequired) },
  },
];

it.live.each(switchFailureCases)(
  'settles $name in the switcher without leaving it pending',
  ({ choice, endpoint, failedText, pendingText, reloads, script }) => {
    const bff = switchingBff(script);
    return Effect.gen(function* settlesTheSwitchFailure() {
      const user = userEvent.setup();
      const { navigations, nextNavigation } = yield* renderHome(authenticatedModel());
      const boundary = sessionBoundary();

      yield* switchContext(user, choice);
      if (reloads) {
        expect(yield* nextNavigation).toEqual({ reloadDocument: true, to: '.' });
      } else {
        yield* Effect.promise(() => screen.findAllByText(failedText));
      }
      // The switch is over once it no longer shows as pending: that is its last step.
      yield* Effect.promise(() => waitFor(() => expect(screen.queryByText(pendingText)).toBeNull()));
      yield* networkIdle;
      expect(sent(bff, endpoint)).toHaveLength(1);
      // A refused switch keeps the session; an expired one ends it before the reload.
      expect(boundary()).toEqual({ announced: reloads, resets: reloads ? 1 : 0 });

      if (reloads) {
        expect(screen.queryByText(failedText)).toBeNull();
      } else {
        expect(navigations).not.toHaveBeenCalled();
      }

      // The same choice can be tried again.
      yield* Effect.promise(() => user.click(contextSwitch()));
      const retry = yield* Effect.promise(() =>
        screen.findByRole(choice.role, { name: new RegExp(RegExp.escape(choice.name), 'u') }),
      );
      expect(retry.hasAttribute('disabled') || retry.getAttribute('aria-disabled') === 'true').toBe(false);
    }).pipe(Effect.provide(bff.browser));
  },
);

it.effect('keeps an admitted company selectable with a clear empty state when no role grants an area', () =>
  Effect.gen(function* admittedCompanyWithoutAreas() {
    yield* renderHome({
      ...authenticatedModel(),
      homeContribution: { state: 'forbidden' },
      navigation: {
        deniedAppIds: [],
        items: [],
        moduleIds: [],
        state: 'available',
        unavailableDeployments: [],
      },
    });
    expect(contextSwitch().textContent).toContain('Alpha company');
    expect(screen.getByText('You have not been assigned a role yet — ask your company administrator.')).toBeDefined();
    expect(screen.queryByText('No legal entity is available for this account.')).toBeNull();
  }),
);

it.live('does not load an owner Home component for forbidden or unavailable Home targets', () =>
  Effect.gen(function* noOwnerForClosedHome() {
    const fx = yield* makeFederationHost({
      answer: () => Effect.fail(new Error('No Home component may be requested')),
      refusedRemotes: [],
    });
    const { holder, router } = yield* renderHome({ ...authenticatedModel(), homeContribution: { state: 'forbidden' } });
    holder.current = { ...authenticatedModel(), homeContribution: { state: 'unavailable' } };
    yield* Effect.promise(() => router.invalidate());
    // An owner load the page started would be on the network (its manifest) until it settled.
    yield* networkIdle;
    expect(fx.registered).toEqual([]);
    expect(fx.requests).toEqual([]);
  }),
);

const homeTargetFixture = (fields: {
  readonly appId: string;
  readonly componentKey: string;
  readonly entrypointKey: string;
  readonly expose: string;
  readonly manifestUrl: string;
  readonly moduleId: string;
  readonly remoteName: string;
  readonly writable: boolean;
}): ResolvedModuleTarget =>
  Schema.decodeUnknownSync(ResolvedModuleTargetSchema)({
    appId: fields.appId,
    componentKey: fields.componentKey,
    compositionRevision,
    entrypointKey: fields.entrypointKey,
    federation: {
      expose: fields.expose,
      manifest: { sha256: '3'.repeat(64), url: fields.manifestUrl },
      remoteName: fields.remoteName,
    },
    moduleId: fields.moduleId,
    routeParameters: {},
    writable: fields.writable,
  });

/** The owner's Home component: it shows the trusted context and the target the Shell handed it. */
const OwnerHome = ({ context, routeParams, target }: ModulePageProps & { readonly target: ResolvedModuleTarget }) => (
  <p>{`${target.componentKey}|${context?.displayName ?? 'no context'}|${context?.legalEntityId ?? 'no company'}|${Object.keys(routeParams).length}`}</p>
);

const homeTargets = [
  homeTargetFixture({
    appId: 'sales-insights',
    componentKey: 'demo.sales-insights.crm-dashboard',
    entrypointKey: 'demo.sales-insights.component.crm-dashboard',
    expose: './CrmDashboard',
    manifestUrl: 'https://sales.example.test/mf-manifest.json',
    moduleId: 'demo.sales-insights',
    remoteName: 'verticalSalesInsights',
    writable: true,
  }),
  homeTargetFixture({
    appId: 'inventory-app',
    componentKey: 'inventory.stock.home',
    entrypointKey: 'inventory.stock.component.home',
    expose: './Home',
    manifestUrl: 'https://inventory.example.test/mf-manifest.json',
    moduleId: 'inventory.stock',
    remoteName: 'verticalInventory',
    writable: false,
  }),
];

it.live.each(homeTargets)(
  'hands only the document-admitted Home target $componentKey and trusted context to its owner',
  (target) =>
    Effect.gen(function* admittedHomeTarget() {
      const fx = yield* makeFederationHost({
        answer: () => Effect.succeed({ default: OwnerHome }),
        refusedRemotes: [],
      });
      yield* renderHome({ ...authenticatedModel(), homeContribution: { state: 'ready', target } });
      // The SDK settled the first exposed module it asked for, and nothing it started is still on the network.
      yield* fx.settled(yield* fx.nextRequest);
      yield* networkIdle;
      const rendered = yield* Effect.promise(() =>
        screen.findByText(`${target.componentKey}|Ada Lovelace|${legalEntityId1}|0`),
      );
      expect(rendered).toBeTruthy();
      // The admitted target is loaded as it is: no other remote, no other exposed module.
      expect(fx.registered).toEqual([{ entry: target.federation.manifest.url, name: target.federation.remoteName }]);
      expect(fx.requests).toEqual([`${target.federation.remoteName}/${target.federation.expose.slice(2)}`]);
    }),
);

/** A Home target with a remote of its own: the SDK keeps each remote it loaded for the whole document. */
const firstRenderTarget = homeTargetFixture({
  appId: 'sales-insights',
  componentKey: 'demo.sales-insights.first-render',
  entrypointKey: 'demo.sales-insights.component.first-render',
  expose: './FirstRender',
  manifestUrl: 'https://first-render.example.test/mf-manifest.json',
  moduleId: 'demo.sales-insights',
  remoteName: 'verticalFirstRender',
  writable: true,
});

it.live('uses the document-admitted Home target in its first render without resolving it again', () => {
  // The BFF would answer a resolution at once, so one the page sent is recorded before the owner settles.
  const bff = switchingBff({ resolveModuleTarget: () => Effect.succeed(firstRenderTarget) });
  return Effect.gen(function* admittedHomeTargetNotResolvedAgain() {
    const target = firstRenderTarget;
    const fx = yield* makeFederationHost({ answer: () => Effect.succeed({ default: OwnerHome }), refusedRemotes: [] });
    // The BFF and the remotes' asset host answer on one network, so a resolution the page sent reaches the BFF.
    yield* Layer.build(browserNetwork(bff.application, assetHost));
    yield* renderHome({ ...authenticatedModel(), homeContribution: { state: 'ready', target } });
    yield* fx.settled(yield* fx.nextRequest);
    yield* networkIdle;
    expect(screen.getByText(`${target.componentKey}|Ada Lovelace|${legalEntityId1}|0`)).toBeTruthy();
    expect([...sent(bff, 'resolveModuleTarget'), ...sent(bff, 'resolveModuleTargets')]).toEqual([]);
  });
});

const tenantScopeLegalEntities: AuthenticatedHomePageModel['legalEntities'] = {
  items: [
    { legalEntityId: legalEntityId1, legalName: 'Alpha company' },
    { legalEntityId: legalEntityId2, legalName: 'Beta company' },
  ],
  state: 'available',
  tenantContextAvailable: true,
};

it.live('offers explicit tenant scope only when admitted and reloads after selection', () => {
  const bff = switchingBff();
  return Effect.gen(function* selectTenantScope() {
    const model = authenticatedModel();
    const user = userEvent.setup();
    const { nextNavigation } = yield* renderHome({
      ...model,
      legalEntities: tenantScopeLegalEntities,
    });
    const boundary = sessionBoundary();
    yield* switchContext(user, { name: 'Organization (no company)', role: 'option' });
    expect(yield* nextNavigation).toEqual({ reloadDocument: true, to: '.' });
    yield* networkIdle;
    expect(sent(bff, 'switchToTenantContext')).toEqual([{ acceptLanguage: 'en' }]);
    expect(sent(bff, 'switchLegalEntity')).toEqual([]);
    expect(boundary()).toEqual({ announced: true, resets: 1 });
  }).pipe(Effect.provide(bff.browser));
});

it.live('does not expose tenant scope from company access alone', () =>
  Effect.gen(function* companyOnlyScope() {
    const user = userEvent.setup();
    yield* renderHome(authenticatedModel());
    yield* Effect.promise(() => user.click(contextSwitch()));
    yield* Effect.promise(() => screen.findByRole('option', { name: /Alpha company/u }));
    expect(screen.queryByRole('option', { name: /no company/u })).toBeNull();
  }),
);

it.effect('renders persisted tenant scope without a selected company', () =>
  Effect.gen(function* persistedTenantScope() {
    const { selectedLegalEntityId: _selected, ...tenantModel } = authenticatedModel();
    yield* renderHome({
      ...tenantModel,
      contextState: 'tenant_authenticated',
      legalEntities: tenantScopeLegalEntities,
    });
    expect(contextSwitch().textContent).toContain('Organization (no company)');
    expect(screen.getByText('Organization scope is active')).toBeDefined();
  }),
);
