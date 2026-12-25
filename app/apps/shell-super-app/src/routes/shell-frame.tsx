import { ChoiceField, FormBuilder, FormReact, FormRoot, useAtomSet, useAtomSubscribe } from '@app/core-runtime/ui/form';
import {
  Link as LocalizedLink,
  useI18nRouterAdapter,
  useLocalizedPaths,
  useModernI18n,
} from '@modern-js/plugin-i18n/runtime';
import { useRouter, useRouterState } from '@modern-js/plugin-tanstack/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Icon } from '@techsio/ui-kit/atoms/icon';
import type { IconType } from '@techsio/ui-kit/atoms/icon';
import { Link } from '@techsio/ui-kit/atoms/link';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Menu } from '@techsio/ui-kit/molecules/menu';
import type { MenuItem } from '@techsio/ui-kit/molecules/menu';
import { SearchForm } from '@techsio/ui-kit/molecules/search-form';
import { Header } from '@techsio/ui-kit/organisms/header';
import { Sidebar } from '@techsio/ui-kit/organisms/sidebar';
import { useAppTheme } from '@techsio/ui-kit/theme/theme-provider';
import { UIProvider } from '@techsio/ui-kit/theme/ui-provider';
import { Effect, Fiber, Schema, Semaphore } from 'effect';
import { constVoid } from 'effect/Function';
import { AsyncResult } from 'effect/reactivity';
import type { Atom } from 'effect/reactivity';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { ResolvedModuleTargetSchema } from '../../shared/browser-api.ts';
import { loadRemotePage } from './module-entrypoint-loader.ts';
import type { OntosSearchResult, ShellUnavailableDeployment } from '../../shared/browser-api.ts';
import { browserAtomRuntime, browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { recordLink } from './record-link.ts';
import { useHydrated } from './use-hydrated.ts';
import { useSearchSuggestions } from './use-search-suggestions.ts';

interface DashboardAccount {
  readonly displayName: string;
}

interface DashboardNavigationItem {
  readonly enabled: boolean;
  readonly entrypointKey?: string;
  readonly href?: string;
  readonly label: string;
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

/** The access administration pages in navigation order. */
const AccessAdministrationPageSchema = Schema.Literals(['roles', 'people', 'changes', 'approvals', 'why']);
export type AccessAdministrationPage = typeof AccessAdministrationPageSchema.Type;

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
  readonly tenantChoices: readonly DashboardTenantItem[];
  readonly tenantState: 'available' | 'unavailable';
  readonly tenantSwitchFailed: boolean;
  readonly tenantSwitchPending: boolean;
  readonly title?: string;
  readonly unavailableDeployments: readonly ShellUnavailableDeployment[];
}

interface DashboardTenantSelectorProps {
  readonly currentTenantId: string;
  readonly onTenantChange: (tenantId: string) => void;
  readonly tenantChoices: readonly DashboardTenantItem[];
  readonly tenantState: AuthenticatedDashboardLayoutProps['tenantState'];
  readonly tenantSwitchFailed: boolean;
  readonly tenantSwitchPending: boolean;
}

interface DashboardLegalEntitySelectorProps {
  readonly currentLegalEntityId: string | undefined;
  readonly legalEntityChoices: readonly DashboardLegalEntityItem[];
  readonly legalEntityState: AuthenticatedDashboardLayoutProps['legalEntityState'];
  readonly legalEntitySwitchFailed: boolean;
  readonly legalEntitySwitchPending: boolean;
  readonly onLegalEntityChange: (legalEntityId: string) => void;
}

interface DashboardSearchProps {
  readonly compositionRevision: string | undefined;
  readonly onSearch: (query: string) => void;
}

interface DashboardModuleNavigationItemProps {
  readonly currentEntrypointKey: string | undefined;
  readonly currentModuleId: string | undefined;
  readonly module: DashboardNavigationItem;
}

interface DashboardDeploymentNavigationItemProps {
  readonly deployment: ShellUnavailableDeployment;
}

interface DashboardNavigationProps {
  readonly currentEntrypointKey: string | undefined;
  readonly currentModuleId: string | undefined;
  readonly homeCurrent: boolean | undefined;
  readonly navigation: readonly DashboardNavigationItem[];
  readonly unavailableDeployments: readonly ShellUnavailableDeployment[];
}

interface DashboardHeaderProps extends DashboardSearchProps {
  readonly identity: DashboardAccount;
  readonly logoutPending: boolean;
  readonly onLogout: () => void;
  readonly title: string | undefined;
}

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

const DashboardTenantSelector = ({
  currentTenantId,
  onTenantChange,
  tenantChoices,
  tenantState,
  tenantSwitchFailed,
  tenantSwitchPending,
}: DashboardTenantSelectorProps) => {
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
        label={t('shell.dashboard.tenant.accessibleLabel')}
        placeholder={unavailableText}
      />
      <SelectorStatus id={statusId} status={selectorStatus(tenantSwitchFailed, tenantUnavailable)} text={statusText} />
    </FormRoot>
  );
};

const DashboardLegalEntitySelector = ({
  currentLegalEntityId,
  legalEntityChoices,
  legalEntityState,
  legalEntitySwitchFailed,
  legalEntitySwitchPending,
  onLegalEntityChange,
}: DashboardLegalEntitySelectorProps) => {
  const { t } = useModernI18n();
  const legalEntityItems = legalEntityChoices.map(({ legalEntityId, legalName }) => ({
    label: legalName,
    value: legalEntityId,
  }));
  const legalEntityUnavailable = legalEntityState === 'unavailable';
  const statusId = 'legal-entity-switch-status';
  const statusText = selectorStatusText(legalEntitySwitchPending, legalEntitySwitchFailed, legalEntityUnavailable, {
    failed: t('shell.dashboard.legalEntity.failed'),
    pending: t('shell.dashboard.legalEntity.pending'),
    unavailable: t('shell.dashboard.legalEntity.unavailable'),
  });
  useSwitchOnSubmit(legalEntitySwitchForm.submit, currentLegalEntityId, onLegalEntityChange);
  const showLegalEntity = useAtomSet(legalEntitySwitchForm.setValues);
  useEffect(() => {
    if (!legalEntitySwitchPending) {
      showLegalEntity({ legalEntityId: currentLegalEntityId ?? '' });
    }
  }, [currentLegalEntityId, legalEntitySwitchPending, showLegalEntity]);

  return (
    <FormRoot
      defaultValues={{ legalEntityId: currentLegalEntityId ?? '' }}
      form={legalEntitySwitchForm}
      translateMessage={(message) => t(message, { defaultValue: t('shell.dashboard.legalEntity.failed') })}
    >
      <legalEntitySwitchForm.legalEntityId
        describedBy={statusText === null ? undefined : statusId}
        disabled={legalEntityUnavailable || legalEntitySwitchPending}
        invalid={legalEntitySwitchFailed}
        items={legalEntityItems}
        label={t('shell.dashboard.legalEntity.accessibleLabel')}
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

const DashboardSearchSuggestion = ({ suggestion }: { readonly suggestion: OntosSearchResult }) => {
  const { t } = useModernI18n();
  const link = recordLink(suggestion);

  return (
    <li className="flex flex-wrap items-center gap-100">
      {link === undefined ? (
        <span>{suggestion.title ?? t('shell.search.name_hidden')}</span>
      ) : (
        <Link
          as={LocalizedLink}
          onMouseDown={(event) => {
            // WebKit blurs the input without focusing the link, removing it before click.
            if (event.button === 0) {
              event.preventDefault();
            }
          }}
          {...link}
        >
          {suggestion.title ?? t('shell.search.name_hidden')}
        </Link>
      )}
      <Badge appearance="outline" severity="neutral" size="sm">
        {suggestion.ref.resourceType}
      </Badge>
    </li>
  );
};

/** The search bar: submitting opens the search page; typing shows the caller's typeahead suggestions. */
const DashboardSearch = ({ compositionRevision, onSearch }: DashboardSearchProps) => {
  const [value, setValue] = useState('');
  const [open, setOpen] = useState(false);
  const { language, t } = useModernI18n();
  const suggestions = useSearchSuggestions(compositionRevision, value, language);

  return (
    <div className="col-span-2 row-start-2 min-w-0 flex-1 md:max-w-xl">
      <SearchForm
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            setOpen(false);
          }
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setOpen(false);
          }
        }}
        onSubmit={(event) => {
          event.preventDefault();
          const query = value.trim();
          if (query.length > 0) {
            setOpen(false);
            onSearch(query);
          }
        }}
        onValueChange={(next) => {
          setValue(next);
          setOpen(true);
        }}
        value={value}
      >
        <SearchForm.Label className="sr-only">{t('shell.search.label')}</SearchForm.Label>
        <SearchForm.Control>
          <SearchForm.Input placeholder={t('shell.search.submit')} />
          <SearchForm.ClearButton />
          <SearchForm.Button aria-label={t('shell.search.submit')} showSearchIcon />
        </SearchForm.Control>
        {!open || suggestions.length === 0 ? null : (
          <ul
            aria-label={t('shell.search.suggestions')}
            className="absolute inset-x-0 top-full z-20 mt-100 grid max-h-command-list-max gap-150 overflow-y-auto rounded-md border border-base bg-surface p-200 shadow-md"
          >
            {suggestions.map((suggestion) => (
              <DashboardSearchSuggestion
                key={`${suggestion.ref.moduleId}:${suggestion.ref.resourceType}:${suggestion.ref.resourceId}`}
                suggestion={suggestion}
              />
            ))}
          </ul>
        )}
      </SearchForm>
    </div>
  );
};

const moduleDestination = (module: DashboardNavigationItem) =>
  module.enabled && !module.unavailable ? module.href : undefined;

const accessDestination = (page: AccessAdministrationPage) => `/access/${page}`;

// Pages remount the sidebar. A router preload already in flight keeps the single background
// slot until it settles; link intent and navigation never wait for that slot.
const resolvedPage = Schema.is(
  Schema.Struct({ state: Schema.Literal('resolved'), target: ResolvedModuleTargetSchema }),
);
const backgroundPreload = Semaphore.makeUnsafe(1);

const SidebarPreload = ({ navigation }: Pick<DashboardNavigationProps, 'navigation'>) => {
  const router = useRouter();
  const current = useRouterState({
    select: ({ location, status }) => (status === 'idle' ? location.pathname : undefined),
  });
  const { language } = useModernI18n();
  const { localizePath } = useLocalizedPaths();

  useEffect(() => {
    if (current === undefined) {
      return constVoid;
    }
    const destinations = new Set([localizePath('/', language)]);
    for (const module of navigation) {
      const href = moduleDestination(module);
      if (href !== undefined) {
        destinations.add(localizePath(href, language));
      }
    }
    for (const page of AccessAdministrationPageSchema.literals) {
      destinations.add(localizePath(accessDestination(page), language));
    }
    destinations.delete(current.replace(/\/$/u, ''));

    const preload = browserRuntime.runFork(
      Effect.forEach(
        destinations,
        (to) =>
          Effect.tryPromise(() => router.preloadRoute({ to })).pipe(
            Effect.flatMap((matches) => {
              const model: unknown = matches?.at(-1)?.loaderData;
              return resolvedPage(model) ? Effect.asVoid(loadRemotePage(model.target)) : Effect.void;
            }),
            Effect.timeout('30 seconds'),
            Effect.ignore({ log: 'Debug', message: `Sidebar preload failed: ${to}` }),
            Effect.uninterruptible,
            Effect.when(Effect.sync(() => router.state.status === 'idle')),
          ),
        { concurrency: 1, discard: true },
      ).pipe(Semaphore.withPermit(backgroundPreload)),
    );
    return () => {
      void browserRuntime.runPromise(Fiber.interrupt(preload));
    };
  }, [current, language, localizePath, navigation, router]);

  return null;
};

const SidebarLink = ({
  current,
  icon,
  label,
  to,
}: {
  readonly current: boolean;
  readonly icon: IconType;
  readonly label: string;
  readonly to: string;
}) => (
  <Sidebar.Context>
    {({ closeMobile }) => (
      <Link
        aria-current={current ? 'page' : undefined}
        as={LocalizedLink}
        className={`flex w-full min-w-0 items-center gap-150 rounded-md px-150 py-150 text-fg-primary no-underline ${current ? 'bg-primary-light font-semibold' : 'hover:bg-base-dark'}`}
        onClick={closeMobile}
        prefetch="intent"
        preloadDelay={0}
        size="sm"
        to={to}
      >
        <Icon icon={icon} size="md" />
        <Sidebar.Label>{label}</Sidebar.Label>
      </Link>
    )}
  </Sidebar.Context>
);

const DashboardModuleNavigationItem = ({
  currentEntrypointKey,
  currentModuleId,
  module,
}: DashboardModuleNavigationItemProps) => {
  const { t } = useModernI18n();
  const href = moduleDestination(module);
  const current =
    currentModuleId === module.moduleId &&
    (module.entrypointKey === undefined || module.entrypointKey === currentEntrypointKey);
  const label =
    module.entrypointKey === undefined
      ? module.label
      : t(`shell.dashboard.navigation.pages.${module.entrypointKey.replaceAll('.', '-')}`, {
          defaultValue: module.label,
        });

  return (
    <Sidebar.Item className="flex flex-wrap items-center gap-100">
      {href === undefined ? (
        <span className="px-150 py-100 text-sm">{label}</span>
      ) : (
        <SidebarLink
          current={current}
          icon={current ? 'token-icon-folder-open' : 'token-icon-folder'}
          label={label}
          to={href}
        />
      )}
      {module.state === 'read_only' ? (
        <Badge severity="warning" size="sm">
          {t('shell.modules.state.readOnly')}
        </Badge>
      ) : null}
      {module.state === 'deprecated' ? (
        <Badge severity="warning" size="sm">
          {t('shell.modules.state.deprecated')}
        </Badge>
      ) : null}
      {module.unavailable ? (
        <StatusText showIcon size="sm" status="warning">
          {t('shell.modules.unavailable')}
        </StatusText>
      ) : null}
    </Sidebar.Item>
  );
};

const DashboardDeploymentNavigationItem = ({ deployment }: DashboardDeploymentNavigationItemProps) => {
  const { t } = useModernI18n();

  return (
    <Sidebar.Item className="flex flex-wrap items-center gap-100 break-words px-150 py-100 text-sm">
      <span>{deployment.appId}</span>
      <StatusText showIcon size="sm" status="warning">
        {t(`shell.modules.discovery.${deployment.status === 'unavailable' ? deployment.reason : deployment.status}`)}
      </StatusText>
    </Sidebar.Item>
  );
};

const DashboardNavigation = ({
  currentEntrypointKey,
  currentModuleId,
  homeCurrent = true,
  navigation,
  unavailableDeployments,
}: DashboardNavigationProps) => {
  const { t } = useModernI18n();

  return (
    <nav aria-label={t('shell.dashboard.navigation.label')}>
      <Sidebar.Menu>
        <Sidebar.Item>
          <SidebarLink
            current={homeCurrent && currentModuleId === undefined}
            icon="token-icon-home"
            label={t('shell.dashboard.navigation.home')}
            to="/"
          />
        </Sidebar.Item>
        {navigation.map((module) => (
          <DashboardModuleNavigationItem
            currentEntrypointKey={currentEntrypointKey}
            currentModuleId={currentModuleId}
            key={module.entrypointKey ?? module.moduleId}
            module={module}
          />
        ))}
        {unavailableDeployments.map((deployment) => (
          <DashboardDeploymentNavigationItem deployment={deployment} key={deployment.appId} />
        ))}
      </Sidebar.Menu>
    </nav>
  );
};

const accessIcons = {
  approvals: 'token-icon-check-circle',
  changes: 'token-icon-file-document',
  people: 'token-icon-clipboard',
  roles: 'icon-[mdi--cog-outline]',
  why: 'token-icon-information',
} satisfies Record<AccessAdministrationPage, IconType>;

/** Access administration is tenant work, so it is offered whether or not a company is selected. */
const AccessAdministrationNavigation = ({
  currentPage,
}: {
  readonly currentPage: AccessAdministrationPage | undefined;
}) => {
  const { t } = useModernI18n();
  const label = t('shell.accessAdmin.accessible.navigation');

  return (
    <section aria-label={label}>
      <Sidebar.Group>
        <Sidebar.GroupLabel>{t('shell.accessAdmin.navigation.label')}</Sidebar.GroupLabel>
        <nav aria-label={label}>
          <Sidebar.Menu>
            {AccessAdministrationPageSchema.literals.map((page) => (
              <Sidebar.Item key={page}>
                <SidebarLink
                  current={currentPage === page}
                  icon={accessIcons[page]}
                  label={t(`shell.accessAdmin.navigation.${page}`)}
                  to={accessDestination(page)}
                />
              </Sidebar.Item>
            ))}
          </Sidebar.Menu>
        </nav>
      </Sidebar.Group>
    </section>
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
        triggerText={t('shell.dashboard.appearance.label')}
      />
    </Header.ActionItem>
  );
};

const DashboardHeader = ({
  compositionRevision,
  identity,
  logoutPending,
  onLogout,
  onSearch,
  title,
}: DashboardHeaderProps) => {
  const { t } = useModernI18n();
  const hydrated = useHydrated();
  const accountItems: MenuItem[] = [
    {
      disabled: logoutPending,
      label: t(logoutPending ? 'shell.auth.logout.pending' : 'shell.auth.logout.action'),
      type: 'action',
      value: 'logout',
    },
  ];

  return (
    <UIProvider size="sm">
      <Header
        aria-label={t('shell.dashboard.header.label')}
        className="grid grid-cols-2 items-center gap-150 border-b border-base px-200 py-150 md:flex"
      >
        <div className="flex min-w-0 items-center gap-150 md:flex-1">
          <Sidebar.Trigger aria-label={t('shell.dashboard.sidebar.toggle')} />
          {title === undefined ? null : <h1 className="truncate font-semibold">{title}</h1>}
        </div>
        <DashboardSearch compositionRevision={compositionRevision} onSearch={onSearch} />
        <Header.Container className="md:flex-1" position="end">
          <Header.Actions>
            <DashboardAppearance />
            <Header.ActionItem data-hydrated={hydrated || undefined}>
              <Menu
                aria-label={t('shell.dashboard.account.label')}
                items={accountItems}
                onSelect={({ value }) => {
                  if (value === 'logout') {
                    onLogout();
                  }
                }}
                triggerText={identity.displayName}
              />
            </Header.ActionItem>
          </Header.Actions>
        </Header.Container>
      </Header>
    </UIProvider>
  );
};

export const AuthenticatedDashboardLayout = (props: AuthenticatedDashboardLayoutProps) => {
  const { t } = useModernI18n();
  const { tenantSwitchFailed } = props;
  const { hasRouter } = useI18nRouterAdapter();
  const switching = props.logoutPending || props.tenantSwitchPending || props.legalEntitySwitchPending;

  useEffect(() => {
    if (tenantSwitchFailed) {
      document.querySelector('#tenant-switch-status')?.scrollIntoView({ block: 'nearest' });
    }
  }, [tenantSwitchFailed]);

  return (
    <Sidebar collapsible={{ start: 'offcanvas' }}>
      {hasRouter && !switching ? <SidebarPreload navigation={props.navigation} /> : null}
      {props.compositionRevision === undefined ? null : (
        <meta content={props.compositionRevision} name="ontos-composition-revision" />
      )}
      <Sidebar.Panel aria-label={t('shell.dashboard.sidebar.label')}>
        <Sidebar.Header>
          <div className="flex items-center justify-between">
            <span className="px-150 text-lg font-semibold">{t('shell.dashboard.brand')}</span>
            <Sidebar.CloseTrigger aria-label={t('shell.dashboard.sidebar.close')} />
          </div>
        </Sidebar.Header>
        <Sidebar.Content>
          <DashboardNavigation
            currentEntrypointKey={props.currentEntrypointKey}
            currentModuleId={props.currentModuleId}
            homeCurrent={props.currentAccessPage === undefined && (props.homeCurrent ?? true)}
            navigation={props.navigation}
            unavailableDeployments={props.unavailableDeployments}
          />
          <AccessAdministrationNavigation currentPage={props.currentAccessPage} />
        </Sidebar.Content>
        <Sidebar.Footer>
          <UIProvider size="sm">
            <DashboardTenantSelector
              currentTenantId={props.currentTenantId}
              onTenantChange={props.onTenantChange}
              tenantChoices={props.tenantChoices}
              tenantState={props.tenantState}
              tenantSwitchFailed={props.tenantSwitchFailed}
              tenantSwitchPending={props.tenantSwitchPending}
            />
            <DashboardLegalEntitySelector
              currentLegalEntityId={props.currentLegalEntityId}
              legalEntityChoices={props.legalEntityChoices}
              legalEntityState={props.legalEntityState}
              legalEntitySwitchFailed={props.legalEntitySwitchFailed}
              legalEntitySwitchPending={props.legalEntitySwitchPending}
              onLegalEntityChange={props.onLegalEntityChange}
            />
          </UIProvider>
        </Sidebar.Footer>
      </Sidebar.Panel>
      <Sidebar.Inset className="flex flex-col">
        <DashboardHeader
          compositionRevision={props.compositionRevision}
          identity={props.identity}
          logoutPending={props.logoutPending}
          onLogout={props.onLogout}
          onSearch={props.onSearch}
          title={props.title}
        />
        <div className="min-w-0 flex-1 px-150 py-200">{props.children}</div>
      </Sidebar.Inset>
    </Sidebar>
  );
};
