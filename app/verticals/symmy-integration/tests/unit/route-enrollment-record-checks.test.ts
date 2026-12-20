import { describe, expect, it } from 'effect-rstest';

import { normalizeConstraintDefinition } from '../../scripts/route-enrollment-record-checks.mts';

describe('route enrollment record check definitions', () => {
  it('ignores surrounding whitespace and collapses whitespace between terms', () => {
    expect(normalizeConstraintDefinition('  CHECK (change_token >= 1\n    AND reason IS NOT NULL)  ')).toBe(
      'CHECK (change_token >= 1 AND reason IS NOT NULL)',
    );
  });

  it('distinguishes a changed character in a literal', () => {
    expect(normalizeConstraintDefinition(`CHECK (change = 'en"roll'::text)`)).not.toBe(
      normalizeConstraintDefinition("CHECK (change = 'enroll'::text)"),
    );
  });

  it('distinguishes a change in predicate grouping', () => {
    expect(normalizeConstraintDefinition('CHECK (a AND (b OR c))')).not.toBe(
      normalizeConstraintDefinition('CHECK (a AND b OR c)'),
    );
  });
});
