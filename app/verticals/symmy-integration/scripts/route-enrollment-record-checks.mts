/**
 * The CHECK constraints of `symmy_integration.route_enrollment_records`, each as PostgreSQL prints it with
 * `pg_get_constraintdef`. PostgreSQL stores a CHECK as its analysed expression, not its source text, and prints it
 * without pretty-printing: every comparison, null test, `= ANY` and AND or OR group in parentheses of its own, an IN list
 * as `= ANY (ARRAY[...])`, a literal compared with a text column as `'...'::text`, and a BETWEEN as its `>=` and `<=`
 * comparisons in an AND group of their own. Re-parsing that printed text during restore flattens the first BETWEEN
 * group into the outer AND. Only these two exact spellings of the complete text check are equivalent here.
 */
export const ROUTE_ENROLLMENT_RECORD_CHECKS = [
  [
    'symmy_route_enrollment_records_change_ck',
    "CHECK (((change = ANY (ARRAY['enroll'::text, 'replace'::text, 'deactivate'::text]))" +
      " AND ((change = 'enroll'::text) = (previous_revision IS NULL))" +
      " AND ((change = 'enroll'::text) = (previous_change_token IS NULL))" +
      ' AND ((previous_change_token IS NULL) OR (change_token <> previous_change_token))' +
      ' AND (change_token >= 1)' +
      " AND ((change <> 'deactivate'::text) OR (previous_revision = route_revision))))",
  ],
  [
    'symmy_route_enrollment_records_text_ck',
    'CHECK ((((char_length(stated_operator_ref) >= 1) AND (char_length(stated_operator_ref) <= 200))' +
      ' AND ((char_length(reason) >= 1) AND (char_length(reason) <= 500))' +
      ' AND ((char_length(route_revision) >= 1) AND (char_length(route_revision) <= 80))' +
      ' AND ((previous_revision IS NULL)' +
      ' OR ((char_length(previous_revision) >= 1) AND (char_length(previous_revision) <= 80)))))',
  ],
] as const;

/** The complete WHEN clause as pg_get_triggerdef prints it, including both boundaries of the predicate. */
export const MEMBERSHIP_RESERVATION_WHEN =
  " WHEN (((new.effect #>> '{intent,_tag}'::text[]) = 'CustomerGroupMembership'::text)) EXECUTE FUNCTION ";

const [, [, canonicalTextCheck]] = ROUTE_ENROLLMENT_RECORD_CHECKS;
const restoredTextCheck = canonicalTextCheck.replace(
  'CHECK ((((char_length(stated_operator_ref) >= 1) AND (char_length(stated_operator_ref) <= 200))',
  'CHECK (((char_length(stated_operator_ref) >= 1) AND (char_length(stated_operator_ref) <= 200)',
);

/**
 * Normalize whitespace and the exact PostgreSQL restore spelling of the complete text check. No arbitrary
 * parentheses are removed: every bound, operator, identifier, literal and cast must still match exactly.
 */
export const normalizeConstraintDefinition = (definition: string): string => {
  const normalized = definition.replaceAll(/\s+/gu, ' ').trim();
  return normalized === restoredTextCheck ? canonicalTextCheck : normalized;
};
