import { Effect, Option, Stream } from 'effect';

/** The most rows an owner list read answers in one page. The owner's own query refuses a longer page. */
export const OWNER_PAGE_SIZE = 100;
const PAGES_AT_ONCE = 4;

/** One page of an owner list: the rows of the whole list, the rows of this page and what they are found by. */
export interface OwnerPage<Entry> {
  readonly count: number;
  readonly entries: readonly (readonly [key: string, entry: Entry])[];
  readonly size: number;
}

/** The pages an owner list has after its first one. */
export const furtherOwnerPages = ({ count, size }: Pick<OwnerPage<never>, 'count' | 'size'>): number =>
  size === 0 ? 0 : Math.max(0, Math.ceil(count / size) - 1);

/**
 * Finds the wanted entries of an owner list from its first page on and stops at the last one it finds. The further
 * pages are read a few at a time. A list that grew or shrank meanwhile may have moved an entry from a page not yet
 * read to one already read, so what such a list did not show is looked for once more, one page after another.
 */
export const findInOwnerPages = Effect.fn('SymmyOwnerPages.find')(function* findEntries<Entry, Failure, Requirements>(
  first: OwnerPage<Entry>,
  readPage: (offset: number) => Effect.Effect<OwnerPage<Entry>, Failure, Requirements>,
  wanted: ReadonlySet<string>,
): Effect.fn.Return<ReadonlyMap<string, Entry>, Failure, Requirements> {
  const found = new Map<string, Entry>();
  const missingAfter = ({ entries }: OwnerPage<Entry>): boolean => {
    for (const [key, entry] of entries) {
      if (wanted.has(key)) {
        found.set(key, entry);
      }
    }
    return found.size < wanted.size;
  };
  if (!missingAfter(first)) {
    return found;
  }
  let moved = false;
  yield* Stream.fromIterable(
    Array.from({ length: furtherOwnerPages(first) }, (_, index) => (index + 1) * first.size),
  ).pipe(
    Stream.mapEffect(readPage, { concurrency: PAGES_AT_ONCE }),
    Stream.runForEachWhile((page) =>
      Effect.sync(() => {
        moved ||= page.count !== first.count;
        return missingAfter(page);
      }),
    ),
  );
  if (!moved || found.size === wanted.size) {
    return found;
  }
  yield* Stream.paginate(0, (offset: number) =>
    readPage(offset).pipe(
      Effect.map((page) => {
        const next = offset + page.size;
        return [[page], page.size === 0 || next >= page.count ? Option.none<number>() : Option.some(next)] as const;
      }),
    ),
  ).pipe(Stream.runForEachWhile((page) => Effect.sync(() => missingAfter(page))));
  return found;
});
