import { randomUUID } from 'node:crypto';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { CustomerProfileSourcePageRequestSchema } from '../../shared/apis/customer-profile-source-page.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const authority = {
  issuer: 'actual-old-import-issuer',
  mappingRevision: 'approved-original-mapping',
  namespace: 'customer-profiles',
  recordType: 'CUSTOMER',
  route: { id: 'actual-old-import-source-route', revision: 'original-revision' },
};
const target = {
  partyRef: {
    moduleId: 'party.registry',
    resourceId: 'original-native-party',
    resourceType: 'party.registry.party',
    tenantId,
  },
  profileRef: {
    kind: 'RETAIL',
    moduleId: 'commerce.customer-context',
    resourceId: '10000000-0000-4000-8000-000000000002',
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  },
};
const request = { ...authority, limit: 1, offset: 0, targets: [target] };

it.effect('bounds exact profile/Party subset with no lossy paging, search or address side-read', () =>
  Effect.gen(function* boundedTargets() {
    const decoded = yield* Schema.decodeUnknownEffect(CustomerProfileSourcePageRequestSchema)(request);
    expect(yield* Schema.encodeEffect(CustomerProfileSourcePageRequestSchema)(decoded)).toEqual(request);
    for (const invalid of [
      { ...request, targets: [] },
      { ...request, limit: 2, targets: [target, target] },
      {
        ...request,
        limit: 100,
        targets: Array.from({ length: 101 }, () => ({
          ...target,
          profileRef: { ...target.profileRef, resourceId: randomUUID() },
        })),
      },
      { ...request, limit: 2 },
      { ...request, offset: 1 },
      { ...request, search: { terms: [{ partyIds: [], term: 'unrelated' }] } },
      { ...request, includeSourceAddresses: true },
      {
        ...request,
        targets: [{ ...target, partyRef: { ...target.partyRef, tenantId: '20000000-0000-4000-8000-000000000001' } }],
      },
    ]) {
      expect(Schema.is(CustomerProfileSourcePageRequestSchema)(invalid)).toBe(false);
    }
  }),
);
it.effect('leaves the ordinary source page contract unchanged when exact targets are absent', () =>
  Effect.gen(function* sourceDefaults() {
    const original = {
      ...authority,
      includeSourceAddresses: true,
      limit: 25,
      offset: 50,
      search: { terms: [{ partyIds: ['original-native-party'], term: 'original-erp-key' }] },
    };
    const decoded = yield* Schema.decodeUnknownEffect(CustomerProfileSourcePageRequestSchema)(original);
    expect(yield* Schema.encodeEffect(CustomerProfileSourcePageRequestSchema)(decoded)).toEqual(original);
    expect(decoded.targets).toBeUndefined();
  }),
);
