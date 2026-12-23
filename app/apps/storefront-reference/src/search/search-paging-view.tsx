import { Button } from '@techsio/ui-kit/atoms/button';
import type { Labels } from '../storefront/labels.ts';

interface Props {
  readonly labels: Labels;
  readonly nextCursor: string | undefined;
  readonly onFirst: () => void;
  readonly onNext: (cursor: string) => void;
  readonly paged: boolean;
}
export const SearchPagingView = ({ labels, nextCursor, onFirst, onNext, paged }: Props) => (
  <>
    {paged && (
      <Button onClick={onFirst} type="button">
        {labels.search.paging.first}
      </Button>
    )}
    {nextCursor !== undefined && (
      <Button onClick={() => onNext(nextCursor)} type="button">
        {labels.search.paging.next}
      </Button>
    )}
  </>
);
