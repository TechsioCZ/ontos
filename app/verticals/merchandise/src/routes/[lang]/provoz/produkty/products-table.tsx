import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { DataTable } from '@techsio/ui-kit/organisms/data-table';
import type { TanstackTable } from '@techsio/ui-kit/organisms/data-table';
import { EmptyState } from '@app/admin-ui';
import type { RowIntentProps } from '@app/admin-ui';
import { Schema } from 'effect';
import type { ProductRecord } from '../../../../../shared/apis/records.ts';
import { paginationProps } from '../../../../form-number.ts';
import type { TagsOf } from '../../../../tags/subject-tags.ts';
import { productColumns } from './products-columns.tsx';
import { useTableTranslations } from './products-format.ts';

const ProductsTableStatusSchema = Schema.Literals(['loading', 'error', 'ready']);
export type ProductsTableStatus = typeof ProductsTableStatusSchema.Type;

export interface ProductsPage {
  readonly pageIndex: number;
  readonly pageSize: number;
}

export interface ProductsTableProps {
  readonly canWrite: boolean;
  readonly detailHref: (id: ProductRecord['id']) => string;
  readonly filtersActive: boolean;
  readonly onClearFilters: () => void;
  readonly onCreate: () => void;
  readonly onOpen: (id: ProductRecord['id']) => void;
  readonly onPaginationChange: (next: ProductsPage) => void;
  readonly onReady?: ((table: TanstackTable<ProductRecord>) => void) | undefined;
  readonly onRetry: () => void;
  readonly onSelectionChange: (next: Record<string, true>) => void;
  /** The page the server returned; `rowCount` is the number of all matching products. */
  readonly pagination: ProductsPage;
  readonly rowCount: number;
  /** Row events that warm the detail of the row about to be opened. */
  readonly rowIntent: RowIntentProps;
  readonly rows: readonly ProductRecord[];
  readonly selection: Record<string, true>;
  readonly status: ProductsTableStatus;
  readonly tagsOf: TagsOf;
}

/**
 * Products DataTable over one server page: paging asks the server for the next page, sorting is the page's sort
 * control. Three empty states: load error, no filter results, first use.
 */
export const ProductsTable = ({
  canWrite,
  detailHref,
  filtersActive,
  onClearFilters,
  onCreate,
  onOpen,
  onPaginationChange,
  onReady,
  onRetry,
  onSelectionChange,
  pagination,
  rowCount,
  rowIntent,
  rows,
  selection,
  status,
  tagsOf,
}: ProductsTableProps) => {
  const { t } = useModernI18n();
  const tableText = useTableTranslations();
  const label = (path: string) => t(`merchandise.pages.products.${path}`);
  const ready = (table: TanstackTable<ProductRecord>) => onReady?.(table);

  // The table fills the page column left under the header and filters and is its only scroll container (maxHeight 100%).
  return (
    <DataTable
      className="min-h-0 flex-1"
      columns={productColumns(label, tagsOf, detailHref, onOpen)}
      data={status === 'ready' ? [...rows] : []}
      enablePagination
      enableRowSelection
      enableSorting={false}
      enableVirtualization
      getRowId={(row) => row.id}
      getRowLabel={(row) => row.original.name}
      loading={status === 'loading'}
      loadingRowCount={12}
      manualPagination
      maxHeight="100%"
      onPaginationChange={onPaginationChange}
      onReady={ready}
      onRowClick={(row) => onOpen(row.original.id)}
      onRowSelectionChange={onSelectionChange}
      pageSizeOptions={[50, 100, 200]}
      pagination={pagination}
      paginationProps={paginationProps(t)}
      renderEmpty={() => {
        if (status === 'error') {
          return (
            <EmptyState
              action={
                <Button appearance="outline" onClick={onRetry} severity="secondary" size="sm">
                  {label('common.retry')}
                </Button>
              }
              description={label('states.errorDescription')}
              title={label('states.error')}
            />
          );
        }
        if (filtersActive) {
          return (
            <EmptyState
              action={
                <Button appearance="outline" onClick={onClearFilters} severity="secondary" size="sm">
                  {label('common.clearFilters')}
                </Button>
              }
              title={label('states.noResults')}
            />
          );
        }
        return (
          <EmptyState
            action={
              canWrite ? (
                <Button appearance="outline" onClick={onCreate} severity="secondary" size="sm">
                  {label('actions.newProduct')}
                </Button>
              ) : undefined
            }
            description={label('states.emptyDescription')}
            title={label('states.empty')}
          />
        );
      }}
      rowCount={rowCount}
      rowSelection={selection}
      size="sm"
      slotProps={{ row: rowIntent }}
      stickyHeader
      tableLayout="fixed"
      translations={tableText}
    />
  );
};
