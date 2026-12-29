import { comboboxTranslations, SectionCard } from '@app/admin-ui';
import { Combobox } from '@app/admin-ui/form-controls';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Skeleton } from '@techsio/ui-kit/atoms/skeleton';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect } from 'effect';
import { useEffect, useMemo, useState } from 'react';
import type { ProductRecord } from '../../../../../shared/apis/records.ts';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import {
  isPriceListFailure,
  priceListFailure,
  priceListPageSize,
  priceListVariants,
  readPriceComparison,
  readPriceLists,
} from './price-list-reads.ts';
import type { PriceListFailure, PriceListPage, PriceListVariant } from './price-list-reads.ts';
import { PriceListTable } from './price-list-table.tsx';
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

const Comparison = ({
  page,
  variant,
}: {
  readonly page: PriceListPage;
  readonly variant: PriceListVariant & { readonly catalogVariantId: string };
}) => {
  const request = useMemo(
    () => readPriceComparison(variant.catalogVariantId, page.lists),
    [page, variant.catalogVariantId],
  );
  const answer = usePriceRead(request);
  return answer?.status === 'ready' ? (
    <PriceListTable comparison={answer.value} page={page} variant={variant} />
  ) : (
    <ReadState reason={answer?.reason} />
  );
};

interface Selection {
  readonly product?: ProductRecord | undefined;
  readonly variantId?: string | undefined;
}

const ComparisonForProduct = ({
  onVariant,
  page,
  product,
  variantId,
}: Selection & { readonly onVariant: (id: string | undefined) => void; readonly page: PriceListPage }) => {
  const k = useProductLabel();
  const variants = product === undefined ? [] : priceListVariants(product);
  const selected =
    variantId === undefined && variants.length === 1 ? variants[0] : variants.find(({ id }) => id === variantId);
  const unavailable =
    product !== undefined &&
    (variants.length === 0 ||
      (selected === undefined && variantId !== undefined) ||
      (selected !== undefined && selected.catalogVariantId === undefined));
  return (
    <>
      {(variants.length > 1 || (variants.length === 1 && selected === undefined)) && (
        <Combobox
          clearable={false}
          id="price-list-variant"
          items={variants.map(({ id, name, sku }) => ({ id, label: `${sku} · ${name}`, value: id }))}
          label={k('priceLists.variant')}
          noResultsMessage={k('priceLists.noVariants')}
          onChange={([next]) => onVariant(next)}
          openOnClick
          placeholder={k('priceLists.pickVariant')}
          translations={comboboxTranslations}
          value={selected === undefined ? [] : [selected.id]}
        />
      )}
      {unavailable && <ReadState reason="variantUnavailable" />}
      {selected?.catalogVariantId === undefined ? (
        <PriceListTable page={page} />
      ) : (
        <Comparison page={page} variant={{ ...selected, catalogVariantId: selected.catalogVariantId }} />
      )}
    </>
  );
};

const readPage = Effect.fn('Merchandise.readPriceListPage')(function* load(
  offset: number,
  pickedId: ProductRecord['id'] | undefined,
) {
  const page = yield* readPriceLists(offset);
  if (pickedId === undefined) {
    return { page, picked: null };
  }
  const picked = yield* readProductRecord(pickedId).pipe(Effect.mapError(priceListFailure));
  if (picked === undefined) {
    return yield* Effect.fail('variantUnavailable' as const);
  }
  return { page, picked };
});

/** Accessible from Products and the saved product detail. No draft, command or customer context is accepted. */
export const PriceLists = ({ product, variantId }: Selection) => {
  const k = useProductLabel();
  const [picked, setPicked] = useState<ProductRecord | null>(null);
  const [choice, setChoice] = useState(variantId);
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const pickedId = picked?.id;
  const request = useMemo(() => readPage(offset, pickedId), [offset, pickedId]);
  const answer = usePriceRead(request, refresh);
  const page = answer?.status === 'ready' ? answer.value.page : undefined;
  return (
    <div className="flex min-w-0 flex-col gap-200">
      <div className="flex flex-wrap items-center justify-between gap-150">
        <div className="flex flex-wrap items-center gap-100">
          <Badge severity="info" size="sm">
            {k('priceLists.readOnly')}
          </Badge>
          <p className="text-fg-secondary text-sm">{k('priceLists.source')}</p>
        </div>
        <Button
          appearance="outline"
          isLoading={answer === undefined}
          loadingText={k('priceLists.loading')}
          onClick={() => setRefresh((n) => n + 1)}
          severity="secondary"
          size="sm"
          type="button"
        >
          {k('priceLists.refresh')}
        </Button>
      </div>
      {product === undefined && (
        <div className="flex flex-wrap items-end gap-100">
          <div className="min-w-0 grow basis-64">
            <ProductSearchCombobox
              errorMessage={k('states.error')}
              id="price-list-product"
              label={k('priceLists.product')}
              loadingMessage={k('states.loading')}
              noResultsMessage={k('states.noResults')}
              onSelect={(next) => {
                setChoice(undefined);
                setPicked(next);
              }}
              placeholder={k('filters.search')}
              retryLabel={k('common.retry')}
              selected={picked}
              symmyOnly
            />
          </div>
          {picked !== null && (
            <Button
              appearance="outline"
              onClick={() => {
                setPicked(null);
                setChoice(undefined);
              }}
              severity="secondary"
              size="sm"
              type="button"
            >
              {k('priceLists.clear')}
            </Button>
          )}
        </div>
      )}
      {answer?.status === 'ready' ? (
        <ComparisonForProduct
          onVariant={setChoice}
          page={answer.value.page}
          product={product ?? answer.value.picked ?? undefined}
          variantId={choice}
        />
      ) : (
        <ReadState reason={answer?.reason} />
      )}
      {(offset > 0 || (page !== undefined && page.count > priceListPageSize)) && (
        <div className="flex flex-wrap items-center justify-end gap-100">
          {offset > 0 && (
            <Button
              appearance="outline"
              onClick={() => setOffset(offset - priceListPageSize)}
              severity="secondary"
              size="sm"
              type="button"
            >
              {k('priceLists.previous')}
            </Button>
          )}
          {page !== undefined && (
            <span className="text-fg-secondary text-sm">
              {k('priceLists.range', { end: offset + page.lists.length, start: offset + 1, total: page.count })}
            </span>
          )}
          {page !== undefined && offset + priceListPageSize < page.count && (
            <Button
              appearance="outline"
              onClick={() => setOffset(offset + priceListPageSize)}
              severity="secondary"
              size="sm"
              type="button"
            >
              {k('priceLists.next')}
            </Button>
          )}
        </div>
      )}
      <SectionCard title={k('priceLists.guide')}>
        <ol className="flex list-decimal flex-col gap-100 ps-250 text-sm">
          <li>{k('priceLists.compare')}</li>
          <li>{k('priceLists.profiles')}</li>
          <li>{k('priceLists.mapping')}</li>
        </ol>
      </SectionCard>
    </div>
  );
};
