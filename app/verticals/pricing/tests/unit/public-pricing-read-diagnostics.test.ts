import { ReadEvidencePersistenceError } from '@app/core-runtime';
import { Cause } from 'effect';
import { expect, it } from 'effect-rstest';
import { readEvidenceFailureMetadata } from '../support/public-pricing-read-harness.ts';

const sensitive = 'postgresql://private:password@internal/database';
const failureOf = (cause: unknown) =>
  Object.defineProperty(
    new ReadEvidencePersistenceError({ code: 'read_evidence_persistence_failed', reason: 'Read evidence failed' }),
    'cause',
    { value: cause },
  );

it('reports a native broken pipe only as a socket failure, never as a SQLSTATE', () => {
  const cause = Object.assign(new Error(sensitive), { code: 'EPIPE', query: sensitive });
  const metadata = Cause.fail(cause).pipe(failureOf, readEvidenceFailureMetadata);
  expect(metadata.socketCode).toBe('EPIPE');
  expect(metadata.sqlState).toBeUndefined();
  expect(metadata.constraint).toBeUndefined();
  expect(JSON.stringify(metadata)).not.toContain(sensitive);
});

it('keeps PostgreSQL constraint metadata without exposing driver messages or parameters', () => {
  const constraint = 'data_access_events_scope_fkey';
  const cause = Object.assign(new Error(sensitive), { code: '23503', constraint, parameters: [sensitive] });
  const metadata = Cause.fail(cause).pipe(failureOf, readEvidenceFailureMetadata);
  expect(metadata.sqlState).toBe('23503');
  expect(metadata.constraint).toBe(constraint);
  expect(metadata.socketCode).toBeUndefined();
  expect(JSON.stringify(metadata)).not.toContain(sensitive);
});

it('omits an unsafe constraint name even when PostgreSQL supplies a recognized SQLSTATE', () => {
  const cause = { code: '23503', constraint: sensitive };
  const metadata = readEvidenceFailureMetadata(failureOf(cause));
  expect(metadata.sqlState).toBe('23503');
  expect(metadata.constraint).toBeUndefined();
  expect(JSON.stringify(metadata)).not.toContain(sensitive);
});
