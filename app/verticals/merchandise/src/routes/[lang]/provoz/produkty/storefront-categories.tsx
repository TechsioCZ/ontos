import { DocumentTitle, PageHeader, SidePanel, Toaster } from '@app/admin-ui';
import type { CategoryNode } from '@app/merchandise-storefront-contracts/merchandise-model';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Skeleton } from '@techsio/ui-kit/atoms/skeleton';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import type { ColumnDef } from '@techsio/ui-kit/organisms/data-table';
import { Effect, Option } from 'effect';
import { useEffect, useMemo, useState } from 'react';
import type { RecordsResponse } from '../../../../../shared/apis/records.ts';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { CatalogLink, CatalogSearch, CatalogSelect, CatalogTable } from './catalog-table.tsx';
import { boundedPage, catalogHref, directorySizes, pageOf, useCatalogUrl } from './catalog-url.ts';
import type { CatalogUrl } from './catalog-url.ts';
import { CategoryCreateForm, CategoryEditPanel } from './category-admin-panel.tsx';
import { useProductLabel } from './product-form-labels.ts';
import { categoryChoicesData, forgetRememberedProducts, productListData, readCategoryPage } from './products-api.ts';
import type { FailureReason } from './products-api.ts';

const byStorefrontOrder = (a: CategoryNode, b: CategoryNode) =>
  a.position - b.position || a.name.localeCompare(b.name, 'cs') || a.id.localeCompare(b.id);
const namesAbove = (categories: readonly CategoryNode[], category: CategoryNode): readonly string[] => {
  const parentId = Option.getOrNull(category.parentId);
  const parent = categories.find((row) => row.id === parentId);
  return parent === undefined ? [] : [...namesAbove(categories, parent), parent.name];
};
const searchKey = (name: string) => name.normalize('NFD').replaceAll(/\p{M}/gu, '').toLocaleLowerCase('cs');
const visibility = (node: CategoryNode) => (node.published === false ? 'hidden' : 'published');
interface Tree {
  readonly canEdit: boolean;
  readonly categories: readonly CategoryNode[];
  readonly revision: number;
  readonly showTranslations: boolean;
  readonly storefrontKind: RecordsResponse['storefrontKind'];
}
const useCategoryPage = (id: string | undefined) => {
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<
    { readonly attempt: number; readonly id: string | undefined } & (
      | { readonly error: FailureReason }
      | { readonly tree: Tree }
    )
  >();
  useEffect(() => {
    const fiber = browserRuntime.runFork(
      readCategoryPage(id).pipe(
        Effect.match({
          onFailure: (error) => setAnswer({ attempt, error, id }),
          onSuccess: (response) =>
            setAnswer({
              attempt,
              id,
              tree: {
                canEdit: response.canManageCatalog ?? response.canWrite,
                categories: response.categories ?? [],
                revision: response.revision,
                showTranslations: response.showCatalogTranslations === true,
                storefrontKind: response.storefrontKind,
              },
            }),
        }),
      ),
    );
    return () => {
      fiber.interruptUnsafe();
    };
  }, [attempt, id]);
  const current = answer?.attempt === attempt && answer.id === id ? answer : undefined;
  const saved = (next: CategoryNode, revision: number) => {
    setAnswer((prior) => {
      if (prior === undefined || !('tree' in prior) || prior.id !== next.id) {
        return prior;
      }
      const categories = prior.tree.categories.map((row) => (row.id === next.id ? next : row));
      return { ...prior, tree: { ...prior.tree, categories, revision } };
    });
  };
  return { current, reload: () => setAttempt((n) => n + 1), saved };
};

const directoryPath = (url: CatalogUrl, id?: string) => {
  const path = url.directory('categories');
  return catalogHref(id === undefined ? path : `${path}/${encodeURIComponent(id)}`, url.query, { create: null });
};
const categoryColumns = (
  k: ReturnType<typeof useProductLabel>,
  url: CatalogUrl,
  names: ReadonlyMap<string, string>,
) => {
  const columns: ColumnDef<CategoryNode>[] = [
    {
      accessorKey: 'name',
      cell: ({ row }) => (
        <CatalogLink go={url.go} href={directoryPath(url, row.original.id)}>
          {row.original.name}
        </CatalogLink>
      ),
      header: k('columns.name'),
      meta: { type: 'string' },
    },
    {
      accessorKey: 'parentId',
      cell: ({
        row: {
          original: { parentId },
        },
      }) => (Option.isNone(parentId) ? k('shopCategories.root') : (names.get(parentId.value) ?? '—')),
      header: k('shopCategories.parent'),
      meta: { type: 'string' },
    },
    {
      accessorKey: 'slug',
      cell: ({ row }) => `/${row.original.slug}`,
      header: k('shopCategories.slug'),
      meta: { type: 'string' },
    },
    {
      accessorKey: 'position',
      header: k('shopCategories.position'),
      meta: { align: 'end', type: 'number', width: 110 },
    },
    {
      accessorKey: 'published',
      cell: ({ row }) => (
        <Badge severity={row.original.published === false ? 'neutral' : 'success'} size="sm">
          {k(`shopCategories.${visibility(row.original)}`)}
        </Badge>
      ),
      header: k('columns.status'),
      meta: { type: 'string', width: 150 },
    },
  ];
  return columns;
};

const CategoryDirectory = ({
  categories,
  url,
}: {
  readonly categories: readonly CategoryNode[];
  readonly url: CatalogUrl;
}) => {
  const k = useProductLabel();
  const { language } = useModernI18n();
  const state = url.query.state === 'published' || url.query.state === 'hidden' ? url.query.state : 'all';
  const order = url.query.sort === 'name' ? 'name' : 'position';
  const needle = searchKey(url.query.q?.trim() ?? '');
  const names = useMemo(() => new Map(categories.map(({ id, name }) => [id, name])), [categories]);
  const matches = useMemo(() => {
    const collator = new Intl.Collator(language, { numeric: true, sensitivity: 'base' });
    return categories
      .filter(
        (row) =>
          (state === 'all' || visibility(row) === state) &&
          (needle === '' || searchKey(`${row.name} ${row.slug}`).includes(needle)),
      )
      .toSorted(
        order === 'position'
          ? byStorefrontOrder
          : (a, b) => collator.compare(a.name, b.name) || a.id.localeCompare(b.id),
      );
  }, [categories, language, needle, order, state]);
  const page = boundedPage(pageOf(url.query, directorySizes), matches.length);
  const offset = page.pageIndex * page.pageSize;
  const columns = categoryColumns(k, url, names);
  const filtered = state !== 'all' || needle !== '';
  return (
    <>
      <div className="flex flex-wrap items-end gap-150">
        <CatalogSearch label={k('shopCategories.search')} url={url} />
        <CatalogSelect
          label={k('columns.status')}
          name="state"
          onChange={(value) => url.update({ page: null, state: value === 'all' ? undefined : value })}
          options={['all', 'published', 'hidden'].map((value) => [value, k(`shopCategories.${value}`)])}
          value={state}
        />
        <CatalogSelect
          label={k('sort.label')}
          name="sort"
          onChange={(value) => url.update({ page: null, sort: value === 'name' ? value : undefined })}
          options={[
            ['position', k('shopCategories.shopOrder')],
            ['name', k('sort.name')],
          ]}
          value={order}
        />
      </div>
      <CatalogTable
        columns={columns}
        count={matches.length}
        empty={k(filtered ? 'shopCategories.noResults' : 'shopCategories.empty')}
        label={(row) => row.name}
        onClear={filtered ? () => url.update({ page: null, q: null, state: null }) : undefined}
        onOpen={(row) => url.go(directoryPath(url, row.id))}
        page={page}
        rows={matches.slice(offset, offset + page.pageSize)}
        url={url}
      />
    </>
  );
};

const invalidateCategories = () => {
  categoryChoicesData.invalidate();
  forgetRememberedProducts();
  productListData.invalidate();
};

const CategoryPanels = ({
  category,
  creating,
  id,
  saved,
  tree,
  url,
}: {
  readonly category: CategoryNode | undefined;
  readonly creating: boolean;
  readonly id: string | undefined;
  readonly saved: (next: CategoryNode, revision: number) => void;
  readonly tree: Tree;
  readonly url: CatalogUrl;
}) => {
  const { t } = useModernI18n();
  const k = useProductLabel();
  const toast = useToast();
  const parent = category === undefined ? null : Option.getOrNull(category.parentId);
  const back = directoryPath(url);
  const close = () => url.go(back);
  const created = (key: string) => {
    invalidateCategories();
    url.go(directoryPath(url, key), true);
  };
  const deleted = () => {
    invalidateCategories();
    toast.create({ title: k('shopCategories.deleted'), type: 'success' });
    url.go(back, true);
  };
  return (
    <>
      {id !== undefined && category === undefined && (
        <StatusText showIcon status="error">
          {k('shopCategories.notFound')}
        </StatusText>
      )}
      {creating && !tree.canEdit && (
        <StatusText showIcon status="error">
          {k('states.forbidden')}
        </StatusText>
      )}
      {creating && tree.canEdit && (
        <SidePanel
          onOpenChange={(open) => {
            if (!open) {
              close();
            }
          }}
          open
          resizeLabel={t('merchandise.sidePanel.resize')}
          size="md"
          title={k('shopCategories.new')}
        >
          <CategoryCreateForm onCancel={close} onCreated={created} revision={tree.revision} />
        </SidePanel>
      )}
      {category !== undefined &&
        (tree.canEdit ? (
          <CategoryEditPanel
            category={category}
            childNames={tree.categories
              .filter((row) => row.published !== false && Option.getOrNull(row.parentId) === category.id)
              .toSorted(byStorefrontOrder)
              .map(({ name }) => name)}
            key={category.id}
            onBack={close}
            onDeleted={deleted}
            onSaved={(next, revision) => {
              invalidateCategories();
              saved(next, revision);
            }}
            parentNames={namesAbove(tree.categories, category)}
            revision={tree.revision}
            showTranslations={tree.showTranslations}
            siblings={tree.categories
              .filter((row) => row.id !== category.id && Option.getOrNull(row.parentId) === parent)
              .toSorted(byStorefrontOrder)}
            storefrontKind={tree.storefrontKind}
          />
        ) : (
          <SidePanel
            onOpenChange={(open) => {
              if (!open) {
                close();
              }
            }}
            open
            resizeLabel={t('merchandise.sidePanel.resize')}
            size="md"
            title={category.name}
          >
            <div className="flex flex-col gap-200 py-200">
              <Badge severity="neutral" size="sm">
                {k(`shopCategories.${visibility(category)}`)}
              </Badge>
              <span>/{category.slug}</span>
              <strong>{category.heading}</strong>
              <p>{category.description}</p>
              <p>{category.longDescription}</p>
            </div>
          </SidePanel>
        ))}
    </>
  );
};

/** A deep link identifies only a category. The current company's records response controls every editor. */
export const StorefrontCategories = ({ id }: { readonly id: string | undefined }) => {
  const { t } = useModernI18n();
  const k = useProductLabel();
  const url = useCatalogUrl();
  const { current, reload, saved } = useCategoryPage(id);
  const tree = current !== undefined && 'tree' in current ? current.tree : undefined;
  const category = tree?.categories.find((row) => row.id === id);
  const creating = id === undefined && url.query.create === '1';
  const back = directoryPath(url);
  const title = t('merchandise.ui.storefrontCategories');
  return (
    <div className="flex h-[calc(var(--height-sidebar-viewport)_-_2*var(--spacing-250))] min-h-0 w-full min-w-0 flex-col gap-250">
      <DocumentTitle title={category?.name ?? title} />
      <PageHeader
        actions={
          tree?.canEdit === true && !creating && id === undefined ? (
            <Button icon="icon-[mdi--plus]" onClick={() => url.update({ create: '1' })} severity="primary" size="sm">
              {k('shopCategories.new')}
            </Button>
          ) : undefined
        }
        breadcrumbs={
          id !== undefined || creating ? (
            <CatalogLink go={url.go} href={back}>
              {k('shopCategories.back')}
            </CatalogLink>
          ) : undefined
        }
        title={title}
      />
      {current === undefined && <Skeleton.Text noOfLines={5} />}
      {current !== undefined && 'error' in current && (
        <div className="flex items-center gap-150">
          <StatusText showIcon status="error">
            {k(current.error === 'forbidden' ? 'states.forbidden' : 'states.error')}
          </StatusText>
          <Button onClick={reload} severity="secondary" size="sm">
            {k('common.retry')}
          </Button>
        </div>
      )}
      {tree !== undefined && <CategoryDirectory categories={tree.categories} url={url} />}
      {tree !== undefined && (
        <CategoryPanels category={category} creating={creating} id={id} saved={saved} tree={tree} url={url} />
      )}
      <Toaster />
    </div>
  );
};
