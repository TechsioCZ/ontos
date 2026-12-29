import { Link } from '@techsio/ui-kit/atoms/link';
import type { ReactNode } from 'react';
import { EmptyState } from '@app/admin-ui';
import { FormInput } from '@app/admin-ui/form-controls';
import { SelectTemplate } from '@app/admin-ui/select-template';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { DataTable } from '@techsio/ui-kit/organisms/data-table';
import type { ColumnDef } from '@techsio/ui-kit/organisms/data-table';
import { paginationProps } from '../../../../form-number.ts';
import { selectItem } from '../../../../ui/select-item.ts';
import type { CatalogUrl } from './catalog-url.ts';
import { directorySizes, memberSizes, pageChange } from './catalog-url.ts';
import { useProductLabel } from './product-form-labels.ts';
import { useTableTranslations } from './products-format.ts';
import type { ProductsPage } from './products-table.tsx';

/** Native address for copy, bookmark, middle click and open in a new tab; ordinary clicks stay in the router. */
export const CatalogLink = ({
  children,
  go,
  href,
}: {
  readonly children: ReactNode;
  readonly go: CatalogUrl['go'];
  readonly href: string;
}) => (
  <Link
    href={href}
    onClick={(event) => {
      event.stopPropagation();
      if (event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        go(href);
      }
    }}
    size="current"
  >
    {children}
  </Link>
);

export const CatalogSearch = ({ label, url }: { readonly label: string; readonly url: CatalogUrl }) => (
  <div className="w-64 max-w-full">
    <FormInput
      label={label}
      maxLength={200}
      name="q"
      onChange={(event) => url.update({ page: null, q: event.currentTarget.value }, true)}
      placeholder={label}
      size="sm"
      type="search"
      value={url.query.q ?? ''}
    />
  </div>
);

export const CatalogSelect = ({
  label,
  name,
  onChange,
  options,
  value,
}: {
  readonly label: string;
  readonly name: string;
  readonly onChange: (value: string) => void;
  readonly options: readonly (readonly [string, string])[];
  readonly value: string;
}) => (
  <div className="w-48 max-w-full">
    <SelectTemplate
      items={options.map(([key, text]) => selectItem(key, text))}
      label={label}
      name={name}
      onValueChange={({ value: [next] }) => {
        if (next !== undefined) {
          onChange(next);
        }
      }}
      placeholder={label}
      size="sm"
      value={[value]}
    />
  </div>
);

interface CatalogTableProps<T extends { readonly id: string }> {
  readonly columns: ColumnDef<T>[];
  readonly count: number;
  readonly detail?: boolean;
  readonly empty: string;
  readonly label: (item: T) => string;
  readonly onClear?: (() => void) | undefined;
  readonly onOpen?: (item: T) => void;
  readonly page: ProductsPage;
  readonly rows: readonly T[];
  readonly url: CatalogUrl;
}

/** Same table, paging and translations as Products. Rows are already the requested slice. */
export const CatalogTable = <T extends { readonly id: string }>({
  columns,
  count,
  detail = false,
  empty,
  label,
  onClear,
  onOpen,
  page,
  rows,
  url,
}: CatalogTableProps<T>) => {
  const { t } = useModernI18n();
  const k = useProductLabel();
  return (
    <DataTable<T>
      className="min-h-0 flex-1"
      columns={columns}
      data={[...rows]}
      enablePagination
      enableSorting={false}
      enableVirtualization
      getRowId={(row) => row.id}
      getRowLabel={(row) => label(row.original)}
      manualPagination
      maxHeight="100%"
      onPaginationChange={(next) => url.update(pageChange(next, detail))}
      {...(onOpen === undefined ? {} : { onRowClick: (row) => onOpen(row.original) })}
      pageSizeOptions={detail ? memberSizes : directorySizes}
      pagination={page}
      paginationProps={paginationProps(t)}
      renderEmpty={() => (
        <EmptyState
          action={
            onClear === undefined ? undefined : (
              <Button appearance="outline" onClick={onClear} severity="secondary" size="sm">
                {k('common.clearFilters')}
              </Button>
            )
          }
          title={empty}
        />
      )}
      rowCount={count}
      size="sm"
      stickyHeader
      tableLayout="fixed"
      translations={useTableTranslations()}
    />
  );
};
