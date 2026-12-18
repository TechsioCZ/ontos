import {
  advanceContentPosition,
  startContentTraversal,
  stepContentTraversal,
  unnamedHeldUses,
} from '@app/storefront-foundation/changes';
import type { ContentTraversal, HeldIndex, HeldRepresentation } from '@app/storefront-foundation/changes';
import { StorefrontContentPageSchema } from '@app/commerce-storefront-api-contracts/product-content';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { productTarget } from './support/routing-fixtures.ts';

const id = (n: number) => `0198c000-0000-7000-8000-0000000003${String(n).padStart(2, '0')}`;
const decodePage = Schema.decodeUnknownSync(StorefrontContentPageSchema);

const published = (n: number, useKey: string, language = 'cs') => ({
  contentId: id(n),
  dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
  language,
  outcome: 'PUBLISHED',
  revisionId: id(n + 50),
  useKey,
  variantId: id(n + 20),
});
const page = (changePosition: number, entries: readonly object[], next?: string, complete = false) => {
  const body = { changePosition, complete, entries };
  return decodePage(next === undefined ? body : { ...body, nextCursor: next });
};

const held = (
  key: string,
  useKey: string,
  scope: 'CHANNEL' | 'STOREFRONT' | 'TENANT' = 'TENANT',
  language = 'cs',
): HeldRepresentation => ({
  alternates: [],
  content: {
    contentId: id(1),
    dependsOn: [],
    hostKeys: [],
    revisionId: id(90),
    scope: { kind: scope },
    useKey,
    variantId: id(2),
  },
  key,
  language,
  target: productTarget(10),
});
const index = (...representations: HeldRepresentation[]): HeldIndex => ({ complete: true, representations });

const walk = (scope: 'CHANNEL' | 'STOREFRONT' | 'TENANT', ...pages: ReturnType<typeof page>[]): ContentTraversal => {
  let traversal = startContentTraversal(scope);
  for (const next of pages) {
    traversal = stepContentTraversal(traversal, next);
  }
  return traversal;
};

describe('the traversal of the Content list (B25, R2-08)', () => {
  it('keeps the first page position, follows the cursor of an empty page and ends only on complete: true', () => {
    const traversal = walk(
      'TENANT',
      page(40, [], 'c1'),
      page(44, [published(1, 'about-us')], 'c2'),
      page(47, [], undefined, true),
    );
    expect(traversal).toMatchObject({ changePosition: 40, state: 'COMPLETE' });
    // the change after position 40 is found by the feed read from there, not lost behind the empty first page
    expect(advanceContentPosition(undefined, 40)).toEqual({ commit: 40, regressed: false });
    const middle = walk('TENANT', page(40, [], 'c1'));
    expect(middle).toMatchObject({ changePosition: 40, cursor: 'c1', state: 'READING' });
  });

  it('trusts no end without complete: true: a change interrupted the traversal, so it starts again', () => {
    expect(walk('TENANT', page(40, [published(1, 'about-us')], undefined, false)).state).toBe('RESTART');
    expect(walk('TENANT', page(40, [], 'c1'), page(41, [], undefined, false)).state).toBe('RESTART');
  });

  it('follows the cursor even when a page says complete, and stops at a cursor that does not move on', () => {
    expect(walk('TENANT', page(40, [], 'c1', true)).state).toBe('READING');
    expect(walk('TENANT', page(40, [], 'c1'), page(40, [], 'c1')).state).toBe('RESTART');
  });

  it('is finished at its end and a later page changes nothing', () => {
    const done = walk('TENANT', page(40, [], undefined, true));
    expect(stepContentTraversal(done, page(99, [published(1, 'x')], 'c9'))).toBe(done);
  });

  it('names no held use for removal while it is reading or must restart, and only the unnamed ones after a complete end', () => {
    const everything = index(held('a', 'about-us'), held('b', 'terms'), held('c', 'banner', 'STOREFRONT'));
    expect(unnamedHeldUses(walk('TENANT', page(40, [], 'c1')), everything).size).toBe(0);
    expect(unnamedHeldUses(walk('TENANT', page(40, [published(1, 'about-us')])), everything).size).toBe(0);
    const complete = walk('TENANT', page(40, [published(1, 'about-us')], 'c1'), page(41, [], undefined, true));
    expect([...unnamedHeldUses(complete, everything)]).toEqual(['b']);
  });

  it('confirms an owner-stated empty set as empty, in the scope the traversal read and in no other', () => {
    const everything = index(
      held('a', 'about-us'),
      held('c', 'banner', 'STOREFRONT'),
      held('d', 'about-us', 'TENANT', 'de'),
    );
    const empty = walk('TENANT', page(40, [], undefined, true));
    expect([...unnamedHeldUses(empty, everything)].toSorted()).toEqual(['a', 'd']);
    expect([...unnamedHeldUses(walk('STOREFRONT', page(40, [], undefined, true)), everything)]).toEqual(['c']);
  });

  it('matches a use by its key, its language and its subject, so another language or subject is not named', () => {
    const subject = { productId: id(30) };
    const plain = held('p', 'about-us');
    const subjectHeld: HeldRepresentation =
      plain.content === undefined ? plain : { ...plain, content: { ...plain.content, subject } };
    const traversal = walk('TENANT', page(40, [{ ...published(1, 'about-us'), subject }], undefined, true));
    expect(
      unnamedHeldUses(traversal, index(subjectHeld, held('q', 'about-us'), held('r', 'about-us', 'TENANT', 'de'))).size,
    ).toBe(2);
    expect(unnamedHeldUses(traversal, index(subjectHeld)).size).toBe(0);
  });

  it('restarts a traversal that never ends rather than reading for ever', () => {
    const endless = Array.from({ length: 1100 }, (_, n) => page(40, [], `c${n}`));
    expect(walk('TENANT', ...endless).state).toBe('RESTART');
  });
});
