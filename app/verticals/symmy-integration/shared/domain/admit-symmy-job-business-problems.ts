import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Match, Schema } from 'effect';

import type { AdmitSymmyJobRejected } from './symmy-job-admission.ts';
import { SymmyAdmissionRefusalSchema, SymmyAdmissionUnavailableRefusalSchema } from './symmy-admission-refusal.ts';
import type { SymmyAdmissionRefusal } from './symmy-admission-refusal.ts';
import { SYMMY_PRODUCT_PLAN_LIMIT_REASON } from './symmy-product-batch.ts';

const PlanLimitProblemSchema = makeProblemDetailsSchema('AdmitSymmyJobPlanLimitProblem', 400, {
  code: Schema.Literal('symmy_job_plan_limit_exceeded'),
});
const RouteDeniedProblemSchema = makeProblemDetailsSchema('AdmitSymmyJobRouteDeniedProblem', 403, {
  code: Schema.Literal('symmy_job_route_denied'),
  refusal: SymmyAdmissionRefusalSchema,
});
const IntentConflictProblemSchema = makeProblemDetailsSchema('AdmitSymmyJobIntentConflictProblem', 409, {
  code: Schema.Literal('symmy_job_intent_conflict'),
});
const PersistenceUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'AdmitSymmyJobPersistenceUnavailableProblem',
  503,
  {
    code: Schema.Literal('symmy_job_persistence_unavailable'),
    refusal: Schema.optionalKey(SymmyAdmissionUnavailableRefusalSchema),
  },
);

export const AdmitSymmyJobBusinessProblemSchema = Schema.Union([
  PlanLimitProblemSchema,
  RouteDeniedProblemSchema,
  IntentConflictProblemSchema,
  PersistenceUnavailableProblemSchema,
]);

const problems = {
  symmy_job_intent_conflict: IntentConflictProblemSchema.make({
    code: 'symmy_job_intent_conflict',
    detail: 'The idempotency key is already bound to a different accepted intent.',
    status: IntentConflictProblemSchema.fields.status.literal,
    title: 'Integration job intent conflict',
    type: 'https://ontos.dev/problems/symmy-job-intent-conflict',
  }),
  symmy_job_persistence_unavailable: PersistenceUnavailableProblemSchema.make({
    code: 'symmy_job_persistence_unavailable',
    detail: 'The integration job could not be admitted.',
    retryable: true,
    status: PersistenceUnavailableProblemSchema.fields.status.literal,
    title: 'Integration job unavailable',
    type: 'https://ontos.dev/problems/symmy-job-unavailable',
  }),
  symmy_job_plan_limit_exceeded: PlanLimitProblemSchema.make({
    code: 'symmy_job_plan_limit_exceeded',
    detail: SYMMY_PRODUCT_PLAN_LIMIT_REASON,
    status: PlanLimitProblemSchema.fields.status.literal,
    title: 'Integration Product batch too large',
    type: 'https://ontos.dev/problems/symmy-job-plan-limit',
  }),
  symmy_job_route_denied: (refusal: SymmyAdmissionRefusal | undefined) =>
    RouteDeniedProblemSchema.make({
      code: 'symmy_job_route_denied',
      detail: 'This integration job is not authorized for the current route.',
      refusal: refusal ?? 'request_outside_route',
      status: RouteDeniedProblemSchema.fields.status.literal,
      title: 'Integration route denied',
      type: 'https://ontos.dev/problems/symmy-job-route-denied',
    }),
} as const;

/** The unavailable admission an operator can make current names the authority it waits for. */
const authorityNotCurrent = PersistenceUnavailableProblemSchema.make({
  ...problems.symmy_job_persistence_unavailable,
  detail: 'No current Privacy authorization of the route covers this customer data.',
  refusal: 'privacy_authority_not_current',
});

export const mapAdmitSymmyJobBusinessProblem = ({ code, refusal }: AdmitSymmyJobRejected) =>
  Match.value(code).pipe(
    Match.when('symmy_job_route_denied', () => problems.symmy_job_route_denied(refusal)),
    Match.when('symmy_job_persistence_unavailable', () =>
      refusal === 'privacy_authority_not_current' ? authorityNotCurrent : problems.symmy_job_persistence_unavailable,
    ),
    Match.orElse((other) => problems[other]),
  );
