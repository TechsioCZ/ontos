import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  decodeOpenApiDocument,
  describeStorefrontContract,
  storefrontContractBreaks,
} from '@app/commerce-storefront-api-contracts/contract-baseline';
import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import {
  storefrontDocumentationPaths,
  storefrontOpenApiDocument,
} from '@app/commerce-storefront-api-contracts/openapi';
import { StorefrontApi } from '@app/commerce-storefront-api-contracts/storefront-api';
import { ModuleStateGateLive, TenantModuleStateService } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeGatewayPrincipalVerifierLayer } from '@app/gateway-principal-verifier/server';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { createEffectBffTestHandler } from '@modern-js/bff-effect/effect-edge';
import { ConfigProvider, Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { commerceStorefrontApiApi, commerceStorefrontApiApiContract } from '../../shared/api.ts';

const documentFile = new URL(
  '../../../../packages/commerce-storefront-api-contracts/openapi/storefront-v1.json',
  import.meta.url,
);

const generated = storefrontOpenApiDocument(commerceStorefrontApiApi, commerceStorefrontApiApiContract.apiPrefix);

const mounted = readStorefrontEndpoints(commerceStorefrontApiApi);

describe('Storefront API OpenAPI document', () => {
  it('mounts exactly the Storefront API definition, every endpoint fully annotated', () => {
    const defined = readStorefrontEndpoints(StorefrontApi);
    expect(mounted.gaps).toStrictEqual([]);
    expect(mounted.endpoints.map(({ method, operationId, path }) => ({ method, operationId, path }))).toStrictEqual(
      defined.endpoints.map(({ method, operationId, path }) => ({ method, operationId, path })),
    );
    expect(mounted.endpoints.map(({ annotations }) => annotations)).toStrictEqual(
      defined.endpoints.map(({ annotations }) => annotations),
    );
  });

  it('documents only the Storefront API under its mount prefix, with the annotations as x-ontos extensions', () => {
    expect(generated.openapi).toBe('3.1.0');
    expect(generated.servers).toMatchObject([{ url: commerceStorefrontApiApiContract.apiPrefix }]);
    const operations = Object.entries(generated.paths).flatMap(([path, item]) =>
      Object.entries(item).map(([method, operation]) => ({ method, operation, path })),
    );
    expect(operations).toHaveLength(mounted.endpoints.length);
    for (const endpoint of mounted.endpoints) {
      const path = endpoint.path.replaceAll(/:(?<name>\w+)/gu, '{$<name>}');
      const [, operation] =
        Object.entries(generated.paths[path] ?? {}).find(([method]) => method === endpoint.method.toLowerCase()) ?? [];
      expect(operation, endpoint.operationId).toMatchObject({
        operationId: endpoint.operationId,
        'x-ontos-acceptance': endpoint.annotations.acceptance,
        'x-ontos-audience': endpoint.annotations.audience,
        'x-ontos-availability': endpoint.annotations.availability,
        'x-ontos-error-codes': endpoint.annotations.errorCodes,
        'x-ontos-owner-attempt-budget': expect.any(Number),
        'x-ontos-owner-operations': endpoint.annotations.ownerOperations,
        'x-ontos-permission': endpoint.annotations.permission,
      });
    }
  });
});

/** No database, composition or key material is reachable: the documentation needs none of them. */
const unreachableDependencies = Layer.mergeAll(
  ModuleStateGateLive.pipe(
    Layer.provide(
      Layer.succeed(TenantModuleStateService, {
        getTenantModuleStates: () => Effect.die('The module state must not be read'),
        listActiveTenantModules: () => Effect.die('The module state must not be listed'),
        listTenantModuleStates: () => Effect.die('The module state must not be listed'),
      }),
    ),
  ),
  Layer.succeed(
    ActiveApplicationCompositionService,
    makeActiveApplicationCompositionService(Effect.die('The composition must not be read')),
  ),
  makeGatewayPrincipalVerifierLayer(ConfigProvider.fromUnknown({})),
  nodeCryptoLayer,
);

const { apiPrefix } = commerceStorefrontApiApiContract;

/** The platform document as far as this test reads it: the paths it lists. */
const PlatformDocumentSchema = Schema.Struct({ paths: Schema.Record(Schema.String, Schema.Struct({})) });

const startRuntime = Effect.acquireRelease(
  Effect.promise(() =>
    createEffectBffTestHandler({
      module: { default: makeCommerceStorefrontApiApiRuntime(unreachableDependencies) },
      // The platform's own document, as modern.config.ts configures it.
      openapi: { path: '/openapi.json' },
      prefix: apiPrefix,
    }),
  ),
  (resource) => Effect.promise(resource.dispose.bind(resource)),
).pipe(
  Effect.map(
    (resource) =>
      (path: string, method = 'GET') =>
        Effect.promise(() => resource.handler(new Request(`http://localhost${apiPrefix}${path}`, { method }))),
  ),
);

describe('Storefront API documentation routes', () => {
  it.live('leaves no handler for retired storefront routes', () =>
    Effect.gen(function* retiredRoutes() {
      const send = yield* startRuntime;
      for (const [method, path] of [
        ['GET', 'pages'],
        ['GET', 'homepage'],
        ['GET', 'product-details'],
        ['GET', 'articles'],
        ['GET', 'host-bindings'],
        ['GET', 'addresses'],
        ['POST', 'guest-sessions'],
      ] as const) {
        const response = yield* send(`/storefront/v1/${path}`, method);
        expect(response.status, path).toBe(404);
      }
    }),
  );

  it.live('serves the OpenAPI document without a token', () =>
    Effect.gen(function* servesDocument() {
      const send = yield* startRuntime;
      const response = yield* send(storefrontDocumentationPaths.openApi);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      const served = yield* decodeOpenApiDocument(yield* Effect.promise(() => response.json()));
      const current = yield* decodeOpenApiDocument(generated);
      expect(
        storefrontContractBreaks(describeStorefrontContract(current, '1'), describeStorefrontContract(served, '1')),
      ).toEqual([]);
    }),
  );

  it.live('serves the Swagger documentation of the same document without a token', () =>
    Effect.gen(function* servesSwagger() {
      const send = yield* startRuntime;
      const response = yield* send(storefrontDocumentationPaths.docs);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/html');
    }),
  );

  it.live('keeps the platform document of the whole edge at its configured path', () =>
    Effect.gen(function* servesPlatformDocument() {
      const send = yield* startRuntime;
      const response = yield* send('/openapi.json');
      expect(response.status).toBe(200);
      const document = yield* Schema.decodeUnknownEffect(PlatformDocumentSchema)(
        yield* Effect.promise(() => response.json()),
      );
      expect(Object.keys(document.paths)).toContain('/commerce-storefront-api/readiness');
      expect(Object.keys(document.paths)).toContain('/storefront/v1/context');
    }),
  );
});

it('preserves the approved OpenAPI including additive item URLs, headers, errors and schema constraints', () => {
  const published = readFileSync(documentFile);
  expect(createHash('sha256').update(published).digest('hex')).toBe(
    'a69db77ff71c8040df0b084d425cf0a6258eb8edc5481fc07688683a75b85d72',
  );
  const cart = '/storefront/v1/carts/current';
  expect(JSON.parse(published.toString('utf-8')).paths[cart]).toStrictEqual(generated.paths[cart]);
});
