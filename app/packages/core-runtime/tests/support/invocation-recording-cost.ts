const INVOCATIONS = '"core"."action_invocations"';

/**
 * Splits the statements of measured Action calls by what Core spends on recording their invocations. A call records its
 * invocation in one statement that also looks its idempotency key up; a lookup by key that is a statement of its own is
 * counted apart, and every remaining statement, Core's or the owner's, stays in `otherStatements`.
 */
export const invocationRecordingCost = (statements: readonly string[]) => {
  const recordings = statements.filter((statement) => statement.includes(`insert into ${INVOCATIONS}`));
  const lookups = statements.filter(
    (statement) => statement.startsWith('select ') && statement.includes(`${INVOCATIONS}."idempotency_key" = `),
  );
  return {
    invocationLookups: lookups.length,
    invocationRecordings: recordings.length,
    otherStatements: statements.length - recordings.length - lookups.length,
  };
};
