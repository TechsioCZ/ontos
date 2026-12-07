import type { ProviderObservationInput } from '@app/communications-contracts/message-handoff';
import { ActionRuntime, SystemPrincipalContextResolver } from '@app/core-runtime';
import { Context, Effect, Layer, Match, Schema } from 'effect';
import type { Digest } from 'effect/crypto';

import type { IngestOutcome } from '../../../shared/provider-observation-ingest.ts';
import { ingestProviderObservationAction } from '../../actions/ingest-provider-observation.action.ts';
import { communicationsMessagingAdapterWorkload } from '../../registered-workload-calls.ts';

/**
 * The adapter's one way to hand evidence to Communications (#1622, #1655): the protected `ingest-provider-observation`
 * Action runs in this process under the Tenant's enrolled `communications.core.messaging-adapter` system Principal. The
 * Tenant is the verified route's. That Principal is bound to this key alone, so Core admits it to this Action and to
 * nothing else. Nothing is written any other way, and nothing here can send.
 */

const notTakenOverFields = {
  /** The closed step that did not complete; whether the owner committed is then unknown to the adapter. */
  step: Schema.Literals(['PRINCIPAL', 'INGEST', 'DEFECT']),
  /** The failure's own tag, never its message or values. */
  failure: Schema.optionalKey(Schema.String),
  /**
   * Core refused the workload Principal permission and keeps that refusal for this content: the provider's retry
   * under the same Principal can never succeed, so a person has to act (see the adapter runbook).
   */
  refusedForPrincipal: Schema.optionalKey(Schema.Literal(true)),
};
const notTakenOverContract = Schema.TaggedStruct('ProviderEvidenceNotTakenOver', notTakenOverFields);

/**
 * No committed ingest is proven, so the callback must not be acknowledged: the provider's retry or replay is the only
 * pending copy of the evidence, and the same call is then repeated.
 */
export const ProviderEvidenceNotTakenOver = Schema.TaggedError<typeof notTakenOverContract.Type>()(
  'ProviderEvidenceNotTakenOver',
  notTakenOverFields,
);
type NotTakenOver = InstanceType<typeof ProviderEvidenceNotTakenOver>;

/** A committed ingest: its outcome, or that this very invocation committed before (Core replays no result). */
export type ProviderEvidenceReceipt =
  | { readonly kind: 'ALREADY_COMMITTED' }
  | { readonly kind: 'INGESTED'; readonly outcome: IngestOutcome };

export interface ProviderEvidenceCall {
  readonly idempotencyKey: string;
  /** The Tenant of the route the verified callback came on. */
  readonly tenantId: string;
}

export interface ProviderEvidenceIngestService {
  readonly ingest: (
    observation: ProviderObservationInput,
    call: ProviderEvidenceCall,
  ) => Effect.Effect<ProviderEvidenceReceipt, NotTakenOver, Digest.Digest>;
}

export class ProviderEvidenceIngest extends Context.Service<ProviderEvidenceIngest, ProviderEvidenceIngestService>()(
  '@app/communications/integrations/resend/resend-evidence-ingest/ProviderEvidenceIngest',
) {}

const notTakenOver =
  (step: NotTakenOver['step']) =>
  (failure: { readonly _tag: string }): NotTakenOver =>
    new ProviderEvidenceNotTakenOver({ failure: failure._tag, step });

const encodePayload = Schema.encodeEffect(ingestProviderObservationAction.descriptor.payloadSchema);

export const ProviderEvidenceIngestLive = Layer.effect(
  ProviderEvidenceIngest,
  Effect.gen(function* makeProviderEvidenceIngest() {
    const actions = yield* ActionRuntime;
    const principals = yield* SystemPrincipalContextResolver;
    const ingest: ProviderEvidenceIngestService['ingest'] = Effect.fn('ProviderEvidenceIngest.ingest')(
      function* ingestEvidence(observation, { idempotencyKey, tenantId }) {
        const principal = yield* principals
          .resolveEnrolled({
            registration: communicationsMessagingAdapterWorkload,
            runReference: idempotencyKey,
            tenantId,
          })
          .pipe(Effect.mapError(notTakenOver('PRINCIPAL')));
        // the runtime reads the payload as a request carries it; a decoded observation always encodes
        return yield* encodePayload(observation).pipe(
          Effect.orDie,
          Effect.flatMap((payload) =>
            actions.runAction({
              payload,
              principal,
              registration: ingestProviderObservationAction,
              transport: { correlationId: idempotencyKey, idempotencyKey },
            }),
          ),
          Effect.map(({ outcome }): ProviderEvidenceReceipt => ({ kind: 'INGESTED', outcome })),
          Effect.catch((error) =>
            Match.value(error).pipe(
              Match.tag('ActionAlreadyCommitted', () =>
                Effect.succeed<ProviderEvidenceReceipt>({ kind: 'ALREADY_COMMITTED' }),
              ),
              Match.tag('ActionPermissionDenied', ({ _tag }) =>
                Effect.fail(
                  new ProviderEvidenceNotTakenOver({ failure: _tag, refusedForPrincipal: true, step: 'INGEST' }),
                ),
              ),
              Match.orElse((other) => Effect.fail(notTakenOver('INGEST')(other))),
            ),
          ),
        );
      },
    );
    return { ingest } satisfies ProviderEvidenceIngestService;
  }),
);
