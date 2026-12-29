import { pendingProposalMessage } from '../../../../api/action-result.ts';
import { companyVatOf } from './product-tax-classification.ts';
import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useNavigate } from '@modern-js/plugin-tanstack/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import { SelectTemplate } from '@app/admin-ui/select-template';
import { PageHeader, StatCard, StatRow, formatNumber, Toaster } from '@app/admin-ui';
import { BulkTagDialog, TagCatalogScope, TagFilter } from '@app/tagging/components/tag-controls';
import type { TagCatalog } from '@app/tagging/components/tag-controls';
import {
  BareTextField,
  CheckboxField,
  FormBuilder,
  FormReact,
  FormRoot,
  useAtomSet,
  useAtomSubscribe,
} from '@app/core-runtime/ui/form';
import { Effect, Option, Schema } from 'effect';
import { modulePagePreload } from '@app/shared-contracts/page-data';
import type { ModulePageContext, ModulePageProps } from '@app/shared-contracts/page-data';
import type { TanstackTable } from '@techsio/ui-kit/organisms/data-table';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { legalEntityOf } from '../../../../runtime/page-data-hooks.ts';
import { useEffect, useMemo, useState } from 'react';
import type { BulkProductPatch } from '../../../../../shared/actions/apply-command.ts';
import type { CategoryTrail, ProductRecord } from '../../../../../shared/apis/records.ts';
import type { ProductListRecords } from '../../../../api/records-consumer.ts';
import { ProductIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import csResource from '../../../../../locales/cs/merchandise.json';
import enResource from '../../../../../locales/en/merchandise.json';
import { toSubjectIds, useSubjectTagFilter, useSubjectTags } from '../../../../tags/subject-tags.ts';
import type { SubjectTagFilter } from '../../../../tags/subject-tags.ts';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';
import { formatKc } from '../../../../list-format.ts';
import {
  categoryChoicesData,
  productListData,
  runCommand,
  productNavigationFailureKey,
  productScope,
  productDetailIntent,
  productDetailSearch,
  productCategoryKey,
  useProductDetailsPrefetch,
} from './products-api.ts';
import type { CategoryChoices, FailureReason, ProductListQuery, ProductSort } from './products-api.ts';
import { useCategoryChoices, useProductPage } from './product-list-page.ts';
import type { ProductLoadState } from './product-list-page.ts';
import { CategorySearchCombobox } from './category-search-combobox.tsx';
import { useDebounced } from './product-reads.ts';
import { ProductBulkBar } from './product-bulk-bar.tsx';
import { StorefrontCategories } from './storefront-categories.tsx';
import { CategoryDialog, CreateProductDialog, PriceChangeDialog, ReceiptDialog } from './product-forms.tsx';
import { ALL_CATEGORIES, DEFAULT_SORT, SORTS, sortSelectItems } from './select-items.ts';
import { selectItem } from '../../../../ui/select-item.ts';
import type { ProductsTableStatus, ProductsPage } from './products-table.tsx';
import { ProductsTable } from './products-table.tsx';
import { priceGroupData } from './price-list-reads.ts';
import {
  catalogHref,
  catalogSearch,
  directorySizes,
  pageChange,
  pageOf,
  productDirectoryQuery,
  productDirectorySearch,
  useCatalogUrl,
} from './catalog-url.ts';
import type { CatalogUrl } from './catalog-url.ts';
import { PriceLists } from './price-lists.tsx';

const merchandiseI18nResources = {
  cs: { merchandise: csResource },
  en: { merchandise: enResource },
} as const;

const isProductId = Schema.is(ProductIdSchema);
const DialogKind = Schema.Literals(['create', 'receipt', 'price', 'category', 'tags']);
/** The category filter keeps its label for assistive tech only, so it lines up with the other filter controls. */
const srOnlyLabelProps = { className: 'sr-only' };

/** Label filter options of a company without a storefront tree: the product category labels with their counts. */
const labelOptions = (choices: CategoryChoices) =>
  choices.labels.flatMap((entry) =>
    entry.name.trim() === '' ? [] : [selectItem(entry.name, `${entry.name} (${entry.productCount})`)],
  );

/** With a tag filter active, row tags still loading read as loading and a failed load as error, never as no match. */
const tableStatusFor = (
  productsStatus: ProductLoadState['status'],
  tagStatus: SubjectTagFilter['status'],
): ProductsTableStatus => {
  if (tagStatus === 'error') {
    return 'error';
  }
  if (productsStatus !== 'ready') {
    return productsStatus;
  }
  return tagStatus === 'loading' ? 'loading' : 'ready';
};

interface ProductStatsProps {
  readonly indicators: ProductListRecords['indicators'] | undefined;
  readonly label: (path: string) => string;
}

/** Header KPIs. Dashes until the first read lands. */
const ProductStats = ({ indicators, label }: ProductStatsProps) => (
  <StatRow>
    <StatCard
      label={label('stats.products')}
      value={indicators === undefined ? '—' : formatNumber(indicators.productCount)}
    />
    <StatCard
      label={label('stats.stockValue')}
      value={indicators === undefined ? '—' : formatKc(indicators.stockValueMinor)}
    />
    <StatCard
      label={label('stats.lowStock')}
      value={indicators === undefined ? '—' : formatNumber(indicators.lowStockCount)}
    />
    <StatCard
      label={label('stats.openOrders')}
      value={indicators === undefined ? '—' : formatKc(indicators.openOrderValueMinor)}
    />
  </StatRow>
);

/**
 * Success toasts stay 5 s instead of zag's 2 s default. Most of them fire as a side panel closes, and the closing
 * modal still hides the rest of the page for part of that time, so a 2 s toast was easy to miss.
 */
const SUCCESS_TOAST_MS = 5000;

/** Toast text for a refused bulk command: stale data, a refused business rule, or a generic failure. */
const bulkFailureKey = (reason: FailureReason): string => {
  if (reason === 'conflict') {
    return 'messages.conflict';
  }
  return reason === 'rejected' ? 'messages.rejected' : 'messages.failed';
};

/**
 * The list's search text and its switches. A change filters the list at once; the form itself is never
 * submitted.
 */
const productFiltersForm = FormReact.make(
  FormBuilder.empty
    .addField('archived', Schema.Boolean)
    .addField('lowStockOnly', Schema.Boolean)
    .addField('search', Schema.String)
    .addField('symmyOnly', Schema.Boolean),
  {
    fields: {
      archived: CheckboxField,
      lowStockOnly: CheckboxField,
      search: BareTextField,
      symmyOnly: CheckboxField,
    },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);
type ProductFiltersValues = typeof productFiltersForm.schema.Encoded;

/** The form supplies keyboard and checkbox behavior; the URL owns the committed filter state, including Back. */
const ProductFilterLocation = ({
  applied,
  url,
}: {
  readonly applied: ProductFiltersValues;
  readonly url: CatalogUrl;
}) => {
  const setValues = useAtomSet(productFiltersForm.setValues);
  useEffect(() => {
    setValues(applied);
  }, [applied, setValues]);
  useAtomSubscribe(
    productFiltersForm.values,
    (value) => {
      if (Option.isNone(value)) {
        return;
      }
      const { archived, lowStockOnly, search, symmyOnly } = value.value;
      if (
        archived === applied.archived &&
        lowStockOnly === applied.lowStockOnly &&
        search === applied.search &&
        symmyOnly === applied.symmyOnly
      ) {
        return;
      }
      url.update(
        {
          archived: archived ? '1' : null,
          imported: symmyOnly ? '1' : null,
          lowStock: lowStockOnly ? '1' : null,
          page: null,
          q: search,
        },
        search !== applied.search,
      );
    },
    { immediate: false },
  );
  return null;
};

const useDirectoryTag = (productTagCatalog: TagCatalog, tag: string | undefined): SubjectTagFilter => {
  const tags = useSubjectTagFilter('product');
  const requestedTag = productTagCatalog.tags.find((item) => item.id === tag)?.id ?? null;
  const { setTagId, tagId } = tags;
  useEffect(() => {
    if (tagId !== requestedTag) {
      setTagId(requestedTag);
    }
  }, [requestedTag, setTagId, tagId]);
  // A shared tag can be unavailable in another company. Never show an unfiltered page as its result.
  const missingTag = tag !== undefined && requestedTag === null;
  if (missingTag) {
    return { ...tags, ids: [], status: productTagCatalog.status === 'loading' ? 'loading' : 'error' };
  }
  if (tagId !== requestedTag || (requestedTag !== null && tags.ids === null && tags.status === 'loading')) {
    return { ...tags, ids: [], status: 'loading' };
  }
  return tags;
};

const useProductDirectory = (productTagCatalog: TagCatalog) => {
  const url = useCatalogUrl();
  const filter = productDirectoryQuery(url.query);
  const { archived, lowStockOnly, search, symmyOnly } = filter;
  const applied = useMemo(
    () => ({ archived, lowStockOnly, search, symmyOnly }),
    [archived, lowStockOnly, search, symmyOnly],
  );
  const tagFilter = useDirectoryTag(productTagCatalog, url.query.tag);
  const query: ProductListQuery = { ...filter, search: useDebounced(search), taggedIds: tagFilter.ids };
  return {
    applied,
    clearFilters: () =>
      url.update({
        archived: null,
        category: null,
        categoryId: null,
        imported: null,
        lowStock: null,
        page: null,
        q: null,
        tag: null,
      }),
    pagination: pageOf(url.query, directorySizes),
    query,
    setLabelCategory: (next: string | null) => url.update({ category: next, categoryId: null, page: null }),
    setPagination: (next: ProductsPage) => url.update(pageChange(next)),
    setSort: (next: ProductSort | null) => url.update({ page: null, sort: next }),
    setTreeCategory: (next: CategoryTrail | null) => url.update({ category: null, categoryId: next?.id, page: null }),
    tagFilter,
    url,
  };
};

interface RecordsPageContentProps {
  readonly context?: ModulePageContext | undefined;
  readonly legalEntityId: string;
  readonly productTagCatalog: TagCatalog;
}

/** True from the first render `answered` holds on, so what it shows never disappears again. */
const useShownOnceAnswered = (answered: boolean) => {
  const [shown, setShown] = useState(false);
  if (answered && !shown) {
    setShown(true);
  }
  return shown || answered;
};

const useProductListPage = ({ context, legalEntityId, productTagCatalog }: RecordsPageContentProps) => {
  const { language, t } = useModernI18n();
  const navigate = useNavigate();
  const toaster = useToast();
  const k = (path: string) => t(`merchandise.pages.products.${path}`);

  const directory = useProductDirectory(productTagCatalog);
  const { applied, query, tagFilter, url } = directory;
  const { archived, lowStockOnly, search, symmyOnly } = applied;
  const { category: labelCategory, categoryId, sort } = query;
  const [table, setTable] = useState<TanstackTable<ProductRecord>>();
  const [selection, setSelection] = useState<Record<string, true>>({});
  const [dialog, setDialog] = useState<typeof DialogKind.Type | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const {
    choices,
    reload: reloadCategories,
    settled: choicesSettled,
  } = useCategoryChoices(productCategoryKey(legalEntityId, context));
  const byTree = choices.hasTree;
  const { reload, state, viewKey } = useProductPage(legalEntityId, query, context);

  const ready = state.status === 'ready' ? state.response : undefined;
  const treeCategory = ready?.categoryTrails?.find((trail) => trail.id === categoryId) ?? null;
  const products = ready?.products ?? [];
  const canWrite = (ready?.canManageCatalog ?? ready?.canWrite) === true;
  const productTags = useSubjectTags('product', canWrite ? products.map((product) => product.id) : []);
  const revision = ready?.revision ?? 0;
  const labelItems = labelOptions(choices);
  // The filters beside the search depend on the category choices (tree or labels), the first page (write rights,
  // Symmy products) and the tag catalogue (the tag filter). They appear together once all answered, so none of them
  // shifts another one later, and once shown they stay.
  const filtersSettled = useShownOnceAnswered(
    choicesSettled && state.status !== 'loading' && productTagCatalog.status !== 'loading',
  );

  const selectedIds = Object.keys(selection).filter(isProductId);
  const filtersActive = [
    search.trim() !== '',
    categoryId !== null,
    labelCategory !== null,
    lowStockOnly,
    archived,
    symmyOnly,
    url.query.tag !== undefined,
  ].includes(true);
  const stale = search !== query.search || (state.status === 'ready' && state.query !== query);
  const tableStatus = stale ? 'loading' : tableStatusFor(state.status, tagFilter.status);
  useProductDetailsPrefetch(context, revision, viewKey, table, products, tableStatus === 'ready');
  const rowIntent = productDetailIntent(context, revision, table, products, tableStatus === 'ready');

  const onCommitted = (message: string) => {
    toaster.create({ duration: SUCCESS_TOAST_MS, title: message, type: 'success' });
    reload();
    if (!byTree) {
      // New products and category changes can add or empty a product category label.
      reloadCategories();
    }
  };
  const runBulk = (patch: BulkProductPatch, message: string) => {
    if (ready === undefined || selectedIds.length === 0) {
      return;
    }
    setBulkBusy(true);
    runCommand({ _tag: 'BulkUpdateProducts', ids: selectedIds, patch }, ready.revision, (outcome) => {
      setBulkBusy(false);
      if (!outcome.ok) {
        if (outcome.reason === 'conflict') {
          reload();
        }
        toaster.create({
          title:
            outcome.proposal === undefined
              ? k(bulkFailureKey(outcome.reason))
              : (pendingProposalMessage(outcome.proposal) ?? 'Awaiting approval. No changes have been applied.'),
          type: 'error',
        });
        return;
      }
      setSelection({});
      onCommitted(message);
    });
  };

  // Toasts sit bottom-right, where a panel keeps its primary action; a panel opening clears the earlier ones.
  const openDialog = (kind: typeof DialogKind.Type) => {
    toaster.dismiss();
    setDialog(kind);
  };
  const detailHref = (id: ProductRecord['id']) => {
    const hint = productDetailSearch(context, revision)();
    return catalogHref(
      `/${language ?? 'cs'}/provoz/produkty/${encodeURIComponent(id)}`,
      {},
      {
        productRevision: 'productRevision' in hint ? String(hint.productRevision) : null,
        products: productDirectorySearch(url.query),
      },
    );
  };
  const openDetail = (id: ProductRecord['id']) => {
    toaster.dismiss();
    void browserRuntime.runPromise(
      Effect.tryPromise(navigate.bind(undefined, { href: detailHref(id) })).pipe(
        Effect.timeout('10 seconds'),
        Effect.matchEffect({
          onFailure: (error) =>
            Effect.sync(() => {
              const messageKey = productNavigationFailureKey(error);
              toaster.create({ title: k(messageKey), type: 'error' });
            }),
          onSuccess: Effect.succeed,
        }),
      ),
    );
  };
  const closeDialog = (open: boolean) => {
    if (!open) {
      setDialog(null);
    }
  };
  const clearSelectionThen = (message: string) => {
    setSelection({});
    onCommitted(message);
  };

  return {
    ...directory,
    archived,
    bulkBusy,
    byTree,
    canWrite,
    clearSelectionThen,
    closeDialog,
    detailHref,
    dialog,
    filtersActive,
    filtersSettled,
    k,
    labelCategory,
    labelItems,
    onCommitted,
    openDetail,
    openDialog,
    products,
    productTagCatalog,
    productTags,
    ready,
    reload,
    revision,
    rowIntent,
    runBulk,
    selectedIds,
    selection,
    setSelection,
    setTable,
    sort,
    state,
    t,
    tableStatus,
    treeCategory,
  };
};

type ProductListPage = ReturnType<typeof useProductListPage>;

/** The search and the filters beside it; the switches live in the filters form, the pickers in the page's state. */
const ProductFilters = ({ page }: { readonly page: ProductListPage }) => {
  const {
    byTree,
    canWrite,
    filtersSettled,
    k,
    labelCategory,
    labelItems,
    productTagCatalog,
    ready,
    setLabelCategory,
    setSort,
    setTreeCategory,
    sort,
    t,
    tagFilter,
    treeCategory,
  } = page;
  return (
    <FormRoot
      className="flex flex-wrap items-start gap-150"
      defaultValues={page.applied}
      form={productFiltersForm}
      translateMessage={t}
    >
      <ProductFilterLocation applied={page.applied} url={page.url} />
      <productFiltersForm.search
        aria-label={k('filters.search')}
        className="w-64"
        maxLength={200}
        placeholder={k('filters.search')}
        size="sm"
        type="search"
      />
      {filtersSettled && (
        <>
          {byTree && (
            <div className="w-64">
              <CategorySearchCombobox
                allLabel={k('filters.allCategories')}
                errorMessage={k('filters.categoryError')}
                hiddenLabel
                id="products-category-filter"
                label={k('filters.category')}
                loadingMessage={t('merchandise.loading')}
                moreMessage={(shown, total) => t('merchandise.pages.products.filters.categoryMore', { shown, total })}
                noResultsMessage={k('filters.categoryNoResults')}
                onSelect={(next) => {
                  setTreeCategory(next);
                }}
                placeholder={k('filters.categorySearch')}
                retryLabel={k('filters.categoryRetry')}
                selected={treeCategory}
                size="sm"
              />
            </div>
          )}
          {!byTree && labelItems.length > 0 && (
            <div className="w-64">
              <SelectTemplate
                items={[selectItem(ALL_CATEGORIES, k('filters.allCategories')), ...labelItems]}
                label={k('filters.category')}
                labelProps={srOnlyLabelProps}
                name="category"
                onValueChange={(details) => {
                  const [next] = details.value;
                  setLabelCategory(next === undefined || next === ALL_CATEGORIES ? null : next);
                }}
                placeholder={t('merchandise.selectPlaceholder')}
                size="sm"
                value={[labelCategory ?? ALL_CATEGORIES]}
              />
            </div>
          )}
          <div className="w-48">
            <SelectTemplate
              items={sortSelectItems(k)}
              label={k('sort.label')}
              labelProps={srOnlyLabelProps}
              name="sort"
              onValueChange={(details) => {
                const [next] = details.value;
                setSort(SORTS.find((candidate) => candidate === next) ?? null);
              }}
              placeholder={t('merchandise.selectPlaceholder')}
              size="sm"
              value={[sort ?? DEFAULT_SORT]}
            />
          </div>
          {canWrite && (
            <TagFilter
              catalog={productTagCatalog}
              kind="product"
              onChange={(tagId) => {
                page.url.update({ page: null, tag: tagId });
              }}
              value={tagFilter.tagId}
            />
          )}
          <productFiltersForm.lowStockOnly className="self-center" label={k('filters.lowStockOnly')} size="sm" />
          {(ready?.symmyProductCount ?? 0) > 0 && (
            <productFiltersForm.symmyOnly className="self-center" label={k('filters.symmyOnly')} size="sm" />
          )}
          {canWrite && <productFiltersForm.archived className="self-center" label={k('filters.archived')} size="sm" />}
        </>
      )}
    </FormRoot>
  );
};

const RecordsPageContent = (props: RecordsPageContentProps) => {
  const page = useProductListPage(props);
  const {
    archived,
    bulkBusy,
    byTree,
    canWrite,
    clearFilters,
    clearSelectionThen,
    closeDialog,
    dialog,
    filtersActive,
    k,
    onCommitted,
    openDetail,
    openDialog,
    pagination,
    products,
    productTags,
    ready,
    reload,
    revision,
    rowIntent,
    runBulk,
    selectedIds,
    selection,
    setPagination,
    setSelection,
    setTable,
    state,
    tableStatus,
    tagFilter,
  } = page;
  return (
    <>
      <UltramodernRouteHead />
      <div className="flex h-[calc(var(--height-sidebar-viewport)_-_2*var(--spacing-250))] min-h-0 w-full min-w-0 flex-col gap-250">
        <PageHeader
          actions={
            canWrite ? (
              <div className="flex flex-wrap items-center gap-100">
                <Button
                  appearance="outline"
                  icon="icon-[mdi--package-down]"
                  onClick={() => openDialog('receipt')}
                  severity="secondary"
                  size="sm"
                >
                  {k('actions.receipt')}
                </Button>
                <Button icon="icon-[mdi--plus]" onClick={() => openDialog('create')} severity="primary" size="sm">
                  {k('actions.newProduct')}
                </Button>
              </div>
            ) : undefined
          }
          description={k('description')}
          title={k('title')}
        />

        <ProductStats indicators={ready?.indicators} label={k} />

        <ProductFilters page={page} />
        {tagFilter.status === 'error' && (
          <StatusText showIcon status="error">
            {k('states.tagFilterFailed')}
            {tagFilter.tagId === null && (
              <Button appearance="ghost" onClick={clearFilters} size="sm">
                {k('common.clearFilters')}
              </Button>
            )}
          </StatusText>
        )}

        <ProductBulkBar
          busy={bulkBusy}
          canWrite={canWrite && !archived}
          count={selectedIds.length}
          onChangeCategory={() => openDialog('category')}
          onChangePrice={() => openDialog('price')}
          onClear={() => setSelection({})}
          onSetActive={(active) => runBulk({ active }, k('messages.bulkUpdated'))}
          onTags={() => openDialog('tags')}
        />

        {state.status === 'error' && state.reason === 'reload-required' && (
          <div className="flex flex-col gap-200">
            <StatusText showIcon status="warning">
              {k('states.reloadRequired')}
            </StatusText>
            <Button onClick={() => window.location.reload()} severity="secondary">
              {k('common.reloadPage')}
            </Button>
          </div>
        )}
        {state.status === 'error' && state.reason === 'forbidden' && (
          <StatusText showIcon status="error">
            {k('states.forbidden')}
          </StatusText>
        )}

        <ProductsTable
          canWrite={canWrite}
          detailHref={page.detailHref}
          filtersActive={filtersActive}
          onClearFilters={clearFilters}
          onCreate={() => openDialog('create')}
          onOpen={openDetail}
          onPaginationChange={setPagination}
          onReady={setTable}
          onRetry={() => {
            if (state.status === 'error' && state.reason === 'reload-required') {
              window.location.reload();
              return;
            }
            reload();
            productTags.refetch();
            tagFilter.refetch();
          }}
          onSelectionChange={setSelection}
          pagination={pagination}
          rowCount={ready?.totalProducts ?? products.length}
          rowIntent={rowIntent}
          rows={products}
          selection={selection}
          status={tableStatus}
          tagsOf={productTags.tagsOf}
        />

        {ready !== undefined && (
          <>
            <CreateProductDialog
              onCommitted={onCommitted}
              onOpenChange={closeDialog}
              onReload={reload}
              open={dialog === 'create'}
              revision={revision}
              vat={companyVatOf(ready)}
            />
            <ReceiptDialog
              onCommitted={onCommitted}
              onOpenChange={closeDialog}
              onReload={reload}
              open={dialog === 'receipt'}
              revision={revision}
            />
            <PriceChangeDialog
              ids={selectedIds}
              onCommitted={clearSelectionThen}
              onOpenChange={closeDialog}
              onReload={reload}
              open={dialog === 'price'}
              revision={revision}
              symmyProducts={products.filter(
                (product) => product.importedVia === 'symmy' && selectedIds.includes(product.id),
              )}
              variantProducts={products.filter(
                (product) => (product.variantCount ?? 0) > 0 && selectedIds.includes(product.id),
              )}
            />
            <CategoryDialog
              hasTree={byTree}
              ids={selectedIds}
              onCommitted={clearSelectionThen}
              onOpenChange={closeDialog}
              onReload={reload}
              open={dialog === 'category'}
              revision={revision}
            />
            <BulkTagDialog
              kind="product"
              onDone={() => {
                setSelection({});
                productTags.refetch();
                if (tagFilter.tagId !== null) {
                  // The selected tag gained or lost products: read its subjects (and so the page) again.
                  tagFilter.refetch();
                }
              }}
              onOpenChange={closeDialog}
              open={dialog === 'tags'}
              subjectIds={toSubjectIds(selectedIds)}
            />
          </>
        )}
        <Toaster />
      </div>
    </>
  );
};

/** Prepare only the requested destination. A shared product URL warms its actual filtered page. */
export const preloadPage = modulePagePreload(
  (props) => {
    const key = productScope(props.context);
    return props.routeParams['view'] === 'price-lists' && key !== undefined ? priceGroupData.preload(key) : Effect.void;
  },
  (props) => {
    const query = catalogSearch(props.search);
    if (props.routeParams['view'] !== undefined || query.tag !== undefined) {
      return Effect.void;
    }
    return productListData.preload({
      legalEntityId: legalEntityOf(props),
      query: productDirectoryQuery(query),
      scope: productScope(props.context),
    });
  },
  (props) =>
    props.routeParams['view'] === undefined
      ? categoryChoicesData.preload(productCategoryKey(legalEntityOf(props), props.context))
      : Effect.void,
);

const CatalogDestination = (props: Partial<ModulePageProps>) => {
  const view = props.routeParams?.['view'];
  const id = props.routeParams?.['id'];
  const scope = productScope(props.context) ?? legalEntityOf(props);
  const { query } = useCatalogUrl();
  if (view === 'price-lists') {
    return <PriceLists id={id} key={scope} scope={productScope(props.context)} />;
  }
  if (view === 'storefront-categories') {
    return <StorefrontCategories id={id} key={scope} />;
  }
  return (
    <TagCatalogScope kind="product">
      {(productTagCatalog) => (
        <RecordsPageContent
          context={props.context}
          key={`${scope}|${query.archived ?? ''}`}
          legalEntityId={legalEntityOf(props)}
          productTagCatalog={productTagCatalog}
        />
      )}
    </TagCatalogScope>
  );
};

export const RecordsPage = (props: Partial<ModulePageProps>) => (
  <FederatedI18nBoundary
    defaultNamespace="merchandise"
    fallbackLanguage="en"
    resources={merchandiseI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <CatalogDestination {...props} />
  </FederatedI18nBoundary>
);

export default RecordsPage;
