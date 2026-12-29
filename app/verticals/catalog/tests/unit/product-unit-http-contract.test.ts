import { describe, expect, it } from 'effect-rstest';

import { ProductUnitActionError } from '../../shared/actions/product-unit-contract.ts';
import { mapCreateProductUnitActionProblem } from '../../api/create-product-unit-action-problems.ts';
import { mapReviseProductUnitActionProblem } from '../../api/revise-product-unit-action-problems.ts';
import { mapRetireProductUnitActionProblem } from '../../api/retire-product-unit-action-problems.ts';
import { mapSetProductUnitTargetDivisibilityActionProblem } from '../../api/set-product-unit-target-divisibility-action-problems.ts';

const mappers = [
  mapCreateProductUnitActionProblem,
  mapReviseProductUnitActionProblem,
  mapRetireProductUnitActionProblem,
  mapSetProductUnitTargetDivisibilityActionProblem,
] as const;

describe('Product Unit HTTP Actions', () => {
  it('maps domain failures to redacted and distinct conflict, ineligibility, and retryable statuses', () => {
    for (const map of mappers) {
      for (const [code, status, retryable] of [
        ['product_unit_invalid', 422, undefined],
        ['product_unit_stale', 409, undefined],
        ['product_unit_unavailable', 503, true],
      ] as const) {
        const problem = map(new ProductUnitActionError({ code, reason: 'private persistence and identity detail' }));
        expect(problem).toMatchObject({ code, status });
        if (retryable) {
          expect(problem).toMatchObject({ retryable: true });
        }
        expect(JSON.stringify(problem)).not.toContain('private persistence and identity detail');
      }
    }
  });
});
