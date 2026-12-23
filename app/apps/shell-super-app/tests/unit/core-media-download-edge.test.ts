import { Schema, SchemaAST } from 'effect';
import { expect, it } from 'effect-rstest';

import { ShellAuthenticationApi } from '../../shared/browser-api.ts';

/*
 * The Core Media byte-delivery edge of the Shell (#1443, #1436, design-review M9): one hand-written streaming route
 * that takes only an asset id, no payload and no storage value, and carries no JSON route of the governed download
 * Read. The runtime behavior (a fresh decision per request, abort on corruption, finish-after-revoke) is proven in
 * core-runtime against real PostgreSQL and SpiceDB; here only the endpoint contract is checked.
 */

const { coreMediaDownload: group } = ShellAuthenticationApi.groups;
const { downloadAsset: endpoint } = group.endpoints;

const statusOf = (schema: Schema.Top): number => Number(Schema.resolveAnnotationsKey(schema)?.httpApiStatus);

it('publishes exactly one download endpoint: a GET by asset id with no payload and a streamed byte body', () => {
  expect(Object.keys(group.endpoints)).toEqual(['downloadAsset']);
  expect(endpoint.method).toBe('GET');
  expect(endpoint.path).toBe('/core/media/assets/:mediaAssetId/content');
  // The asset id is the only input: no tenant, no storage key, no URL, no range or version parameter.
  const { params } = endpoint;
  expect(params !== undefined && SchemaAST.isObjects(params.ast)).toBe(true);
  expect(
    params !== undefined && SchemaAST.isObjects(params.ast)
      ? params.ast.propertySignatures.map(({ name }) => name)
      : [],
  ).toEqual(['mediaAssetId']);
  expect(endpoint.payload.size).toBe(0);
  expect(endpoint.query).toBeUndefined();
  expect(Schema.is(endpoint.params ?? Schema.Never)({ mediaAssetId: 'not-a-uuid' })).toBe(false);
  expect(Schema.is(endpoint.params ?? Schema.Never)({ mediaAssetId: '11111111-1111-4111-8111-111111111111' })).toBe(
    true,
  );
  const [success] = [...endpoint.success];
  expect(success?.ast && SchemaAST.isDeclaration(success.ast)).toBe(true);
  expect([...endpoint.success]).toHaveLength(1);
});

it('keeps every failure a distinct, redacted Problem Details status: none of the 301, 302, 206, 304 transports', () => {
  const statuses = [...endpoint.error].map(statusOf).toSorted((left, right) => left - right);
  expect(statuses).toEqual([400, 401, 403, 404, 409, 410, 422, 428, 429, 500, 503]);
  for (const forbidden of [206, 301, 302, 303, 307, 308, 304]) {
    expect(statuses).not.toContain(forbidden);
  }
});
