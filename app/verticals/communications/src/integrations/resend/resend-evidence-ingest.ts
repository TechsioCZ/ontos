import type { ProviderObservationInput } from '@app/communications-contracts/message-handoff';
import { ActiveApplicationCompositionService } from '@app/core-runtime';
import { loadActiveApplicationComposition } from '@app/core-runtime/modules/active-application-composition';
import { Context, Effect, Layer, Match, Schema } from 'effect';
import type { Redacted } from 'effect';

import type { IngestOutcome } from '../../../shared/provider-observation-ingest.ts';
import { executeIngestProviderObservationWithAuthorization } from '../../api/ingest-provider-observation-action-client.ts';
import { ownApiCall, OwnApiNotConfigured } from '../own-api-gateway.ts';

/**
 * The adapter's one way to hand evidence to Communications (#1622, #1655): the managed API key of the route's integration
 * principal becomes a fresh Shell assertion, and the protected `ingest-provider-observation` Action runs under it. Only a
 * principal bound to the `communications.core.messaging-adapter` workload of that Tenant is admitted. Nothing is written
 * any other way, and nothing here can send.
 */

const notTakenOverFields = {
  /** The closed step that did not complete; whether the owner committed is then unknown to the adapter. */
  step: Schema.Literals(['CONFIGURATION', 'COMPOSITION', 'ASSERTION', 'INGEST', 'DEFECT']),
  /** The failure's own tag, never its message or values. */
  failure: Schema.optionalKey(Schema.String),
  /**
   * Core refused the integration principal permission and keeps that refusal for this content: the provider's retry
   * under the same principal can never succeed, so a person has to act (see the adapter runbook).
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
  readonly apiKey: Redacted.Redacted;
  readonly idempotencyKey: string;
}

export interface ProviderEvidenceIngestService {
  readonly ingest: (
    observation: ProviderObservationInput,
    call: ProviderEvidenceCall,
  ) => Effect.Effect<ProviderEvidenceReceipt, NotTakenOver>;
}

export class ProviderEvidenceIngest extends Context.Service<ProviderEvidenceIngest, ProviderEvidenceIngestService>()(
  '@app/communications/integrations/resend/resend-evidence-ingest/ProviderEvidenceIngest',
) {}

const notTakenOver =
  (step: NotTakenOver['step']) =>
  (failure: { readonly _tag: string }): NotTakenOver =>
    new ProviderEvidenceNotTakenOver({ failure: failure._tag, step });

export const ProviderEvidenceIngestLive = Layer.effect(
  ProviderEvidenceIngest,
  Effect.gen(function* makeProviderEvidenceIngest() {
    const compositions = yield* ActiveApplicationCompositionService;
    const ingest: ProviderEvidenceIngestService['ingest'] = Effect.fn('ProviderEvidenceIngest.ingest')(
      function* ingestEvidence(observation, { apiKey, idempotencyKey }) {
        const { composition } = yield* loadActiveApplicationComposition(compositions).pipe(
          Effect.mapError(notTakenOver('COMPOSITION')),
        );
        const own = yield* ownApiCall({
          apiKey,
          compositionRevision: composition.revision,
          requestCorrelation: idempotencyKey,
        }).pipe(
          Effect.mapError((failure) =>
            notTakenOver(Schema.is(OwnApiNotConfigured)(failure) ? 'CONFIGURATION' : 'ASSERTION')(failure),
          ),
        );
        return yield* executeIngestProviderObservationWithAuthorization(
          observation,
          own.authorization,
          idempotencyKey,
          {
            baseUrl: own.baseUrl,
            compositionRevision: own.compositionRevision,
            idempotencyKey,
          },
        ).pipe(
          Effect.map(({ outcome }): ProviderEvidenceReceipt => ({ kind: 'INGESTED', outcome })),
          Effect.catch((error) =>
            Match.value(error).pipe(
              Match.tag('IngestProviderObservationActionAlreadyCommittedProblem', () =>
                Effect.succeed<ProviderEvidenceReceipt>({ kind: 'ALREADY_COMMITTED' }),
              ),
              Match.tag('IngestProviderObservationActionForbiddenProblem', (problem) =>
                Effect.fail(
                  problem.code === 'action_permission_denied'
                    ? new ProviderEvidenceNotTakenOver({
                        failure: problem._tag,
                        refusedForPrincipal: true,
                        step: 'INGEST',
                      })
                    : notTakenOver('INGEST')(problem),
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
