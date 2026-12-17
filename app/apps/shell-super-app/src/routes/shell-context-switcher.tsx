import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Breadcrumb } from '@techsio/ui-kit/molecules/breadcrumb';
import type { BreadcrumbSwitcherChildLevel, BreadcrumbSwitcherLevel } from '@techsio/ui-kit/molecules/breadcrumb';

export interface ShellContextSwitcherProps {
  /** Only the current company's initials; its names move to a tooltip. */
  readonly collapsed: boolean;
  readonly currentLegalEntityId?: string | undefined;
  readonly currentTenantId: string;
  readonly legalEntityChoices: readonly { readonly legalEntityId: string; readonly legalName: string }[];
  readonly legalEntityState: 'available' | 'unavailable';
  readonly legalEntitySwitchFailed: boolean;
  readonly legalEntitySwitchPending: boolean;
  readonly onLegalEntityChange: (legalEntityId: string) => void;
  readonly onTenantChange: (tenantId: string) => void;
  readonly onTenantContextChange: () => void;
  readonly tenantChoices: readonly { readonly name: string; readonly tenantId: string }[];
  readonly tenantContextActive?: boolean | undefined;
  readonly tenantContextAvailable?: boolean | undefined;
  readonly tenantState: 'available' | 'unavailable';
  readonly tenantSwitchFailed: boolean;
  readonly tenantSwitchPending: boolean;
}

type LevelStatus = Pick<BreadcrumbSwitcherLevel, 'status' | 'statusText'>;

/** A running switch hides the previous failure; a failure still offers the choices for another try. */
const levelStatus = (
  state: { readonly failed: boolean; readonly pending: boolean; readonly unavailable: boolean },
  messages: { readonly failed: string; readonly pending: string; readonly unavailable: string },
): LevelStatus => {
  if (state.pending) {
    return { status: 'pending', statusText: messages.pending };
  }
  if (state.failed) {
    return { status: 'error', statusText: messages.failed };
  }
  return state.unavailable ? { status: 'unavailable', statusText: messages.unavailable } : {};
};

/** The tenant and the company the session works in, switched in place in the top bar's breadcrumb. */
export const ShellContextSwitcher = (props: ShellContextSwitcherProps) => {
  const { t } = useModernI18n();
  const tenantContextActive = props.tenantContextActive === true;
  const tenantName = props.tenantChoices.find(({ tenantId }) => tenantId === props.currentTenantId)?.name;
  // The switcher reads `null` as "works without a company". A session that has not chosen yet is neither, so it
  // keeps an id no company has and the button asks for a choice.
  const currentCompany = tenantContextActive ? null : (props.currentLegalEntityId ?? '');

  const companies: BreadcrumbSwitcherChildLevel = {
    label:
      tenantName === undefined
        ? t('shell.dashboard.contextSwitch.companies')
        : t('shell.dashboard.contextSwitch.companiesOf', { tenant: tenantName }),
    noMatchText: (query) => t('shell.dashboard.contextSwitch.noMatch', { query }),
    onValueChange: props.onLegalEntityChange,
    options: props.legalEntityChoices.map(({ legalEntityId, legalName }) => ({
      label: legalName,
      value: legalEntityId,
    })),
    placeholder: t('shell.dashboard.legalEntity.placeholder'),
    searchPlaceholder: t('shell.dashboard.contextSwitch.search'),
    value: currentCompany,
    ...levelStatus(
      {
        failed: props.legalEntitySwitchFailed,
        pending: props.legalEntitySwitchPending,
        unavailable: props.legalEntityState === 'unavailable',
      },
      {
        failed: t('shell.dashboard.legalEntity.failed'),
        pending: t('shell.dashboard.legalEntity.pending'),
        unavailable: t('shell.dashboard.legalEntity.unavailable'),
      },
    ),
  };
  if (tenantContextActive || props.tenantContextAvailable === true) {
    companies.none = { label: t('shell.dashboard.legalEntity.tenantContext'), onSelect: props.onTenantContextChange };
  }

  return (
    <Breadcrumb.Switcher
      child={companies}
      collapsed={props.collapsed}
      label={t('shell.dashboard.contextSwitch.label')}
      parent={{
        label: t('shell.dashboard.contextSwitch.tenants'),
        onValueChange: props.onTenantChange,
        options: props.tenantChoices.map(({ name, tenantId }) => ({ label: name, value: tenantId })),
        placeholder: t('shell.dashboard.tenant.accessibleLabel'),
        value: props.currentTenantId,
        ...levelStatus(
          {
            failed: props.tenantSwitchFailed,
            pending: props.tenantSwitchPending,
            unavailable: props.tenantState === 'unavailable',
          },
          {
            failed: t('shell.dashboard.tenant.failed'),
            pending: t('shell.dashboard.tenant.pending'),
            unavailable: t('shell.dashboard.tenant.unavailable'),
          },
        ),
      }}
    />
  );
};
