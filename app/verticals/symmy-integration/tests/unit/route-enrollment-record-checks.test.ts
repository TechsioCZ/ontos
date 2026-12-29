import { describe, expect, it } from 'effect-rstest';

import {
  ROUTE_ENROLLMENT_RECORD_CHECKS,
  normalizeConstraintDefinition,
} from '../../scripts/route-enrollment-record-checks.mts';

const [[, changeCheck]] = ROUTE_ENROLLMENT_RECORD_CHECKS;

describe('route enrollment record check definitions', () => {
  it('accepts reflowed PostgreSQL definitions without changing the predicates', () => {
    for (const [name, definition] of ROUTE_ENROLLMENT_RECORD_CHECKS) {
      const reflowed = `  ${definition.replaceAll(' AND ', '\n    AND ')}\n`;
      expect(normalizeConstraintDefinition(reflowed), name).toBe(definition);
    }
  });

  it('refuse the change check once a literal holds another character', () => {
    const altered = changeCheck.replace("'enroll'::text, 'replace'", `'en"roll'::text, 'replace'`);
    expect(altered).not.toBe(changeCheck);
    expect(normalizeConstraintDefinition(altered)).not.toBe(normalizeConstraintDefinition(changeCheck));
  });

  it('refuse the change check once its final OR loses its grouping', () => {
    const ungrouped = changeCheck.replace(
      " AND ((change <> 'deactivate'::text) OR (previous_revision = route_revision))))",
      " AND (change <> 'deactivate'::text) OR (previous_revision = route_revision)))",
    );
    expect(ungrouped).not.toBe(changeCheck);
    expect(normalizeConstraintDefinition(ungrouped)).not.toBe(normalizeConstraintDefinition(changeCheck));
  });
});
