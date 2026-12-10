import { Effect, Match, Schema } from 'effect';

import type { OperationalScope } from '../../operations/context.ts';
import type { CallOutcome, DeclaredCall, OperationRef } from '../../sdk/index.ts';
import {
  SearchPlanningDenied,
  SearchPlanningInvalid,
  SearchPlanningOwnerNotFound,
  SearchPlanningRejected,
  SearchPlanningUnavailable,
  planningSchemaFailure,
} from './errors.ts';
import type { SearchPlanningFailure } from './errors.ts';

const boundCall = Symbol('BoundPlanningReadCall');
export interface BoundPlanningReadCall<Input, Output> {
  readonly [boundCall]: true;
  readonly invoke: (input: Input) => Effect.Effect<Output, SearchPlanningFailure>;
  readonly scope: OperationalScope;
}

/**
 * Bind the descriptor's declared read to its direct context.call invocation in a governed { run }
 * handler. For example, invoke: (request) => context.call('catalog', request). There is no generic
 * call-name cast or independent executor. Core owns scope, Current access, routing and lifetime;
 * kernel defects remain defects for Core's existing outer boundary to classify.
 */
export const bindPlanningReadCall = <Input, Output>(binding: {
  readonly declaration: DeclaredCall<OperationRef<Schema.Codec<Input, unknown>, Schema.Codec<Output, unknown>>>;
  readonly invoke: (input: Input) => Effect.Effect<CallOutcome<Output>>;
  readonly scope: OperationalScope;
}): BoundPlanningReadCall<Input, Output> => {
  const { declaration, invoke: callOwner, scope } = binding;
  const invoke = Effect.fn('SearchPlanning.governedCall')(function* invokePlanningRead(
    request: Input,
  ): Effect.fn.Return<Output, SearchPlanningFailure> {
    if (declaration.operation.kind !== 'read') {
      return yield* new SearchPlanningInvalid({ code: 'owner-contract' });
    }
    const decoded = yield* Schema.decodeUnknownEffect(Schema.toType(declaration.operation.request), {
      onExcessProperty: 'error',
    })(request).pipe(Effect.mapError(planningSchemaFailure));
    const outcome = yield* callOwner(decoded);
    return yield* Match.valueTags(outcome, {
      Forbidden: () => Effect.fail(new SearchPlanningDenied({ code: 'current-access-denied' })),
      NotFound: () => Effect.fail(new SearchPlanningOwnerNotFound({ code: 'owner-not-found' })),
      Ok: ({ value }) =>
        Schema.decodeUnknownEffect(Schema.toType(declaration.operation.response), {
          onExcessProperty: 'error',
        })(value).pipe(Effect.mapError(planningSchemaFailure)),
      Rejected: () => Effect.fail(new SearchPlanningRejected({ code: 'owner-rejected' })),
      Unavailable: ({ retryable }) => Effect.fail(new SearchPlanningUnavailable({ code: 'owner-read', retryable })),
    });
  });
  const call: BoundPlanningReadCall<Input, Output> = { [boundCall]: true, invoke, scope };
  return Object.freeze(call);
};
