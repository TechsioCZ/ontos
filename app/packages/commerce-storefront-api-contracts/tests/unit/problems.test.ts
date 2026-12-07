import { problemDetailsContentType } from '@app/shared-contracts/problem-details';
import { Effect, Exit, Schema, Struct } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from 'effect/http-api';
import { describe, expect, it } from 'effect-rstest';

import {
  StorefrontActionProposalAcceptedSchema,
  StorefrontProblemSchema,
  makeStorefrontProblem,
  storefrontProblemCatalogue,
} from '../../src/index.ts';
import type { StorefrontProblemCause } from '../../src/index.ts';

const correlationId = 'correlation-1';

const variableCauses: readonly StorefrontProblemCause[] = [
  { code: 'ACTION_ALREADY_COMMITTED', invocationId: 'invocation-1' },
  { code: 'ACTION_COMMIT_UNCONFIRMED' },
  { code: 'ACTION_COMMIT_UNCONFIRMED', invocationId: 'invocation-1' },
  { code: 'ACTION_INVALID_INPUT', status: 400 },
  { code: 'ACTION_INVALID_INPUT', status: 422 },
  { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 },
  { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: false, status: 503 },
  { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 504 },
  { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: false, status: 504 },
  { code: 'ACTION_RATE_LIMITED', retryable: true },
  { code: 'ACTION_RATE_LIMITED', retryable: false },
  { code: 'ACTION_IDEMPOTENCY_CONFLICT', status: 409 },
  { code: 'ACTION_IDEMPOTENCY_CONFLICT', status: 422 },
  { code: 'ACTION_REVISION_CONFLICT', status: 409 },
  { code: 'ACTION_REVISION_CONFLICT', status: 412 },
];
const fixedCauses = Struct.keys(
  Struct.omit(storefrontProblemCatalogue, [
    'ACTION_ALREADY_COMMITTED',
    'ACTION_COMMIT_UNCONFIRMED',
    'ACTION_INVALID_INPUT',
    'ACTION_RATE_LIMITED',
    'ACTION_SERVICE_UNAVAILABLE',
  ]),
).map((code) => ({ code }));
const everyCause: readonly StorefrontProblemCause[] = [...variableCauses, ...fixedCauses];

const problemJson = Schema.fromJsonString(StorefrontProblemSchema);

/** The status, tag and retry marker a cause is answered with; `null` where the answer carries no marker. */
const answerOf = (cause: StorefrontProblemCause) =>
  makeStorefrontProblem(cause, correlationId).pipe(
    Effect.map((problem) => ({
      retryable: 'retryable' in problem ? problem.retryable : null,
      status: problem.status,
      tag: problem._tag,
    })),
  );

describe('Commerce Storefront Problem Details', () => {
  it.effect('builds a declared, catalogue-consistent problem for every code and status', () =>
    Effect.forEach(
      everyCause,
      (cause) =>
        Effect.gen(function* oneCause() {
          const problem = yield* makeStorefrontProblem(cause, correlationId);
          const entry = storefrontProblemCatalogue[cause.code];
          const statuses: readonly number[] = entry.statuses;
          expect(statuses).toContain(problem.status);
          expect(problem).toMatchObject({
            code: cause.code,
            correlationId,
            detail: entry.csCZ,
            messageKey: entry.messageKey,
            severity: 'error',
          });
          const wire = yield* Schema.encodeEffect(problemJson)(problem);
          const decoded = yield* Schema.decodeEffect(problemJson)(wire, { onExcessProperty: 'error' });
          expect(decoded).toEqual(problem);
          if ('status' in cause) {
            expect(problem.status).toBe(cause.status);
          }
          const retryable = 'retryable' in cause ? cause.retryable : entry.retry === 'yes';
          expect('retryable' in problem).toBe(retryable);
        }),
      { concurrency: 1, discard: true },
    ),
  );

  it.effect('keeps the committed and unconfirmed Action recovery contract', () =>
    Effect.gen(function* actionRecovery() {
      const committed = yield* makeStorefrontProblem(
        { code: 'ACTION_ALREADY_COMMITTED', invocationId: 'invocation-1' },
        correlationId,
      );
      expect(committed).toMatchObject({
        invocationId: 'invocation-1',
        resolution: 'REFRESH_GOVERNED_READS',
        retryCommand: false,
        status: 409,
      });
      const unconfirmed = yield* makeStorefrontProblem(
        { code: 'ACTION_COMMIT_UNCONFIRMED', invocationId: 'invocation-1' },
        correlationId,
      );
      expect(unconfirmed).toMatchObject({
        invocationId: 'invocation-1',
        resolution: 'RESOLVE_COMMIT',
        retryCommand: false,
        status: 503,
      });
    }),
  );

  it.effect('answers the REST change refusals with their own status and retry marker', () =>
    Effect.gen(function* restChangeRefusals() {
      expect(yield* answerOf({ code: 'ACTION_REVISION_CONFLICT', status: 412 })).toEqual({
        retryable: null,
        status: 412,
        tag: 'StorefrontPreconditionFailedProblem',
      });
      expect(yield* answerOf({ code: 'ACTION_REVISION_REQUIRED' })).toEqual({
        retryable: null,
        status: 428,
        tag: 'StorefrontPreconditionProblem',
      });
      expect(yield* answerOf({ code: 'ACTION_CHANGE_IN_PROGRESS' })).toEqual({
        retryable: true,
        status: 409,
        tag: 'StorefrontChangeInProgressProblem',
      });
      expect(yield* answerOf({ code: 'ACTION_IDEMPOTENCY_CONFLICT', status: 422 })).toEqual({
        retryable: null,
        status: 422,
        tag: 'StorefrontIneligibleProblem',
      });
      // Without a stated status the routes srest-03 has not reshaped keep their first answer.
      expect(yield* answerOf({ code: 'ACTION_IDEMPOTENCY_CONFLICT' })).toMatchObject({ status: 409 });
      expect(yield* answerOf({ code: 'ACTION_REVISION_CONFLICT' })).toMatchObject({ status: 409 });
    }),
  );

  it.effect('refuses to publish an unbounded correlation or invocation reference', () =>
    Effect.gen(function* boundedReferences() {
      const longCorrelation = yield* Effect.exit(makeStorefrontProblem({ code: 'INTERNAL_ERROR' }, 'x'.repeat(129)));
      const forgedCorrelation = yield* Effect.exit(makeStorefrontProblem({ code: 'INTERNAL_ERROR' }, 'a\nb'));
      const longInvocation = yield* Effect.exit(
        makeStorefrontProblem({ code: 'ACTION_ALREADY_COMMITTED', invocationId: 'x'.repeat(201) }, correlationId),
      );
      expect(Exit.isFailure(longCorrelation)).toBe(true);
      expect(Exit.isFailure(forgedCorrelation)).toBe(true);
      expect(Exit.isFailure(longInvocation)).toBe(true);
    }),
  );

  it.effect('rejects a code under another status', () =>
    Effect.gen(function* statusCoherence() {
      const notFound = yield* makeStorefrontProblem({ code: 'PRODUCT_NOT_FOUND_OR_VISIBLE' }, correlationId);
      const exit = yield* Effect.exit(
        Schema.decodeUnknownEffect(StorefrontProblemSchema)({ ...notFound, code: 'PRODUCT_DATA_UNAVAILABLE' }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );

  it('declares every member to a D25 client as application/problem+json with its own status', () => {
    const api = HttpApi.make('StorefrontContractProbe').add(
      HttpApiGroup.make('probe').add(
        HttpApiEndpoint.get('read', '/probe', {
          error: StorefrontProblemSchema.members,
          success: StorefrontActionProposalAcceptedSchema,
        }),
      ),
    );
    const responses = OpenApi.fromApi(api).paths['/probe']?.get?.responses ?? {};
    expect(Object.keys(responses).toSorted()).toEqual([
      '202',
      '400',
      '401',
      '403',
      '404',
      '409',
      '412',
      '413',
      '422',
      '428',
      '429',
      '500',
      '503',
      '504',
    ]);
    for (const [status, response] of Object.entries(responses)) {
      if (status !== '202') {
        expect(Object.keys(response.content ?? {})).toEqual([problemDetailsContentType]);
      }
    }
  });

  it.effect('publishes a parked proposal as its own success shape', () =>
    Effect.gen(function* proposal() {
      const decoded = yield* Schema.decodeUnknownEffect(StorefrontActionProposalAcceptedSchema)({
        outcome: 'PROPOSAL_ACCEPTED',
      });
      expect(decoded).toEqual({ outcome: 'PROPOSAL_ACCEPTED' });
    }),
  );
});
