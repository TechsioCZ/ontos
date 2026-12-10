import { ChoiceField, FormBuilder, FormReact, FormRoot, useAtomSet, useAtomSubscribe } from '@app/core-runtime/ui/form';
import { Helmet } from '@modern-js/runtime/head';
import { Link as LocalizedLink, useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useNavigate, useRouter, useRouterState } from '@modern-js/plugin-tanstack/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Icon } from '@techsio/ui-kit/atoms/icon';
import type { IconType } from '@techsio/ui-kit/atoms/icon';
import { LinkButton } from '@techsio/ui-kit/atoms/link-button';
import { NavigationProgress } from '@techsio/ui-kit/atoms/navigation-progress';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Tooltip } from '@techsio/ui-kit/atoms/tooltip';
import { Menu } from '@techsio/ui-kit/molecules/menu';
import type { MenuItem } from '@techsio/ui-kit/molecules/menu';
import { useDocumentTitle } from '@app/admin-ui';
import { Header } from '@techsio/ui-kit/organisms/header';
import { Sidebar } from '@techsio/ui-kit/organisms/sidebar';
import type { SidebarExpandedChangeDetails, SidebarSide } from '@techsio/ui-kit/organisms/sidebar';
import { useAppTheme } from '@techsio/ui-kit/theme/theme-provider';
import { useContext, useEffect, useEffectEvent, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { Effect, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import type { Atom } from 'effect/reactivity';

import { browserAtomRuntime, browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { withoutRecordedPageReads } from './browser-request-cache.ts';
import { staffRoutePreloads } from './route-preload-scheduler.ts';
import type { RoutePreloadPriority } from './route-preload-scheduler.ts';

import { AccessAdministrationPageSchema } from '../../shared/access-admin-api.ts';
import type { AccessAdministrationPage } from '../../shared/access-admin-api.ts';
import type { ShellLabel, ShellUnavailableDeployment } from '../../shared/browser-api.ts';
import { useAccessAdministrationPages } from './access-administration-pages.ts';
import { DemoGuidePanel, DemoGuideToggleButton, demoGuidePageAttribute } from '../demo-guide/demo-guide-panel.tsx';
import { demoGuideFor } from '../demo-guide/demo-guide-registry.ts';
import { guideWidthCss, useDemoGuideOpen, useDemoGuideWidth } from '../demo-guide/demo-guide-store.ts';
import { navigationHrefFromPath, usePendingNavigationPath } from './use-pending-navigation.ts';
import { StaffRoutePreloadContext, useIdleRoutePreload } from './use-idle-route-preload.ts';
import { useHydratedMarker } from './use-hydrated.ts';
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
 * Staff links prepare their destination (its module code and primary data) on intent only: pointer, focus or touch.
 * Preparing every rendered link in the background loaded the code and reads of modules the page does not show, about
 * fifty reads of other modules on each full page load.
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
  const exactMatch = links.some((link) => link.entrypointMatch);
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
    if (exactMatch) {
      return { ...link, current: entrypointMatch };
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

const selectorStatus = (failed: boolean, unavailable: boolean): 'default' | 'error' | 'warning' => {
  if (failed) {
    return 'error';
  }
  return unavailable ? 'warning' : 'default';
};

const selectorStatusText = (
  pending: boolean,
  failed: boolean,
  unavailable: boolean,
  messages: {
    readonly failed: string;
    readonly pending: string;
    readonly unavailable: string;
  },
): string | null => {
  if (pending) {
    return messages.pending;
  }
  if (failed) {
    return messages.failed;
  }
  return unavailable ? messages.unavailable : null;
};

/**
 * A one-field switch form per session choice: picking another value submits it at once, and the
 * Shell controls switch the session to it. The form shows the session's choice again whenever a
 * switch starts or settles.
 */
const tenantSwitchForm = FormReact.make(FormBuilder.empty.addField('tenantId', Schema.String), {
  fields: { tenantId: ChoiceField },
  mode: { autoSubmit: true, validation: 'onChange' },
  onSubmit: (_submit, { decoded }) => Effect.succeed(decoded.tenantId),
  runtime: browserAtomRuntime,
});

const legalEntitySwitchForm = FormReact.make(FormBuilder.empty.addField('legalEntityId', Schema.String), {
  fields: { legalEntityId: ChoiceField },
  mode: { autoSubmit: true, validation: 'onChange' },
  onSubmit: (_submit, { decoded }) => Effect.succeed(decoded.legalEntityId),
  runtime: browserAtomRuntime,
});

/** Hands a submitted choice to the Shell controls, unless it is the session's current one. */
const useSwitchOnSubmit = (
  submit: Atom.Atom<AsyncResult.AsyncResult<string, unknown>>,
  currentValue: string | undefined,
  onChange: (value: string) => void,
) =>
  useAtomSubscribe(submit, (result) => {
    if (AsyncResult.isSuccess(result) && !result.waiting && result.value !== '' && result.value !== currentValue) {
      onChange(result.value);
    }
  });

const SelectorStatus = ({
  id,
  status,
  text,
}: {
  readonly id: string;
  readonly status: 'default' | 'error' | 'warning';
  readonly text: string | null;
}) =>
  text === null ? null : (
    <StatusText aria-live="polite" id={id} showIcon status={status}>
      {text}
    </StatusText>
  );

/** The small uppercase caption the navigation foot gives each switcher. */
const SelectorLabel = ({ children }: { readonly children: string }) => (
  <span className="font-medium text-fg-secondary text-xs uppercase tracking-wide">{children}</span>
);

const DashboardTenantSelector = ({
  currentTenantId,
  onTenantChange,
  tenantChoices,
  tenantState,
  tenantSwitchFailed,
  tenantSwitchPending,
}: DashboardContextSelectorsProps) => {
  const { t } = useModernI18n();
  const tenantItems = tenantChoices.map(({ name, tenantId }) => ({ label: name, value: tenantId }));
  const tenantUnavailable = tenantState === 'unavailable';
  const unavailableText = t('shell.dashboard.tenant.unavailable');
  const statusId = 'tenant-switch-status';
  const statusText = selectorStatusText(tenantSwitchPending, tenantSwitchFailed, tenantUnavailable, {
    failed: t('shell.dashboard.tenant.failed'),
    pending: t('shell.dashboard.tenant.pending'),
    unavailable: unavailableText,
  });
  useSwitchOnSubmit(tenantSwitchForm.submit, currentTenantId, onTenantChange);
  const showTenant = useAtomSet(tenantSwitchForm.setValues);
  // The form stays mounted, so the sidebar keeps its layout and scroll position; once a switch
  // settles, the select shows the session's tenant again.
  useEffect(() => {
    if (!tenantSwitchPending) {
      showTenant({ tenantId: currentTenantId });
    }
  }, [currentTenantId, showTenant, tenantSwitchPending]);

  return (
    <FormRoot
      defaultValues={{ tenantId: currentTenantId }}
      form={tenantSwitchForm}
      translateMessage={(message) => t(message, { defaultValue: t('shell.dashboard.tenant.failed') })}
    >
      <tenantSwitchForm.tenantId
        describedBy={statusText === null ? undefined : statusId}
        disabled={
          tenantUnavailable || tenantSwitchPending || !tenantItems.some((item) => item.value !== currentTenantId)
        }
        invalid={tenantSwitchFailed}
        items={tenantItems}
        label={<SelectorLabel>{t('shell.dashboard.tenant.accessibleLabel')}</SelectorLabel>}
        placeholder={unavailableText}
      />
      <SelectorStatus id={statusId} status={selectorStatus(tenantSwitchFailed, tenantUnavailable)} text={statusText} />
    </FormRoot>
  );
};

/** The legal-entity choice that leaves the session in its tenant with no company selected. */
const tenantContextChoice = 'tenant';

const DashboardLegalEntitySelector = ({
  currentLegalEntityId,
  legalEntityChoices,
  legalEntityState,
  legalEntitySwitchFailed,
  legalEntitySwitchPending,
  onLegalEntityChange,
  onTenantContextChange,
  tenantContextActive,
  tenantContextAvailable,
}: DashboardContextSelectorsProps) => {
  const { t } = useModernI18n();
  const legalEntityItems = [
    ...(tenantContextAvailable === true
      ? [{ label: t('shell.dashboard.legalEntity.tenantContext'), value: tenantContextChoice }]
      : []),
    ...legalEntityChoices.map(({ legalEntityId, legalName }) => ({ label: legalName, value: legalEntityId })),
  ];
  const currentValue = tenantContextActive === true ? tenantContextChoice : (currentLegalEntityId ?? '');
  const legalEntityUnavailable = legalEntityState === 'unavailable';
  const statusId = 'legal-entity-switch-status';
  const statusText = selectorStatusText(legalEntitySwitchPending, legalEntitySwitchFailed, legalEntityUnavailable, {
    failed: t('shell.dashboard.legalEntity.failed'),
    pending: t('shell.dashboard.legalEntity.pending'),
    unavailable: t('shell.dashboard.legalEntity.unavailable'),
  });
  useSwitchOnSubmit(legalEntitySwitchForm.submit, currentValue, (value) => {
    if (value === tenantContextChoice) {
      onTenantContextChange?.();
    } else {
      onLegalEntityChange(value);
    }
  });
  const showLegalEntity = useAtomSet(legalEntitySwitchForm.setValues);
  useEffect(() => {
    if (!legalEntitySwitchPending) {
      showLegalEntity({ legalEntityId: currentValue });
    }
  }, [currentValue, legalEntitySwitchPending, showLegalEntity]);

  return (
    <FormRoot
      defaultValues={{ legalEntityId: currentValue }}
      form={legalEntitySwitchForm}
      translateMessage={(message) => t(message, { defaultValue: t('shell.dashboard.legalEntity.failed') })}
    >
      <legalEntitySwitchForm.legalEntityId
        describedBy={statusText === null ? undefined : statusId}
        disabled={legalEntityUnavailable || legalEntitySwitchPending}
        invalid={legalEntitySwitchFailed}
        items={legalEntityItems}
        label={<SelectorLabel>{t('shell.dashboard.legalEntity.accessibleLabel')}</SelectorLabel>}
        placeholder={t('shell.dashboard.legalEntity.placeholder')}
      />
      <SelectorStatus
        id={statusId}
        status={selectorStatus(legalEntitySwitchFailed, legalEntityUnavailable)}
        text={statusText}
      />
    </FormRoot>
  );
};

type DashboardContextSelectorsProps = Pick<
  AuthenticatedDashboardLayoutProps,
  | 'currentLegalEntityId'
  | 'currentTenantId'
  | 'legalEntityChoices'
  | 'legalEntityState'
  | 'legalEntitySwitchFailed'
  | 'legalEntitySwitchPending'
  | 'onLegalEntityChange'
  | 'onTenantChange'
  | 'tenantChoices'
  | 'tenantContextActive'
  | 'tenantContextAvailable'
  | 'onTenantContextChange'
  | 'tenantState'
  | 'tenantSwitchFailed'
  | 'tenantSwitchPending'
>;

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

/** Tenant and legal-entity switchers; the shell keeps them at the foot of the navigation. */
const DashboardContextSelectors = (props: DashboardContextSelectorsProps) => (
  <div className="grid gap-100">
    <DashboardTenantSelector {...props} />
    <DashboardLegalEntitySelector {...props} />
  </div>
);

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

/** Workspace identity: brand mark, product name and the workspace it serves. */
const DashboardBrand = () => {
  const { t } = useModernI18n();
  return (
    <span className="flex min-w-0 items-center gap-150">
      <span className="flex size-icon-control-lg shrink-0 items-center justify-center rounded-md bg-primary text-fg-primary">
        <Icon icon="icon-[mdi--hexagon-multiple-outline]" size="md" />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-semibold text-sm">{t('shell.dashboard.brand')}</span>
        <span className="truncate text-fg-secondary text-xs">{t('shell.dashboard.workspace')}</span>
      </span>
    </span>
  );
};

/** Where am I: group and destination of the current page, shown in the top bar. */
const DashboardTrail = ({ model }: { readonly model: ShellNavigationModel }) => {
  const { t } = useModernI18n();
  if (model.current === undefined) {
    return null;
  }
  return (
    <nav
      aria-label={t('shell.dashboard.breadcrumb.label')}
      className="hidden min-w-0 items-center gap-100 text-fg-secondary text-sm lg:flex"
    >
      <span className="truncate">{model.current.group.label}</span>
      <Icon icon="icon-[mdi--chevron-right]" size="sm" />
      <span aria-current="page" className="truncate font-medium text-fg-primary">
        {model.current.link.label}
      </span>
    </nav>
  );
};

/** Navigation destination as a real link; unavailable destinations stay visible with their reason. */
const DashboardNavigationLink = ({
  collapsedSide,
  link,
}: {
  /** Show a tooltip with the label when the icon rail is collapsed. */
  readonly collapsedSide?: boolean;
  readonly link: ShellNavigationLink;
}) => {
  const { t } = useModernI18n();
  const badge =
    link.state === 'read_only' || link.state === 'deprecated' ? (
      <Badge severity="warning" size="sm">
        {t(link.state === 'read_only' ? 'shell.modules.state.readOnly' : 'shell.modules.state.deprecated')}
      </Badge>
    ) : null;
  const destination =
    link.enabled && link.href !== null ? (
      <Sidebar.Context>
        {(sidebar) => (
          <LinkButton
            aria-current={link.current ? 'page' : undefined}
            as={ShellRouteLink}
            block
            className={link.current ? 'justify-start font-semibold' : 'justify-start hover:bg-overlay'}
            icon={link.icon}
            // Below the breakpoint the navigation is a drawer; choosing a destination dismisses it.
            onClick={() => sidebar.closeMobile()}
            size="sm"
            {...(link.current ? { appearance: 'subtle' as const } : { unstyled: true })}
            severity={link.current ? 'primary' : 'secondary'}
            to={link.href}
          >
            <Sidebar.Label className="min-w-0 flex-1 truncate text-start">{link.label}</Sidebar.Label>
          </LinkButton>
        )}
      </Sidebar.Context>
    ) : (
      <span className="flex h-form-control-sm items-center gap-button-sm p-button-sm text-button-sm text-fg-secondary">
        <Icon icon={link.icon} size="sm" />
        <Sidebar.Label className="min-w-0 flex-1 truncate">{link.label}</Sidebar.Label>
      </span>
    );
  const content =
    badge === null && link.notice === null ? (
      destination
    ) : (
      <div className="grid gap-50">
        {destination}
        <Sidebar.Expanded className="flex flex-wrap items-center gap-100 ps-150">
          {badge}
          {link.notice === null ? null : (
            <StatusText showIcon size="sm" status="warning">
              {link.notice}
            </StatusText>
          )}
        </Sidebar.Expanded>
      </div>
    );
  if (collapsedSide !== true) {
    return content;
  }
  return (
    <Sidebar.Context>
      {(api) =>
        !api.isDesktop || api.isExpanded('start') ? (
          content
        ) : (
          // The label sits close to the rail and closes as soon as the pointer leaves the icon, so it covers as
          // little of the page as possible.
          <Tooltip
            closeDelay={0}
            content={link.label}
            interactive={false}
            offset={{ crossAxis: 0, mainAxis: 8 }}
            placement="right"
            size="sm"
          >
            {content}
          </Tooltip>
        )
      }
    </Sidebar.Context>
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

/**
 * Access administration is tenant work, so it is offered whether or not a company is selected. It is
 * a Shell-owned destination group beside the module navigation, not a module contribution. It lists only the
 * pages the gate lets the person open, and is not shown at all to a person who may open none.
 */
const AccessAdministrationNavigation = ({
  currentPage,
  pages,
}: {
  readonly currentPage: AccessAdministrationPage | undefined;
  readonly pages: readonly AccessAdministrationPage[];
}) => {
  const { t } = useModernI18n();
  const label = t('shell.accessAdmin.accessible.navigation');
  const allowed = new Set(pages);
  const offered = AccessAdministrationPageSchema.literals.filter((page) => allowed.has(page));
  if (offered.length === 0) {
    return null;
  }

  return (
    <section aria-label={label} className="flex flex-col gap-150">
      <Sidebar.Expanded>
        <Sidebar.GroupLabel>{t('shell.accessAdmin.navigation.label')}</Sidebar.GroupLabel>
      </Sidebar.Expanded>
      <nav aria-label={label}>
        <Sidebar.Menu>
          {offered.map((page) => (
            <Sidebar.Item key={page}>
              <DashboardNavigationLink
                collapsedSide
                link={{
                  current: currentPage === page,
                  enabled: true,
                  href: `/access/${page}`,
                  icon: accessAdministrationIcons[page],
                  key: `access-${page}`,
                  label: t(`shell.accessAdmin.navigation.${page}`),
                  notice: null,
                  state: 'active',
                }}
              />
            </Sidebar.Item>
          ))}
        </Sidebar.Menu>
      </nav>
    </section>
  );
};

/** Grouped navigation panel: labelled groups on desktop, icon rail when collapsed, drawer below lg. */
const GroupedSidebarPanel = ({
  accessNavigation,
  model,
  selectors,
}: {
  readonly accessNavigation: ReactNode;
  readonly model: ShellNavigationModel;
  readonly selectors: ReactNode;
}) => {
  const { t } = useModernI18n();
  return (
    <Sidebar.Panel aria-label={t('shell.dashboard.sidebar.label')} side="start">
      <Sidebar.Content>
        <div className="flex justify-end">
          <Sidebar.CloseTrigger aria-label={t('shell.dashboard.navigation.close')} />
        </div>
        <nav aria-label={t('shell.dashboard.navigation.label')} className="grid gap-150">
          <Sidebar.Menu>
            <Sidebar.Item>
              <DashboardNavigationLink collapsedSide link={model.home} />
            </Sidebar.Item>
          </Sidebar.Menu>
          {model.groups.map((group) => (
            <Sidebar.Group key={group.key}>
              <Sidebar.Expanded>
                <Sidebar.GroupLabel>{group.label}</Sidebar.GroupLabel>
              </Sidebar.Expanded>
              <Sidebar.GroupContent>
                <Sidebar.Menu>
                  {group.links.map((link) => (
                    <Sidebar.Item key={link.key}>
                      <DashboardNavigationLink collapsedSide link={link} />
                    </Sidebar.Item>
                  ))}
                </Sidebar.Menu>
              </Sidebar.GroupContent>
            </Sidebar.Group>
          ))}
        </nav>
        {accessNavigation}
      </Sidebar.Content>
      <Sidebar.Footer>
        <Sidebar.Expanded>{selectors}</Sidebar.Expanded>
      </Sidebar.Footer>
    </Sidebar.Panel>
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

const useDashboardRoutePreload = (props: AuthenticatedDashboardLayoutProps) =>
  useIdleRoutePreload(
    props.navigation,
    [props.currentTenantId, props.currentLegalEntityId, props.tenantContextActive, props.compositionRevision].join(
      '\n',
    ),
    props.logoutPending || props.tenantSwitchPending || props.legalEntitySwitchPending,
  );

/** The frame's own name of the page: a status title, the current destination, or home. */
const frameTitle = (title: string | undefined, model: ShellNavigationModel, t: Translate): string =>
  title ?? model.current?.link.label ?? t('shell.dashboard.home.title');

/**
 * Admin frame: a compact full-width top bar (brand, search, current trail, account) above a collapsible,
 * grouped navigation Sidebar. Below the Sidebar breakpoint the same panel opens as a drawer from the top bar.
 * Routed content renders in `<main>` with token spacing and no max width, so dense tables use the full column.
 */
export const AuthenticatedDashboardLayout = (props: AuthenticatedDashboardLayoutProps) => {
  const { language, t } = useModernI18n();
  const { tenantSwitchFailed } = props;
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
  // A record's page names the tab after the record; other pages after their destination.
  const recordTitle = useDocumentTitle();
  const preload = useDashboardRoutePreload(props);

  // Back after sign-out or a tenant switch can restore this page from the back/forward cache with the old session's
  // navigation on screen. Hide it before the browser paints and load the document again, so the server decides.
  const navigate = useNavigate();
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

  useEffect(() => {
    if (tenantSwitchFailed) {
      document.querySelector('#tenant-switch-status')?.scrollIntoView({ block: 'nearest' });
    }
  }, [tenantSwitchFailed]);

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
  // The saved width is re-fitted to the current screen by CSS, next to the expanded or icon-only sidebar.
  useFrameLayoutVariables(
    guideWidthCss(guideWidth, collapsed ? 'var(--width-sidebar-icon)' : 'var(--width-sidebar-expanded)'),
  );

  return (
    <StaffRoutePreloadContext value={preload}>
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
      >
        <DrawerRouteSync />
        <Header
          aria-label={t('shell.dashboard.header.label')}
          className="sticky top-0 z-20 h-700 w-full max-w-none gap-200 border-border-primary border-b bg-base px-200"
          size="sm"
        >
          <Header.Container
            className="flex w-auto shrink-0 flex-nowrap items-center gap-200 lg:min-w-0 lg:shrink"
            position="start"
          >
            {/* Once sign-out has started, navigation, search and the page are hidden; only the account stays. */}
            {props.logoutPending ? null : (
              <Sidebar.Trigger aria-label={t(navigationToggleKey)} side="start" tooltip={t(navigationToggleKey)} />
            )}
            {/* The brand is not a navigation item: the router would mark it current on every page. Brand, trail and
                account name wait for the desktop width; on a tablet they would run under the search field. */}
            <ShellRouteLink aria-current={false} className="hidden no-underline lg:flex" to="/">
              <DashboardBrand />
            </ShellRouteLink>
            {props.logoutPending ? null : <DashboardTrail model={model} />}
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
          <GroupedSidebarPanel
            accessNavigation={
              <AccessAdministrationNavigation currentPage={props.currentAccessPage} pages={accessPages} />
            }
            model={model}
            selectors={
              <DashboardContextSelectors
                currentTenantId={props.currentTenantId}
                legalEntityChoices={props.legalEntityChoices}
                legalEntityState={props.legalEntityState}
                legalEntitySwitchFailed={props.legalEntitySwitchFailed}
                legalEntitySwitchPending={props.legalEntitySwitchPending}
                onLegalEntityChange={(value) => {
                  preload.suspend();
                  props.onLegalEntityChange(value);
                }}
                onTenantChange={(value) => {
                  preload.suspend();
                  props.onTenantChange(value);
                }}
                onTenantContextChange={() => {
                  preload.suspend();
                  props.onTenantContextChange?.();
                }}
                tenantChoices={props.tenantChoices}
                tenantContextActive={props.tenantContextActive}
                tenantContextAvailable={props.tenantContextAvailable}
                tenantState={props.tenantState}
                tenantSwitchFailed={props.tenantSwitchFailed}
                tenantSwitchPending={props.tenantSwitchPending}
                {...(props.currentLegalEntityId === undefined
                  ? {}
                  : { currentLegalEntityId: props.currentLegalEntityId })}
              />
            }
          />
          {/* On desktop the open guide docks beside the page instead of covering it. */}
          <Sidebar.Inset
            {...{ [demoGuidePageAttribute]: '' }}
            className={`relative flex min-w-0 flex-1 flex-col ${guideVisible ? 'lg:pe-(--demo-guide-width)' : ''}`}
          >
            {/* The router keeps the previous page visible until the next one is prepared (code and data); a thin bar
                shows a navigation that takes longer than a moment. */}
            {pendingHref === undefined ? null : (
              <NavigationProgress aria-label={t('shell.dashboard.navigation.pending')} />
            )}
            <div aria-busy={pendingHref !== undefined} className="isolate flex min-w-0 flex-1 flex-col gap-250 p-250">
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
