// The company's homepage sections in the order the e-shop shows them, with the commands of one row.
import { ScrollRegion } from '@app/admin-ui';
import type { HomepageSection } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Table } from '@techsio/ui-kit/organisms/table';
import { domainName, useSectionText, validityText } from './section-text.ts';

export interface SectionsTableProps {
  /** A command runs: no other one may start. */
  readonly busy: boolean;
  readonly canManage: boolean;
  readonly onDelete: (section: HomepageSection) => void;
  readonly onDuplicate: (section: HomepageSection) => void;
  readonly onEdit: (section: HomepageSection) => void;
  readonly onMove: (from: number, to: number) => void;
  readonly onPreview: (section: HomepageSection) => void;
  readonly onToggle: (section: HomepageSection) => void;
  readonly sections: readonly HomepageSection[];
}

interface RowButton {
  readonly disabled: boolean;
  readonly icon: `icon-[${string}]`;
  readonly key: string;
  readonly onClick: () => void;
}

export const SectionsTable = ({
  busy,
  canManage,
  onDelete,
  onDuplicate,
  onEdit,
  onMove,
  onPreview,
  onToggle,
  sections,
}: SectionsTableProps) => {
  const k = useSectionText();
  const buttonsOf = (section: HomepageSection, index: number): readonly RowButton[] => [
    ...(canManage
      ? ([
          {
            disabled: busy || index === 0,
            icon: 'icon-[mdi--arrow-up]',
            key: 'moveUp',
            onClick: () => onMove(index, index - 1),
          },
          {
            disabled: busy || index === sections.length - 1,
            icon: 'icon-[mdi--arrow-down]',
            key: 'moveDown',
            onClick: () => onMove(index, index + 1),
          },
        ] as const)
      : []),
    { disabled: false, icon: 'icon-[mdi--eye-outline]', key: 'preview', onClick: () => onPreview(section) },
    ...(canManage
      ? ([
          { disabled: busy, icon: 'icon-[mdi--pencil-outline]', key: 'edit', onClick: () => onEdit(section) },
          {
            disabled: busy,
            icon: section.active ? 'icon-[mdi--pause]' : 'icon-[mdi--play]',
            key: section.active ? 'deactivate' : 'activate',
            onClick: () => onToggle(section),
          },
          { disabled: busy, icon: 'icon-[mdi--content-copy]', key: 'duplicate', onClick: () => onDuplicate(section) },
          { disabled: busy, icon: 'icon-[mdi--delete-outline]', key: 'delete', onClick: () => onDelete(section) },
        ] as const)
      : []),
  ];
  return (
    <ScrollRegion label={k('title')}>
      <Table appearance="line" size="sm">
        <Table.Header>
          <Table.Row>
            <Table.ColumnHeader>{k('columns.name')}</Table.ColumnHeader>
            <Table.ColumnHeader>{k('columns.domains')}</Table.ColumnHeader>
            <Table.ColumnHeader>{k('columns.mode')}</Table.ColumnHeader>
            <Table.ColumnHeader align="end">{k('columns.maximumCards')}</Table.ColumnHeader>
            <Table.ColumnHeader>{k('columns.validity')}</Table.ColumnHeader>
            <Table.ColumnHeader>{k('columns.actions')}</Table.ColumnHeader>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {sections.map((section, index) => (
            <Table.Row key={section.id}>
              <Table.Cell>
                <span className="flex flex-wrap items-center gap-100">
                  <span className="font-medium">{section.settings.name}</span>
                  <Badge severity={section.active ? 'success' : 'neutral'} size="sm">
                    {k(section.active ? 'active' : 'inactive')}
                  </Badge>
                </span>
              </Table.Cell>
              <Table.Cell>{section.settings.domains.map((domain) => domainName(k, domain)).join(', ')}</Table.Cell>
              <Table.Cell>{k(`modes.${section.settings.selection.mode}`)}</Table.Cell>
              <Table.Cell align="end" className="tabular-nums">
                {section.settings.maximumCards}
              </Table.Cell>
              <Table.Cell>{validityText(k, section.settings.validity)}</Table.Cell>
              <Table.Cell>
                <span className="flex items-center gap-50">
                  {buttonsOf(section, index).map(({ disabled, icon, key, onClick }) => (
                    <Button
                      appearance="ghost"
                      aria-label={k(`rowActions.${key}Of`, { name: section.settings.name })}
                      disabled={disabled}
                      icon={icon}
                      key={key}
                      onClick={onClick}
                      severity="secondary"
                      size="sm"
                      title={k(`rowActions.${key}`)}
                      type="button"
                    />
                  ))}
                </span>
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
    </ScrollRegion>
  );
};
