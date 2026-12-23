import { useEffect, useState } from 'react';
import { listingStateOf, searchUrlOf } from './search-url.ts';
import type { SearchUrlRead, SearchUrlState } from './search-url.ts';

export const useSearchUrl = (initial: SearchUrlRead): readonly [SearchUrlRead, (next: SearchUrlState) => void] => {
  const [read, setRead] = useState(initial);
  useEffect(() => {
    const pop = () => setRead(listingStateOf(globalThis.location));
    globalThis.addEventListener('popstate', pop);
    return () => globalThis.removeEventListener('popstate', pop);
  }, []);
  const apply = (next: SearchUrlState) => {
    globalThis.history.pushState(null, '', searchUrlOf(next));
    setRead({ outcome: 'READ', state: next });
  };
  return [read, apply];
};

export const discardSearchCursor = () => {
  const url = new URL(globalThis.location.href);
  if (url.searchParams.has('after')) {
    url.searchParams.delete('after');
    globalThis.history.replaceState(globalThis.history.state, '', url.href);
  }
};
