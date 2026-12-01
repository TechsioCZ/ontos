import type { ProviderObservationInput } from '@app/communications-contracts/message-handoff';
import { ActiveApplicationCompositionService } from '@app/core-runtime';
import { loadActiveApplicationComposition } from '@app/core-runtime/modules/active-application-composition';
import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { Config, Context, Effect, Layer, Match, Option, Schema } from 'effect';
import type { Redacted } from 'effect';

import type { IngestOutcome } from '../../../shared/provider-observation-ingest.ts';
import { executeIngestProviderObservationWithAuthorization } from '../../api/ingest-provider-observation-action-client.ts';
import { ACTION_GATEWAY_AUDIENCE } from '../../api/action-gateway.ts';

/**
 * The adapter's one way to hand evidence to Communications (#1622, #1655): the managed API key of the route's integration
 * principal becomes a fresh Shell assertion, and the protected `ingest-provider-observation` Action runs under it. Only a
 * principal bound to the `communications.core.messaging-adapter` workload of that Tenant is admitted. Nothing is written
 * any other way, and nothing here can send.
 */

const SHELL_BASE_URL = 'ONTOS_SHELL_GATEWAY_BASE_URL';
const COMMUNICATIONS_BASE_URL = 'ONTOS_COMMUNICATIONS_API_BASE_URL';

const GatewayHttpUrlSchema = Schema.URLFromString.check(
  Schema.makeFilter((url) =>
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === ''
      ? undefined
      : 'Gateway URL must be HTTP(S) without credentials, query, or fragment',
  ),
);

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

const gatewayUrl = (name: string) => Config.schema(GatewayHttpUrlSchema, name).pipe(Effect.option);

export const ProviderEvidenceIngestLive = Layer.effect(
  ProviderEvidenceIngest,
  Effect.gen(function* makeProviderEvidenceIngest() {
    const compositions = yield* ActiveApplicationCompositionService;
    const [shellBaseUrl, ownBaseUrl] = yield* Effect.all(
      [gatewayUrl(SHELL_BASE_URL), gatewayUrl(COMMUNICATIONS_BASE_URL)],
      { concurrency: 1 },
    );
    const ingest: ProviderEvidenceIngestService['ingest'] = Effect.fn('ProviderEvidenceIngest.ingest')(
      function* ingestEvidence(observation, { apiKey, idempotencyKey }) {
        if (Option.isNone(shellBaseUrl) || Option.isNone(ownBaseUrl)) {
          return yield* new ProviderEvidenceNotTakenOver({ step: 'CONFIGURATION' });
        }
        const { composition } = yield* loadActiveApplicationComposition(compositions).pipe(
          Effect.mapError(notTakenOver('COMPOSITION')),
        );
        const issued = yield* issueApiKeyGatewayContext(
          { audience: ACTION_GATEWAY_AUDIENCE, compositionRevision: composition.revision },
          { apiKey, baseUrl: shellBaseUrl.value, requestCorrelation: idempotencyKey },
        ).pipe(Effect.mapError(notTakenOver('ASSERTION')));
        return yield* executeIngestProviderObservationWithAuthorization(
          observation,
          `Bearer ${issued.token}`,
          idempotencyKey,
          { baseUrl: ownBaseUrl.value, compositionRevision: issued.compositionRevision, idempotencyKey },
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
