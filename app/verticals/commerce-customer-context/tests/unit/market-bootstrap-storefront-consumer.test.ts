import {
  MarketBootstrapContextApi,
  MarketBootstrapContextRequestSchema,
  marketBootstrapContextProblems,
} from '@app/commerce-customer-context-contracts/market-bootstrap-context';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  MarketBootstrapResolutionApi,
  MarketBootstrapResolutionAuthenticationProblemSchema,
  MarketBootstrapResolutionForbiddenProblemSchema,
  MarketBootstrapResolutionInternalProblemSchema,
  MarketBootstrapResolutionInvalidProblemSchema,
  MarketBootstrapResolutionNotFoundProblemSchema,
  MarketBootstrapResolutionPolicyConflictProblemSchema,
  MarketBootstrapResolutionPolicyProblemSchema,
  MarketBootstrapResolutionRequestSchema,
  MarketBootstrapResolutionUnavailableProblemSchema,
} from '../../shared/apis/market-bootstrap-resolution.ts';
import { marketBootstrapResolutionRead } from '../../src/api/market-bootstrap-resolution.read.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const sellerRef = {
  moduleId: 'core.identity' as const,
  resourceId: '22222222-2222-4222-8222-222222222222',
  resourceType: 'core.identity.legal-entity' as const,
  tenantId,
};

it('admits only the Storefront API edge acting for a storefront workload', () => {
  expect(marketBootstrapResolutionRead.descriptor.accessActor).toStrictEqual({
    callers: ['commerce-storefront-api'],
    reason: expect.any(String),
    subject: 'rights',
    subjectWorkloads: ['commerce.storefront-client'],
  });
});

it.effect('accepts every request of the published consumer view on the owner endpoint', () =>
  Effect.gen(function* viewRequestIsOwnerRequest() {
    const request = yield* Schema.decodeUnknownEffect(MarketBootstrapContextRequestSchema)({
      channel: 'B2C',
      explicitSelection: {
        marketRef: {
          moduleId: 'commerce.market-catalog',
          resourceId: 'market-1',
          resourceType: 'commerce.market-catalog.market',
          tenantId,
        },
        sellingLegalEntityRef: sellerRef,
      },
      sellingLegalEntityRestriction: sellerRef,
      storefrontRef: { appId: 'shop-cz', tenantId },
    });
    const owned = yield* Schema.decodeUnknownEffect(MarketBootstrapResolutionRequestSchema)(request, {
      onExcessProperty: 'error',
    });
    expect(owned.storefrontRef.appId).toBe('shop-cz');
  }),
);

const declaredProblems = [
  ['MarketBootstrapResolutionInvalidProblem', 400, MarketBootstrapResolutionInvalidProblemSchema],
  ['MarketBootstrapResolutionAuthenticationProblem', 401, MarketBootstrapResolutionAuthenticationProblemSchema],
  ['MarketBootstrapResolutionForbiddenProblem', 403, MarketBootstrapResolutionForbiddenProblemSchema],
  ['MarketBootstrapResolutionNotFoundProblem', 404, MarketBootstrapResolutionNotFoundProblemSchema],
  ['MarketBootstrapResolutionPolicyConflictProblem', 409, MarketBootstrapResolutionPolicyConflictProblemSchema],
  ['MarketBootstrapResolutionPolicyProblem', 422, MarketBootstrapResolutionPolicyProblemSchema],
  ['MarketBootstrapResolutionUnavailableProblem', 503, MarketBootstrapResolutionUnavailableProblemSchema],
  ['MarketBootstrapResolutionInternalProblem', 500, MarketBootstrapResolutionInternalProblemSchema],
] as const;

it('keeps the view bound to the owner path and every declared owner problem', () => {
  expect(MarketBootstrapContextApi.groups.marketBootstrapResolution.endpoints.execute.path).toBe(
    MarketBootstrapResolutionApi.groups.marketBootstrapResolution.endpoints.execute.path,
  );
  expect(marketBootstrapContextProblems).toHaveLength(declaredProblems.length);
  for (const [_tag, status, ownerSchema] of declaredProblems) {
    const body = { _tag, detail: 'detail', status, title: 'title', type: 'https://ontos.dev/problems/test' };
    const answer = status === 503 ? { ...body, retryable: true } : body;
    expect(Schema.is(ownerSchema)(answer), _tag).toBe(true);
    expect(Schema.is(Schema.Union(marketBootstrapContextProblems))(answer), _tag).toBe(true);
  }
});
