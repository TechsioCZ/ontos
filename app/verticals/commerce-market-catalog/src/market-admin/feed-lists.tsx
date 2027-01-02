// The two lists of one feed's settings: the items left out of it and the channel's categories. Both change only the
// draft of the feed's settings; its Save sends them.
import { FormInput } from '@app/admin-ui/form-controls';
import { FeedCategoryMappingEntrySchema } from '@app/merchandise-storefront-contracts/feed-settings';
import type { FeedSettingsSchema } from '@app/merchandise-storefront-contracts/feed-settings';
import { pageDataPending } from '@app/shared-contracts/page-data';
import type { PageData } from '@app/shared-contracts/page-data';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Fiber, Option, Schema } from 'effect';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { failureText, useMarketText } from './market-ui.tsx';
import { feedCategoryData, feedProductData, searchCategories, searchProducts, writeFailure } from './page-data.ts';
import type { FeedItemInput, WriteFailure } from './page-data.ts';

export type FeedSettingsDraft = Omit<typeof FeedSettingsSchema.Encoded, 'active'>;
type ExcludedItem = FeedSettingsDraft['excludedItems'][number];
type CategoryMapping = FeedSettingsDraft['categoryMapping'][number];

interface FeedListProps<Item> {
  readonly disabled: boolean;
  readonly items: readonly Item[];
  readonly legalEntityId: string;
  /** The channel's name, which also tells the fields of the three feeds apart. */
  readonly name: string;
  readonly onChange: (items: readonly Item[]) => void;
}

/** Shown until a name is read, and when it cannot be. */
const LOADING = 'pages.feeds.items.loading';
const LOAD_FAILED = 'pages.feeds.items.loadFailed';
const PAGE_SIZE = 10;
const SEARCH_DELAY = '400 millis';
const SEARCH_MIN_LENGTH = 2;
const SEARCH_LIMIT = { categories: 20, products: 10 } as const;

const useFeedItem = <A, E>(store: PageData<FeedItemInput, A, E>, { id, legalEntityId }: FeedItemInput) => {
  const snapshot = useSyncExternalStore(
    store.subscribe,
    () => store.snapshot({ id, legalEntityId }),
    () => pageDataPending,
  );
  useEffect(() => store.ensure({ id, legalEntityId }), [id, legalEntityId, store]);
  return snapshot;
};

type Found<A> =
  | { readonly failure: WriteFailure; readonly search: string }
  | { readonly results: A; readonly search: string };

/** What matches the typed text, loaded after a short pause in typing; null for a too short text. `find` is stable. */
const useSearch = <A, E extends { readonly _tag: string }>(
  typed: string,
  find: (search: string) => Effect.Effect<A, E>,
) => {
  const search = typed.trim();
  const [found, setFound] = useState<Found<A> | null>(null);
  useEffect(() => {
    const fiber = browserRuntime.runFork(
      search.length < SEARCH_MIN_LENGTH
        ? Effect.void
        : Effect.sleep(SEARCH_DELAY).pipe(
            Effect.andThen(find(search)),
            Effect.match({
              onFailure: (error) => setFound({ failure: writeFailure(error), search }),
              onSuccess: (results) => setFound({ results, search }),
            }),
          ),
    );
    return () => {
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [find, search]);
  return search.length < SEARCH_MIN_LENGTH || found?.search !== search ? null : found;
};

const ListRow = ({ children }: { readonly children: ReactNode }) => (
  <li className="flex flex-wrap items-center justify-between gap-150 py-100">{children}</li>
);

const ItemLabel = ({ code, name }: { readonly code?: string | undefined; readonly name: string }) => (
  <span className="min-w-0 text-sm">
    <span className="font-medium">{name}</span>
    {code !== undefined && <span className="text-fg-secondary"> · {code}</span>}
  </span>
);

const SmallButton = ({
  children,
  disabled = false,
  onClick,
}: {
  readonly children: ReactNode;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}) => (
  <Button appearance="outline" disabled={disabled} onClick={onClick} severity="secondary" size="sm" type="button">
    {children}
  </Button>
);

/** A titled list, one page at a time, with the search that adds to it. */
const PagedList = <Item,>({
  children,
  items,
  kind,
  renderItem,
}: {
  readonly children: ReactNode;
  readonly items: readonly Item[];
  readonly kind: 'categories' | 'items';
  readonly renderItem: (item: Item) => ReactNode;
}) => {
  const { text } = useMarketText();
  const [page, setPage] = useState(0);
  const offset = Math.min(page, Math.max(0, Math.ceil(items.length / PAGE_SIZE) - 1)) * PAGE_SIZE;
  const last = offset + PAGE_SIZE >= items.length;
  return (
    <section className="flex flex-col gap-100">
      <h3 className="font-semibold text-sm">{text(`pages.feeds.${kind}.title`)}</h3>
      <p className="text-fg-secondary text-sm">{text(`pages.feeds.${kind}.hint`)}</p>
      {items.length === 0 ? (
        <p className="text-sm">{text(`pages.feeds.${kind}.empty`)}</p>
      ) : (
        <ul className="divide-y divide-border-primary/60">{items.slice(offset, offset + PAGE_SIZE).map(renderItem)}</ul>
      )}
      {items.length > PAGE_SIZE && (
        <div className="flex items-center gap-150 text-sm">
          <SmallButton disabled={offset === 0} onClick={() => setPage(offset / PAGE_SIZE - 1)}>
            {text('detail.assortment.exceptions.previous')}
          </SmallButton>
          <span>
            {text('detail.assortment.exceptions.page', {
              from: offset + 1,
              to: Math.min(items.length, offset + PAGE_SIZE),
              total: items.length,
            })}
          </span>
          <SmallButton disabled={last} onClick={() => setPage(offset / PAGE_SIZE + 1)}>
            {text('detail.assortment.exceptions.next')}
          </SmallButton>
        </div>
      )}
      {children}
    </section>
  );
};

const ExcludedItemRow = ({
  disabled,
  item,
  legalEntityId,
  onInclude,
}: {
  readonly disabled: boolean;
  readonly item: ExcludedItem;
  readonly legalEntityId: string;
  readonly onInclude: () => void;
}) => {
  const { text } = useMarketText();
  const read = useFeedItem(feedProductData, { id: item.productId, legalEntityId });
  const label = () => {
    if (read.state !== 'ready') {
      return read.state === 'pending' ? { name: text(LOADING) } : { name: text(LOAD_FAILED, { id: item.productId }) };
    }
    const [product] = read.value;
    const variant = product?.variantRecords?.find(({ id }) => id === item.variantId);
    if (product === undefined || (item.variantId !== undefined && variant === undefined)) {
      return { name: text('pages.feeds.items.unavailable', { id: item.variantId ?? item.productId }) };
    }
    return variant === undefined
      ? { code: product.sku, name: product.name }
      : { code: variant.sku, name: `${product.name} · ${variant.name}` };
  };
  return (
    <ListRow>
      <ItemLabel {...label()} />
      <SmallButton disabled={disabled} onClick={onInclude}>
        {text('pages.feeds.items.include')}
      </SmallButton>
    </ListRow>
  );
};

type FoundProduct = Effect.Success<ReturnType<typeof searchProducts>>['products'][number];

const FoundVariants = ({
  excludedVariants,
  legalEntityId,
  onExclude,
  productId,
}: {
  readonly excludedVariants: ReadonlySet<string | undefined>;
  readonly legalEntityId: string;
  readonly onExclude: (variantId: string) => void;
  readonly productId: string;
}) => {
  const { text } = useMarketText();
  const read = useFeedItem(feedProductData, { id: productId, legalEntityId });
  if (read.state !== 'ready') {
    return read.state === 'pending' ? (
      <StatusText>{text(LOADING)}</StatusText>
    ) : (
      <StatusText status="error">{text(LOAD_FAILED, { id: productId })}</StatusText>
    );
  }
  return (
    <ul className="w-full divide-y divide-border-primary/60 ps-200">
      {(read.value[0]?.variantRecords ?? []).map(({ id, name, sku }) => (
        <ListRow key={id}>
          <ItemLabel code={sku} name={name} />
          <SmallButton disabled={excludedVariants.has(id)} onClick={() => onExclude(id)}>
            {text(excludedVariants.has(id) ? 'pages.feeds.items.excluded' : 'pages.feeds.items.exclude')}
          </SmallButton>
        </ListRow>
      ))}
    </ul>
  );
};

const FoundProductRow = ({
  items,
  legalEntityId,
  onChange,
  product,
}: Pick<FeedListProps<ExcludedItem>, 'items' | 'legalEntityId' | 'onChange'> & { readonly product: FoundProduct }) => {
  const { text } = useMarketText();
  const [open, setOpen] = useState(false);
  const own = items.filter(({ productId }) => productId === product.id);
  const excluded = own.some(({ variantId }) => variantId === undefined);
  const variants = product.variantCount ?? 0;
  return (
    <ListRow>
      <ItemLabel code={product.sku} name={product.name} />
      <div className="flex flex-wrap gap-100">
        {variants > 0 && !excluded && (
          <SmallButton onClick={() => setOpen(!open)}>
            {open ? text('pages.feeds.items.hideVariants') : text('pages.feeds.items.variants', { total: variants })}
          </SmallButton>
        )}
        <SmallButton
          disabled={excluded}
          // The whole product covers its variants.
          onClick={() => onChange([{ productId: product.id }, ...items.filter((item) => !own.includes(item))])}
        >
          {text(excluded ? 'pages.feeds.items.excluded' : 'pages.feeds.items.exclude')}
        </SmallButton>
      </div>
      {open && !excluded && (
        <FoundVariants
          excludedVariants={new Set(own.map(({ variantId }) => variantId))}
          legalEntityId={legalEntityId}
          onExclude={(variantId) => onChange([{ productId: product.id, variantId }, ...items])}
          productId={product.id}
        />
      )}
    </ListRow>
  );
};

/** The products and variants left out of one feed, and the search that adds to them. */
export const ExcludedItems = ({ disabled, items, legalEntityId, name, onChange }: FeedListProps<ExcludedItem>) => {
  const { text } = useMarketText();
  const [search, setSearch] = useState('');
  const found = useSearch(search, searchProducts);
  const products = found !== null && 'results' in found ? found.results.products : undefined;
  return (
    <PagedList
      items={items}
      kind="items"
      renderItem={(item) => (
        <ExcludedItemRow
          disabled={disabled}
          item={item}
          key={`${item.productId}|${item.variantId ?? ''}`}
          legalEntityId={legalEntityId}
          onInclude={() => onChange(items.filter((candidate) => candidate !== item))}
        />
      )}
    >
      {!disabled && (
        <FormInput
          label={text('pages.feeds.items.search')}
          name={`feed-item-search-${name}`}
          onChange={(event) => setSearch(event.currentTarget.value)}
          placeholder={text('pages.feeds.items.searchPlaceholder')}
          size="sm"
          value={search}
        />
      )}
      {found !== null && 'failure' in found && (
        <StatusText status="error">{failureText(text, found.failure)}</StatusText>
      )}
      {products?.length === 0 && <p className="text-sm">{text('pages.feeds.items.noResults')}</p>}
      {!disabled && products !== undefined && products.length > 0 && (
        <ul className="divide-y divide-border-primary/60">
          {products.map((product) => (
            <FoundProductRow
              items={items}
              key={product.id}
              legalEntityId={legalEntityId}
              onChange={onChange}
              product={product}
            />
          ))}
        </ul>
      )}
      {products?.length === SEARCH_LIMIT.products && (
        <p className="text-fg-secondary text-sm">
          {text('pages.feeds.items.limited', { shown: SEARCH_LIMIT.products })}
        </p>
      )}
    </PagedList>
  );
};

const validMapping = (entry: CategoryMapping) =>
  Option.isSome(Schema.decodeUnknownOption(FeedCategoryMappingEntrySchema)(entry));

const CategoryMappingRow = ({
  disabled,
  entry,
  legalEntityId,
  name,
  onChange,
  onRemove,
}: {
  readonly disabled: boolean;
  readonly entry: CategoryMapping;
  readonly legalEntityId: string;
  readonly name: string;
  readonly onChange: (channelCategory: string) => void;
  readonly onRemove: () => void;
}) => {
  const { text } = useMarketText();
  const read = useFeedItem(feedCategoryData, { id: entry.categoryId, legalEntityId });
  const trail = () => {
    if (read.state === 'ready') {
      return read.value[0]?.trail ?? text('pages.feeds.items.unavailable', { id: entry.categoryId });
    }
    return read.state === 'pending' ? text(LOADING) : text(LOAD_FAILED, { id: entry.categoryId });
  };
  const valid = validMapping(entry);
  return (
    <li className="flex flex-col gap-100 py-100">
      <div className="flex flex-wrap items-center justify-between gap-150">
        <ItemLabel name={trail()} />
        <SmallButton disabled={disabled} onClick={onRemove}>
          {text('pages.feeds.categories.remove')}
        </SmallButton>
      </div>
      <FormInput
        disabled={disabled}
        helpText={valid ? undefined : text('pages.feeds.categories.channelError')}
        label={text('pages.feeds.categories.channel', { name })}
        name={`feed-category-${name}-${entry.categoryId}`}
        onChange={(event) => onChange(event.currentTarget.value)}
        required
        size="sm"
        validateStatus={valid ? 'default' : 'error'}
        value={entry.channelCategory}
      />
    </li>
  );
};

/** The channel's category of each mapped shop category, and the search that adds to them. */
export const CategoryMappings = ({
  disabled,
  items,
  legalEntityId,
  name,
  onChange,
}: FeedListProps<CategoryMapping>) => {
  const { text } = useMarketText();
  const [search, setSearch] = useState('');
  const found = useSearch(search, searchCategories);
  const matches = found !== null && 'results' in found ? found.results : undefined;
  const mapped = new Set(items.map(({ categoryId }) => categoryId));
  return (
    <PagedList
      items={items}
      kind="categories"
      renderItem={(entry) => (
        <CategoryMappingRow
          disabled={disabled}
          entry={entry}
          key={entry.categoryId}
          legalEntityId={legalEntityId}
          name={name}
          onChange={(channelCategory) =>
            onChange(items.map((candidate) => (candidate === entry ? { ...entry, channelCategory } : candidate)))
          }
          onRemove={() => onChange(items.filter((candidate) => candidate !== entry))}
        />
      )}
    >
      {!disabled && (
        <FormInput
          label={text('pages.feeds.categories.search')}
          name={`feed-category-search-${name}`}
          onChange={(event) => setSearch(event.currentTarget.value)}
          placeholder={text('pages.feeds.categories.searchPlaceholder')}
          size="sm"
          value={search}
        />
      )}
      {found !== null && 'failure' in found && (
        <StatusText status="error">{failureText(text, found.failure)}</StatusText>
      )}
      {matches?.length === 0 && <p className="text-sm">{text('pages.feeds.categories.noResults')}</p>}
      {!disabled && matches !== undefined && matches.length > 0 && (
        <ul className="divide-y divide-border-primary/60">
          {matches.map(({ id, trail }) => (
            <ListRow key={id}>
              <ItemLabel name={trail} />
              <SmallButton
                disabled={mapped.has(id)}
                onClick={() => onChange([{ categoryId: id, channelCategory: '' }, ...items])}
              >
                {text(mapped.has(id) ? 'pages.feeds.categories.added' : 'pages.feeds.categories.add')}
              </SmallButton>
            </ListRow>
          ))}
        </ul>
      )}
      {matches?.length === SEARCH_LIMIT.categories && (
        <p className="text-fg-secondary text-sm">
          {text('pages.feeds.items.limited', { shown: SEARCH_LIMIT.categories })}
        </p>
      )}
    </PagedList>
  );
};
