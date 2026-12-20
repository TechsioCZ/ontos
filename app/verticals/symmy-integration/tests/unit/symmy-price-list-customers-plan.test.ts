import { createHash } from 'node:crypto';

import { DateTime, Effect, Option, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyGroupCustomerRowsSchema } from '../../shared/domain/symmy-customer-group-batch.ts';
import { SymmyPartyCommerceIntentSchema } from '../../shared/domain/symmy-party-commerce-intents.ts';
import { SymmyPriceListCustomersFactsSchema } from '../../shared/domain/symmy-price-list-customers.ts';
import {
  buildSymmyPriceListCustomersPlan,
  priceGroupAssignmentOperations,
} from '../../src/persistence/symmy-price-list-customers-plan.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const routeId = '22222222-2222-4222-8222-222222222222';
const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));
const authority = { mappingRevision: 'm1', routeId, routeRevision: 'r1' };
const receivedAt = DateTime.makeUnsafe('2026-03-01T10:00:00.000Z');
const template = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
  items: [
    {
      effects: [
        { effectKey: 'retail', operation: priceGroupAssignmentOperations.retail },
        { effectKey: 'counterparty', operation: priceGroupAssignmentOperations.counterparty },
      ],
      itemKey: 'customer',
      source: { entityKind: 'CUSTOMER', issuerId: 'erp', sourceNamespace: 'erp', sourceRecordId: 'enrollment' },
    },
  ],
});
const rows = Schema.decodeUnknownSync(SymmyGroupCustomerRowsSchema)([
  { customerId: 'ABRA-1' },
  { customerId: 'ABRA-2' },
  { customerId: 'ABRA-3' },
]);
const profileRef = <Kind extends 'COUNTERPARTY' | 'RETAIL'>(kind: Kind, resourceId: string) => ({
  kind,
  moduleId: 'commerce.customer-context',
  resourceId,
  resourceType:
    kind === 'RETAIL'
      ? 'commerce.customer-context.retail-customer-profile'
      : 'commerce.customer-context.counterparty-purchasing-profile',
  tenantId,
});
const record = (recordId: string) => ({
  issuer: 'erp',
  mappingRevision: 'm1',
  namespace: 'erp',
  recordId,
  recordType: 'CUSTOMER',
  route: { id: routeId, revision: 'r1' },
});
const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'party.registry.counterparty',
  tenantId,
};

const priceGroupRef = () => ({
  moduleId: 'pricing.price-group-catalog',
  resourceId: '55555555-5555-4555-8555-555555555555',
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
});

const build = (input: { readonly facts?: unknown; readonly idempotencyKey?: string }) =>
  buildSymmyPriceListCustomersPlan({
    authority,
    digest,
    facts:
      input.facts === undefined ? undefined : Schema.decodeUnknownSync(SymmyPriceListCustomersFactsSchema)(input.facts),
    idempotencyKey: input.idempotencyKey ?? 'run-1',
    receivedAt,
    rows,
    template,
  });

const facts = Effect.gen(function* makeFacts() {
  const planned = yield* build({
    facts: { priceGroupRef: priceGroupRef(), profiles: [] },
  });
  assert(Option.isSome(planned));
  const [first, second] = planned.value.items;
  assert(first !== undefined && second !== undefined);
  return {
    priceGroupRef: priceGroupRef(),
    profiles: [
      {
        ...record(first.source.sourceRecordId),
        processingKind: 'PERSONAL' as const,
        profile: profileRef('RETAIL', '44444444-4444-4444-8444-444444444441'),
        profileRevision: 3,
      },
      {
        ...record(second.source.sourceRecordId),
        counterpartyRef,
        processingKind: 'ORG_BUSINESS_REFERENCE' as const,
        profile: profileRef('COUNTERPARTY', '44444444-4444-4444-8444-444444444442'),
        profileRevision: 1,
      },
    ],
  };
});

const heldAssignment = {
  assignmentRef: {
    moduleId: 'commerce.customer-context',
    resourceId: '66666666-6666-4666-8666-666666666666',
    resourceType: 'commerce.customer-context.customer-price-group-assignment',
    tenantId,
  },
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  priceGroupRef: priceGroupRef(),
  revision: 1,
};
type HeldAssignment = typeof heldAssignment & { readonly effectiveTo?: string };

describe('Symmy price list customers plan', () => {
  it.effect('plans one assignment per customer with a profile and refuses the others alone', () =>
    Effect.gen(function* plansAssignments() {
      const planned = yield* build({ facts: yield* facts });
      assert(Option.isSome(planned));
      const [retail, organization, unknown] = planned.value.items;
      expect(retail?.effects).toHaveLength(1);
      expect(retail?.effects[0]?.operation).toEqual(priceGroupAssignmentOperations.retail);
      expect(retail?.effects[0]?.intent).toMatchObject({
        payload: {
          expectedProfileRevision: 3,
          priceGroupRef: priceGroupRef(),
          source: {
            occurrenceId: retail?.sourceOccurrenceId,
            recordId: retail?.source.sourceRecordId,
            recordType: 'CUSTOMER',
            route: { id: routeId, revision: 'r1' },
          },
        },
      });
      // The owner starts the assignment at its own recording time.
      expect(retail?.effects[0]?.intent).not.toHaveProperty('payload.effectiveFrom');
      expect(organization?.effects[0]?.intent).toMatchObject({
        authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' },
        payload: { counterpartyRef, processingKind: 'ORGANIZATION_BUSINESS' },
      });
      expect(organization?.effects[0]?.intent).not.toHaveProperty('payload.reason');
      expect(unknown?.effects).toEqual([]);
      expect(unknown?.unsupportedBranches).toEqual([{ branchKey: 'customer', kind: 'CustomerHint' }]);
    }),
  );

  it.effect('assigns nothing to a customer that already holds the list with no end', () =>
    Effect.gen(function* keepsAssignment() {
      const known = yield* facts;
      const held = (priceGroupAssignment: HeldAssignment) => ({
        ...known,
        profiles: known.profiles.map((profile) => ({ ...profile, priceGroupAssignment })),
      });
      const same = yield* build({ facts: held(heldAssignment) });
      assert(Option.isSome(same));
      for (const item of same.value.items.slice(0, 2)) {
        expect(Schema.is(SymmyPartyCommerceIntentSchema)(item.effects[0]?.intent)).toBe(true);
        expect(item.effects[0]?.intent).toHaveProperty('status', 'accepted_no_change');
        // The assignment it was compared with is read again before the item says it is unchanged.
        expect(item.effects[0]?.intent).toHaveProperty('keptAssignment.priceGroupRef', priceGroupRef());
        expect(item.effects[0]?.originalTarget).toBeUndefined();
      }
      // An assignment that ends, or one of another list, is assigned again.
      const ending = yield* build({ facts: held({ ...heldAssignment, effectiveTo: '2026-12-31T00:00:00.000Z' }) });
      const other = yield* build({
        facts: held({
          ...heldAssignment,
          priceGroupRef: { ...priceGroupRef(), resourceId: '77777777-7777-4777-8777-777777777777' },
        }),
      });
      for (const planned of [ending, other]) {
        assert(Option.isSome(planned));
        expect(planned.value.items[0]?.effects[0]?.intent).toHaveProperty('payload.priceGroupRef');
      }
    }),
  );

  it.effect('keeps the customer record across runs and gives each run its own occurrence', () =>
    Effect.gen(function* rerun() {
      const known = yield* facts;
      const first = yield* build({ facts: known });
      const again = yield* build({ facts: known, idempotencyKey: 'run-2' });
      assert(Option.isSome(first) && Option.isSome(again));
      expect(again.value.items.map(({ source }) => source)).toEqual(first.value.items.map(({ source }) => source));
      expect(again.value.items[0]?.sourceOccurrenceId).not.toBe(first.value.items[0]?.sourceOccurrenceId);
    }),
  );

  it.effect('yields no plan without facts or for a profile of another source', () =>
    Effect.gen(function* refusesForeignFacts() {
      const known = yield* facts;
      expect(Option.isNone(yield* build({}))).toBe(true);
      const foreign = {
        ...known,
        profiles: known.profiles.map((profile) => ({ ...profile, namespace: 'another' })),
      };
      expect(Option.isNone(yield* build({ facts: foreign }))).toBe(true);
    }),
  );
});
