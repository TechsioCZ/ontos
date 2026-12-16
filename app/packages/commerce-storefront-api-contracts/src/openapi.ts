import { channelRouteKeys, channelRouteOwnerAttempts, routingOwnerAttempts } from './deployment.ts';
import { Context, Effect, Layer, Option, Record } from 'effect';
import type { Scope } from 'effect';
import { constVoid } from 'effect/Function';
import type { HttpServerRequest } from 'effect/http';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSwagger, OpenApi } from 'effect/http-api';

import { StorefrontEndpointsAnnotation, isStorefrontOperation, storefrontOpenApiAnnotations } from './annotations.ts';
import { StorefrontBearerSecurity, storefrontRequestHeaderAnnotations } from './openapi-request-headers.ts';

/*
 * The OpenAPI 3.1 document and the Swagger documentation of the Storefront API, both generated from the mounted
 * HttpApi (ADR-0037, decision 1). Only the Storefront API is documented: the edge's readiness and other platform
 * routes are left out, and the server is the mount prefix every path is called under.
 */

const openApiEndpoint = HttpApiEndpoint.get('openapi', '/storefront/v1/openapi.json');
const docsEndpoint = HttpApiEndpoint.get('docs', '/storefront/v1/docs');

/** Where the edge serves the document and the documentation, relative to its mount prefix. */
export const storefrontDocumentationPaths = { docs: docsEndpoint.path, openApi: openApiEndpoint.path } as const;

/**
 * The routes of the document and the documentation, which the edge mounts beside the Storefront API. Both are public,
 * and the document they serve excludes them: they are not operations of the Storefront API.
 */
export const StorefrontDocumentationApi = HttpApi.make('StorefrontDocumentationApi').add(
  HttpApiGroup.make('storefront-documentation').add(openApiEndpoint, docsEndpoint).annotate(OpenApi.Exclude, true),
);

type OpenApiDocument = ReturnType<typeof OpenApi.fromApi>;

/** A mounted group as documented: each endpoint carries its stated facts as its description and extensions. */
const operationBudgets = new Map<string, number>(
  channelRouteKeys.map((key) => [
    key,
    key === 'pages.read' ? routingOwnerAttempts(true) : channelRouteOwnerAttempts(key),
  ]),
);
const documentedGroup = (group: HttpApiGroup.Top): HttpApiGroup.Top => {
  const stated = Context.getOption(group.annotations, StorefrontEndpointsAnnotation);
  const endpoints = Object.values(group.endpoints).map((endpoint) =>
    stated.pipe(
      Option.flatMap((byName) => Record.get(byName, endpoint.identifier)),
      Option.match({
        onNone: () => endpoint,
        onSome: (annotations) =>
          endpoint
            .annotateMerge(
              storefrontOpenApiAnnotations(
                annotations,
                Option.getOrThrow(
                  Option.fromNullishOr(operationBudgets.get(`${group.identifier}.${endpoint.identifier}`)),
                ),
              ),
            )
            .annotateMerge(storefrontRequestHeaderAnnotations(endpoint.method, annotations)),
      }),
      (documentedEndpoint) => documentedEndpoint.middleware(StorefrontBearerSecurity),
    ),
  );
  const [first, ...rest] = endpoints;
  return first === undefined
    ? group
    : HttpApiGroup.make(group.identifier, { topLevel: group.topLevel })
        .add(first, ...rest)
        .annotateMerge(group.annotations);
};

/**
 * The documented form of a mounted API: its Storefront API groups only, as they are mounted and with the facts of
 * every operation, under the document's title, version and server. The mounted API itself is left as it is.
 */
const documented = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
  mountPrefix: string,
) => {
  const groups = new Set<HttpApiGroup.Top>();
  HttpApi.reflect(api, {
    onEndpoint: ({ group }) => {
      groups.add(group);
    },
    onGroup: constVoid,
    predicate: isStorefrontOperation,
  });
  // An API without a Storefront group documents one empty group, so the document always has a group to list.
  const [first = HttpApiGroup.make('storefront'), ...rest] = [...groups].map(documentedGroup);
  return HttpApi.make('StorefrontApi')
    .add(first, ...rest)
    .annotateMerge(
      OpenApi.annotations({
        description:
          'The REST API a storefront backend calls. Every request carries a Bearer token of the storefront and its Channel; the facts HTTP has no place for are the x-ontos-* extensions of each operation.',
        servers: [{ description: 'The mount prefix of the Storefront API', url: mountPrefix }],
        title: 'OntOS Storefront API',
        version: '1',
      }),
    );
};

/** The OpenAPI 3.1 document of the Storefront API of a mounted API. */
export const storefrontOpenApiDocument = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
  mountPrefix: string,
): OpenApiDocument => OpenApi.fromApi(documented(api, mountPrefix));

/** The answers of the documentation routes, built once per runtime. */
export class StorefrontDocumentation extends Context.Service<
  StorefrontDocumentation,
  {
    readonly openApi: HttpServerResponse.HttpServerResponse;
    readonly swagger: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      HttpServerRequest.HttpServerRequest | Scope.Scope
    >;
  }
>()('@app/commerce-storefront-api-contracts/openapi/StorefrontDocumentation') {}

/**
 * A router of its own holding only the Swagger page of a documented API. The edge's router already holds the
 * documentation route, so the page's layer is built with this router in place of it.
 */
const swaggerRouterLive = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  documentedApi: HttpApi.HttpApi<Id, Groups>,
) =>
  Layer.effect(
    HttpRouter.HttpRouter,
    Effect.gen(function* swaggerRouter() {
      const router = yield* HttpRouter.make;
      yield* Layer.build(HttpApiSwagger.layer(documentedApi, { path: storefrontDocumentationPaths.docs })).pipe(
        Effect.updateService(HttpRouter.HttpRouter, () => router),
      );
      return router;
    }),
  );

/**
 * The document and the Swagger documentation of a mounted API at its mount prefix, both made once. Effect's
 * `HttpApiSwagger` renders the page from the documented API.
 */
export const storefrontDocumentationLive = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
  mountPrefix: string,
) =>
  Layer.effect(
    StorefrontDocumentation,
    Effect.gen(function* storefrontDocumentation() {
      const documentedApi = documented(api, mountPrefix);
      const swagger = yield* HttpRouter.toHttpEffect(swaggerRouterLive(documentedApi));
      return {
        openApi: HttpServerResponse.jsonUnsafe(OpenApi.fromApi(documentedApi)),
        swagger: Effect.orDie(swagger),
      };
    }),
  );

/** The answer of the OpenAPI document route. */
export const storefrontOpenApiResponse = Effect.gen(function* storefrontOpenApiResponse() {
  const { openApi } = yield* StorefrontDocumentation;
  return openApi;
});

/** The answer of the Swagger documentation route. */
export const storefrontSwaggerResponse = Effect.gen(function* storefrontSwaggerResponse() {
  const { swagger } = yield* StorefrontDocumentation;
  return yield* Effect.scoped(swagger);
});
