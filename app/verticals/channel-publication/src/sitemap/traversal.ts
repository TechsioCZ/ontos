import { DateTime, Effect, Match, Option, Result } from 'effect';
import type { Schema } from 'effect';

import type { OwnerKey } from '../domain/context.ts';
import { canonicalKey } from '../domain/identifiers.ts';
import type { OpaqueCursor, OwnerEvidence, pageOutcome } from '../ports/outcomes.ts';
import { SitemapStopped } from './stopped.ts';

/*
 * How an owner's enumeration becomes a set Channel Publication may reason about (#1726). Reading the last page is not the
 * owner's statement that the set is complete: only a final page that carries `SetComplete` is. Anything else gives an
 * unproven set, and the items read before an interrupted traversal are not a usable set at all, so none is kept.
 */

/** Guards against an owner that never ends a traversal. They end the read as unproven; they never cut a set short. */
const MAX_PAGES = 100_000;

/** One answer of an owner's enumeration, in the shape every paging port shares. */
type Page<A> = Schema.Schema.Type<ReturnType<typeof pageOutcome<Schema.Schema<A>>>>;

export interface Traversal<A> {
  /** The owner's statement that the whole set was read. Absent whenever the set is not proven. */
  readonly completeness: Option.Option<OwnerEvidence>;
  readonly evidence: readonly OwnerEvidence[];
  /** The items of a traversal that reached its final page; empty for one that was interrupted, because a partial read is no set. */
  readonly items: readonly A[];
  /** Why the set is not proven; none for a complete one. */
  readonly shortfall: Option.Option<string>;
}

/** What the pages read so far add up to. The two arrays grow in place: copying them per page would be quadratic. */
interface Progress<A> {
  readonly cursor: Option.Option<OpaqueCursor>;
  readonly evidence: OwnerEvidence[];
  readonly pages: (readonly A[])[];
}

/** A page either asks for the next one (`success`) or ends the traversal with what it proved (`failure`). */
type Next<A> = Result.Result<Progress<A>, Traversal<A>>;

const unproven = <A>(shortfall: string, evidence: readonly OwnerEvidence[]): Next<A> =>
  Result.fail({ completeness: Option.none(), evidence, items: [], shortfall: Option.some(shortfall) });

/** The key by which the evidence of one answer is the same answer, wherever it was used. */
export const evidenceKey = (item: OwnerEvidence): string =>
  canonicalKey(
    item.owner,
    item.reference,
    item.contractVersion,
    DateTime.formatIso(item.observedAt),
    item.validUntil === undefined ? '' : DateTime.formatIso(item.validUntil),
  );

export const uniqueEvidence = (evidence: readonly OwnerEvidence[]): readonly OwnerEvidence[] => [
  ...new Map(evidence.map((item) => [evidenceKey(item), item])).values(),
];

/** The earliest `validUntil` of the evidence, absent when no owner gave a bound. No bound is invented. */
export const earliestBound = (evidence: readonly OwnerEvidence[]): DateTime.Utc | undefined => {
  const [earliest] = evidence
    .flatMap(({ validUntil }) => (validUntil === undefined ? [] : [validUntil]))
    .toSorted((left, right) => DateTime.toEpochMillis(left) - DateTime.toEpochMillis(right));
  return earliest;
};

const wrongOwner = (what: string, owner: OwnerKey, evidence: OwnerEvidence) =>
  `${what} answered with the evidence of ${evidence.owner}, not ${owner}`;

const finalResult = <A>(
  what: string,
  owner: OwnerKey,
  progress: Progress<A>,
  final: Extract<Page<A>, { readonly _tag: 'FinalPage' }>,
): Next<A> => {
  const evidence = [...progress.evidence, final.evidence];
  const items = [...progress.pages, final.items].flat();
  return Match.value(final.completeness).pipe(
    // The statement that the set is complete is the evidence an empty set rests on, so it is bound to the owner as well.
    Match.tag('SetComplete', (complete) =>
      complete.evidence.owner === owner
        ? Result.fail<Traversal<A>>({
            completeness: Option.some(complete.evidence),
            evidence: [...evidence, complete.evidence],
            items,
            shortfall: Option.none(),
          })
        : unproven<A>(
            `the completeness statement of ${what} carries the evidence of ${complete.evidence.owner}, not ${owner}`,
            evidence,
          ),
    ),
    // The owner ended the traversal without vouching for it: what it listed is true, and the set is still unproven.
    Match.tag('SetNotEstablished', () =>
      Result.fail<Traversal<A>>({
        completeness: Option.none(),
        evidence,
        items,
        shortfall: Option.some(`${what} is not stated complete by its owner`),
      }),
    ),
    Match.exhaustive,
  );
};

const moreResult = <A>(
  what: string,
  progress: Progress<A>,
  seen: Set<OpaqueCursor>,
  more: Extract<Page<A>, { readonly _tag: 'MorePages' }>,
): Next<A> => {
  if (seen.has(more.next) || progress.pages.length >= MAX_PAGES) {
    return unproven(`${what} traversal did not end`, progress.evidence);
  }
  seen.add(more.next);
  progress.evidence.push(more.evidence);
  progress.pages.push(more.items);
  return Result.succeed({ ...progress, cursor: Option.some(more.next) });
};

/** What one page means for the traversal. An owner's refusal of the context stops the whole build. */
const settle = <A>(
  what: string,
  owner: OwnerKey,
  progress: Progress<A>,
  seen: Set<OpaqueCursor>,
  page: Page<A>,
): Effect.Effect<Next<A>, SitemapStopped> =>
  Match.value(page).pipe(
    Match.tag('OwnerRefused', ({ reason }) =>
      Effect.fail(
        new SitemapStopped({
          code: 'OWNER_REFUSED',
          detail: `${what}: the owner refused the context (${reason})`,
          reason: 'OWNER_REFUSED_CONTEXT',
        }),
      ),
    ),
    Match.tag('Unverifiable', ({ reason }) =>
      Effect.succeed(unproven<A>(`${what} is unverifiable (${reason})`, progress.evidence)),
    ),
    Match.tag('IncompleteTraversal', (interrupted) =>
      Effect.succeed(
        unproven<A>(`${what} traversal stopped (${interrupted.reason})`, [...progress.evidence, interrupted.evidence]),
      ),
    ),
    Match.tag('FinalPage', (final) =>
      Effect.succeed(
        final.evidence.owner === owner
          ? finalResult(what, owner, progress, final)
          : unproven<A>(wrongOwner(what, owner, final.evidence), progress.evidence),
      ),
    ),
    Match.tag('MorePages', (more) =>
      Effect.succeed(
        more.evidence.owner === owner
          ? moreResult(what, progress, seen, more)
          : unproven<A>(wrongOwner(what, owner, more.evidence), progress.evidence),
      ),
    ),
    Match.exhaustive,
  );

/** The items a page adds to the set; none for a page that lists nothing. */
const itemsOf = <A>(page: Page<A>): number => ('items' in page ? page.items.length : 0);

/**
 * Reads every page of one enumeration. `owner` is the owner whose evidence the answers must carry; a page that names
 * another owner is a contradiction, not an answer. `itemLimit` is checked while the pages are read, so an owner that
 * lists more than a build can hold stops the build at the page that crosses it and never fills memory first.
 */
export const traverse = <A>(
  what: string,
  owner: OwnerKey,
  itemLimit: number,
  readPage: (cursor: OpaqueCursor | undefined) => Effect.Effect<Page<A>>,
): Effect.Effect<Traversal<A>, SitemapStopped> =>
  Effect.suspend(() => {
    const seen = new Set<OpaqueCursor>();
    let listed = 0;
    const advance = (progress: Progress<A>): Effect.Effect<Traversal<A>, SitemapStopped> =>
      readPage(Option.getOrUndefined(progress.cursor)).pipe(
        Effect.tap((page) => {
          listed += itemsOf(page);
          return listed > itemLimit
            ? Effect.fail(
                new SitemapStopped({
                  code: 'LIMIT_EXCEEDED',
                  detail: `${what} lists more than the ${String(itemLimit)} items one sitemap can hold`,
                  reason: 'ARTIFACT_LIMIT_EXCEEDED',
                }),
              )
            : Effect.void;
        }),
        Effect.flatMap((page) => settle(what, owner, progress, seen, page)),
        Effect.flatMap(
          Result.match({
            onFailure: (ended) => Effect.succeed(ended),
            onSuccess: advance,
          }),
        ),
      );
    return advance({ cursor: Option.none(), evidence: [], pages: [] });
  });
