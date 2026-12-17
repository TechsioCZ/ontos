import { describe, expect, it } from 'effect-rstest';

import {
  ROUTE_ENROLLMENT_RECORD_CHECKS,
  normalizeConstraintDefinition,
} from '../../scripts/route-enrollment-record-checks.mts';

const [[, changeCheck], [, textCheck]] = ROUTE_ENROLLMENT_RECORD_CHECKS;

// pg_get_constraintdef after PostgreSQL reparses its own printed CHECK during pg_restore.
const restoredTextCheck =
  'CHECK (((char_length(stated_operator_ref) >= 1) AND (char_length(stated_operator_ref) <= 200)' +
  ' AND ((char_length(reason) >= 1) AND (char_length(reason) <= 500))' +
  ' AND ((char_length(route_revision) >= 1) AND (char_length(route_revision) <= 80))' +
  ' AND ((previous_revision IS NULL)' +
  ' OR ((char_length(previous_revision) >= 1) AND (char_length(previous_revision) <= 80)))))';

describe('route enrollment record check definitions', () => {
  it('match themselves as PostgreSQL prints them', () => {
    expect(normalizeConstraintDefinition(changeCheck)).toBe(normalizeConstraintDefinition(changeCheck));
    expect(normalizeConstraintDefinition(textCheck)).toBe(normalizeConstraintDefinition(textCheck));
  });

  it('leave only whitespace free', () => {
    const reflowed = changeCheck.replaceAll(' AND ', '\n    AND ');
    expect(reflowed).not.toBe(changeCheck);
    expect(normalizeConstraintDefinition(reflowed)).toBe(normalizeConstraintDefinition(changeCheck));
  });

  it('recognize the exact PostgreSQL dump/restore spelling of the text check', () => {
    expect(restoredTextCheck).not.toBe(textCheck);
    expect(normalizeConstraintDefinition(restoredTextCheck)).toBe(normalizeConstraintDefinition(textCheck));
  });

  it('refuse a restored text check with a changed bound or boolean operator', () => {
    for (const altered of [
      restoredTextCheck.replace('<= 200', '<= 201'),
      restoredTextCheck.replace(' AND ', ' OR '),
      restoredTextCheck.replace(' OR ', ' AND '),
    ]) {
      expect(altered).not.toBe(restoredTextCheck);
      expect(normalizeConstraintDefinition(altered)).not.toBe(normalizeConstraintDefinition(textCheck));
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
