import {
  CustomerProfileSourceRequestSchema,
  CustomerProfileSourceResponseSchema,
} from '@app/commerce-customer-context/api/customer-profile-source';
import {
  CustomerProfileSourceFactsRequestSchema,
  CustomerProfileSourceFactsResponseSchema,
} from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import {
  PriceGroupSourceAssociationsRequestSchema,
  PriceGroupSourceAssociationsResponseSchema,
} from '@app/price-group-catalog/apis/price-group-source-associations';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import {
  SymmyPriceListCodeSchema,
  SymmyPriceListCustomersFactsSchema,
} from '@app/symmy-integration/symmy-internal-contracts';
import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { SymmyClientIdempotencyKeySchema } from '../../api/symmy/contract.ts';
import { makeSymmyGovernedDispatch } from '../../api/symmy/governed-dispatch.ts';
import { SymmyPriceListCustomersBatchRequestSchema } from '../../api/symmy/price-list-customers-batch-request-contract.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const routeId = '33333333-3333-4333-8333-333333333333';
const profileId = '44444444-4444-4444-8444-444444444444';
const revision = 'a'.repeat(64);
const route = (input: { readonly operations: readonly string[]; readonly replay?: boolean }) => {
  const value = {
    allowedOwnerOperations: input.operations.map((entrypointKey) => ({
      entrypointKey,
      moduleId: entrypointKey.startsWith('pricing.') ? 'pricing.price-group-catalog' : 'commerce.customer-context',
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
  };
  if (input.replay === true) {
    Object.assign(value, { replayIdempotencyDigest: 'b'.repeat(64) });
  }
  return Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)(value);
};
const admitted = route({
  operations: [
    'commerce.customer-context.api.customer-profile-source',
    'commerce.customer-context.api.customer-profile-source-facts',
  ],
});
const priceListsRoute = route({ operations: ['pricing.price-group-catalog.api.price-group-source-associations'] });
const priceGroupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: '55555555-5555-4555-8555-555555555555',
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
};
const associations = (request: typeof PriceGroupSourceAssociationsRequestSchema.Type) =>
  Schema.decodeUnknownSync(PriceGroupSourceAssociationsResponseSchema)({
    associations:
      request.recordKey === 'VIP'
        ? [
            {
              priceGroupRef,
              sourceCorrelation: {
                issuer: 'erp',
                mappingVersion: 'v1',
                namespace: 'erp',
                recordKey: 'VIP',
                routeId,
              },
            },
          ]
        : [],
    count: request.recordKey === 'VIP' ? 1 : 0,
    limit: 2,
    offset: 0,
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
const { customers } = Schema.decodeUnknownSync(SymmyPriceListCustomersBatchRequestSchema)({
  customers: [{ customerId: 'ABRA-1' }, { customerId: 'ABRA-2' }],
});
const assertion = (audience: string) => ({
  apiBaseUrl: `/shell-super-app-api/module-api/${audience}/release/${audience}-api`,
  assertion: Redacted.make('test-assertion'),
  compositionRevision: revision,
});
const payloadSchema = Schema.Struct({
  priceListCode: Schema.String,
  priceListCustomers: SymmyPriceListCustomersBatchRequestSchema.fields.customers,
  priceListFacts: Schema.optionalKey(SymmyPriceListCustomersFactsSchema),
});

const harness = (admittedRoute: typeof SymmyRouteContextResponseSchema.Type = admitted) => {
  const paths: string[] = [];
  const admissions: (typeof payloadSchema.Type)[] = [];
  let profileReads = 0;
  const admission: SymmyIngressAdmission = {
    ...assertion('symmy-integration'),
    acquireOwnerAssertion: ({ audience }) => Effect.succeed(assertion(audience)),
    acquireRouteAssertion: () => Effect.succeed({ ...assertion('symmy-integration'), route: admittedRoute }),
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    paths.push(path);
    const body = await request.json();
    if (path.endsWith('/reads/symmy-route-context')) {
      return Response.json(Schema.encodeSync(SymmyRouteContextResponseSchema)(priceListsRoute));
    }
    if (path.endsWith('/reads/price-group-source-associations')) {
      const query = Schema.decodeUnknownSync(PriceGroupSourceAssociationsRequestSchema)(body);
      return Response.json(Schema.encodeSync(PriceGroupSourceAssociationsResponseSchema)(associations(query)));
    }
    if (path.endsWith('/reads/customer-profile-source')) {
      const query = Schema.decodeUnknownSync(CustomerProfileSourceRequestSchema.members[0])(body);
      profileReads += 1;
      return Response.json(
        profileReads === 1
          ? Schema.encodeSync(CustomerProfileSourceResponseSchema.members[1])(currentProfile(query))
          : { _tag: 'ABSENT' },
      );
    }
    if (path.endsWith('/reads/customer-profile-source-facts')) {
      const query = Schema.decodeUnknownSync(CustomerProfileSourceFactsRequestSchema)(body);
      return Response.json(
        Schema.encodeSync(CustomerProfileSourceFactsResponseSchema)(
          Schema.decodeUnknownSync(CustomerProfileSourceFactsResponseSchema)({
            items: query.profileRefs.map((profileRef) => ({
              partyRef: {
                moduleId: 'party.registry',
                resourceId: profileId,
                resourceType: 'party.registry.party',
                tenantId,
              },
              priceGroupAssignment: {
                assignmentRef: {
                  moduleId: 'commerce.customer-context',
                  resourceId: profileId,
                  resourceType: 'commerce.customer-context.customer-price-group-assignment',
                  tenantId,
                },
                effectiveFrom: '2026-01-01T00:00:00.000Z',
                priceGroupRef,
                revision: 1,
              },
              profileRef,
              recordId: 'ABRA-1',
            })),
          }),
        ),
      );
    }
    const sent = Schema.decodeUnknownSync(payloadSchema)(body);
    admissions.push(sent);
    return Response.json({
      items: sent.priceListCustomers.map(() => ({
        effects: [
          {
            effectId: '99999999-9999-4999-8999-999999999999',
            owner: 'commerce.customer-context',
            status: 'accepted_change',
          },
        ],
        itemId: '99999999-9999-4999-8999-999999999998',
      })),
    });
  };
  const dispatch = makeSymmyGovernedDispatch(Effect.succeed('transport-id'));
  const apply = (code: string) =>
    dispatch
      .apply({
        admission,
        request: {
          customers,
          idempotencyKey: Schema.decodeUnknownSync(SymmyClientIdempotencyKeySchema)('source-key'),
          priceListCode: Schema.decodeUnknownSync(SymmyPriceListCodeSchema)(code),
          route: 'priceListCustomersBatch',
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  return { admissions, apply, paths };
};

describe('public Symmy price list customer facts and replay', () => {
  it.effect('resolves the list to its price group and each customer to its current profile before admission', () =>
    Effect.gen(function* resolvesFacts() {
      const h = harness();
      expect(yield* h.apply('VIP')).toHaveLength(2);
      expect(h.admissions).toHaveLength(1);
      expect(h.admissions[0]?.priceListCode).toBe('VIP');
      expect(h.admissions[0]?.priceListFacts?.priceGroupRef).toEqual(priceGroupRef);
      expect(h.admissions[0]?.priceListFacts?.profiles).toMatchObject([
        {
          priceGroupAssignment: { priceGroupRef },
          processingKind: 'PERSONAL',
          profile: { kind: 'RETAIL', resourceId: profileId },
          profileRevision: 7,
        },
      ]);
    }),
  );

  it.effect('refuses an unknown list before reading any customer or admitting anything', () =>
    Effect.gen(function* refusesUnknownList() {
      const h = harness();
      const refused = yield* Effect.flip(h.apply('NOPE'));
      expect(refused).toMatchObject({ status: 403 });
      expect(h.admissions).toEqual([]);
      expect(h.paths.filter((path) => path.endsWith('/reads/customer-profile-source'))).toEqual([]);
    }),
  );

  it.effect('sends a replay with the list and customers alone and reads no owner', () =>
    Effect.gen(function* replays() {
      const h = harness(route({ operations: [], replay: true }));
      yield* h.apply('VIP');
      expect(h.paths).toHaveLength(1);
      expect(h.admissions[0]).not.toHaveProperty('priceListFacts');
    }),
  );
});
