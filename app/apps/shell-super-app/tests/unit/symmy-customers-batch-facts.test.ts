import {
  CustomerProfileSourceRequestSchema,
  CustomerProfileSourceResponseSchema,
} from '@app/commerce-customer-context/api/customer-profile-source';
import { CustomerProfileSourceFactsResponseSchema } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import { SourceContactPointsResponseSchema } from '@app/party-registry/apis/source-contact-points';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { SymmyCustomerRowsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { readSymmyCustomerFacts } from '../../api/symmy/customers-batch-facts.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const routeId = '33333333-3333-4333-8333-333333333333';
const profileId = '44444444-4444-4444-8444-444444444444';
const reads = [
  'commerce.customer-context.api.customer-profile-source',
  'commerce.customer-context.api.customer-profile-source-facts',
  'party.registry.api.source-contact-points',
  'commerce.customer-context.api.saved-address-source-bindings',
];
const routeScope = Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)({
  allowedOwnerOperations: reads.map((entrypointKey) => ({
    entrypointKey,
    moduleId: entrypointKey.startsWith('party.') ? 'party.registry' : 'commerce.customer-context',
    schemaVersion: '1',
  })),
  issuerId: 'erp',
  legalEntityId,
  mappingVersion: 'v1',
  routeId,
  routeRevision: 'r1',
  sourceEntityKind: 'CUSTOMER',
  sourceMappingVersion: 'v1',
  sourceNamespace: 'erp',
  sourceRouteId: routeId,
  sourceRouteRevision: 'r1',
  tenantId,
});
/** The first customer has a current profile, the second none. */
const currentProfile = (request: (typeof CustomerProfileSourceRequestSchema.members)[0]['Type']) =>
  Schema.decodeUnknownSync(CustomerProfileSourceResponseSchema.members[1])({
    _tag: 'CURRENT',
    item: {
      icoAuthority: 'PERSONAL',
      partyRef: { moduleId: 'party.registry', resourceId: profileId, resourceType: 'party.registry.party', tenantId },
      partySourceReference: {
        occurrenceId: 'party-occurrence',
        recordId: request.recordId,
        source: { issuer: 'erp', namespace: 'erp', recordType: 'CUSTOMER', routeRef: routeId },
      },
      profile: {
        profileRef: {
          kind: 'RETAIL',
          moduleId: 'commerce.customer-context',
          resourceId: profileId,
          resourceType: 'commerce.customer-context.retail-customer-profile',
          tenantId,
        },
        revision: 7,
        state: 'ACTIVE',
        subject: {
          kind: 'RETAIL',
          partyRef: {
            moduleId: 'party.registry',
            resourceId: profileId,
            resourceType: 'party.registry.party',
            tenantId,
          },
          sellingLegalEntityRef: {
            moduleId: 'core.identity',
            resourceId: legalEntityId,
            resourceType: 'core.identity.legal-entity',
            tenantId,
          },
        },
      },
      source: {
        effectId: 'profile-effect',
        issuer: request.issuer,
        mappingRevision: request.mappingRevision,
        namespace: request.namespace,
        occurrenceId: 'customer-occurrence',
        order: 1,
        recordId: request.recordId,
        recordType: request.recordType,
        revision: 'customer-record-1',
        route: request.route,
      },
    },
  });
const assertion = (audience: string) => ({
  apiBaseUrl: `/shell-super-app-api/module-api/${audience}/release/${audience}-api`,
  assertion: Redacted.make('test-assertion'),
  compositionRevision: 'a'.repeat(64),
});
const admission: SymmyIngressAdmission = {
  ...assertion('symmy-integration'),
  acquireOwnerAssertion: ({ audience }) => Effect.succeed(assertion(audience)),
  acquireRouteAssertion: () => Effect.succeed({ ...assertion('symmy-integration'), route: routeScope }),
};
const partyRef = {
  moduleId: 'party.registry',
  resourceId: profileId,
  resourceType: 'party.registry.party',
  tenantId,
};
const rows = Schema.decodeUnknownSync(SymmyCustomerRowsSchema)([
  {
    addresses: [],
    contacts: [],
    customerId: 'ABRA-1',
    firstName: 'Jana',
    kind: 'PERSON',
    lastName: 'Nováková',
    officialIdentifiers: [],
  },
]);

const factsWhenOwnerStates = (icoSetBySource: boolean, ownsTaxIdentifier: boolean) => {
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const body = await request.json();
    if (path.endsWith('/reads/customer-profile-source')) {
      const query = Schema.decodeUnknownSync(CustomerProfileSourceRequestSchema.members[0])(body);
      return Response.json(Schema.encodeSync(CustomerProfileSourceResponseSchema.members[1])(currentProfile(query)));
    }
    if (path.endsWith('/reads/customer-profile-source-facts')) {
      const items = [
        {
          ico: '27082440',
          icoRevision: 2,
          partyRef,
          profileRef: {
            kind: 'RETAIL',
            moduleId: 'commerce.customer-context',
            resourceId: profileId,
            resourceType: 'commerce.customer-context.retail-customer-profile',
            tenantId,
          },
          recordId: 'ABRA-1',
        },
      ];
      return Response.json(
        Schema.encodeSync(CustomerProfileSourceFactsResponseSchema)(
          Schema.decodeUnknownSync(CustomerProfileSourceFactsResponseSchema)({
            items: icoSetBySource ? items.map((item) => ({ ...item, icoSetBySource })) : items,
          }),
        ),
      );
    }
    if (path.endsWith('/reads/source-contact-points')) {
      return Response.json(
        Schema.encodeSync(SourceContactPointsResponseSchema)(
          Schema.decodeUnknownSync(SourceContactPointsResponseSchema)({
            contactPoints: [],
            outcome: 'AVAILABLE',
            ownsTaxIdentifier,
            partyRef,
          }),
        ),
      );
    }
    return Response.json({ _tag: 'AVAILABLE', addresses: [] });
  };
  return readSymmyCustomerFacts({ admission, routeScope, rows }, Effect.succeed('transport-id')).pipe(
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.map(({ customers }) => customers[0]),
  );
};

describe('public Symmy customer facts: what the source may end', () => {
  it.effect('states an ICO and a tax identifier only as ones the source set itself', () =>
    Effect.gen(function* ownedIdentifiers() {
      const own = yield* factsWhenOwnerStates(true, true);
      expect(own?.ico).toBe('27082440');
      expect(own?.icoRevision).toBe(2);
      expect(own?.ownsTaxIdentifier).toBe(true);
      const foreign = yield* factsWhenOwnerStates(false, false);
      expect(foreign?.ico).toBeUndefined();
      expect(foreign?.ownsTaxIdentifier).toBe(false);
    }),
  );
});
