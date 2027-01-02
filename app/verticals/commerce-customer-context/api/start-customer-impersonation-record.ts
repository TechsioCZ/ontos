import {
  ActionCoreErrorSchema,
  ActionRuntime,
  ActionTransactionError,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { ActionCoreError, ActionRuntimeService } from '@app/core-runtime';
import { Effect, Layer, Schema } from 'effect';

import {
  StartCustomerImpersonationPayloadSchema,
  StartCustomerImpersonationResultSchema,
} from '../shared/actions/start-customer-impersonation.ts';
import { StaffImpersonations } from '../src/portal-auth/impersonation/staff-impersonation-service.ts';
import { currentStaffClient } from '../src/services/customer-impersonation.service.ts';
import { mapStartCustomerImpersonationActionProblem } from './start-customer-impersonation-action-problems.ts';

const AttemptSchema = Schema.Struct({
  payload: StartCustomerImpersonationPayloadSchema,
  principal: TrustedPrincipalContextSchema,
});
const isStarted = Schema.is(
  Schema.Struct({
    impersonationId: Schema.toType(StartCustomerImpersonationResultSchema.fields.impersonationId),
  }),
);
const isCoreError = Schema.is(ActionCoreErrorSchema);

const notRecorded = (cause?: unknown) =>
  Object.defineProperty(
    new ActionTransactionError({
      code: 'action_transaction_failed',
      reason: 'The customer session has no complete record, so it opens nothing',
    }),
    'cause',
    { configurable: true, enumerable: false, value: cause },
  );

/** The gate refused the start or could not judge it, so the Action's own record of refusals was never reached. */
const isGateRefusal = (error: ActionCoreError) =>
  [403, 503].includes(mapStartCustomerImpersonationActionProblem(error).status);

/**
 * The Action runtime of the start alone. Core answers only after it has committed the start with its evidence, so the
 * code is armed on that answer and until then opens nothing. A start the gate refused is written down here.
 */
export const recordedStartRuntimeLive = Layer.effect(
  ActionRuntime,
  Effect.gen(function* recordedStartRuntime() {
    const runtime = yield* ActionRuntime;
    const impersonations = yield* StaffImpersonations;
    const arm = (impersonationId: string) =>
      impersonations.arm(impersonationId).pipe(
        Effect.mapError(notRecorded),
        Effect.flatMap((armed) => (armed ? Effect.void : Effect.fail(notRecorded()))),
      );
    const refuse = Effect.fn('StartCustomerImpersonationRecord.refuse')(function* refuse(
      refusal: ActionCoreError,
      { payload, principal }: typeof AttemptSchema.Type,
    ) {
      yield* impersonations.refuse({
        attempt: {
          customerPrincipalId: payload.customerPrincipalId,
          legalEntityId: principal.legalEntityId,
          reason: payload.reason,
          staffPrincipalId: principal.principalId,
          staffSessionRef: principal.authContextRef,
          storefrontAppId: payload.storefrontAppId,
          tenantId: principal.tenantId,
        },
        client: yield* currentStaffClient,
        code: refusal.code,
        operation: 'start',
      });
    });
    const runAction: ActionRuntimeService['runAction'] = (input) =>
      runtime.runAction(input).pipe(
        Effect.tap((answer) => (isStarted(answer) ? arm(answer.impersonationId) : Effect.void)),
        Effect.tapError((failure) =>
          isCoreError(failure) && isGateRefusal(failure)
            ? Schema.decodeUnknownEffect(AttemptSchema)({ payload: input.payload, principal: input.principal }).pipe(
                Effect.flatMap((attempt) => refuse(failure, attempt)),
                Effect.mapError(notRecorded),
              )
            : Effect.void,
        ),
      );
    return ActionRuntime.of({ ...runtime, runAction });
  }),
);
