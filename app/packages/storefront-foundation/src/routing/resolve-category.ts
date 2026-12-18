import { Effect } from 'effect';

import { CategoryFacts } from '../resolution/category-facts.ts';
import { DisclosureGate } from '../resolution/disclosure-gate.ts';
import type { OwnerReadRequest } from '../resolution/owner-read-request.ts';
import { disclosedFacts, mismatch, refusalResolution, stopOnFailure } from './owner-outcomes.ts';
import { sameIdentity } from './same-identity.ts';
import type { CategoryTarget } from './target-resolution.ts';

/**
 * The Product Category page of one target. No owner publishes a public Category read yet, so a real adapter answers that
 * capability is missing and the resolution is blocked; a Category is never built from a Product list, a slug or Search.
 * The gate answers first. Whether a public read exists at all is asked of the read, about no Category, before a
 * refusal is passed on, so a gate that can say nothing of Categories never turns every one of them into a masked one.
 * What the owner answers has to be the Category and the language asked for.
 */
export const resolveCategory = Effect.fn('StorefrontRouting.resolveCategory')(function* resolveCategoryPage(
  request: OwnerReadRequest,
  target: CategoryTarget,
) {
  const gate = yield* DisclosureGate;
  const categories = yield* CategoryFacts;
  const verdict = yield* stopOnFailure(gate.check({ ...request, target }));
  yield* stopOnFailure(categories.publicRead);
  if (verdict.outcome !== 'DISCLOSED') {
    return yield* Effect.fail(refusalResolution('CATEGORY', verdict));
  }
  const category = yield* disclosedFacts('CATEGORY', categories.read({ ...request, categoryRef: target.categoryRef }));
  if (
    !sameIdentity(category.categoryId, target.categoryRef.resourceId) ||
    category.language !== request.context.language
  ) {
    return yield* Effect.fail(mismatch());
  }
  return { category, family: 'PRODUCT_CATEGORY', outcome: 'SAFE', target } as const;
});
