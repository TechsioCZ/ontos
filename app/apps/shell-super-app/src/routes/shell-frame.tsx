import { CardChoiceField, FormBuilder, FormReact, FormRoot, useAtomSet } from '@app/core-runtime/ui/form';
import { Helmet } from '@modern-js/runtime/head';
import { Link as LocalizedLink, useLocalizedPaths, useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useNavigate, useRouter, useRouterState } from '@modern-js/plugin-tanstack/runtime';
import { ActionIcon } from '@techsio/ui-kit/atoms/action-icon';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Icon } from '@techsio/ui-kit/atoms/icon';
import type { IconType } from '@techsio/ui-kit/atoms/icon';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Tooltip } from '@techsio/ui-kit/atoms/tooltip';
import { Breadcrumb } from '@techsio/ui-kit/molecules/breadcrumb';
import { Menu } from '@techsio/ui-kit/molecules/menu';
import type { MenuItem } from '@techsio/ui-kit/molecules/menu';
import { VerticalNavigation } from '@techsio/ui-kit/molecules/vertical-navigation';
import { useDocumentTitle } from '@app/admin-ui';
import { Header } from '@techsio/ui-kit/organisms/header';
import { Sidebar } from '@techsio/ui-kit/organisms/sidebar';
import type { SidebarExpandedChangeDetails, SidebarSide } from '@techsio/ui-kit/organisms/sidebar';
import { useAppTheme } from '@techsio/ui-kit/theme/theme-provider';
import { useContext, useEffect, useEffectEvent, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { Effect, Fiber, Schema } from 'effect';
import { constVoid } from 'effect/Function';

import { browserAtomRuntime, browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { prepareCanonicalTargets } from './[lang]/modules/[moduleId]/module-page-model.ts';
import { withoutRecordedPageReads } from './browser-request-cache.ts';
import { staffRoutePreloads } from './route-preload-scheduler.ts';
import type { RoutePreloadPriority } from './route-preload-scheduler.ts';

import { AccessAdministrationPageSchema } from '../../shared/access-admin-api.ts';
import type { AccessAdministrationPage } from '../../shared/access-admin-api.ts';
import type { ShellLabel, ShellUnavailableDeployment } from '../../shared/browser-api.ts';
import { isModuleDestination } from '../../shared/shell-platform-navigation.ts';
import { useAccessAdministrationPages } from './access-administration-pages.ts';
import { DemoGuidePanel, DemoGuideToggleButton, demoGuidePageAttribute } from '../demo-guide/demo-guide-panel.tsx';
import { demoGuideFor } from '../demo-guide/demo-guide-registry.ts';
import { guideWidthCss, useDemoGuideOpen, useDemoGuideWidth } from '../demo-guide/demo-guide-store.ts';
import { navigationHrefFromPath, usePendingNavigationPath } from './use-pending-navigation.ts';
import { StaffRoutePreloadContext, useIdleRoutePreload } from './use-idle-route-preload.ts';
import { useHydratedMarker } from './use-hydrated.ts';
import { ShellContextSwitcher } from './shell-context-switcher.tsx';
import type { ShellContextSwitcherProps } from './shell-context-switcher.tsx';
import { rememberApp, useRecentApps } from './shell-recent-apps.ts';
import { ShellSearchBar } from './shell-search-bar.tsx';
import { useShellSearchSuggestions } from './shell-search-suggestions.ts';

interface DashboardAccount {
  readonly displayName: string;
  /** Sign-in e-mail; the demo guide marks steps whose persona is already signed in. */
  readonly email?: string;
  /** Trusted principal identity; absent only when the composition could not attest it. */
  readonly principalId?: string;
}

interface DashboardNavigationItem {
  /** Deployment of the destination; also the gateway audience of its module API. */
  readonly appId?: string;
  readonly enabled: boolean;
  readonly entrypointKey: string;
  /** Shell navigation section the module places the destination in. */
  readonly groupKey: string;
  readonly homeStart?: number | undefined;
  readonly href?: string;
  readonly icon: IconType;
  readonly label: ShellLabel;
  readonly moduleId: string;
  readonly state: 'active' | 'deprecated' | 'read_only';
  readonly unavailable: boolean;
}

interface DashboardTenantItem {
  readonly name: string;
  readonly tenantId: string;
}

interface DashboardLegalEntityItem {
  readonly legalEntityId: string;
  readonly legalName: string;
}

/** The icon each access administration page carries in the navigation, beside the module destinations. */
const accessAdministrationIcons = {
  approvals: 'icon-[mdi--clipboard-check-outline]',
  changes: 'icon-[mdi--bell-badge-outline]',
  people: 'icon-[mdi--account-multiple-outline]',
  roles: 'icon-[mdi--shield-account-outline]',
  why: 'icon-[mdi--help-circle-outline]',
} satisfies Record<AccessAdministrationPage, IconType>;

export interface AuthenticatedDashboardLayoutProps {
  readonly children: ReactNode;
  readonly compositionRevision?: string;
  readonly currentAccessPage?: AccessAdministrationPage;
  readonly currentEntrypointKey?: string;
  readonly currentLegalEntityId?: string;
  readonly currentModuleId?: string;
  readonly currentTenantId: string;
  readonly homeCurrent?: boolean;
  readonly identity: DashboardAccount;
  readonly legalEntityChoices: readonly DashboardLegalEntityItem[];
  readonly legalEntityState: 'available' | 'unavailable';
  readonly legalEntitySwitchFailed: boolean;
  readonly legalEntitySwitchPending: boolean;
  readonly logoutPending: boolean;
  readonly navigation: readonly DashboardNavigationItem[];
  readonly onLegalEntityChange: (legalEntityId: string) => void;
  readonly onLogout: () => void;
  readonly onSearch: (query: string) => void;
  readonly onTenantChange: (tenantId: string) => void;
  readonly onTenantContextChange?: (() => void) | undefined;
  /** The person may use the global search here; without it the header offers no search box and asks nothing. */
  readonly search?: boolean | undefined;
  readonly tenantChoices: readonly DashboardTenantItem[];
  readonly tenantContextActive?: boolean | undefined;
  readonly tenantContextAvailable?: boolean | undefined;
  readonly tenantState: 'available' | 'unavailable';
  readonly tenantSwitchFailed: boolean;
  readonly tenantSwitchPending: boolean;
  readonly title?: string;
  readonly unavailableDeployments: readonly ShellUnavailableDeployment[];
}

interface NavigationSection {
  readonly groupKey: string;
  readonly icon: IconType;
  /** Translation key below `shell.dashboard.navigation.groups`. */
  readonly key: string;
}

/**
 * Sidebar sections by functional area, in order. Modules place each destination in one by its navigation `groupKey`
 * and bring its label, icon and order; destinations of an unknown section are listed under „Další moduly“.
 */
export const navigationSections: readonly NavigationSection[] = [
  { groupKey: 'shell.navigation.real-estate', icon: 'icon-[mdi--home-city-outline]', key: 'realEstate' },
  { groupKey: 'shell.navigation.facility', icon: 'icon-[mdi--cog-transfer-outline]', key: 'facility' },
  { groupKey: 'shell.navigation.finance', icon: 'icon-[mdi--cash-multiple]', key: 'finance' },
  { groupKey: 'shell.navigation.sales', icon: 'icon-[mdi--handshake-outline]', key: 'sales' },
  { groupKey: 'shell.navigation.commerce', icon: 'icon-[mdi--storefront-outline]', key: 'commerce' },
  { groupKey: 'shell.navigation.team', icon: 'icon-[mdi--account-multiple-check-outline]', key: 'team' },
  { groupKey: 'shell.navigation.settings', icon: 'icon-[mdi--tune-variant]', key: 'settings' },
];

export interface ShellNavigationLink {
  readonly current: boolean;
  readonly enabled: boolean;
  /** Rank as the place to begin on Home (lower first); absent when the destination is no starting point. */
  readonly homeStart?: number | undefined;
  readonly href: string | null;
  readonly icon: IconType;
  readonly key: string;
  readonly label: string;
  /** Typed reason text when the destination cannot be opened. */
  readonly notice: string | null;
  readonly state: DashboardNavigationItem['state'];
}

export interface ShellNavigationGroup {
  readonly icon: IconType;
  readonly key: string;
  readonly label: string;
  readonly links: readonly ShellNavigationLink[];
}

export interface ShellNavigationModel {
  readonly current: { readonly group: ShellNavigationGroup; readonly link: ShellNavigationLink } | undefined;
  readonly groups: readonly ShellNavigationGroup[];
  readonly home: ShellNavigationLink;
}

type Translate = (key: string) => string;

/**
 * Staff links prepare their destination (its module code and primary data) on intent: pointer, focus or touch, ahead
 * of the menu's background preload, which prepares one destination at a time only while the router is idle.
 */
export const ShellRouteLink = ({
  href: _unusedHref,
  ...props
}: ComponentProps<typeof LocalizedLink> & { readonly href?: string | undefined }) => {
  const router = useRouter();
  const { language } = useModernI18n();
  const { enabled } = useContext(StaffRoutePreloadContext);
  const prepare = (element: HTMLAnchorElement, priority: RoutePreloadPriority) => {
    const url = new URL(element.href);
    if (
      !enabled ||
      language === undefined ||
      url.origin !== globalThis.location.origin ||
      !(url.pathname === `/${language}` || url.pathname.startsWith(`/${language}/`)) ||
      element.hasAttribute('download') ||
      (element.target !== '' && element.target !== '_self')
    ) {
      return;
    }
    browserRuntime.runFork(
      staffRoutePreloads
        .schedule(
          `${url.pathname}${url.search}${url.hash}`,
          priority,
          withoutRecordedPageReads(() =>
            router.preloadRoute({
              hash: url.hash.slice(1),
              search: router.options.parseSearch(url.search),
              to: url.pathname,
            }),
          ).pipe(Effect.ignore),
        )
        .pipe(Effect.ignore),
    );
  };
  return (
    <LocalizedLink
      activeOptions={{ exact: true }}
      {...props}
      onFocus={(event) => {
        props.onFocus?.(event);
        if (!event.defaultPrevented) {
          prepare(event.currentTarget, 'intent');
        }
      }}
      onMouseEnter={(event) => {
        props.onMouseEnter?.(event);
        if (!event.defaultPrevented) {
          prepare(event.currentTarget, 'intent');
        }
      }}
      onTouchStart={(event) => {
        props.onTouchStart?.(event);
        if (!event.defaultPrevented) {
          prepare(event.currentTarget, 'intent');
        }
      }}
      prefetch="none"
      preload={false}
    />
  );
};

const entryNotice = (entry: DashboardNavigationItem, t: Translate): string | null =>
  entry.unavailable ? t('shell.modules.unavailable') : null;

/** How a destination relates to the rendered page: its own entrypoint, or only the same module. */
type MatchedNavigationLink = Omit<ShellNavigationLink, 'current'> & {
  readonly entrypointMatch: boolean;
  readonly moduleMatch: boolean;
};

const navigationLink = (
  entry: DashboardNavigationItem,
  language: string,
  matches: Pick<MatchedNavigationLink, 'entrypointMatch' | 'moduleMatch'>,
  t: Translate,
): MatchedNavigationLink => ({
  enabled: entry.enabled && entry.href !== undefined,
  ...matches,
  homeStart: entry.homeStart,
  href: entry.href ?? null,
  icon: entry.icon,
  key: `${entry.entrypointKey}:${entry.href ?? ''}`,
  label: language === 'en' ? entry.label.en : entry.label.cs,
  notice: entryNotice(entry, t),
  state: entry.state,
});

export const buildShellNavigation = (
  props: Pick<
    AuthenticatedDashboardLayoutProps,
    'currentEntrypointKey' | 'currentModuleId' | 'homeCurrent' | 'navigation' | 'unavailableDeployments'
  > & {
    /**
     * Href of the rendered page, without the language. A page that is no destination itself (a record's own page)
     * belongs to the destination its path starts with, when neither its entrypoint nor its module names one.
     */
    readonly currentHref?: string | undefined;
    /** Page language; module-declared labels are shown in it. */
    readonly language: string;
    /** Destination href of a navigation whose page is still loading; it alone is current until the page settles. */
    readonly pendingHref?: string | undefined;
  },
  t: Translate,
): ShellNavigationModel => {
  const { currentEntrypointKey, currentHref, currentModuleId, homeCurrent = true, language, pendingHref } = props;
  // The composition lists only destinations the principal may open, in module order: a role never sees a menu item
  // it cannot open, and a section without destinations is not shown.
  const visible = props.navigation;
  const known = new Set(navigationSections.map(({ groupKey }) => groupKey));
  const soleModuleEntry = (entry: DashboardNavigationItem) =>
    visible.filter((candidate) => candidate.moduleId === entry.moduleId).length === 1;
  const linkOf = (entry: DashboardNavigationItem) =>
    navigationLink(
      entry,
      language,
      {
        entrypointMatch: currentEntrypointKey !== undefined && entry.entrypointKey === currentEntrypointKey,
        moduleMatch: currentModuleId !== undefined && currentModuleId === entry.moduleId && soleModuleEntry(entry),
      },
      t,
    );
  const sectionGroups = navigationSections.flatMap((section) => {
    const links = visible.flatMap((entry) => (entry.groupKey === section.groupKey ? [linkOf(entry)] : []));
    return links.length === 0
      ? []
      : [
          {
            icon: section.icon,
            key: section.key,
            label: t(`shell.dashboard.navigation.groups.${section.key}`),
            links,
          },
        ];
  });

  const otherLinks = visible.flatMap((entry) => (known.has(entry.groupKey) ? [] : [linkOf(entry)]));
  const deploymentLinks = props.unavailableDeployments.map((deployment): MatchedNavigationLink => ({
    enabled: false,
    entrypointMatch: false,
    href: null,
    icon: 'icon-[mdi--cloud-off-outline]',
    key: `deployment:${deployment.appId}`,
    // The deployment carries no display name; its technical id never reaches the menu.
    label: t('shell.modules.deploymentEntry'),
    moduleMatch: false,
    notice: t(`shell.modules.discovery.${deployment.status === 'unavailable' ? deployment.reason : deployment.status}`),
    state: 'active',
  }));
  const otherGroup = {
    icon: 'icon-[mdi--view-grid-outline]' as const,
    key: 'other',
    label: t('shell.dashboard.navigation.groups.other'),
    links: [...otherLinks, ...deploymentLinks],
  };
  const candidates = otherGroup.links.length === 0 ? sectionGroups : [...sectionGroups, otherGroup];
  // A page's own destination wins over destinations that only share its module, and both win over the destination
  // whose path the page's path continues (the longest one), so one link is current.
  const links = candidates.flatMap((group) => group.links);
  // One approved page can offer multiple named views. A direct detail link selects its longest parent.
  const exactMatches = links.filter((link) => link.entrypointMatch);
  const exactMatch =
    exactMatches.find((link) => link.href === currentHref) ??
    exactMatches
      .filter((link) => link.href !== null && currentHref?.startsWith(`${link.href}/`) === true)
      .toSorted((left, right) => (right.href?.length ?? 0) - (left.href?.length ?? 0))[0] ??
    exactMatches[0];
  const anyModuleMatch = links.some((link) => link.moduleMatch);
  const pathMatch = (href: string | null): boolean =>
    currentHref !== undefined && href !== null && href !== '/' && currentHref.startsWith(`${href}/`);
  let pathParent: MatchedNavigationLink | null = null;
  for (const link of links) {
    if (link.enabled && pathMatch(link.href) && (link.href?.length ?? 0) > (pathParent?.href?.length ?? 0)) {
      pathParent = link;
    }
  }
  const settleLink = (matched: MatchedNavigationLink): ShellNavigationLink => {
    const { entrypointMatch, moduleMatch, ...link } = matched;
    if (pendingHref !== undefined) {
      return { ...link, current: link.enabled && link.href === pendingHref };
    }
    if (exactMatch !== undefined) {
      return { ...link, current: entrypointMatch && matched === exactMatch };
    }
    return { ...link, current: anyModuleMatch ? moduleMatch : matched === pathParent };
  };
  const groups: ShellNavigationGroup[] = candidates.map((group) => ({
    icon: group.icon,
    key: group.key,
    label: group.label,
    links: group.links.map(settleLink),
  }));
  const currentGroup = groups.find((group) => group.links.some((link) => link.current));
  const currentLink = currentGroup?.links.find((link) => link.current);

  return {
    current:
      currentGroup === undefined || currentLink === undefined ? undefined : { group: currentGroup, link: currentLink },
    groups,
    home: {
      current: pendingHref === undefined ? homeCurrent && currentModuleId === undefined : pendingHref === '/',
      enabled: true,
      href: '/',
      icon: 'icon-[mdi--home-outline]',
      key: 'home',
      label: t('shell.dashboard.navigation.home'),
      notice: null,
      state: 'active',
    },
  };
};

/**
 * A header button shows its name next to its icon from a breakpoint up (`md:inline`, `lg:inline`). Below it the button
 * is icon-only and names itself in a tooltip on hover and keyboard focus, like the navigation toggle.
 */
const subscribeToWidth = (query: string) => (onChange: () => void) => {
  const media = globalThis.matchMedia?.(query);
  media?.addEventListener('change', onChange);
  return () => media?.removeEventListener('change', onChange);
};
const subscribeToMediumWidth = subscribeToWidth('(min-width: 48rem)');
const subscribeToDesktopWidth = subscribeToWidth('(min-width: 64rem)');
const labelsShownFrom = {
  desktop: { query: '(min-width: 64rem)', subscribe: subscribeToDesktopWidth },
  medium: { query: '(min-width: 48rem)', subscribe: subscribeToMediumWidth },
} as const;

const HeaderButtonTooltip = ({
  children,
  label,
  labelShownFrom,
  suppressed = false,
}: {
  readonly children: ReactNode;
  readonly label: string;
  readonly labelShownFrom: keyof typeof labelsShownFrom;
  /** Kept closed while what the button opens is open: events inside a portaled menu reach the tooltip too. */
  readonly suppressed?: boolean;
}) => {
  const { query, subscribe } = labelsShownFrom[labelShownFrom];
  const labelShown = useSyncExternalStore(
    subscribe,
    () => globalThis.matchMedia?.(query).matches ?? true,
    () => true,
  );
  return (
    <Tooltip
      closeDelay={0}
      content={label}
      disabled={labelShown || suppressed}
      interactive={false}
      offset={{ crossAxis: 0, mainAxis: 8 }}
      placement="bottom"
      size="sm"
    >
      {children}
    </Tooltip>
  );
};

const ModeSettingSchema = Schema.Literals(['light', 'dark', 'system']);
const isModeSetting = Schema.is(ModeSettingSchema);

/** The light/dark switch, offered only when the tenant's theme ships both modes. */
const DashboardAppearance = () => {
  const { t } = useModernI18n();
  const { availableModes, mode, mounted, setMode } = useAppTheme();
  if (availableModes.length < 2) {
    return null;
  }
  const items: MenuItem[] = availableModes.map((value) => ({
    checked: mounted && value === mode,
    label: t(`shell.dashboard.appearance.${value}`),
    name: 'appearance',
    type: 'radio',
    value,
  }));
  return (
    <Header.ActionItem>
      <Menu
        aria-label={t('shell.dashboard.appearance.label')}
        items={items}
        onSelect={({ value }) => {
          if (isModeSetting(value)) {
            setMode(value);
          }
        }}
        size="sm"
        triggerText={t('shell.dashboard.appearance.label')}
      />
    </Header.ActionItem>
  );
};

const DashboardAccountMenu = ({
  identity,
  logoutPending,
  onLogout,
}: Pick<AuthenticatedDashboardLayoutProps, 'identity' | 'logoutPending' | 'onLogout'>) => {
  const { t } = useModernI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const accountItems: MenuItem[] = [
    {
      icon: 'icon-[mdi--account-cog-outline]',
      label: t('shell.profile.menu'),
      type: 'action',
      value: 'profile',
    },
    {
      disabled: logoutPending,
      icon: 'icon-[mdi--logout]',
      label: t(logoutPending ? 'shell.auth.logout.pending' : 'shell.auth.logout.action'),
      type: 'action',
      value: 'logout',
    },
  ];
  return (
    <HeaderButtonTooltip label={identity.displayName} labelShownFrom="desktop" suppressed={menuOpen}>
      <Menu
        aria-label={t('shell.dashboard.account.label')}
        customTrigger={
          <Button
            aria-label={identity.displayName}
            className="hover:bg-overlay"
            icon="icon-[mdi--account-circle-outline]"
            severity="secondary"
            size="sm"
            unstyled
          >
            <span className="hidden lg:inline">{identity.displayName}</span>
          </Button>
        }
        items={accountItems}
        onOpenChange={(details) => {
          setMenuOpen(details.open);
        }}
        onSelect={({ value: action }) => {
          if (action === 'profile') {
            globalThis.location.assign(t('shell.profile.href'));
          }
          if (action === 'logout') {
            onLogout();
          }
        }}
        size="sm"
        triggerText={identity.displayName}
      />
    </HeaderButtonTooltip>
  );
};

const accessAppKey = 'access';

/** The text colour each app's icon tints itself from, in the app switch and among the recent apps. */
const appTints = new Map([
  ['realEstate', 'text-tag-orange'],
  ['facility', 'text-tag-yellow'],
  ['finance', 'text-tag-green'],
  ['sales', 'text-tag-purple'],
  ['commerce', 'text-tag-blue'],
  ['team', 'text-tag-pink'],
  [accessAppKey, 'text-tag-red'],
]);
const appTint = (key: string): string => appTints.get(key) ?? 'text-fg-secondary';

/** The headings of the app switch and the apps below each, in reading order. An app no heading names is listed last. */
const appGroups = [
  { apps: ['realEstate', 'facility', 'finance'], key: 'operations' },
  { apps: ['sales', 'commerce'], key: 'business' },
  { apps: ['team'], key: 'team' },
  { apps: ['settings', accessAppKey, 'other'], key: 'administration' },
] as const;
const lastAppGroup = 'administration';
const appGroupOf = new Map<string, string>(
  appGroups.flatMap(({ apps, key }) => apps.map((app) => [app, key] as const)),
);
const appOrder = new Map<string, number>(appGroups.flatMap(({ apps }) => apps).map((app, index) => [app, index]));

/**
 * Access administration is tenant work, so it is offered whether or not a company is selected. It is a Shell-owned app
 * beside the module sections, not a module contribution. It lists only the pages the gate lets the person open, and is
 * not offered at all to a person who may open none.
 */
const accessAdministrationApp = (
  pages: readonly AccessAdministrationPage[],
  current: { readonly page: AccessAdministrationPage | undefined; readonly pendingHref: string | undefined },
  t: Translate,
): readonly ShellNavigationGroup[] => {
  const allowed = new Set(pages);
  const offered = AccessAdministrationPageSchema.literals.filter((page) => allowed.has(page));
  if (offered.length === 0) {
    return [];
  }
  return [
    {
      icon: 'icon-[mdi--shield-account-outline]',
      key: accessAppKey,
      label: t('shell.accessAdmin.navigation.label'),
      links: offered.map((page) => {
        const href = `/access/${page}`;
        return {
          current: current.pendingHref === undefined ? current.page === page : current.pendingHref === href,
          enabled: true,
          href,
          icon: accessAdministrationIcons[page],
          key: `access-${page}`,
          label: t(`shell.accessAdmin.navigation.${page}`),
          notice: null,
          state: 'active' as const,
        };
      }),
    },
  ];
};

const currentLinkOf = (app: ShellNavigationGroup) => app.links.find((link) => link.current);
/** The page an app opens with. */
const firstHrefOf = (app: ShellNavigationGroup) => app.links.find((link) => link.enabled && link.href !== null)?.href;

const recentAppsShown = 4;

/**
 * Which app's menu the sidebar shows: the one picked on this page, else the app of the current page, else the app the
 * person used last. A page outside every app (Home, search) keeps the menu the person came with.
 */
const useShellApps = (
  apps: readonly ShellNavigationGroup[],
  page: { readonly access: boolean; readonly href: string; readonly pending: boolean },
  principalId: string | undefined,
) => {
  const recentKeys = useRecentApps(principalId);
  const [picked, setPicked] = useState<{ readonly href: string; readonly key: string }>();
  // An access administration page belongs to its app even when the app does not list it for this person.
  const current =
    apps.find((app) => currentLinkOf(app) !== undefined) ??
    (page.access && !page.pending ? apps.find((app) => app.key === accessAppKey) : undefined);
  const settledKey = page.pending ? undefined : current?.key;
  useEffect(() => {
    if (principalId !== undefined && settledKey !== undefined) {
      rememberApp(principalId, settledKey);
    }
  }, [principalId, settledKey]);

  const recentApps = recentKeys.flatMap((key) => apps.filter((app) => app.key === key));
  const pickedApp = picked?.href === page.href ? apps.find((app) => app.key === picked.key) : undefined;
  const shown = pickedApp ?? current ?? recentApps[0] ?? apps[0];
  return {
    current,
    pick: (key: string) => setPicked({ href: page.href, key }),
    recent: recentApps.filter((app) => app !== shown).slice(0, recentAppsShown),
    shown,
  };
};

/** Where am I: the tenant and company I work in, then the app and destination of the current page. */
const DashboardTrail = ({
  context,
  current,
}: {
  /** Absent once sign-out has started; only the brand stays. */
  readonly context: Omit<ShellContextSwitcherProps, 'collapsed'> | undefined;
  readonly current: ShellNavigationGroup | undefined;
}) => {
  const { t } = useModernI18n();
  const link = current === undefined ? undefined : currentLinkOf(current);
  const appHref = current === undefined ? undefined : firstHrefOf(current);
  return (
    <Breadcrumb
      aria-label={t('shell.dashboard.breadcrumb.label')}
      className="min-w-0 bg-transparent"
      size="md"
      truncate
    >
      {/* Brand, app and page wait for the desktop width; on a tablet they would run under the search field. */}
      {/* Links and the switcher shorten their own text; an item that clips would also cut their focus ring. */}
      <Breadcrumb.List>
        <Breadcrumb.Item className="hidden shrink-0 overflow-visible lg:flex">
          {/* The brand is not a navigation item: the router would mark it current on every page. */}
          <Breadcrumb.Link
            aria-current={false}
            aria-label={`${t('shell.dashboard.brand')} – ${t('shell.dashboard.breadcrumb.home')}`}
            as={ShellRouteLink}
            to="/"
          >
            <span className="flex size-icon-control-lg shrink-0 items-center justify-center rounded-md bg-primary text-fg-primary">
              <Icon icon="icon-[mdi--hexagon-multiple-outline]" size="md" />
            </span>
          </Breadcrumb.Link>
        </Breadcrumb.Item>
        {context === undefined ? null : (
          <>
            <Breadcrumb.Separator className="hidden lg:flex">/</Breadcrumb.Separator>
            <Breadcrumb.Item className="overflow-visible">
              <Sidebar.Context>
                {(sidebar) => <ShellContextSwitcher {...context} collapsed={!sidebar.isDesktop} />}
              </Sidebar.Context>
            </Breadcrumb.Item>
          </>
        )}
        {context === undefined || current === undefined || link === undefined ? null : (
          <>
            <Breadcrumb.Separator className="hidden lg:flex">/</Breadcrumb.Separator>
            <Breadcrumb.Item className="hidden overflow-visible lg:flex">
              {appHref === undefined || appHref === null ? (
                <span className="truncate">{current.label}</span>
              ) : (
                <Breadcrumb.Link aria-current={false} as={ShellRouteLink} to={appHref}>
                  {current.label}
                </Breadcrumb.Link>
              )}
            </Breadcrumb.Item>
            <Breadcrumb.Separator className="hidden lg:flex">/</Breadcrumb.Separator>
            <Breadcrumb.Item className="hidden overflow-visible lg:flex">
              <Breadcrumb.CurrentLink>{link.label}</Breadcrumb.CurrentLink>
            </Breadcrumb.Item>
          </>
        )}
      </Breadcrumb.List>
    </Breadcrumb>
  );
};

/** A destination as a real link; an unavailable one stays visible with its reason. */
const DashboardMenuLink = ({
  collapsed,
  link,
  onNavigate,
}: {
  readonly collapsed: boolean;
  readonly link: ShellNavigationLink;
  readonly onNavigate: () => void;
}) => {
  const { t } = useModernI18n();
  const content = (
    <>
      <VerticalNavigation.Icon icon={link.icon} />
      <VerticalNavigation.Label>{link.label}</VerticalNavigation.Label>
      {link.state === 'read_only' || link.state === 'deprecated' ? (
        <VerticalNavigation.Trailing>
          <Badge severity="warning" size="sm">
            {t(link.state === 'read_only' ? 'shell.modules.state.readOnly' : 'shell.modules.state.deprecated')}
          </Badge>
        </VerticalNavigation.Trailing>
      ) : null}
    </>
  );
  return (
    <VerticalNavigation.Item>
      {link.enabled && link.href !== null ? (
        <VerticalNavigation.Link
          as={ShellRouteLink}
          current={link.current}
          // Below the breakpoint the navigation is a drawer; choosing a destination dismisses it.
          onClick={onNavigate}
          to={link.href}
          tooltip={link.label}
        >
          {content}
        </VerticalNavigation.Link>
      ) : (
        <VerticalNavigation.Link disabled tooltip={link.notice === null ? link.label : `${link.label}: ${link.notice}`}>
          {content}
        </VerticalNavigation.Link>
      )}
      {link.notice === null || collapsed ? null : (
        <StatusText className="ps-150" showIcon size="sm" status="warning">
          {link.notice}
        </StatusText>
      )}
    </VerticalNavigation.Item>
  );
};

const appSwitchForm = FormReact.make(FormBuilder.empty.addField('app', Schema.String), {
  fields: { app: CardChoiceField },
  onSubmit: () => Effect.void,
  runtime: browserAtomRuntime,
});

/** The app switch on top of the navigation; everything below it belongs to the shown app. */
const DashboardAppSwitch = ({
  apps,
  collapsed,
  desktop,
  onPick,
  shown,
}: {
  readonly apps: readonly ShellNavigationGroup[];
  readonly collapsed: boolean;
  readonly desktop: boolean;
  readonly onPick: (key: string) => void;
  readonly shown: ShellNavigationGroup;
}) => {
  const { t } = useModernI18n();
  const showApp = useAtomSet(appSwitchForm.setValues);
  // The shown app also changes without a choice: another page, a recent app or another company's navigation.
  useEffect(() => {
    showApp({ app: shown.key });
  }, [showApp, shown.key]);
  return (
    <FormRoot className="min-w-0 flex-1" defaultValues={{ app: shown.key }} form={appSwitchForm} translateMessage={t}>
      <appSwitchForm.app
        collapsed={collapsed}
        groups={appGroups.map(({ key }) => ({ key, label: t(`shell.dashboard.apps.groups.${key}`) }))}
        items={apps
          .toSorted(
            (left, right) => (appOrder.get(left.key) ?? appOrder.size) - (appOrder.get(right.key) ?? appOrder.size),
          )
          .map((app) => ({
            group: appGroupOf.get(app.key) ?? lastAppGroup,
            icon: app.icon,
            iconClassName: appTint(app.key),
            label: app.label,
            value: app.key,
          }))}
        label={t('shell.dashboard.apps.label')}
        onChoose={onPick}
        placement={desktop ? 'right-start' : 'bottom-start'}
      />
    </FormRoot>
  );
};

/** One click back to an app the person used before. */
const DashboardRecentApps = ({
  collapsed,
  onPick,
  recent,
}: {
  readonly collapsed: boolean;
  readonly onPick: (key: string) => void;
  readonly recent: readonly ShellNavigationGroup[];
}) => {
  const { t } = useModernI18n();
  return recent.length === 0 ? null : (
    <section
      aria-label={t('shell.dashboard.apps.recentLabel')}
      className={`flex items-center gap-50 ${collapsed ? 'flex-col' : ''}`}
    >
      {collapsed ? null : <span className="me-50 text-fg-secondary text-xs">{t('shell.dashboard.apps.recent')}</span>}
      {recent.map((app) => (
        <Tooltip content={app.label} key={app.key} placement={collapsed ? 'right' : 'bottom'} size="sm">
          <ActionIcon
            aria-label={app.label}
            className={appTint(app.key)}
            icon={app.icon}
            onClick={() => onPick(app.key)}
            size={collapsed ? 'md' : 'sm'}
          />
        </Tooltip>
      ))}
    </section>
  );
};

/** The app switch and the shown app's menu: resizable on desktop, an icon rail when collapsed, a drawer below lg. */
const DashboardSidebar = ({
  apps,
  home,
  onOpenApp,
  recent,
  shown,
}: {
  readonly apps: readonly ShellNavigationGroup[];
  readonly home: ShellNavigationLink;
  readonly onOpenApp: (key: string, desktop: boolean) => void;
  readonly recent: readonly ShellNavigationGroup[];
  readonly shown: ShellNavigationGroup | undefined;
}) => {
  const { t } = useModernI18n();
  return (
    <Sidebar.Panel aria-label={t('shell.dashboard.sidebar.label')} side="start">
      <Sidebar.Context>
        {(sidebar) => {
          const collapsed = sidebar.isDesktop && !sidebar.isExpanded('start');
          const closeDrawer = () => sidebar.closeMobile();
          const pick = (key: string) => onOpenApp(key, sidebar.isDesktop);
          return (
            <>
              <Sidebar.Header>
                <div className="flex items-center gap-100">
                  {shown === undefined ? null : (
                    <DashboardAppSwitch
                      apps={apps}
                      collapsed={collapsed}
                      desktop={sidebar.isDesktop}
                      onPick={pick}
                      shown={shown}
                    />
                  )}
                  <Sidebar.CloseTrigger aria-label={t('shell.dashboard.navigation.close')} />
                </div>
                <DashboardRecentApps collapsed={collapsed} onPick={pick} recent={recent} />
              </Sidebar.Header>
              <Sidebar.Content>
                {shown === undefined ? null : (
                  <VerticalNavigation
                    aria-label={t('shell.dashboard.navigation.label')}
                    collapsed={collapsed}
                    key={shown.key}
                    size="sm"
                  >
                    <VerticalNavigation.List>
                      {shown.links.map((link) => (
                        <DashboardMenuLink collapsed={collapsed} key={link.key} link={link} onNavigate={closeDrawer} />
                      ))}
                    </VerticalNavigation.List>
                  </VerticalNavigation>
                )}
              </Sidebar.Content>
              <Sidebar.Footer>
                <VerticalNavigation
                  aria-label={t('shell.dashboard.navigation.workspace')}
                  collapsed={collapsed}
                  size="sm"
                >
                  <VerticalNavigation.List>
                    <DashboardMenuLink collapsed={collapsed} link={home} onNavigate={closeDrawer} />
                  </VerticalNavigation.List>
                </VerticalNavigation>
              </Sidebar.Footer>
            </>
          );
        }}
      </Sidebar.Context>
      <Sidebar.Rail aria-label={t('shell.dashboard.sidebar.resize')} resizable />
    </Sidebar.Panel>
  );
};

/** A switch that failed after its menu closed says so on the page; the breadcrumb switcher announces it. */
const ContextSwitchFailure = ({
  legalEntitySwitchFailed,
  tenantSwitchFailed,
}: Pick<AuthenticatedDashboardLayoutProps, 'legalEntitySwitchFailed' | 'tenantSwitchFailed'>) => {
  const { t } = useModernI18n();
  if (!tenantSwitchFailed && !legalEntitySwitchFailed) {
    return null;
  }
  return (
    <StatusText showIcon status="error">
      {t(tenantSwitchFailed ? 'shell.dashboard.tenant.failed' : 'shell.dashboard.legalEntity.failed')}
    </StatusText>
  );
};

const navigationToggleKey = 'shell.dashboard.navigation.toggle';

/**
 * The trusted frame identity an in-flight header search belongs to. Tenant, selected company, the signed-in account,
 * the pinned composition, language and an in-progress switch all invalidate the previous answer before it can paint;
 * pending switch flags also abort a response that started against the half-switched scope.
 */
export const shellSearchScopeKey = ({
  compositionRevision,
  currentLegalEntityId,
  currentTenantId,
  identity,
  language,
  legalEntitySwitchPending,
  tenantContextActive,
  tenantSwitchPending,
}: {
  readonly compositionRevision?: string | undefined;
  readonly currentLegalEntityId?: string | undefined;
  readonly currentTenantId: string;
  readonly identity: {
    readonly displayName: string;
    readonly email?: string | undefined;
    /** The only trusted principal handle this scope may use; never fall back to a display label. */
    readonly principalId?: string | undefined;
  };
  readonly language: string;
  readonly legalEntitySwitchPending: boolean;
  readonly tenantContextActive?: boolean | undefined;
  readonly tenantSwitchPending: boolean;
}): string | undefined => {
  const { principalId } = identity;
  if (principalId === undefined || principalId.length === 0) {
    return undefined;
  }
  return [
    currentTenantId,
    currentLegalEntityId ?? '',
    principalId,
    compositionRevision ?? '',
    language,
    tenantContextActive === true ? 'tenant' : 'company',
    tenantSwitchPending ? 'tenant-pending' : 'tenant-stable',
    legalEntitySwitchPending ? 'company-pending' : 'company-stable',
  ].join('\n');
};

interface DashboardHeaderSearchProps {
  readonly compositionRevision: string | undefined;
  readonly hidden: boolean;
  readonly navigation: readonly DashboardNavigationItem[];
  readonly onSearch: (query: string) => void;
  readonly scopeKey: string | undefined;
}

/** The global search, centred between the trail and the account; hidden once sign-out has started. */
const DashboardHeaderSearch = ({
  compositionRevision,
  hidden,
  navigation,
  onSearch,
  scopeKey,
}: DashboardHeaderSearchProps) => {
  const { language } = useModernI18n();
  const [value, setValue] = useState('');
  const suggestions = useShellSearchSuggestions(compositionRevision, scopeKey);
  const moduleLabel = (moduleId: string): string | undefined => {
    const label = navigation.find((item) => item.moduleId === moduleId)?.label;
    if (label === undefined) {
      return undefined;
    }
    return language?.startsWith('en') ? label.en : label.cs;
  };
  return hidden ? null : (
    <Header.Container className="flex w-auto min-w-0 flex-1 items-center justify-center lg:min-w-64" position="center">
      <div className="w-full max-w-xl">
        <ShellSearchBar
          moduleLabel={moduleLabel}
          onDismissSuggestions={suggestions.handleDismiss}
          onSearch={onSearch}
          onValueChange={(next) => {
            setValue(next);
            suggestions.handleQueryChange(next);
          }}
          SuggestionLink={ShellRouteLink}
          suggestions={suggestions.state}
          value={value}
        />
      </div>
    </Header.Container>
  );
};

/** Mounted once per route (keyed by pathname): closes the drawer when the route it was mounted for appears. */
const CloseDrawerOnMount = ({ onClose }: { readonly onClose: () => void }) => {
  const closeDrawer = useEffectEvent(() => onClose());
  useEffect(() => {
    closeDrawer();
  }, []);
  return null;
};

/**
 * The link's own click closes the drawer, but a click can be lost while the drawer slides in. Every route change
 * closes it as well, so a drawer never stays over the page the user just chose.
 */
const DrawerRouteSync = () => {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return (
    <Sidebar.Context>
      {(sidebar) => <CloseDrawerOnMount key={pathname} onClose={() => sidebar.closeMobile()} />}
    </Sidebar.Context>
  );
};

const sidebarStorageKey = 'ontos.shell.sidebar';
const sidebarChoiceEvent = 'ontos:shell-sidebar-choice';
const expandedSidesByDefault: readonly SidebarSide[] = ['start'];
const collapsedSides: readonly SidebarSide[] = [];

// Same-tab writes notify through a window event; other tabs arrive through the native storage event.
const subscribeSidebarChoice = (listener: () => void) => {
  window.addEventListener(sidebarChoiceEvent, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(sidebarChoiceEvent, listener);
    window.removeEventListener('storage', listener);
  };
};
const readSidebarCollapsed = () => window.localStorage.getItem(sidebarStorageKey) === 'collapsed';
const serverSidebarCollapsed = () => false;
const writeSidebarCollapsed = (next: boolean) => {
  window.localStorage.setItem(sidebarStorageKey, next ? 'collapsed' : 'expanded');
  window.dispatchEvent(new Event(sidebarChoiceEvent));
};
const handleSidebarExpandedChange = ({ expanded }: SidebarExpandedChangeDetails) => {
  writeSidebarCollapsed(!expanded.includes('start'));
};

/**
 * The docked guide's width on the document root while the frame is mounted: `--demo-guide-width` sizes the guide
 * and the page's room beside it. The Sidebar's offset below the top bar is static and lives in ui-kit.css, so the
 * server-rendered page already places the panel correctly.
 */
const useFrameLayoutVariables = (demoGuideWidth: string) => {
  useLayoutEffect(() => {
    const variables = {
      '--demo-guide-width': demoGuideWidth,
    };
    const root = document.documentElement.style;
    for (const [name, value] of Object.entries(variables)) {
      root.setProperty(name, value);
    }
    return () => {
      for (const name of Object.keys(variables)) {
        root.removeProperty(name);
      }
    };
  }, [demoGuideWidth]);
};

const usePendingNavigationHref = (language: string): string | undefined => {
  const pendingPath = usePendingNavigationPath();
  return pendingPath === undefined ? undefined : navigationHrefFromPath(pendingPath, language);
};

/** Where a menu destination opens, or nothing while it cannot be opened. */
const moduleDestination = (module: DashboardNavigationItem) =>
  module.enabled && !module.unavailable ? module.href : undefined;

/**
 * One queue owns speculative route work: a hover promotes the menu entry rather than starting it again.
 * The queue counts detached page-data work after the router's reveal budget ends.
 */
const SidebarPreload = ({
  hrefs,
  moduleHrefs,
}: {
  readonly hrefs: readonly string[];
  readonly moduleHrefs: readonly string[];
}) => {
  const router = useRouter();
  const current = useRouterState({
    select: ({ location, status }) => (status === 'idle' ? location.pathname : undefined),
  });
  const { language } = useModernI18n();
  const { localizePath } = useLocalizedPaths();
  // Demo's staff preparation gate: open only once the current page has settled and its primary reads are done.
  const { enabled } = useContext(StaffRoutePreloadContext);
  const destinationKey = hrefs.join('\n');
  const moduleKey = moduleHrefs.join('\n');

  useEffect(() => {
    if (current === undefined || !enabled || language === undefined) {
      return constVoid;
    }
    const currentPath = current.replace(/\/$/u, '');
    const destinations = new Set(
      destinationKey
        .split('\n')
        .filter((href) => href !== '')
        .map((href) => localizePath(href, language))
        .filter((path) => path !== currentPath),
    );
    const canonicalPaths =
      moduleKey === '' ? [] : moduleKey.split('\n').filter((href) => localizePath(href, language) !== currentPath);
    // Warm target decisions with a brief, best-effort batch. Each normal loader still owns its own result.
    const batch = prepareCanonicalTargets(new Request(globalThis.location.href), canonicalPaths).pipe(
      Effect.timeout('750 millis'),
      Effect.ignore,
    );
    const preload = browserRuntime.runFork(
      batch.pipe(
        Effect.andThen(
          Effect.forEach(
            destinations,
            (to) =>
              staffRoutePreloads.schedule(
                to,
                'background',
                withoutRecordedPageReads(() => router.preloadRoute({ to })).pipe(Effect.asVoid, Effect.ignore),
              ),
            { concurrency: 32, discard: true },
          ),
        ),
      ),
    );
    return () => {
      void browserRuntime.runPromise(Fiber.interrupt(preload));
    };
  }, [current, destinationKey, enabled, language, localizePath, moduleKey, router]);

  return null;
};

/** Signing out or switching the tenant or company: the menu's destinations are about to change. */
const isSwitchingSession = (props: AuthenticatedDashboardLayoutProps): boolean =>
  props.logoutPending || props.tenantSwitchPending || props.legalEntitySwitchPending;

/** Every menu destination that can be opened, and the access pages the person may open. */
const sidebarPreloadHrefs = (
  navigation: AuthenticatedDashboardLayoutProps['navigation'],
  accessPages: readonly string[],
): readonly string[] => [
  ...navigation.flatMap((module) => {
    const href = moduleDestination(module);
    return href === undefined ? [] : [href];
  }),
  ...accessPages.map((page) => `/access/${page}`),
];

const useDashboardRoutePreload = (props: AuthenticatedDashboardLayoutProps) =>
  useIdleRoutePreload(
    props.navigation,
    [
      props.identity.principalId,
      props.currentTenantId,
      props.currentLegalEntityId,
      props.tenantContextActive,
      props.compositionRevision,
    ].join('\n'),
    props.logoutPending || props.tenantSwitchPending || props.legalEntitySwitchPending,
  );

/** The frame's own name of the page: a status title, the current destination, or home. */
const frameTitle = (title: string | undefined, model: ShellNavigationModel, t: Translate): string =>
  title ?? model.current?.link.label ?? t('shell.dashboard.home.title');

/**
 * Admin frame: a compact full-width top bar (brand, tenant and company, current trail, search, account) above a
 * resizable Sidebar with the app switch and the shown app's menu. Below the Sidebar breakpoint the same panel opens as a drawer from the top bar.
 * Routed content renders in `<main>` with token spacing and no max width, so dense tables use the full column.
 */
export const AuthenticatedDashboardLayout = (props: AuthenticatedDashboardLayoutProps) => {
  const { language, t } = useModernI18n();
  const pageLanguage = language ?? '';
  const searchScopeKey = shellSearchScopeKey({
    compositionRevision: props.compositionRevision,
    currentLegalEntityId: props.currentLegalEntityId,
    currentTenantId: props.currentTenantId,
    identity: props.identity,
    language: pageLanguage,
    legalEntitySwitchPending: props.legalEntitySwitchPending,
    tenantContextActive: props.tenantContextActive,
    tenantSwitchPending: props.tenantSwitchPending,
  });
  const pendingHref = usePendingNavigationHref(pageLanguage);
  const currentHref = useRouterState({
    select: ({ location, resolvedLocation }) =>
      navigationHrefFromPath((resolvedLocation ?? location).pathname, pageLanguage),
  });
  const model = buildShellNavigation({ ...props, currentHref, language: pageLanguage, pendingHref }, t);
  const accessPages = useAccessAdministrationPages(props.identity.principalId, props.currentTenantId);
  const apps = [
    ...model.groups,
    ...accessAdministrationApp(accessPages, { page: props.currentAccessPage, pendingHref }, t),
  ];
  const shellApps = useShellApps(
    apps,
    { access: props.currentAccessPage !== undefined, href: currentHref, pending: pendingHref !== undefined },
    props.identity.principalId,
  );
  // A record's page names the tab after the record; other pages after their destination.
  const recordTitle = useDocumentTitle();
  const preload = useDashboardRoutePreload(props);
  const switching = isSwitchingSession(props);
  const preloadHrefs = sidebarPreloadHrefs(props.navigation, accessPages);
  const modulePreloadHrefs = props.navigation.flatMap((item) => {
    const href = moduleDestination(item);
    return href !== undefined && isModuleDestination(item) ? [href] : [];
  });

  // Back after sign-out or a tenant switch can restore this page from the back/forward cache with the old session's
  // navigation on screen. Hide it before the browser paints and load the document again, so the server decides.
  const navigate = useNavigate();
  /**
   * On desktop picking an app also opens its first page, unless the current page already belongs to it. The drawer
   * only shows the app's menu: opening a page would close it before the person chose one.
   */
  const openApp = (key: string, desktop: boolean) => {
    shellApps.pick(key);
    const app = apps.find((candidate) => candidate.key === key);
    const href = app === undefined || currentLinkOf(app) !== undefined ? undefined : firstHrefOf(app);
    if (desktop && href !== undefined && href !== null) {
      void navigate({ href: `/${pageLanguage}${href}` });
    }
  };
  const reloadDocument = useEffectEvent(() => {
    void navigate({ reloadDocument: true, to: '.' });
  });
  useEffect(() => {
    const reloadRestoredPage = (event: PageTransitionEvent) => {
      if (event.persisted) {
        document.documentElement.style.visibility = 'hidden';
        reloadDocument();
      }
    };
    window.addEventListener('pageshow', reloadRestoredPage);
    return () => window.removeEventListener('pageshow', reloadRestoredPage);
  }, []);

  // The server renders expanded; the saved choice is read on the client without an effect-driven state copy.
  const collapsed = useSyncExternalStore(subscribeSidebarChoice, readSidebarCollapsed, serverSidebarCollapsed);
  const expandedSides = collapsed ? collapsedSides : expandedSidesByDefault;

  // Demo guide of the selected company: open state and width live in browser storage, so the panel stays open
  // while the presenter moves between pages (each route mounts its own frame).
  const guide = demoGuideFor(props.currentLegalEntityId);
  const guideOpen = useDemoGuideOpen();
  const guideWidth = useDemoGuideWidth();
  const hydrated = useHydratedMarker();
  const guideVisible = guide !== undefined && guideOpen && !props.logoutPending;
  // The saved width is re-fitted to the current screen by CSS, next to the widest expanded or the icon-only sidebar.
  useFrameLayoutVariables(
    guideWidthCss(guideWidth, collapsed ? 'var(--width-sidebar-icon)' : 'var(--width-sidebar-max)'),
  );

  return (
    <StaffRoutePreloadContext value={preload}>
      {switching ? null : <SidebarPreload hrefs={preloadHrefs} moduleHrefs={modulePreloadHrefs} />}
      <Helmet>
        <title>{`${recordTitle ?? frameTitle(props.title, model, t)} | OntOS`}</title>
      </Helmet>
      {props.compositionRevision === undefined ? null : (
        <meta content={props.compositionRevision} name="ontos-composition-revision" />
      )}
      <Sidebar
        className="min-h-dvh flex-col overflow-x-clip bg-base text-fg-primary"
        collapsible={{ start: 'icon' }}
        expanded={expandedSides}
        onExpandedChange={handleSidebarExpandedChange}
        {...(props.identity.principalId === undefined
          ? {}
          : { widthStorageKey: `ontos.shell.sidebar-width:${props.identity.principalId}` })}
      >
        <DrawerRouteSync />
        <Header
          aria-label={t('shell.dashboard.header.label')}
          className="sticky top-0 z-20 h-700 w-full max-w-none gap-200 border-border-primary border-b bg-base px-200"
          size="sm"
        >
          <Header.Container
            className="flex w-auto shrink-0 flex-nowrap items-center gap-100 lg:min-w-0 lg:shrink"
            position="start"
          >
            {/* Once sign-out has started, navigation, search and the page are hidden; only the account stays. */}
            {props.logoutPending ? null : (
              <Sidebar.Trigger aria-label={t(navigationToggleKey)} side="start" tooltip={t(navigationToggleKey)} />
            )}
            <DashboardTrail
              context={
                props.logoutPending
                  ? undefined
                  : {
                      currentLegalEntityId: props.currentLegalEntityId,
                      currentTenantId: props.currentTenantId,
                      legalEntityChoices: props.legalEntityChoices,
                      legalEntityState: props.legalEntityState,
                      legalEntitySwitchFailed: props.legalEntitySwitchFailed,
                      legalEntitySwitchPending: props.legalEntitySwitchPending,
                      onLegalEntityChange: (value) => {
                        preload.suspend();
                        props.onLegalEntityChange(value);
                      },
                      onTenantChange: (value) => {
                        preload.suspend();
                        props.onTenantChange(value);
                      },
                      onTenantContextChange: () => {
                        preload.suspend();
                        props.onTenantContextChange?.();
                      },
                      tenantChoices: props.tenantChoices,
                      tenantContextActive: props.tenantContextActive,
                      tenantContextAvailable: props.tenantContextAvailable,
                      tenantState: props.tenantState,
                      tenantSwitchFailed: props.tenantSwitchFailed,
                      tenantSwitchPending: props.tenantSwitchPending,
                    }
              }
              current={shellApps.current}
            />
          </Header.Container>
          {props.search === true ? (
            <DashboardHeaderSearch
              compositionRevision={props.compositionRevision}
              hidden={props.logoutPending}
              navigation={props.navigation}
              onSearch={props.onSearch}
              scopeKey={searchScopeKey}
            />
          ) : null}
          <Header.Container className="flex w-auto shrink-0 justify-end" position="end">
            <Header.Actions>
              {guide === undefined || props.logoutPending ? null : (
                <Header.ActionItem>
                  <HeaderButtonTooltip label={t('shell.demoGuide.title')} labelShownFrom="medium">
                    <DemoGuideToggleButton open={guideOpen} />
                  </HeaderButtonTooltip>
                </Header.ActionItem>
              )}
              <DashboardAppearance />
              <Header.ActionItem data-hydrated={hydrated}>
                <DashboardAccountMenu
                  identity={props.identity}
                  logoutPending={props.logoutPending}
                  onLogout={() => {
                    preload.suspend();
                    props.onLogout();
                  }}
                />
              </Header.ActionItem>
            </Header.Actions>
          </Header.Container>
        </Header>
        <div className={props.logoutPending ? 'hidden' : 'flex min-h-0 flex-1'}>
          <DashboardSidebar
            apps={apps}
            home={model.home}
            onOpenApp={openApp}
            recent={shellApps.recent}
            shown={shellApps.shown}
          />
          {/* On desktop the open guide docks beside the page instead of covering it. */}
          <Sidebar.Inset
            {...{ [demoGuidePageAttribute]: '' }}
            className={`relative flex min-w-0 flex-1 flex-col ${guideVisible ? 'lg:pe-(--demo-guide-width)' : ''}`}
          >
            {/* The router keeps the previous page visible until the next one is prepared (code and data); a thin bar
                shows a navigation that takes longer than a moment. */}
            <div aria-busy={pendingHref !== undefined} className="isolate flex min-w-0 flex-1 flex-col gap-250 p-250">
              <ContextSwitchFailure
                legalEntitySwitchFailed={props.legalEntitySwitchFailed}
                tenantSwitchFailed={props.tenantSwitchFailed}
              />
              {props.title === undefined ? null : <h1 className="font-semibold text-xl">{props.title}</h1>}
              {props.children}
            </div>
          </Sidebar.Inset>
        </div>
        {guideVisible ? <DemoGuidePanel guide={guide} identityEmail={props.identity.email} /> : null}
      </Sidebar>
    </StaffRoutePreloadContext>
  );
};
