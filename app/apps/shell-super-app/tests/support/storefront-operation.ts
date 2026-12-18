import { Option, Schema } from 'effect';
import { HttpApiSchema, OpenApi } from 'effect/http-api';
import { expect } from 'effect-rstest';
import { readStorefrontEndpoints } from '../../../../packages/commerce-storefront-api-contracts/src/annotations.ts';
import { storefrontDocumentationPaths } from '../../../../packages/commerce-storefront-api-contracts/src/openapi.ts';
import { StorefrontApi } from '../../../../packages/commerce-storefront-api-contracts/src/storefront-api.ts';

const methods = ['get', 'post', 'patch', 'put', 'delete'] as const;
const statuses = new Map(
  Object.values(OpenApi.fromApi(StorefrontApi).paths).flatMap((item) =>
    methods.flatMap((method) => {
      const operation = item[method];
      return operation === undefined
        ? []
        : [[operation.operationId, Object.keys(operation.responses).map(Number)] as const];
    }),
  ),
);
const operations = readStorefrontEndpoints(StorefrontApi).endpoints.map((endpoint) => ({
  ...endpoint,
  segments: endpoint.path.split('/'),
}));

const accepts = (schema: Schema.Top, value: Schema.Json, exact: boolean) =>
  Option.isSome(
    Schema.decodeUnknownOption(Schema.make<Schema.Codec<unknown>>(schema.ast))(value, {
      onExcessProperty: exact ? 'error' : 'ignore',
    }),
  );

const matches = (declaration: Schema.Top, response: Response, body: Schema.Json | undefined) => {
  if (
    HttpApiSchema.isWithHeaders(declaration) &&
    !accepts(declaration.headers, Object.fromEntries(response.headers), false)
  ) {
    return false;
  }
  const schema = HttpApiSchema.isWithHeaders(declaration) ? declaration.schema : declaration;
  return HttpApiSchema.isNoContent(schema.ast) ? body === undefined : accepts(schema, body ?? null, true);
};

/** Every successful native storefront exchange must be complete at the first response.
 * Check the actual status, response headers and exact body against the mounted operation.
 * Keep values out of diagnostics, especially for identity and invitation routes. */
export const verifyStorefrontExchange = (request: Request, response: Response, text: string) => {
  const path = new URL(request.url).pathname.replace(/^\/commerce-storefront-api-api/u, '');
  if (
    path === storefrontDocumentationPaths.openApi ||
    path === storefrontDocumentationPaths.docs ||
    !path.startsWith('/storefront/v1/') ||
    !response.ok ||
    request.method === 'OPTIONS'
  ) {
    return;
  }
  const actual = path.split('/');
  const found = operations.filter(
    ({ method, segments }) =>
      method === request.method &&
      segments.length === actual.length &&
      segments.every((part, index) => part.startsWith(':') || part === actual[index]),
  );
  expect(found.length, 'Unique storefront operation').toBe(1);
  const [endpoint] = found;
  if (endpoint === undefined) {
    return;
  }
  const body = text === '' ? undefined : Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(text);
  expect(statuses.get(endpoint.operationId), endpoint.operationId).toContain(response.status);
  expect(response.redirected, endpoint.operationId).toBe(false);
  expect(request.headers.has('authorization'), endpoint.operationId).toBe(true);
  expect(
    endpoint.schemas.successes.some((schema) => matches(schema, response, body)),
    endpoint.operationId,
  ).toBe(true);
};
