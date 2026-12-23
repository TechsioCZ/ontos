import { Checkbox } from '@techsio/ui-kit/atoms/checkbox';
import { Label } from '@techsio/ui-kit/atoms/label';
import { labelsOf } from '../storefront/labels.ts';
import { SiteHeader } from '../storefront/site-header.tsx';
import { SearchFacetsView } from './search-facets-view.tsx';
import { toggleInStock } from './search-filters.ts';
import { SearchRefusalView, SearchResultsView } from './search-hits-view.tsx';
import { SearchPagingView } from './search-paging-view.tsx';
import { SearchSortView } from './search-sort-view.tsx';
import { firstPageOf, nextPageOf, questionsOf, withFilters, withSort } from './search-url.ts';
import type { SearchUrlRead, SearchUrlState } from './search-url.ts';
import type { SearchAudience } from './search-wire.ts';
import { useSearchAnswer } from './use-search-answer.ts';
import { useSearchUrl } from './use-search-url.ts';

interface ListingProps {
  readonly apply: (next: SearchUrlState) => void;
  readonly audience: SearchAudience;
  readonly state: SearchUrlState;
}
const Listing = ({ apply, audience, state }: ListingProps) => {
  const { language } = state;
  const labels = labelsOf(language);
  const { full, list } = questionsOf(state);
  const fullPanel = useSearchAnswer(full === undefined ? undefined : { audience, question: full }, 0);
  const listPanel = useSearchAnswer(list === undefined ? undefined : { audience, question: list }, 0);
  if (full === undefined && list === undefined) {
    return <p>{labels.search.results.emptyQuery}</p>;
  }
  const response = listPanel.phase === 'SHOWN' ? listPanel.answer : undefined;
  const answer = listPanel.phase === 'PENDING' ? listPanel.stale : response;
  const page =
    answer?.outcome === 'ANSWER' && answer.kind === 'list' && answer.answer.state === 'results'
      ? answer.answer
      : undefined;
  const restart = answer?.outcome === 'REFUSED' && answer.reason === 'SEARCH_RESTART_REQUIRED';
  return (
    <>
      {page === undefined && state.filters.stock !== undefined && (
        <Label htmlFor="selected-stock">
          <Checkbox
            checked
            id="selected-stock"
            onChange={() => apply(withFilters(state, toggleInStock(state.filters)))}
          />
          {labels.search.facets.inStock}
        </Label>
      )}
      {page !== undefined && (
        <aside>
          <SearchFacetsView
            categoryScoped={state.categoryId !== undefined}
            facets={page.facets}
            filters={state.filters}
            labels={labels}
            onFilters={(filters) => apply(withFilters(state, filters))}
          />
          <SearchSortView
            labels={labels}
            onSort={(sort) => apply(withSort(state, sort))}
            sort={state.sort ?? page.sort}
            sorts={page.sorts}
          />
        </aside>
      )}
      <SearchResultsView full={fullPanel} labels={labels} language={language} list={listPanel} />
      <SearchPagingView
        labels={labels}
        nextCursor={page?.nextCursor}
        onFirst={() => apply(firstPageOf(state))}
        onNext={(cursor) => apply(nextPageOf(state, cursor))}
        paged={state.cursor !== undefined || restart}
      />
    </>
  );
};
interface Props {
  readonly audience: SearchAudience;
  readonly initial: SearchUrlRead;
}
export const SearchResultsPage = ({ audience, initial }: Props) => {
  const [read, apply] = useSearchUrl(initial);
  const language = read.outcome === 'READ' ? read.state.language : read.language;
  const labels = labelsOf(language ?? 'en');
  return (
    <>
      {language !== undefined && <SiteHeader audience={audience} language={language} />}
      <main>
        <h1>
          {read.outcome === 'READ' && read.state.categoryId !== undefined
            ? labels.search.results.products
            : labels.search.results.heading.replace('{query}', () => (read.outcome === 'READ' ? read.state.query : ''))}
        </h1>
        {read.outcome === 'INVALID' ? (
          <SearchRefusalView labels={labels} reason="REQUEST_INVALID" />
        ) : (
          <Listing apply={apply} audience={audience} state={read.state} />
        )}
      </main>
    </>
  );
};
