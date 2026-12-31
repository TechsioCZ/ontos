import type { OperationalScope } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import {
  SourceProcessingEligibilityResponseSchema,
  SourceProcessingEligibilityRequestSchema,
} from '@app/privacy-contracts/source-processing-eligibility';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import { executeSourceProcessingEligibilityWithAuthorization } from '@app/privacy-contracts/source-processing-eligibility/client';
import { SourceProcessingEligibilitySetResponseSchema } from '@app/privacy-contracts/source-processing-eligibility-set';
import { executeSourceProcessingEligibilitySetWithAuthorization } from '@app/privacy-contracts/source-processing-eligibility-set/client';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Context, DateTime, Effect, Layer, Schema } from 'effect';
import type { Result } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { sourceSyncProcessingSelected, requireSourceSyncProcessingPermit } from './source-sync-processing.ts';
import type { CommerceSourceProcessingAuthority } from './source-sync-processing.ts';
import { commerceSourceDelegationSubject } from './source-delegation-subject.ts';
import { CommerceSourceProcessingRejected } from './source-processing-rejected.ts';
import { commerceCustomerContextEvidenceCall } from '../declared-evidence-calls.ts';

export { CommerceSourceProcessingRejected } from './source-processing-rejected.ts';

export type CommerceSourceProcessingRequest = Omit<SourceProcessingEligibilityRequest, 'consumerModuleId'>;

export interface CommerceSourceProcessingEligibilityService {
  readonly check: (
    scope: OperationalScope,
    input: CommerceSourceProcessingRequest,
    operationRequirementKey: string,
  ) => Effect.Effect<CommerceSourceProcessingAuthority, CommerceSourceProcessingRejected>;
  /**
   * The decisions of several requests in one Privacy call, in their order, each judged exactly as `check` judges it: a
   * request that is not allowed is its own failure among them. A call that gives no decisions fails for them all.
   */
  readonly checkSet: (
    scope: OperationalScope,
    inputs: readonly CommerceSourceProcessingRequest[],
    operationRequirementKey: string,
  ) => Effect.Effect<
    readonly Result.Result<CommerceSourceProcessingAuthority, CommerceSourceProcessingRejected>[],
    CommerceSourceProcessingRejected
  >;
}

const INVALID_SOURCE_PROCESSING_EVIDENCE = 'Privacy returned invalid source processing evidence';

const rejected = (code: 'DENIED' | 'UNAVAILABLE', reason: string) => (cause?: unknown) =>
  Object.defineProperty(new CommerceSourceProcessingRejected({ code, reason }), 'cause', {
    configurable: true,
    value: cause,
  });

export class CommerceSourceProcessingEligibility extends Context.Service<
  CommerceSourceProcessingEligibility,
  CommerceSourceProcessingEligibilityService
>()('@app/commerce-customer-context/integrations/source-processing-eligibility/CommerceSourceProcessingEligibility') {}

/** Each attempt asks Privacy with fresh delegated authority; a retained positive result is never reused. */
export const commerceSourceProcessingEligibilityLive = Layer.effect(
  CommerceSourceProcessingEligibility,
  Effect.gen(function* commerceSourceProcessingEligibility() {
    const crypto = yield* SecureRandom.SecureRandom;
    return {
      check: Effect.fn('CommerceSourceProcessingEligibility.check')(
        function* check(scope, input, operationRequirementKey) {
          const request = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema, {
            onExcessProperty: 'error',
          })({
            ...input,
            consumerModuleId: 'commerce.customer-context',
          }).pipe(
            Effect.mapError((cause) =>
              Object.defineProperty(
                new CommerceSourceProcessingRejected({
                  code: 'UNAVAILABLE',
                  reason: 'The exact current source processing request is invalid',
                }),
                'cause',
                { value: cause },
              ),
            ),
          );
          // Declared in-transaction evidence call (demo divergence, DEPLOYMENT.md); see ../declared-evidence-calls.ts.
          const response = yield* acquireDelegatedGatewayContext(
            {
              audience: 'privacy',
              callingAppId: 'commerce-customer-context',
              legalEntityScope: 'subject',
              requestCorrelation: scope.correlationId,
              subject: commerceSourceDelegationSubject(
                scope,
                'privacy.core.source-processing-eligibility.read',
                request,
                operationRequirementKey,
              ),
            },
            crypto,
          ).pipe(
            Effect.flatMap((issued) =>
              executeSourceProcessingEligibilityWithAuthorization(request, issued.authorization, scope.correlationId, {
                baseUrl: new URL(issued.apiBaseUrl),
                compositionRevision: issued.compositionRevision,
              }),
            ),
            commerceCustomerContextEvidenceCall.sourceProcessingEligibility,
            Effect.mapError((cause) =>
              Object.defineProperty(
                new CommerceSourceProcessingRejected({
                  code: 'UNAVAILABLE',
                  reason: 'Current source Privacy authority is unavailable',
                }),
                'cause',
                { configurable: true, value: cause },
              ),
            ),
          );
          const decision = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityResponseSchema)(response).pipe(
            Effect.mapError((cause) =>
              Object.defineProperty(
                new CommerceSourceProcessingRejected({
                  code: 'UNAVAILABLE',
                  reason: INVALID_SOURCE_PROCESSING_EVIDENCE,
                }),
                'cause',
                { configurable: true, value: cause },
              ),
            ),
          );
          if (decision.outcome !== 'ALLOWED') {
            return yield* new CommerceSourceProcessingRejected({
              code: 'DENIED',
              reason: 'Current source processing is not permitted',
            });
          }
          if (yield* sourceSyncProcessingSelected) {
            yield* requireSourceSyncProcessingPermit(
              scope,
              input,
              decision,
              DateTime.formatIso(
                yield* trustedNow.pipe(
                  Effect.mapError(rejected('UNAVAILABLE', 'Source processing has no trusted time')),
                ),
              ),
            );
          }
          return decision;
        },
      ),
      checkSet: Effect.fn('CommerceSourceProcessingEligibility.checkSet')(
        function* checkSet(scope, inputs, operationRequirementKey) {
          if (inputs.length === 0) {
            return [];
          }
          const requests = yield* Effect.forEach(
            inputs,
            (input) =>
              Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema, { onExcessProperty: 'error' })({
                ...input,
                consumerModuleId: 'commerce.customer-context',
              }),
            { concurrency: 1 },
          ).pipe(Effect.mapError(rejected('UNAVAILABLE', 'The exact current source processing request is invalid')));
          const payload = { requests };
          // Declared in-transaction evidence call (demo divergence, DEPLOYMENT.md); see ../declared-evidence-calls.ts.
          const response = yield* acquireDelegatedGatewayContext(
            {
              audience: 'privacy',
              callingAppId: 'commerce-customer-context',
              legalEntityScope: 'subject',
              requestCorrelation: scope.correlationId,
              subject: commerceSourceDelegationSubject(
                scope,
                'privacy.core.source-processing-eligibility-set.read',
                payload,
                operationRequirementKey,
              ),
            },
            crypto,
          ).pipe(
            Effect.flatMap((issued) =>
              executeSourceProcessingEligibilitySetWithAuthorization(
                payload,
                issued.authorization,
                scope.correlationId,
                {
                  baseUrl: new URL(issued.apiBaseUrl),
                  compositionRevision: issued.compositionRevision,
                },
              ),
            ),
            commerceCustomerContextEvidenceCall.sourceProcessingEligibility,
            Effect.mapError(rejected('UNAVAILABLE', 'Current source Privacy authority is unavailable')),
          );
          const { decisions } = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilitySetResponseSchema)(
            response,
          ).pipe(Effect.mapError(rejected('UNAVAILABLE', INVALID_SOURCE_PROCESSING_EVIDENCE)));
          if (decisions.length !== inputs.length) {
            return yield* rejected('UNAVAILABLE', INVALID_SOURCE_PROCESSING_EVIDENCE)();
          }
          const sourceSync = yield* sourceSyncProcessingSelected;
          const now = DateTime.formatIso(
            yield* trustedNow.pipe(Effect.mapError(rejected('UNAVAILABLE', 'Source processing has no trusted time'))),
          );
          return yield* Effect.forEach(
            decisions,
            Effect.fnUntraced(function* judge(decision, index) {
              const input = inputs[index];
              if (decision.outcome !== 'ALLOWED' || input === undefined) {
                return yield* new CommerceSourceProcessingRejected({
                  code: 'DENIED',
                  reason: 'Current source processing is not permitted',
                });
              }
              if (sourceSync) {
                yield* requireSourceSyncProcessingPermit(scope, input, decision, now);
              }
              return decision;
            }, Effect.result),
            { concurrency: 1 },
          );
        },
      ),
    };
  }),
);
