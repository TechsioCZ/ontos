import { expect, it } from 'effect-rstest';
import { GatewayDelegationSourceError } from '@app/shared-contracts/gateway-context-server';
import type {
  acquireDelegatedGatewayContext,
  GatewayDelegationRequest,
} from '@app/shared-contracts/gateway-context-server';
import { Effect, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { layerSecureRandom as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';

import { makeCustomerContextGatewayCredentialIssuer } from '../../api/payment-term-catalog-production-layers.ts';
import { PaymentTermAffectedUseAssessmentUnavailable } from '../../shared/domain/payment-term-errors.ts';

const scope = {
  authMethod: 'session' as const,
  correlationId: 'correlation',
  legalEntityId: '88888888-8888-4888-8888-888888888888',
  principalId: '44444444-4444-4444-8444-444444444444',
  tenantId: '11111111-1111-4111-8111-111111111111',
};
const compositionRevision = 'b'.repeat(64);

it.layer(nodeCryptoLayer)((suite) => {
  suite.effect('issues a delegated Customer Context connection acting for the verified requester', () =>
    Effect.gen(function* delegatedConnection() {
      const crypto = yield* SecureRandom.SecureRandom;
      const requests: GatewayDelegationRequest[] = [];
      const acquire: typeof acquireDelegatedGatewayContext = (request) => {
        requests.push(request);
        return Effect.succeed({
          apiBaseUrl: 'http://shell.test/commerce-customer-context-api',
          authorization: 'Bearer delegated' as const,
          compositionRevision,
          expiresAt: 1,
        });
      };
      const issuer = makeCustomerContextGatewayCredentialIssuer(crypto, acquire);

      const connection = yield* issuer.issue({
        audience: 'commerce-customer-context',
        requestCorrelation: 'request-correlation',
        scope,
      });

      expect(requests).toStrictEqual([
        {
          audience: 'commerce-customer-context',
          callingAppId: 'payment-term-catalog',
          legalEntityScope: 'subject',
          requestCorrelation: 'request-correlation',
          subject: { _tag: 'Assertion', scope },
        },
      ]);
      expect(connection.baseUrl.href).toBe('http://shell.test/commerce-customer-context-api');
      expect(connection.compositionRevision).toBe(compositionRevision);
      expect(Redacted.value(connection.credential)).toBe('Bearer delegated');

      const failure = yield* makeCustomerContextGatewayCredentialIssuer(crypto, () =>
        Effect.fail(new GatewayDelegationSourceError({ reason: 'Gateway delegation transport is unavailable' })),
      )
        .issue({ audience: 'commerce-customer-context', requestCorrelation: 'request-correlation', scope })
        .pipe(Effect.flip);
      expect(Schema.is(PaymentTermAffectedUseAssessmentUnavailable)(failure)).toBe(true);
    }),
  );
});
