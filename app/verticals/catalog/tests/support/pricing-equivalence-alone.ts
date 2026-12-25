import { Effect } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { assert } from 'effect-rstest';

import type { CatalogQuantityHandoff } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { PricingPurposeEquivalenceQuestion } from '@app/catalog-selection-contracts/pricing-purpose-equivalence';
import { resolvePricingPurposeEquivalences } from '../../src/api/pricing-purpose-equivalence.read.ts';
import type { CatalogQuantityHandoffRequest } from '../../src/persistence/catalog-quantity-handoff.ts';
import type { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';

interface OneHandoffAtATime {
  readonly prepare: (
    input: CatalogQuantityHandoffRequest,
  ) => Effect.Effect<CatalogQuantityHandoff, CatalogPersistenceUnavailable, SecureRandom.SecureRandom>;
}

/** The handoffs of a set, each prepared by a reader a test scripts one request at a time. */
export const oneByOne = ({ prepare }: OneHandoffAtATime) => ({
  prepareTogether: (inputs: readonly CatalogQuantityHandoffRequest[]) =>
    Effect.forEach(inputs, (input) => Effect.result(prepare(input)), { concurrency: 1 }),
});

/** Catalog's answer to one question asked on its own. */
export const resolveAlone = Effect.fnUntraced(function* resolveAlone(
  question: PricingPurposeEquivalenceQuestion,
  reader: OneHandoffAtATime,
) {
  const [answer] = yield* resolvePricingPurposeEquivalences([question], oneByOne(reader));
  assert(answer !== undefined);
  return answer;
});
