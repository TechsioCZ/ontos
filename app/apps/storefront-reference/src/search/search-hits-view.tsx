import { Link } from '@techsio/ui-kit/atoms/link';
import type {
  StorefrontProductSearchResponse,
  StorefrontSearchLink,
  StorefrontSearchResponse,
} from '@app/storefront-foundation/render/view';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import type { Labels } from '../storefront/labels.ts';
import { amountOf } from '../storefront/amount.ts';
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
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- An unavailable destination has no href and must not be navigable.
    <span aria-disabled="true" role="link">
      {name} {labels.search.link[link.reason]}
    </span>
  );
export const SearchRefusalView = ({ labels, reason }: Words & { readonly reason: SearchRefusal }) => (
  <StatusText status="error">{labels.search.refusal[reason]}</StatusText>
);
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
            {stock !== undefined && <p>{labels.search.stock[stock.state]}</p>}
            {stock?.variants.map(
              ({ available, variantId }) =>
                available !== undefined && (
                  <p key={variantId}>
                    {available.amount} {available.unitId}
                  </p>
                ),
            )}
            {prices?.length === 0 && <p>{results.noPrice}</p>}
            {prices?.map((price) => (
              <p key={`${price.variantId}:${price.packageId ?? ''}`}>
                {price.packageId === undefined ? results.variantPrice : results.packagePrice}{' '}
                {amountOf(language, price.amount, price.currencyCode)}
              </p>
            ))}
          </li>
        ))}
      </ol>
    </section>
  );
};
export const CategoryHits = ({ group, labels }: Words & { readonly group: Results['categories'] }) =>
  group.state === 'disabled' || group.items.length === 0 ? null : (
    <section>
      <h2>{labels.search.results.categories}</h2>
      <ol>
        {group.items.map((item) => (
          <li key={item.categoryId}>
            <SearchLink {...item} labels={labels} />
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
              <CategoryHits group={results.categories} labels={labels} />
            )}
          </div>
        );
      })}
    </>
  );
};
