import { Context, Layer, Option, Record } from 'effect';
import { constVoid } from 'effect/Function';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { HttpApi, HttpApiGroup, HttpApiSwagger, OpenApi } from 'effect/http-api';

import { StorefrontEndpointsAnnotation, isStorefrontOperation, storefrontOpenApiAnnotations } from './annotations.ts';

/*
 * The OpenAPI 3.1 document and the Swagger documentation of the Storefront API, both generated from the mounted
 * HttpApi (ADR-0037, decision 1). Only the Storefront API is documented: the edge's readiness and other platform
 * routes are left out, and the server is the mount prefix every path is called under.
 */

/** Where the edge serves the document and the documentation, relative to its mount prefix. */
export const storefrontDocumentationPaths = {
  docs: '/storefront/v1/docs',
  openApi: '/storefront/v1/openapi.json',
} as const;

type OpenApiDocument = ReturnType<typeof OpenApi.fromApi>;

/** A mounted group as documented: each endpoint carries its stated facts as its description and extensions. */
const documentedGroup = (group: HttpApiGroup.Top): HttpApiGroup.Top => {
  const stated = Context.getOption(group.annotations, StorefrontEndpointsAnnotation);
  const endpoints = Object.values(group.endpoints).map((endpoint) =>
    stated.pipe(
      Option.flatMap((byName) => Record.get(byName, endpoint.identifier)),
      Option.match({
        onNone: () => endpoint,
        onSome: (annotations) => endpoint.annotateMerge(storefrontOpenApiAnnotations(annotations)),
      }),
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

/** Serves the OpenAPI document and the Swagger documentation of the Storefront API; both are public. */
export const storefrontDocumentationLayer = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
  mountPrefix: string,
) =>
  Layer.mergeAll(
    HttpRouter.add(
      'GET',
      storefrontDocumentationPaths.openApi,
      HttpServerResponse.jsonUnsafe(storefrontOpenApiDocument(api, mountPrefix)),
    ),
    HttpApiSwagger.layer(documented(api, mountPrefix), { path: storefrontDocumentationPaths.docs }),
  );
