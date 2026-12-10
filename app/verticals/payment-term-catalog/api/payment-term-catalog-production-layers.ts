import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect, Layer, Redacted } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { CustomerContextGatewayCredentialService } from '../shared/domain/customer-context-gateway-credential.ts';
import type { CustomerContextGatewayCredentialIssuer } from '../shared/domain/customer-context-gateway-credential.ts';
import { PaymentTermAffectedUseAssessmentUnavailable } from '../shared/domain/payment-term-errors.ts';

type DelegatedGatewayAcquisition = typeof acquireDelegatedGatewayContext;

/**
 * Asks the Shell, with this deployment's module credential, for a Commerce Customer Context context that acts
 * for the verified requester of the Payment Term action, in that requester's Legal Entity.
 */
export const makeCustomerContextGatewayCredentialIssuer = (
  crypto: SecureRandom.SecureRandom['Service'],
  acquire: DelegatedGatewayAcquisition = acquireDelegatedGatewayContext,
): CustomerContextGatewayCredentialIssuer => ({
  issue: ({ audience, requestCorrelation, scope }) =>
    acquire(
      {
        audience,
        callingAppId: 'payment-term-catalog',
        legalEntityScope: 'subject',
        requestCorrelation,
        subject: { _tag: 'Assertion', scope },
      },
      crypto,
    ).pipe(
      Effect.map((issued) => ({
        baseUrl: new URL(issued.apiBaseUrl),
        compositionRevision: issued.compositionRevision,
        credential: Redacted.make(issued.authorization),
      })),
      Effect.mapError((cause) =>
        Object.defineProperty(
          new PaymentTermAffectedUseAssessmentUnavailable({
            code: 'payment_term_affected_use_assessment_unavailable',
            reason: 'The Commerce Customer Context gateway credential could not be issued',
          }),
          'cause',
          { configurable: true, value: cause },
        ),
      ),
    ),
});

export const CustomerContextGatewayCredentialLive = Layer.effect(
  CustomerContextGatewayCredentialService,
  Effect.gen(function* customerContextGatewayCredentialIssuer() {
    return makeCustomerContextGatewayCredentialIssuer(yield* SecureRandom.SecureRandom);
  }),
);
