import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ModuleOperationRouteSchema } from '@app/core-runtime/sdk';
import { coreOperations } from '@app/core-runtime/sdk/core';

import { ShellAuthenticationApi } from '../../shared/browser-api.ts';

const { coreHostedOperations: group } = ShellAuthenticationApi.groups;
const { assetCurrent: endpoint } = group.endpoints;
const coreOperationRequest = Schema.toEncoded(coreOperations.assetCurrent.request);
const verticalRef = {
  moduleId: 'commerce.catalog',
  resourceId: '11111111-1111-4111-8111-111111111111',
  resourceType: 'commerce.catalog.product',
  tenantId: '22222222-2222-4222-8222-222222222222',
};

const statusOf = (schema: Schema.Top): number => Number(Schema.resolveAnnotationsKey(schema)?.httpApiStatus);

it('publishes exactly one endpoint, at the very path of the operation reference, with the operation schemas', () => {
  expect(Object.keys(group.endpoints)).toEqual(['assetCurrent']);
  expect(endpoint.method).toBe('POST');
  expect(Schema.is(ModuleOperationRouteSchema)(coreOperations.assetCurrent.route)).toBe(true);
  expect(Schema.is(Schema.Struct({ path: Schema.Literal(endpoint.path) }))(coreOperations.assetCurrent.route)).toBe(
    true,
  );
  // Only owner-qualified Core Media refs in a non-empty set: a vertical's ref or an empty set never decodes.
  expect(Schema.is(coreOperationRequest)({ mediaAssetRefs: [] })).toBe(false);
  expect(Schema.is(coreOperationRequest)({ mediaAssetRefs: [verticalRef] })).toBe(false);
});

it('answers only the sanitized governed-read problem statuses, with no redirect or partial transport', () => {
  const statuses = [...endpoint.error].map(statusOf).toSorted((left, right) => left - right);
  expect(statuses).toEqual([400, 401, 403, 404, 409, 422, 500, 503]);
});
