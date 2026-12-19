import { categoryFilterParams, parseCategoryFilters } from "@/ontos/category-filters";

/** Typing pauses this long before the category list is asked for again. */
export const CATEGORY_FILTER_DEBOUNCE_MS = 250;

const normalize = (query: string) => parseCategoryFilters({ q: query }).q;

/** The category URL for a query: no `page` (a new filter starts on page 1) and no empty `q`. */
export const categoryFilterHref = (pathname: string, query: string): string => {
  const search = new URLSearchParams(categoryFilterParams({ q: normalize(query) })).toString();
  return search === "" ? pathname : `${pathname}?${search}`;
};

/**
 * Keeps the search box, the URL and the server-rendered list in step. It is a store for the box text
 * (`subscribe` / `getDraft`), so React reads the text from here and never copies it from props.
 *
 * - `input` waits for a pause in typing, then navigates once to the latest text.
 * - `flush` (Enter) and `clear` navigate at once.
 * - `received` is told the query of each list the server delivers. A list for a query the shopper has
 *   typed past is stale and never touches the box; a list nobody asked for (back/forward) replaces it.
 */
export const createCategoryFilterSync = ({
  delayMs = CATEGORY_FILTER_DEBOUNCE_MS,
  initialQuery,
  navigate,
  pathname,
}: {
  delayMs?: number;
  initialQuery: string;
  /** Shows the list for this normalized query (`""` is the unfiltered list). */
  navigate: (query: string) => void;
  /** The category this store belongs to: a different one needs a new store. */
  pathname: string;
}) => {
  let draft = initialQuery;
  // The normalized query the URL shows or is on its way to show.
  let requested = normalize(initialQuery);
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const commit = () => {
    cancel();
    const next = normalize(draft);
    if (next === requested) {
      return;
    }
    requested = next;
    inFlight = true;
    navigate(next);
  };

  const setDraft = (value: string) => {
    draft = value;
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    clear: () => {
      setDraft("");
      commit();
    },
    dispose: cancel,
    flush: commit,
    getDraft: () => draft,
    input: (value: string) => {
      setDraft(value);
      cancel();
      timer = setTimeout(commit, delayMs);
    },
    pathname,
    received: (serverQuery: string) => {
      if (serverQuery === requested) {
        inFlight = false;
        return;
      }
      if (timer !== null || inFlight) {
        // A list for a query the shopper has typed past, or while a newer one is requested: stale.
        return;
      }
      // Back/forward or a shared link: the URL is the truth.
      requested = serverQuery;
      setDraft(serverQuery);
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};
