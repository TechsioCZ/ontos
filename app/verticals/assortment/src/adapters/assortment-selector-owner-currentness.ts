import {
  AssortmentProductClassificationBatchV1Api,
  AssortmentProductClassificationBatchV1ForbiddenProblemSchema,
  AssortmentProductClassificationBatchV1RequestSchema,
} from '@app/catalog/api/assortment-product-classification-batch-v1';
import type { OperationalScope, OwnerAuthorizationDecision } from '@app/core-runtime';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { DateTime, Duration, Effect, Redacted, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';
import type { HttpApi, HttpApiGroup } from 'effect/http-api';

import type { AssortmentSelectorTarget } from '../services/assortment-currentness.ts';

/*
 * Staff may select one Product only if it exists, and only Catalog knows that. The question is asked as the staff
 * person who runs the Rule command, so Catalog applies that person's own rights.
 */

const catalogAppId = 'catalog';
const productRead = {
  declarationKey: 'commerce.catalog.assortment-product-classification-batch-v1.read',
  entrypointKey: 'commerce.catalog.api.assortment-product-classification-batch-v1',
} as const;

/** The check runs inside the Action transaction, which holds a connection and Core's access fence while it waits. */
const ownerAnswerDeadline = Duration.seconds(3);

export const assortmentSelectorOwnerRequirements = ['create-rule', 'create-rule-revision'].map((action) => ({
  callers: [{ kind: 'person' as const, legalEntityScope: 'tenant' as const }],
  condition: 'commerce.assortment.condition.staff-product-selector',
  entrypointKey: `commerce.assortment.${action}`,
  evidence: [productRead.declarationKey],
  key: `commerce.assortment.requirement.${action}-selected-product`,
  provider: { entrypointKey: productRead.entrypointKey, moduleId: 'commerce.catalog', schemaVersion: '1' },
}));

const catalogClient = <ApiId extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  scope: OperationalScope,
  crypto: SecureRandom.SecureRandom['Service'],
) =>
  acquireDelegatedGatewayContext(
    {
      audience: catalogAppId,
      legalEntityScope: 'tenant',
      requestCorrelation: scope.correlationId,
      subject: { _tag: 'Assertion', scope },
    },
    crypto,
  ).pipe(
    Effect.flatMap((issued) =>
      makeGovernedEffectBffClient(
        {
          api,
          credential: Redacted.make(issued.authorization),
          defaultApiPrefix: `/${catalogAppId}-api`,
          requestCorrelation: scope.correlationId,
        },
        { baseUrl: new URL(issued.apiBaseUrl), compositionRevision: issued.compositionRevision },
      ),
    ),
  );

const productExists = Effect.fn('AssortmentSelectorOwnerCurrentness.productExists')(function* productExists(
  crypto: SecureRandom.SecureRandom['Service'],
  scope: OperationalScope,
  at: DateTime.Utc,
  productId: string,
) {
  const request = yield* Schema.decodeUnknownEffect(AssortmentProductClassificationBatchV1RequestSchema)({
    request: { effectiveAt: DateTime.formatIso(at), operation: 'OBSERVE', productIds: [productId] },
  });
  const catalog = yield* catalogClient(AssortmentProductClassificationBatchV1Api, scope, crypto);
  const answer = yield* catalog.assortmentProductClassificationBatchV1.execute({ payload: request });
  const product = answer.operation === 'OBSERVE' ? answer.observation.products[0] : undefined;
  if (product?.productRef.resourceId !== productId || product.productRef.tenantId !== scope.tenantId) {
    return 'unavailable' as const;
  }
  // A Product Catalog cannot classify still exists: only an explicit NOT_FOUND refuses the selector.
  return product.status === 'NOT_FOUND' ? ('denied' as const) : ('allowed' as const);
});

export const checkAssortmentSelectorOwnerCurrentness = (
  crypto: SecureRandom.SecureRandom['Service'],
  scope: OperationalScope,
  at: DateTime.Utc,
  target: AssortmentSelectorTarget,
): Effect.Effect<OwnerAuthorizationDecision, never, HttpClient.HttpClient> =>
  productExists(crypto, scope, at, target.targetId).pipe(
    // Catalog refusing the staff person is a definite answer, not an outage to retry.
    Effect.catchIf(Schema.is(AssortmentProductClassificationBatchV1ForbiddenProblemSchema), () =>
      Effect.succeed('denied' as const),
    ),
    Effect.timeout(ownerAnswerDeadline),
    Effect.tapError((failure) =>
      Effect.logWarning('Assortment selector target could not be proved', {
        failure: failure._tag,
        kind: target.kind,
      }),
    ),
    Effect.orElseSucceed(() => 'unavailable' as const),
  );
