import type { OperationalScope } from '@app/core-runtime';
import { Context } from 'effect';
import type { Effect, Redacted } from 'effect';

import type { PaymentTermAffectedUseAssessmentUnavailable } from './payment-term-errors.ts';

/** One delegated Commerce Customer Context call: the Shell-issued credential, the owner API base and its release. */
export interface CustomerContextGatewayConnection {
  readonly baseUrl: URL;
  readonly compositionRevision: string;
  readonly credential: Redacted.Redacted;
}

/** Acts for the verified requester of the synchronous Payment Term action; that requester is the subject. */
export interface CustomerContextGatewayCredentialIssuer {
  readonly issue: (input: {
    readonly audience: 'commerce-customer-context';
    readonly requestCorrelation: string;
    readonly scope: OperationalScope;
  }) => Effect.Effect<CustomerContextGatewayConnection, PaymentTermAffectedUseAssessmentUnavailable>;
}

export class CustomerContextGatewayCredentialService extends Context.Service<
  CustomerContextGatewayCredentialService,
  CustomerContextGatewayCredentialIssuer
>()(
  '@app/payment-term-catalog/shared/domain/customer-context-gateway-credential/CustomerContextGatewayCredentialService',
) {}
