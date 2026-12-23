import { Schema, SchemaAST } from 'effect';
import { expect, it } from 'effect-rstest';

import { ShellAuthenticationApi } from '../../shared/browser-api.ts';

/*
 * The Core Media byte-INGRESS edge of the Shell (#1433, #1430): one hand-written streaming route that takes only an
 * asset id and the raw body, declares no payload schema (so no framework buffering, cap or content-type
 * negotiation), and has no JSON route of the byte-source Read. The runtime behavior (principal binding, replay,
 * conflict, uncertain ends, confirm) is proven in core-runtime against real PostgreSQL, the provider double and the
 * S3-compatible emulator; here only the endpoint contract is checked.
 */

const { coreMediaUpload: group } = ShellAuthenticationApi.groups;
const { uploadAssetBytes: endpoint } = group.endpoints;

const statusOf = (schema: Schema.Top): number => Number(Schema.resolveAnnotationsKey(schema)?.httpApiStatus);

it('publishes exactly one upload endpoint: a PUT by asset id with no declared payload', () => {
  expect(Object.keys(group.endpoints)).toEqual(['uploadAssetBytes']);
  expect(endpoint.method).toBe('PUT');
  expect(endpoint.path).toBe('/core/media/assets/:mediaAssetId/bytes');
  const { params } = endpoint;
  expect(params !== undefined && SchemaAST.isObjects(params.ast)).toBe(true);
  expect(
    params !== undefined && SchemaAST.isObjects(params.ast)
      ? params.ast.propertySignatures.map(({ name }) => name)
      : [],
  ).toEqual(['mediaAssetId']);
  // The handler reads the request stream itself: nothing declared here can buffer, cap or negotiate the body.
  expect(endpoint.payload.size).toBe(0);
  expect(endpoint.query).toBeUndefined();
  expect(Schema.is(endpoint.params ?? Schema.Never)({ mediaAssetId: 'not-a-uuid' })).toBe(false);
  expect(Schema.is(endpoint.params ?? Schema.Never)({ mediaAssetId: '11111111-1111-4111-8111-111111111111' })).toBe(
    true,
  );
});

it('answers success only as the ready identity and carries no storage value', () => {
  const [success] = [...endpoint.success];
  expect(success).toBeDefined();
  const decode = Schema.decodeUnknownSync(Schema.toType(Schema.Union([success ?? Schema.Never])));
  const ready = {
    byteSize: 3,
    contentSha256: 'a'.repeat(64),
    mediaAssetRef: {
      moduleId: 'core.media',
      resourceId: '11111111-1111-4111-8111-111111111111',
      resourceType: 'core.media.asset',
      tenantId: '22222222-2222-4222-8222-222222222222',
    },
    processingStatus: 'ready',
  };
  expect(decode(ready)).toEqual(ready);
  for (const status of ['uploaded', 'scanning', 'failed']) {
    expect(() => decode({ ...ready, processingStatus: status })).toThrow(Schema.SchemaError);
  }
  expect([...endpoint.success]).toHaveLength(1);
});

it('keeps every failure a distinct, redacted Problem Details status, with 410 for disposed content and 411 for a body of unstated length', () => {
  const statuses = [...endpoint.error].map(statusOf).toSorted((left, right) => left - right);
  expect(statuses).toEqual([400, 401, 403, 404, 409, 410, 411, 422, 428, 429, 500, 503]);
  for (const forbidden of [206, 301, 302, 303, 307, 308, 304, 413]) {
    expect(statuses).not.toContain(forbidden);
  }
});
