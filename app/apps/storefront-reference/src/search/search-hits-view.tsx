import { Link } from '@techsio/ui-kit/atoms/link';
import type {
  StorefrontProductSearchResponse,
  StorefrontSearchLink,
  StorefrontSearchResponse,
} from '@app/storefront-foundation/render/view';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import type { Labels } from '../storefront/labels.ts';
import { amountOf } from '../storefront/amount.ts';
import { searchUrlOf } from './search-url.ts';
import type { SearchPanel } from './search-panel.ts';
import type { SearchRefusal } from './search-wire.ts';

interface Words {
  readonly labels: Labels;
}
type Locale = Words & { readonly language: string };
type Results = Extract<StorefrontSearchResponse, { state: 'results' }>;
export const SearchLink = ({
  labels,
  link,
  name,
}: Words & { readonly link: StorefrontSearchLink; readonly name: string }) =>
  link.state === 'available' ? (
    <Link href={link.url}>{name}</Link>
  ) : (
    <span>
      {name} {labels.search.link[link.reason]}
    </span>
  );
export const SearchRefusalView = ({ labels, reason }: Words & { readonly reason: SearchRefusal }) => (
  <StatusText status="error">{labels.search.refusal[reason]}</StatusText>
);
type Listing = Extract<StorefrontProductSearchResponse, { state: 'results' }>;
type Item = Listing['items'][number];
const ProductMetrics = ({
  exactChoice,
  labels,
  language,
  prices,
  scope,
  stock,
}: Locale & {
  readonly exactChoice: boolean;
  readonly prices: Item['prices'];
  readonly scope: Listing['metricScope'];
  readonly stock: Item['stock'];
}) => {
  const { results, stock: words } = labels.search;
  const product = scope === 'PRODUCT_LEVEL';
  // The contract gives no ordering or minimum marker for multiple prices. Never pick a sibling by position.
  const onlyPrice = product && !exactChoice && prices?.length === 1 ? prices[0] : undefined;
  return (
    <>
      {stock !== undefined && (
        <p>{product ? words.wholeProduct.replace('{state}', () => words[stock.state]) : words[stock.state]}</p>
      )}
      {prices?.length === 0 && <p>{results.noPrice}</p>}
      {onlyPrice !== undefined && (
        <p>
          {results.fromPrice.replace('{price}', () => amountOf(language, onlyPrice.amount, onlyPrice.currencyCode))}
        </p>
      )}
      {product && !exactChoice && prices !== undefined && prices.length > 1 && <p>{results.productPrices}</p>}
      {prices?.map((price) => (
        <p key={`${price.variantId}:${price.packageId ?? ''}`}>
          {price.packageId === undefined ? results.variantPrice : results.packagePrice}{' '}
          {scope !== undefined && `${price.variantId} ${price.packageId ?? ''} `}
          {amountOf(language, price.amount, price.currencyCode)}
        </p>
      ))}
    </>
  );
};
export const ProductHits = ({
  answer,
  labels,
  language,
}: Locale & { readonly answer: StorefrontProductSearchResponse }) => {
  const { exact, results } = labels.search;
  if (answer.state === 'empty_query') {
    return <StatusText>{results.emptyQuery}</StatusText>;
  }
  const { total } = answer;
  return (
    <section>
      <h2>{results.products}</h2>
      {total !== undefined && <p>{results.total.replace('{total}', () => String(total))}</p>}
      {answer.pricing?.state === 'unavailable' && <StatusText>{results.pricingUnavailable}</StatusText>}
      {answer.stock?.state === 'unavailable' && <StatusText>{labels.search.stock.unavailable}</StatusText>}
      {answer.items.length === 0 && <StatusText>{results.none}</StatusText>}
      <ol>
        {answer.items.map(({ exactTarget, link, matches, name, prices, productId, stock }) => (
          <li key={productId}>
            <SearchLink labels={labels} link={link} name={name} />
            {exactTarget !== undefined && <p>{exact[exactTarget.kind]}</p>}
            {matches.map(
              (match) =>
                match.kind === 'code' && (
                  <p key={`${match.code}:${match.historical}`}>
                    {(match.historical ? results.historicalCode : results.codeMatch).replace(
                      '{code}',
                      () => match.code,
                    )}
                  </p>
                ),
            )}
            <ProductMetrics
              exactChoice={exactTarget !== undefined}
              labels={labels}
              language={language}
              prices={prices}
              scope={answer.metricScope}
              stock={stock}
            />
          </li>
        ))}
      </ol>
    </section>
  );
};
export const CategoryHits = ({ group, labels, language }: Locale & { readonly group: Results['categories'] }) =>
  group.state === 'disabled' || group.items.length === 0 ? null : (
    <section>
      <h2>{labels.search.results.categories}</h2>
      <ol>
        {group.items.map((item) => (
          <li key={item.categoryId}>
            <SearchLink {...item} labels={labels} />
            {item.link.state === 'available' && (
              <Link href={searchUrlOf({ categoryId: item.categoryId, filters: {}, language, query: '' })}>
                {labels.search.results.products}
              </Link>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
export const ContentHits = ({ group, labels }: Words & { readonly group: Results['content'] }) =>
  group.state === 'disabled' || group.items.length === 0 ? null : (
    <section>
      <h2>{labels.search.results.content}</h2>
      <ol>
        {group.items.map((item) => (
          <li key={`${item.contentId}:${item.useKey}:${item.language}`}>
            <SearchLink {...item} labels={labels} />
          </li>
        ))}
      </ol>
    </section>
  );
const visible = (panel?: SearchPanel) => {
  if (panel?.phase === 'SHOWN') {
    return panel.answer;
  }
  return panel?.phase === 'PENDING' ? panel.stale : undefined;
};
const PanelStatus = ({ labels, panel }: Words & { readonly panel: SearchPanel | undefined }) => {
  if (panel?.phase === 'CONTEXT_CHANGED') {
    return <StatusText status="error">{labels.search.contextChanged}</StatusText>;
  }
  const answer = visible(panel);
  if (answer?.outcome === 'REFUSED') {
    return <SearchRefusalView labels={labels} reason={answer.reason} />;
  }
  return panel?.phase === 'PENDING' && answer === undefined ? (
    <StatusText>{labels.search.results.pending}</StatusText>
  ) : null;
};
const defaultOrder = ['PRODUCTS', 'CATEGORIES', 'CONTENT'] as const;
export const SearchResultsView = ({
  full,
  labels,
  language,
  list,
}: Locale & { readonly full?: SearchPanel; readonly list?: SearchPanel }) => {
  const groups = visible(full);
  const products = visible(list);
  const results =
    groups?.outcome === 'ANSWER' && groups.kind === 'full' && groups.answer.state === 'results'
      ? groups.answer
      : undefined;
  const order = full?.phase === 'SHOWN' && results !== undefined ? results.groupOrder : defaultOrder;
  return (
    <>
      <div aria-busy={full?.phase === 'PENDING'}>
        <PanelStatus labels={labels} panel={full} />
      </div>
      {order.map((slot) => {
        if (slot === 'PRODUCTS') {
          return (
            <div aria-busy={list?.phase === 'PENDING'} key={slot}>
              <PanelStatus labels={labels} panel={list} />
              {products?.outcome === 'ANSWER' && products.kind === 'list' && (
                <ProductHits answer={products.answer} labels={labels} language={language} />
              )}
            </div>
          );
        }
        return results === undefined ? null : (
          <div aria-busy={full?.phase === 'PENDING'} key={slot}>
            {slot === 'CONTENT' ? (
              <ContentHits group={results.content} labels={labels} />
            ) : (
              <CategoryHits group={results.categories} labels={labels} language={language} />
            )}
          </div>
        );
      })}
    </>
  );
};
