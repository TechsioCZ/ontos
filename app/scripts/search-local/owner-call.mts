import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { ReferenceGatewayCredentialsSchema } from '@app/shared-contracts';
import { Effect, Redacted, Schema } from 'effect';

import { describeFailure, ownerRefused } from './outcomes.mts';
import type { HarnessPhase, HarnessStepError } from './outcomes.mts';
import { decodePayload, ownerCallContext } from './session.mts';
import type { OwnerCallContext, StaffSession } from './session.mts';

/*
 * One governed owner Action, called the way main's generated action clients are called: the candidate is decoded
 * through the owner's own payload schema first (a candidate the owner would refuse is never sent), a fresh gateway
 * context is issued for the owner's audience, and the owner's generated `execute…WithAuthorization` client sends it
 * with a run-stable idempotency key, so rerunning the same run replays instead of duplicating. An Action that reads
 * another owner's record (an Activity's Party) is sent that owner's gateway context too, as the Shell UI sends it.
 */

export interface GovernedActionOptions {
  readonly baseUrl: string;
  readonly compositionRevision: string;
  readonly idempotencyKey: string;
  readonly referenceCredentials?: Redacted.Redacted;
}

/** The call shape of main's generated `execute…WithAuthorization` clients; `header` is the Authorization value. */
export type GovernedAction<Payload, Success, Failure, Requirements> = (
  payload: Payload,
  header: string,
  requestCorrelation: string,
  options: GovernedActionOptions,
) => Effect.Effect<Success, Failure, Requirements>;

export interface GovernedActionInput<
  Payload,
  DecodingServices,
  Success,
  Failure,
  Requirements,
  ContextServices = never,
> {
  /** The owner's topology app id: the gateway audience and the outcome's owner. */
  readonly audience: string;
  /** The harness's proposal of a payload, decoded through `schema` before anything is sent. */
  readonly candidate: object;
  /** The gateway context to call with; by default a fresh one of `session` for `audience`. */
  readonly context?: Effect.Effect<OwnerCallContext, HarnessStepError, ContextServices>;
  readonly execute: GovernedAction<Payload, Success, Failure, Requirements>;
  readonly idempotencyKey: string;
  readonly phase: HarnessPhase;
  /** The owners whose records the Action reads to check its references, each given its own gateway context. */
  readonly referenceAudiences?: readonly string[];
  readonly schema: Schema.Decoder<Payload, DecodingServices>;
  readonly session: StaffSession;
  readonly step: string;
}

type ActionProposalAccepted = typeof ActionProposalAcceptedSchema.Type;
const isProposal = Schema.is(ActionProposalAcceptedSchema);
const encodeReferences = Schema.encodeEffect(Schema.fromJsonString(ReferenceGatewayCredentialsSchema));

export const governedAction = <Payload, DecodingServices, Settled, Failure, Requirements, ContextServices = never>(
  input: GovernedActionInput<
    Payload,
    DecodingServices,
    Settled | ActionProposalAccepted,
    Failure,
    Requirements,
    ContextServices
  >,
): Effect.Effect<Settled, HarnessStepError, DecodingServices | Requirements | ContextServices> =>
  Effect.gen(function* callOwner() {
    const payload = yield* decodePayload(input.phase, input.step, input.audience, input.schema, input.candidate);
    const context = yield* input.context ?? ownerCallContext(input.session, input.phase, input.step, input.audience);
    const base = {
      baseUrl: context.baseUrl,
      compositionRevision: context.compositionRevision,
      idempotencyKey: input.idempotencyKey,
    } satisfies GovernedActionOptions;
    const audiences = input.referenceAudiences ?? [];
    const references = yield* Effect.all(
      audiences.map((audience) =>
        ownerCallContext(input.session, input.phase, input.step, audience).pipe(
          Effect.map(({ credential }) => ({ audience, authorization: credential })),
        ),
      ),
    );
    const options: GovernedActionOptions =
      references.length === 0
        ? base
        : { ...base, referenceCredentials: Redacted.make(yield* encodeReferences(references).pipe(Effect.orDie)) };
    const result = yield* input
      .execute(payload, Redacted.value(context.credential), input.idempotencyKey, options)
      .pipe(Effect.mapError((error) => ownerRefused(input.phase, input.step, input.audience, describeFailure(error))));
    // A run asks for immediate writes; a parked proposal means the acting role needs approval for this Action.
    if (isProposal(result)) {
      return yield* ownerRefused(input.phase, input.step, input.audience, 'parked as a proposal awaiting approval');
    }
    return result;
  });
