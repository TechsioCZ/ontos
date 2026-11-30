import {
  AssortmentCategoryExistenceV1RequestSchema,
  AssortmentCategoryExistenceV1ResponseSchema,
} from '@app/catalog/api/assortment-category-existence-v1';
import {
  AssortmentProductClassificationBatchV1RequestSchema,
  AssortmentProductClassificationBatchV1ResponseSchema,
} from '@app/catalog/api/assortment-product-classification-batch-v1';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { ConfigProvider, Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

const compositionRevision = 'a'.repeat(64);
const observedAt = '2026-09-28T09:00:00.000Z';
export const delegationPath = '/shell-super-app-api/auth/delegated/gateway-context';
export const productReadPath = '/catalog-api/reads/assortment-product-classification-batch-v1';
export const categoryReadPath = '/catalog-api/reads/assortment-category-existence-v1';
export const staffAssertion = 'staff-source-assertion';

const configuration = ConfigProvider.fromEnvRecord({
  ONTOS_GATEWAY_MODULE_API_KEY: 'assortment-module-credential',
  ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
});

/** A staff principal as the Assortment process receives it: with the verified assertion it may relay. */
export const relayingScope = <Principal extends TrustedPrincipalContext>(principal: Principal): Principal =>
  trustVerifiedGatewayPrincipalContext(principal, compositionRevision, {
    assertion: Redacted.make(staffAssertion),
    audience: 'assortment',
  });

/** What Shell and Catalog answer. A test may change it between calls; every Catalog record exists unless named. */
export interface SelectorOwnerWorld {
  readonly absent?: ReadonlySet<string>;
  /** The record and Tenant the answer names, when they must differ from the ones asked. */
  readonly answersFor?: { readonly id?: string; readonly tenantId?: string };
  readonly catalog?: 'ANSWERS' | 'DOWN' | 'FORBIDDEN' | 'SILENT';
  readonly delegation?: 'ISSUES' | 'REFUSES';
  readonly tenantId: string;
  /** Products that exist but that Catalog cannot classify. */
  readonly unclassifiable?: ReadonlySet<string>;
}

const problem = (tag: string, status: number) =>
  Response.json(
    { _tag: tag, detail: 'refused', status, title: 'refused', type: 'about:blank' },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );

const productAnswer = (world: SelectorOwnerWorld, body: Schema.Json): Response => {
  const { request } = Schema.decodeUnknownSync(AssortmentProductClassificationBatchV1RequestSchema)(body);
  if (request.operation !== 'OBSERVE') {
    return problem('AssortmentProductClassificationBatchV1InvalidProblem', 400);
  }
  const products = request.productIds.map((asked) => {
    const productRef = {
      moduleId: 'commerce.catalog',
      resourceId: world.answersFor?.id ?? asked,
      resourceType: 'commerce.catalog.product',
      tenantId: world.answersFor?.tenantId ?? world.tenantId,
    };
    if (world.absent?.has(asked) === true) {
      return { productRef, status: 'NOT_FOUND' };
    }
    return world.unclassifiable?.has(asked) === true
      ? { productRef, status: 'UNAVAILABLE' }
      : { ancestries: [], directCategories: [], productRef, status: 'CLASSIFIED' };
  });
  const answer = {
    observation: {
      classification: {
        completeness: {
          observedAt,
          ownerRevision: 'assignments:1;hierarchy:1',
          scope: { declaredScopeRef: 'tenant', kind: 'SAFELY_BROADER_SCOPE', predicateRef: 'batch' },
        },
        revision: { assignments: 1, hierarchy: 1 },
        state: 'PROVEN',
      },
      effectiveAt: observedAt,
      observedAt,
      products,
    },
    operation: 'OBSERVE',
  };
  Schema.decodeUnknownSync(AssortmentProductClassificationBatchV1ResponseSchema)(answer);
  return Response.json(answer);
};

const categoryAnswer = (world: SelectorOwnerWorld, body: Schema.Json): Response => {
  const { categoryId } = Schema.decodeUnknownSync(AssortmentCategoryExistenceV1RequestSchema)(body);
  const answer = {
    categoryRef: {
      moduleId: 'commerce.catalog',
      resourceId: world.answersFor?.id ?? categoryId,
      resourceType: 'commerce.catalog.product-category',
      tenantId: world.answersFor?.tenantId ?? world.tenantId,
    },
    status: world.absent?.has(categoryId) === true ? 'NOT_FOUND' : 'EXISTS',
  };
  Schema.decodeUnknownSync(AssortmentCategoryExistenceV1ResponseSchema)(answer);
  return Response.json(answer);
};

const answerTo = (world: SelectorOwnerWorld, path: string, body: Schema.Json): Response => {
  if (path === delegationPath) {
    return world.delegation === 'REFUSES'
      ? problem('GatewayForbiddenProblem', 403)
      : Response.json({
          apiBaseUrl: '/catalog-api',
          compositionRevision,
          expiresAt: 4_000_000_000,
          token: 'destination-assertion',
        });
  }
  const forbidden = world.catalog === 'FORBIDDEN';
  if (path === productReadPath) {
    return forbidden
      ? problem('AssortmentProductClassificationBatchV1ForbiddenProblem', 403)
      : productAnswer(world, body);
  }
  if (path === categoryReadPath) {
    return forbidden ? problem('AssortmentCategoryExistenceV1ForbiddenProblem', 403) : categoryAnswer(world, body);
  }
  return new Response(null, { status: 404 });
};

export interface SelectorOwnerCall {
  readonly authorization: string | null;
  readonly body: Schema.Json;
  readonly path: string;
}

/**
 * Shell's delegation endpoint and the Catalog reads behind one fake network: only the transport is replaced, so a
 * check runs the real delegation request, client and response decoding.
 */
export const selectorOwnerNetwork = (world: () => SelectorOwnerWorld) => {
  const calls: SelectorOwnerCall[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    const body = Schema.decodeUnknownSync(Schema.Json)(await request.json());
    calls.push({ authorization: request.headers.get('authorization'), body, path: pathname });
    const facts = world();
    if (pathname !== delegationPath && facts.catalog === 'SILENT') {
      return await Promise.withResolvers<Response>().promise;
    }
    if (pathname !== delegationPath && facts.catalog === 'DOWN') {
      return Response.error();
    }
    return answerTo(facts, pathname, body);
  };
  return {
    calls,
    over: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, configuration),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      ),
  };
};
