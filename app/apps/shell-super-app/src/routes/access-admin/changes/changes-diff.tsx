import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Table } from '@techsio/ui-kit/organisms/table';
import { Match } from 'effect';

import type {
  ChangeCellView,
  ChangeItemView,
  ChangeReceiptView,
  DeclarationView,
  RoleChangeView,
} from './changes-model.ts';

const NONE_KEY = 'shell.accessAdmin.common.none';
const NOT_AVAILABLE_KEY = 'shell.accessAdmin.common.notAvailable';

export const scopeKeys = {
  all: 'shell.accessAdmin.role.scopeAll',
  assigned: 'shell.accessAdmin.role.scopeAssigned',
  entrusted: 'shell.accessAdmin.role.scopeEntrusted',
  targets: 'shell.accessAdmin.role.scopeTargets',
  team: 'shell.accessAdmin.role.scopeTeam',
} as const;

export const ChangeCells = ({ cells }: { readonly cells: readonly ChangeCellView[] }) => {
  const { t } = useModernI18n();
  if (cells.length === 0) {
    return <p>{t(NONE_KEY)}</p>;
  }
  return (
    <ul className="grid gap-150">
      {cells.map((cell) => (
        <li className="grid gap-100" key={`${cell.capabilityKey}:${cell.mode}:${cell.selector._tag}`}>
          <span>{cell.capabilityKey}</span>
          <span>{t(`shell.accessAdmin.mode.${cell.mode}`)}</span>
          <span>{t(scopeKeys[cell.selector._tag])}</span>
          {Match.value(cell.selector).pipe(
            Match.tag('targets', (selector) => <span>{selector.recordKeys.join(', ')}</span>),
            Match.tag('all', 'assigned', 'entrusted', 'team', () => null),
            Match.exhaustive,
          )}
          {cell.amountCeiling !== undefined && (
            <span>
              {t('shell.accessAdmin.changes.amountCeiling', {
                amount: cell.amountCeiling.limitMinor,
                currency: cell.amountCeiling.currency,
              })}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
};

const MISSING_VALUE = '—';

/** Every fact of a declaration that can change, each in the words the rest of the screens use. */
const declarationRows = (
  t: (key: string) => string,
): readonly { readonly label: string; readonly value: (facts: DeclarationView) => string | undefined }[] => {
  const joined = (values: readonly string[]) => (values.length === 0 ? t(NONE_KEY) : values.join(', '));
  return [
    { label: 'permission', value: (facts) => facts.capabilityKey },
    { label: 'kind', value: (facts) => t(`shell.accessAdmin.kind.${facts.kind}`) },
    { label: 'risk', value: (facts) => t(`shell.accessAdmin.risk.${facts.risk}`) },
    {
      label: 'modes',
      value: (facts) => joined(facts.modes.map((mode) => t(`shell.accessAdmin.mode.${mode}`)).toSorted()),
    },
    {
      label: 'selectors',
      value: (facts) => joined(facts.selectors.map((selector) => t(scopeKeys[selector])).toSorted()),
    },
    { label: 'fields', value: (facts) => (facts.fields === undefined ? undefined : joined(facts.fields.toSorted())) },
    { label: 'meaningVersion', value: (facts) => facts.meaningVersion },
    { label: 'fieldClass', value: (facts) => facts.fieldClass },
    { label: 'amountInput', value: (facts) => facts.amountInput },
    { label: 'parentKey', value: (facts) => facts.parentKey },
    {
      label: 'admitsAdminSurface',
      value: (facts) =>
        facts.admitsAdminSurface === undefined
          ? undefined
          : t(`shell.accessAdmin.changes.declaration.${facts.admitsAdminSurface ? 'yes' : 'no'}`),
    },
    {
      label: 'ephemeral',
      value: (facts) => (facts.ephemeral === true ? t('shell.accessAdmin.changes.declaration.yes') : undefined),
    },
  ];
};

/** What the release changed about the declaration itself, apart from what a role would receive. */
export const ChangeDeclaration = ({ declaration }: { readonly declaration: ChangeItemView['declaration'] }) => {
  const { t } = useModernI18n();
  const { after, before } = declaration;
  if (after === undefined && before === undefined) {
    return <p>{t(NOT_AVAILABLE_KEY)}</p>;
  }
  // Between two declarations only what differs is listed; one side alone lists what it declares.
  const rows = declarationRows(t).flatMap(({ label, value }) => {
    const row = {
      after: after === undefined ? undefined : value(after),
      before: before === undefined ? undefined : value(before),
      label,
    };
    const listed =
      before === undefined || after === undefined
        ? row.before !== undefined || row.after !== undefined
        : row.before !== row.after;
    return listed ? [row] : [];
  });
  // A path leaving a group does not become visible to anyone, which the two columns alone would suggest.
  const kept = new Set(after?.fields);
  const removed = after === undefined ? [] : (before?.fields ?? []).filter((path) => !kept.has(path)).toSorted();
  const table = (
    <Table>
      <Table.Caption>{t('shell.accessAdmin.changes.declaration.title')}</Table.Caption>
      <Table.Header>
        <Table.Row>
          <Table.ColumnHeader scope="col">{t('shell.accessAdmin.changes.declaration.property')}</Table.ColumnHeader>
          <Table.ColumnHeader scope="col">{t('shell.accessAdmin.common.beforeState')}</Table.ColumnHeader>
          <Table.ColumnHeader scope="col">{t('shell.accessAdmin.common.afterState')}</Table.ColumnHeader>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {rows.map((row) => (
          <Table.Row key={row.label}>
            <Table.ColumnHeader scope="row">
              {t(`shell.accessAdmin.changes.declaration.${row.label}`)}
            </Table.ColumnHeader>
            <Table.Cell>{row.before ?? MISSING_VALUE}</Table.Cell>
            <Table.Cell>{row.after ?? MISSING_VALUE}</Table.Cell>
          </Table.Row>
        ))}
      </Table.Body>
    </Table>
  );
  return removed.length === 0 ? (
    table
  ) : (
    <div className="grid gap-100">
      {table}
      <p>{t('shell.accessAdmin.changes.declaration.fieldsRemoved', { fields: removed.join(', ') })}</p>
    </div>
  );
};

export const ChangeRoleDiff = ({ changes }: { readonly changes: readonly RoleChangeView[] | null }) => {
  const { t } = useModernI18n();
  if (changes === null) {
    return <p>{t(NOT_AVAILABLE_KEY)}</p>;
  }
  if (changes.length === 0) {
    return <p>{t('shell.accessAdmin.changes.noRoleChanges')}</p>;
  }
  return (
    <div className="grid gap-200">
      {changes.map((change) => (
        <section className="grid gap-150" key={change.roleId}>
          <h4>{change.roleName}</h4>
          <p>
            {change.legalEntityId === undefined
              ? t('shell.accessAdmin.role.createScopeTenant')
              : t('shell.accessAdmin.role.companyScope', { id: change.legalEntityId })}
          </p>
          <dl>
            <dt>{t('shell.accessAdmin.changes.roleRevision')}</dt>
            <dd>{change.expectedRevisionId}</dd>
          </dl>
          <div className="grid gap-200 md:grid-cols-2">
            <div>
              <h5>{t('shell.accessAdmin.common.beforeState')}</h5>
              <ChangeCells cells={change.before} />
            </div>
            <div>
              <h5>{t('shell.accessAdmin.common.afterState')}</h5>
              <ChangeCells cells={change.after} />
            </div>
          </div>
        </section>
      ))}
    </div>
  );
};

export const ChangeSkips = ({ skipped }: { readonly skipped: ChangeReceiptView['skipped'] | null }) => {
  const { t } = useModernI18n();
  if (skipped === null || skipped.length === 0) {
    return (
      <p>
        {t('shell.accessAdmin.changes.undoSkips', {
          items: t(skipped === null ? NOT_AVAILABLE_KEY : NONE_KEY),
        })}
      </p>
    );
  }
  return (
    <ul className="grid gap-150">
      {skipped.map((skip) => (
        <li key={`${skip.roleId}:${skip.capabilityKey}:${skip.slot}`}>
          {t('shell.accessAdmin.changes.undoSkippedItem', {
            item: skip.capabilityKey,
            reason: t(`shell.accessAdmin.changes.skipReason.${skip.reason}`),
            role: skip.roleId,
          })}
        </li>
      ))}
    </ul>
  );
};
