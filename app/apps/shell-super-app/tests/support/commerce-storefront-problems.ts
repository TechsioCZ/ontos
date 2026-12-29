import { Effect, Schema } from 'effect';
import { expect } from 'effect-rstest';

import { storefrontProblemCatalogue } from '../../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import type { StorefrontProblemCode } from '../../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import { StorefrontProblemSchema } from '../../../../packages/commerce-storefront-api-contracts/src/problems.ts';

import { diagnostics, storefrontCorrelationId } from './commerce-storefront-world.ts';
import type { Answer, World } from './commerce-storefront-world.ts';

/*
 * The whole public error contract of one refused composed request (#1422, #1423, #1425; #1427 row RD-08): the declared
 * body of the published catalogue and nothing else, its headers and the next safe step.
 */

export interface ExpectedProblem {
  readonly code: StorefrontProblemCode;
  readonly correlationId?: string;
  /** `ACTION_COMMIT_UNCONFIRMED` and `ACTION_ALREADY_COMMITTED` only. */
  readonly invocationId?: string;
  /** Whether the answer says the same request may be repeated; for `retry: 'owner'` codes it must be stated. */
  readonly retryable?: boolean;
  readonly status: number;
}

const recovery = {
  ACTION_ALREADY_COMMITTED: { resolution: 'REFRESH_GOVERNED_READS', retryCommand: false },
  ACTION_COMMIT_UNCONFIRMED: { resolution: 'RETRY_READ', retryCommand: true },
} as const;
const isRecoveryCode = Schema.is(Schema.Literals(['ACTION_ALREADY_COMMITTED', 'ACTION_COMMIT_UNCONFIRMED']));
const isCustomerSessionChallenge = (code: string) =>
  code.startsWith('CUSTOMER_SESSION') || code === 'ACTION_AUTHENTICATION_REQUIRED';

const BodySchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const ProblemSchema = Schema.fromJsonString(StorefrontProblemSchema);

const challengeOf = (expected: ExpectedProblem) => {
  if (expected.status !== 401) {
    return null;
  }
  return isCustomerSessionChallenge(expected.code) ? 'OntosCustomerSession' : 'Bearer';
};

export const expectCatalogued = Effect.fn(function* expectCatalogued(
  world: World,
  answer: Answer,
  expected: ExpectedProblem,
) {
  // The expected code and the received answer lead the failure, ahead of the processes' long logs.
  const log =
    answer.status === expected.status
      ? ''
      : `${expected.code} expected, got ${answer.status}: ${answer.text}\n${yield* diagnostics(world)}`;
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: expected.status });
  const entry = storefrontProblemCatalogue[expected.code];
  const correlationId = expected.correlationId ?? storefrontCorrelationId;
  const retryable = expected.retryable ?? entry.retry === 'yes';
  const words = expected.code.toLowerCase().split('_');
  const problem = yield* Schema.decodeUnknownEffect(ProblemSchema)(answer.text);
  const body = yield* Schema.decodeUnknownEffect(BodySchema)(answer.text);
  const optional = [
    ...(isRecoveryCode(expected.code) ? Object.entries(recovery[expected.code]) : []),
    ...(retryable ? [['retryable', true] as const] : []),
    ...(expected.invocationId === undefined ? [] : [['invocationId', expected.invocationId] as const]),
  ];
  const declared = Object.fromEntries([
    ...Object.entries({
      code: expected.code,
      correlationId,
      detail: entry.csCZ,
      messageKey: entry.messageKey,
      severity: 'error',
      status: expected.status,
      title: words.join(' '),
      type: `https://ontos.dev/problems/commerce-storefront/${words.join('-')}`,
    }),
    ...optional,
  ]);
  // The declared members and no other; the published schema above decoded the discriminator.
  expect(body, answer.text).toMatchObject(declared);
  expect(Object.keys(body).toSorted(), answer.text).toStrictEqual([...Object.keys(declared), '_tag'].toSorted());
  const statuses: readonly number[] = entry.statuses;
  expect(statuses).toContain(expected.status);
  expect(answer.headers.get('content-type')).toContain('application/problem+json');
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(answer.headers.get('x-correlation-id')).toBe(correlationId);
  // An application that fails to authenticate and a customer whose session fails are told apart.
  expect(answer.headers.get('www-authenticate')).toBe(challengeOf(expected));
  return problem;
});
