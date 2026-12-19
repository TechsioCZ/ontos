import { Effect, Exit, Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { OpaqueCursorSchema } from '../../../src/ports/outcomes.ts';
import type { OpaqueCursor } from '../../../src/ports/outcomes.ts';
import { traverse } from '../../../src/sitemap/traversal.ts';
import { testEvidence } from '../../support/owner-ports.fixture.ts';

/*
 * #1726: the owner's enumeration becomes a set only at its final page and only with the owner's completeness statement.
 * Synthetic pages: the cost of a traversal has to grow with the number of pages, not with its square.
 */

const evidence = testEvidence('STOREFRONT_ADDRESSES');
const cursorOf = (n: number): OpaqueCursor => OpaqueCursorSchema.make(`page-${String(n)}`);
const positionOf = (cursor: OpaqueCursor | undefined): number =>
  cursor === undefined ? 0 : Number(cursor.slice('page-'.length));

/** An owner that lists `pages` pages of one item each and states the set complete on the last. */
const pagesOf = (pages: number) => (cursor: OpaqueCursor | undefined) => {
  const at = positionOf(cursor);
  return Effect.succeed(
    at + 1 < pages
      ? ({ _tag: 'MorePages', evidence, items: [at], next: cursorOf(at + 1) } as const)
      : ({
          _tag: 'FinalPage',
          completeness: { _tag: 'SetComplete', evidence: { ...evidence, reference: 'complete' } },
          evidence,
          items: [at],
        } as const),
  );
};

const NO_LIMIT = Number.MAX_SAFE_INTEGER;

/** An owner whose cursor never ends. */
const endless = (cursor: OpaqueCursor | undefined) =>
  Effect.succeed({ _tag: 'MorePages', evidence, items: [], next: cursorOf(positionOf(cursor) + 1) } as const);

describe('Reading an owner traversal (#1726)', () => {
  it.effect('reads many pages into one set, in order, and keeps the owner completeness statement', () =>
    Effect.gen(function* many() {
      const read = yield* traverse('the address inventory', 'STOREFRONT_ADDRESSES', NO_LIMIT, pagesOf(30_000));
      expect(read.items).toHaveLength(30_000);
      expect(read.items.slice(0, 3)).toEqual([0, 1, 2]);
      expect(Option.isSome(read.completeness)).toBe(true);
    }),
  );

  it.effect('ends an owner that never stops at the page cap as unproven, in time that grows with the pages', () =>
    Effect.gen(function* endlessOwner() {
      // 100,000 pages: the copy of every earlier page on every later page made this quadratic (about 25 s); it has to stay far below the default test timeout.
      const read = yield* traverse('the address inventory', 'STOREFRONT_ADDRESSES', NO_LIMIT, endless);
      expect(Option.isNone(read.completeness)).toBe(true);
      expect(read.items).toEqual([]);
      expect(Option.getOrElse(read.shortfall, () => '')).toContain('did not end');
    }),
  );

  it.effect('binds the statement that the set is complete to the owner that lists it', () =>
    Effect.gen(function* foreign() {
      const read = yield* traverse('the address inventory', 'STOREFRONT_ADDRESSES', NO_LIMIT, () =>
        Effect.succeed({
          _tag: 'FinalPage',
          completeness: { _tag: 'SetComplete', evidence: testEvidence('PRICING') },
          evidence,
          items: [1],
        } as const),
      );
      expect(Option.isNone(read.completeness)).toBe(true);
      expect(read.items).toEqual([]);
      expect(Option.getOrElse(read.shortfall, () => '')).toContain('PRICING');
    }),
  );
});

/** An owner that lists `size` items on every page, for `pages` pages, counting how many pages were asked for. */
const pagesOfSize = (size: number, pages: number, asked: { count: number }) => (cursor: OpaqueCursor | undefined) => {
  asked.count += 1;
  const at = positionOf(cursor);
  const items = Array.from({ length: size }, (_unused, index) => at * size + index);
  return Effect.succeed(
    at + 1 < pages
      ? ({ _tag: 'MorePages', evidence, items, next: cursorOf(at + 1) } as const)
      : ({ _tag: 'FinalPage', completeness: { _tag: 'SetComplete', evidence }, evidence, items } as const),
  );
};

describe('The bound on what an owner may list (#1726)', () => {
  it.effect('reads exactly as many items as the bound and no more than that', () =>
    Effect.gen(function* boundary() {
      const asked = { count: 0 };
      const atBound = yield* traverse('the address inventory', 'STOREFRONT_ADDRESSES', 120, pagesOfSize(10, 12, asked));
      expect(atBound.items).toHaveLength(120);
      const over = yield* Effect.exit(
        traverse('the address inventory', 'STOREFRONT_ADDRESSES', 119, pagesOfSize(10, 12, { count: 0 })),
      );
      expect(Exit.isFailure(over)).toBe(true);
    }),
  );

  it.effect('stops at the page that crosses the bound, without reading the rest of an endless list', () =>
    Effect.gen(function* incremental() {
      const asked = { count: 0 };
      const exit = yield* Effect.exit(
        traverse('the address inventory', 'STOREFRONT_ADDRESSES', 25, pagesOfSize(10, 1_000_000, asked)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain('ARTIFACT_LIMIT_EXCEEDED');
      expect(asked.count).toBe(3);
    }),
  );
});
