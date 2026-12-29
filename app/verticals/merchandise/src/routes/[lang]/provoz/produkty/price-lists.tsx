import { ProductIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { comboboxTranslations, DocumentTitle, PageHeader } from '@app/admin-ui';
import { Combobox } from '@app/admin-ui/form-controls';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Skeleton } from '@techsio/ui-kit/atoms/skeleton';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Option, Schema } from 'effect';
import { useEffect, useMemo, useState } from 'react';
import type { ProductRecord } from '../../../../../shared/apis/records.ts';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import {
  isPriceListFailure,
  priceListFailure,
  readPriceListDetail,
  priceListVariants,
  readPriceComparison,
  readPriceLists,
  readPriceGroups,
  priceGroupData,
} from './price-list-reads.ts';
import type { PriceDirectory, PriceGroups, PriceList, PriceListFailure, PriceListVariant } from './price-list-reads.ts';
import { dateLabel, priceListName } from './price-list-format.ts';
import { PriceEntries, PriceListTable, PriceListStatus } from './price-list-table.tsx';
import { CatalogLink, CatalogSearch, CatalogSelect } from './catalog-table.tsx';
import { boundedPage, catalogHref, directorySizes, memberSizes, pageOf, useCatalogUrl } from './catalog-url.ts';
import type { CatalogQuery, CatalogUrl } from './catalog-url.ts';
import { useProductLabel } from './product-form-labels.ts';
import { readProductRecord } from './product-reads.ts';
import { ProductSearchCombobox } from './product-search.tsx';

type Answer<A> =
  | { readonly status: 'ready'; readonly value: A }
  | { readonly reason: PriceListFailure; readonly status: 'error' };

/** No shared cache: a different product, page, variant or retry hides the old price before the next paint. */
const usePriceRead = <A,>(request: Effect.Effect<A, PriceListFailure>, attempt = 0) => {
  const [last, setLast] = useState<{
    readonly answer: Answer<A>;
    readonly attempt: number;
    readonly request: typeof request;
  }>();
  useEffect(() => {
    const fiber = browserRuntime.runFork(
      request.pipe(
        Effect.timeout('30 seconds'),
        Effect.match({
          onFailure: (reason): Answer<A> => ({
            reason: isPriceListFailure(reason) ? reason : 'unavailable',
            status: 'error',
          }),
          onSuccess: (value): Answer<A> => ({ status: 'ready', value }),
        }),
        Effect.map((answer) => setLast({ answer, attempt, request })),
      ),
    );
    return () => {
      fiber.interruptUnsafe();
    };
  }, [attempt, request]);
  return last?.request === request && last.attempt === attempt ? last.answer : undefined;
};

const ReadState = ({ reason }: { readonly reason?: PriceListFailure | undefined }) => {
  const k = useProductLabel();
  if (reason !== undefined) {
    return (
      <StatusText showIcon status="error">
        {k(`priceLists.${reason}`)}
      </StatusText>
    );
  }
  return (
    <div aria-busy="true" aria-live="polite">
      <span className="sr-only">{k('priceLists.loading')}</span>
      <Skeleton.Text noOfLines={4} />
    </div>
  );
};

const priceListRank = (list: PriceList) => {
  if (list.status === 'current') {
    return list.products > 0 ? 0 : 1;
  }
  return list.status === 'scheduled' ? 2 : 3;
};

const statusFilter = (status: string | undefined) =>
  status === 'current' || status === 'scheduled' || status === 'retired' || status === 'noPrices' ? status : 'all';
const orderOf = (value: string | undefined) =>
  value === 'name' || value === 'products' || value === 'recent' ? value : 'valid';
const fold = (text: string) => text.normalize('NFD').replaceAll(/\p{M}/gu, '').toLocaleLowerCase('cs');

const priceListSlice = (directory: PriceDirectory, query: CatalogQuery, language: string, classLabel: string) => {
  const needle = fold(query.q?.trim() ?? '');
  const status = statusFilter(query.state);
  const order = orderOf(query.sort);
  const collator = new Intl.Collator(language, { numeric: true, sensitivity: 'base' });
  const matches = directory.lists.filter((list) => {
    const state = list.status === 'current' && list.products === 0 ? 'noPrices' : list.status;
    return (
      (status === 'all' || status === state) &&
      (needle === '' ||
        [priceListName(list, classLabel), list.name, list.businessCode, list.code].some((value) =>
          fold(value).includes(needle),
        ))
    );
  });
  const sorted = matches.toSorted((left, right) => {
    const difference = {
      name: 0,
      products: right.products - left.products,
      recent: right.activeFrom.localeCompare(left.activeFrom),
      valid: priceListRank(left) - priceListRank(right),
    }[order];
    return (
      difference ||
      collator.compare(priceListName(left, classLabel), priceListName(right, classLabel)) ||
      left.id.localeCompare(right.id)
    );
  });
  const page = boundedPage(pageOf(query, directorySizes), sorted.length);
  const offset = page.pageIndex * page.pageSize;
  return {
    count: sorted.length,
    filtered: needle !== '' || status !== 'all',
    page,
    rows: sorted.slice(offset, offset + page.pageSize),
  };
};

const selectedProduct = Effect.fn('Merchandise.selectedPriceProduct')(function* read(id: string) {
  const parsed = Schema.decodeOption(ProductIdSchema)(id);
  if (Option.isNone(parsed)) {
    return yield* Effect.fail('variantUnavailable' as const);
  }
  const record = yield* readProductRecord(parsed.value).pipe(Effect.mapError(priceListFailure));
  if (record === undefined) {
    return yield* Effect.fail('variantUnavailable' as const);
  }
  return record;
});

interface Selection {
  readonly id?: string | undefined;
  readonly product?: ProductRecord | undefined;
  readonly scope?: string | undefined;
  readonly variantId?: string | undefined;
}

const PriceListDetail = ({
  directory,
  id,
  url,
}: {
  readonly directory: PriceGroups;
  readonly id: string;
  readonly url: CatalogUrl;
}) => {
  const k = useProductLabel();
  const { language } = useModernI18n();
  const { itemsPage = '', itemsSize = '', itemsSort } = url.query;
  const page = useMemo(() => pageOf({ itemsPage, itemsSize }, memberSizes, true), [itemsPage, itemsSize]);
  const sort = itemsSort === 'highest' || itemsSort === 'lowest' ? itemsSort : 'recent';
  const request = useMemo(
    () =>
      readPriceListDetail(
        directory,
        id,
        { limit: page.pageSize, offset: page.pageIndex * page.pageSize, sort },
        language,
      ),
    [directory, id, language, page, sort],
  );
  const answer = usePriceRead(request);
  const links = usePriceRead(answer?.status === 'ready' ? answer.value.links : Effect.undefined);
  // A bookmark may outlive some of the prices on its last page. Do not label the remaining list empty.
  const validIndex =
    answer?.status === 'ready' ? boundedPage(page, answer.value.list.variants).pageIndex : page.pageIndex;
  const pastEnd = validIndex !== page.pageIndex;
  useEffect(() => {
    if (pastEnd) {
      url.update({ itemsPage: validIndex === 0 ? null : String(validIndex + 1) }, true);
    }
  }, [pastEnd, url, validIndex]);
  if (answer?.status !== 'ready' || pastEnd) {
    return <ReadState reason={answer?.status === 'error' ? answer.reason : undefined} />;
  }
  const { list, rows } = answer.value;
  const targets = links?.status === 'ready' ? links.value : undefined;
  const date = dateLabel(language);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-150 text-sm">
        <div className="flex flex-wrap items-center gap-150">
          <PriceListStatus list={list} />
          <strong>{k('priceLists.contents', { products: list.products, variants: list.variants })}</strong>
          <span>
            {k('priceLists.activeFrom')}: {date(list.activeFrom)}
            {list.effectiveTo === null ? '' : ` – ${date(list.effectiveTo)}`}
          </span>
          <span className="text-fg-secondary">
            {directory.scope.channelId} · {directory.scope.marketId} · {directory.scope.currencyCode}
          </span>
        </div>
        <CatalogSelect
          label={k('sort.label')}
          name="itemsSort"
          onChange={(value) => url.update({ itemsPage: null, itemsSort: value })}
          options={['recent', 'lowest', 'highest'].map((value) => [value, k(`priceLists.${value}`)])}
          value={sort}
        />
      </div>
      {links?.status === 'error' && (
        <StatusText showIcon status="error">
          {k(links.reason === 'denied' ? 'priceLists.linksDenied' : 'priceLists.linksUnavailable')}
        </StatusText>
      )}
      <PriceEntries
        count={list.variants}
        currency={directory.scope.currencyCode}
        listId={list.id}
        page={page}
        rows={rows.map((entry) => ({ ...entry, target: targets?.get(entry.id) }))}
        url={url}
      />
    </>
  );
};

const Comparison = ({
  directory,
  productId,
  slice,
  url,
  variant,
}: {
  readonly directory: PriceDirectory;
  readonly productId?: string | undefined;
  readonly slice: ReturnType<typeof priceListSlice>;
  readonly url: CatalogUrl;
  readonly variant: PriceListVariant | undefined;
}) => {
  const id = variant?.catalogVariantId;
  const request = useMemo(
    () => (id === undefined ? Effect.undefined : readPriceComparison(id, slice.rows, directory.scope)),
    [directory, id, slice],
  );
  const answer = usePriceRead(request);
  const clear = () => url.update({ page: null, q: null, state: null });
  if (id !== undefined && answer?.status !== 'ready') {
    return <ReadState reason={answer?.status === 'error' ? answer.reason : undefined} />;
  }
  return (
    <PriceListTable
      comparison={answer?.status === 'ready' ? answer.value : undefined}
      count={slice.count}
      onClear={slice.filtered ? clear : undefined}
      page={slice.page}
      productId={productId}
      rows={slice.rows}
      url={url}
      variant={variant}
    />
  );
};

const selectionOf = (saved: ProductRecord | undefined, choice: string | undefined) => {
  const variants = saved === undefined ? [] : priceListVariants(saved);
  const variant =
    choice === undefined && variants.length === 1 ? variants[0] : variants.find((item) => item.id === choice);
  const missing =
    saved !== undefined &&
    (variants.length === 0 ||
      (choice !== undefined && variant === undefined) ||
      (variant !== undefined && variant.catalogVariantId === undefined));
  return { missing, variant, variants };
};

const usePriceListSlice = (directory: PriceDirectory, query: CatalogQuery, language: string, classLabel: string) => {
  const { page = '', q = '', size = '', sort = '', state = '' } = query;
  return useMemo(
    () => priceListSlice(directory, { page, q, size, sort, state }, language, classLabel),
    [classLabel, directory, language, page, q, size, sort, state],
  );
};

const PriceListOverview = ({
  directory,
  product,
  url,
  variantId,
}: Selection & { readonly directory: PriceDirectory; readonly url: CatalogUrl }) => {
  const k = useProductLabel();
  const { language } = useModernI18n();
  const { productId, sort, state } = url.query;
  const slice = usePriceListSlice(directory, url.query, language, k('priceLists.classLabel'));
  const request = useMemo(
    () => (product === undefined && productId !== undefined ? selectedProduct(productId) : Effect.undefined),
    [product, productId],
  );
  const picked = usePriceRead(request);
  const saved = product ?? (picked?.status === 'ready' ? picked.value : undefined);
  const { missing, variant, variants } = selectionOf(saved, url.query.variantId ?? variantId);
  return (
    <>
      <div className="flex flex-wrap items-end gap-150">
        <CatalogSearch label={k('priceLists.search')} url={url} />
        <CatalogSelect
          label={k('columns.status')}
          name="state"
          onChange={(value) => url.update({ page: null, state: value === 'all' ? undefined : value })}
          options={['all', 'current', 'noPrices', 'scheduled', 'retired'].map((value) => [
            value,
            k(`priceLists.${value}`),
          ])}
          value={statusFilter(state)}
        />
        <CatalogSelect
          label={k('sort.label')}
          name="sort"
          onChange={(value) => url.update({ page: null, sort: value === 'valid' ? undefined : value })}
          options={['valid', 'name', 'products', 'recent'].map((value) => [value, k(`priceLists.${value}`)])}
          value={orderOf(sort)}
        />
        {product === undefined && (
          <div className="min-w-0 grow basis-64">
            <ProductSearchCombobox
              errorMessage={k('states.error')}
              id="price-list-product"
              label={k('priceLists.product')}
              loadingMessage={k('states.loading')}
              noResultsMessage={k('states.noResults')}
              onSelect={(next) => url.update({ page: null, productId: next?.id, variantId: null })}
              placeholder={k('filters.search')}
              retryLabel={k('common.retry')}
              selected={saved ?? null}
              symmyOnly
            />
          </div>
        )}
        {(variants.length > 1 || (variants.length === 1 && variant === undefined)) && (
          <div className="min-w-0 grow basis-64">
            <Combobox
              clearable={false}
              id="price-list-variant"
              items={variants.map(({ id, name, sku }) => ({ id, label: `${sku} · ${name}`, value: id }))}
              label={k('priceLists.variant')}
              noResultsMessage={k('priceLists.noVariants')}
              onChange={([next]) => url.update({ variantId: next })}
              openOnClick
              placeholder={k('priceLists.pickVariant')}
              translations={comboboxTranslations}
              value={variant === undefined ? [] : [variant.id]}
            />
          </div>
        )}
        {product === undefined && productId !== undefined && (
          <Button
            appearance="outline"
            onClick={() => url.update({ productId: null, variantId: null })}
            severity="secondary"
            size="sm"
            type="button"
          >
            {k('priceLists.clear')}
          </Button>
        )}
      </div>
      {missing && <ReadState reason="variantUnavailable" />}
      {product === undefined && productId !== undefined && picked?.status !== 'ready' ? (
        <ReadState reason={picked?.reason} />
      ) : (
        <Comparison directory={directory} productId={saved?.id} slice={slice} url={url} variant={variant} />
      )}
    </>
  );
};

const Directory = ({
  groups,
  product,
  url,
  variantId,
}: Selection & { readonly groups: PriceGroups; readonly url: CatalogUrl }) => {
  const request = useMemo(() => readPriceLists(groups), [groups]);
  const answer = usePriceRead(request);
  return answer?.status === 'ready' ? (
    <PriceListOverview directory={answer.value} product={product} url={url} variantId={variantId} />
  ) : (
    <ReadState reason={answer?.reason} />
  );
};

/** A dedicated address and an optional product-context tab. Only saved identities cross between the two. */
export const PriceLists = ({ id, product, scope, variantId }: Selection) => {
  const k = useProductLabel();
  const url = useCatalogUrl();
  const [refresh, setRefresh] = useState(0);
  const request = useMemo(() => (scope === undefined ? readPriceGroups() : priceGroupData.read(scope)), [scope]);
  const answer = usePriceRead(request, refresh);
  const directory = answer?.status === 'ready' ? answer.value : undefined;
  const list = directory?.groups.find((row) => row.id === id);
  const title = list === undefined ? k('priceLists.tab') : priceListName(list, k('priceLists.classLabel'));
  const back = catalogHref(url.directory('priceLists'), url.query, {
    itemsPage: null,
    itemsSize: null,
    itemsSort: null,
  });
  const refreshButton = (
    <Button
      appearance="outline"
      icon="icon-[mdi--refresh]"
      isLoading={answer === undefined}
      loadingText={k('priceLists.loading')}
      onClick={() => {
        priceGroupData.invalidate();
        setRefresh((n) => n + 1);
      }}
      severity="secondary"
      size="sm"
      type="button"
    >
      {k('priceLists.refresh')}
    </Button>
  );
  const readOnly = (
    <Badge severity="info" size="sm">
      {k('priceLists.readOnly')}
    </Badge>
  );
  return (
    <div
      className={
        product === undefined
          ? 'flex h-[calc(var(--height-sidebar-viewport)_-_2*var(--spacing-250))] min-h-0 w-full min-w-0 flex-col gap-250'
          : 'flex h-[70vh] min-h-0 min-w-0 flex-col gap-200'
      }
    >
      {product === undefined ? (
        <>
          <DocumentTitle title={title} />
          <PageHeader
            actions={refreshButton}
            breadcrumbs={
              id === undefined ? undefined : (
                <CatalogLink go={url.go} href={back}>
                  {k('priceLists.back')}
                </CatalogLink>
              )
            }
            description={k('priceLists.source')}
            meta={readOnly}
            title={title}
          />
        </>
      ) : (
        <div className="flex items-center justify-between gap-150">
          {readOnly}
          {refreshButton}
        </div>
      )}
      {directory === undefined && <ReadState reason={answer?.status === 'error' ? answer.reason : undefined} />}
      {directory !== undefined && id !== undefined && <PriceListDetail directory={directory} id={id} url={url} />}
      {directory !== undefined && id === undefined && (
        <Directory groups={directory} product={product} url={url} variantId={variantId} />
      )}
      {id === undefined && (
        <div className="text-fg-secondary text-sm">
          <Button
            appearance="ghost"
            aria-expanded={url.query.guide === '1'}
            icon="icon-[mdi--help-circle-outline]"
            onClick={() => url.update({ guide: url.query.guide === '1' ? null : '1' })}
            severity="secondary"
            size="sm"
          >
            {k('priceLists.guide')}
          </Button>
          {url.query.guide === '1' && (
            <ol className="flex list-decimal flex-col gap-100 ps-250">
              <li>{k('priceLists.compare')}</li>
              <li>{k('priceLists.profiles')}</li>
              <li>{k('priceLists.mapping')}</li>
            </ol>
          )}
        </div>
      )}
    </div>
  );
};
