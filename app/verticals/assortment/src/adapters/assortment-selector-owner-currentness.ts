import {
  AssortmentCategoryExistenceV1Api,
  AssortmentCategoryExistenceV1ForbiddenProblemSchema,
  AssortmentCategoryExistenceV1RequestSchema,
} from '@app/catalog/api/assortment-category-existence-v1';
import {
  AssortmentProductClassificationBatchV1Api,
  AssortmentProductClassificationBatchV1ForbiddenProblemSchema,
  AssortmentProductClassificationBatchV1RequestSchema,
} from '@app/catalog/api/assortment-product-classification-batch-v1';
import type { OperationalScope, OwnerAuthorizationDecision } from '@app/core-runtime';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { DateTime, Duration, Effect, Match, Redacted, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';
import type { HttpApi, HttpApiGroup } from 'effect/http-api';

import type { AssortmentSelectorTarget } from '../services/assortment-currentness.ts';

/*
 * Staff may select one Product or Category only if it exists, and only Catalog knows that. The question is asked as
 * the staff person who runs the Rule command, so Catalog applies that person's own rights.
 */

const catalogAppId = 'catalog';
const selectorReads = {
  category: {
    declarationKey: 'commerce.catalog.assortment-category-existence-v1.read',
    entrypointKey: 'commerce.catalog.api.assortment-category-existence-v1',
  },
  product: {
    declarationKey: 'commerce.catalog.assortment-product-classification-batch-v1.read',
    entrypointKey: 'commerce.catalog.api.assortment-product-classification-batch-v1',
  },
} as const;

/** The check runs inside the Action transaction, which holds a connection and Core's access fence while it waits. */
const ownerAnswerDeadline = Duration.seconds(3);

export const assortmentSelectorOwnerRequirements = ['create-rule', 'create-rule-revision'].flatMap((action) =>
  Object.entries(selectorReads).map(([selector, read]) => ({
    callers: [{ kind: 'person' as const, legalEntityScope: 'tenant' as const }],
    condition: `commerce.assortment.condition.staff-${selector}-selector`,
    entrypointKey: `commerce.assortment.${action}`,
    evidence: [read.declarationKey],
    key: `commerce.assortment.requirement.${action}-selected-${selector}`,
    provider: { entrypointKey: read.entrypointKey, moduleId: 'commerce.catalog', schemaVersion: '1' },
  })),
);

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

/** An answer about another record or Tenant proves nothing; only an explicit absence refuses the selector. */
const verdictOf = (
  asked: Readonly<{ readonly targetId: string; readonly tenantId: string }>,
  answered: Readonly<{ readonly resourceId: string; readonly tenantId: string }>,
  status: string,
): OwnerAuthorizationDecision => {
  if (answered.resourceId !== asked.targetId || answered.tenantId !== asked.tenantId) {
    return 'unavailable';
  }
  return status === 'NOT_FOUND' ? 'denied' : 'allowed';
};

const categoryVerdict = Effect.fn('AssortmentSelectorOwnerCurrentness.category')(function* categoryVerdict(
  crypto: SecureRandom.SecureRandom['Service'],
  scope: OperationalScope,
  targetId: string,
) {
  const request = yield* Schema.decodeUnknownEffect(AssortmentCategoryExistenceV1RequestSchema)({
    categoryId: targetId,
  });
  const catalog = yield* catalogClient(AssortmentCategoryExistenceV1Api, scope, crypto);
  const { categoryRef, status } = yield* catalog.assortmentCategoryExistenceV1.execute({ payload: request });
  return verdictOf({ targetId, tenantId: scope.tenantId }, categoryRef, status);
});

const productVerdict = Effect.fn('AssortmentSelectorOwnerCurrentness.product')(function* productVerdict(
  crypto: SecureRandom.SecureRandom['Service'],
  scope: OperationalScope,
  at: DateTime.Utc,
  targetId: string,
) {
  const request = yield* Schema.decodeUnknownEffect(AssortmentProductClassificationBatchV1RequestSchema)({
    request: { effectiveAt: DateTime.formatIso(at), operation: 'OBSERVE', productIds: [targetId] },
  });
  const catalog = yield* catalogClient(AssortmentProductClassificationBatchV1Api, scope, crypto);
  const answer = yield* catalog.assortmentProductClassificationBatchV1.execute({ payload: request });
  const product = answer.operation === 'OBSERVE' ? answer.observation.products[0] : undefined;
  // A Product Catalog cannot classify still exists.
  return product === undefined
    ? ('unavailable' as const)
    : verdictOf({ targetId, tenantId: scope.tenantId }, product.productRef, product.status);
});

const refusedByCatalog = Schema.is(
  Schema.Union([
    AssortmentCategoryExistenceV1ForbiddenProblemSchema,
    AssortmentProductClassificationBatchV1ForbiddenProblemSchema,
  ]),
);

export const checkAssortmentSelectorOwnerCurrentness = (
  crypto: SecureRandom.SecureRandom['Service'],
  scope: OperationalScope,
  at: DateTime.Utc,
  { kind, targetId }: AssortmentSelectorTarget,
): Effect.Effect<OwnerAuthorizationDecision, never, HttpClient.HttpClient> =>
  Match.value(kind).pipe(
    Match.when('CATEGORY', () => categoryVerdict(crypto, scope, targetId)),
    Match.when('PRODUCT', () => productVerdict(crypto, scope, at, targetId)),
    Match.exhaustive,
    // Catalog refusing the staff person is a definite answer, not an outage to retry.
    Effect.catchIf(refusedByCatalog, () => Effect.succeed('denied' as const)),
    Effect.timeout(ownerAnswerDeadline),
    Effect.tapError((failure) =>
      Effect.logWarning('Assortment selector target could not be proved', { failure: failure._tag, kind }),
    ),
    Effect.orElseSucceed(() => 'unavailable' as const),
  );
