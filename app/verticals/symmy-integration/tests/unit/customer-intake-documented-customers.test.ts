import { createHash } from 'node:crypto';

import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { DateTime, Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { SymmyCustomerRowsSchema } from '../../shared/domain/symmy-customer-batch.ts';
import { SymmyFixtureExecutionPlanSchema, SymmyPinnedJobPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan, SymmyPinnedJobPlan } from '../../shared/domain/symmy-job-execution.ts';
import {
  SymmyPartyCommerceIntentSchema,
  materializeSymmyPartyCommerceIntent,
} from '../../shared/domain/symmy-party-commerce-intents.ts';
import {
  buildSymmyCustomerPlan,
  enrolledCustomerSource,
  symmyCustomerPlannedOperations,
} from '../../src/persistence/symmy-customer-plan.ts';
import { projectSymmyCustomerIntake } from '../../src/services/symmy-customer-intake-privacy.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const routeId = '33333333-3333-4333-8333-333333333333';
const authority = { mappingRevision: 'mapping-1', routeId, routeRevision: 'route-1' };
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '10000000-0000-4000-8000-000000000007',
    authContextRef: 'better-auth-api-key:fixture-integration',
    authMethod: 'api_key',
    legalEntityId,
    principalId: '10000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  audience: 'symmy-integration',
  correlationId: 'documented-customers',
};
const operation = (moduleId: string, entrypointKey: string) => ({ entrypointKey, moduleId, schemaVersion: '1' });
/** The AKROS customers route's own operations (`symmyDemoCustomerOperations`). */
const template = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
  items: [
    {
      effects: [
        operation('party.registry', 'party.registry.create-party'),
        operation('party.registry', 'party.registry.add-contact-point'),
        operation('party.registry', 'party.registry.counterparty-customer-onboard'),
        operation('commerce.customer-context', 'commerce.customer-context.ensure-retail-customer-profile'),
        operation('commerce.customer-context', 'commerce.customer-context.create-counterparty-purchasing-profile'),
        operation('commerce.customer-context', 'commerce.customer-context.add-saved-address'),
        operation('commerce.customer-context', 'commerce.customer-context.change-organization-customer-profile-ico'),
        operation('party.registry', 'party.registry.update-party'),
        operation('commerce.customer-context', 'commerce.customer-context.assign-counterparty-price-group'),
      ].map((enrolled, index) => ({ effectKey: `operation-${index}`, operation: enrolled })),
      itemKey: 'source-template',
      source: {
        entityKind: 'CUSTOMER',
        issuerId: 'symmy-akros',
        sourceNamespace: 'akros-erp',
        sourceRecordId: 'ENROLLMENT_TEMPLATE',
      },
    },
  ],
  sourceRouteId: routeId,
});
const address = (line: string) => ({
  label: 'AKROS-E2E TEST adresa',
  postalAddress: { addressLine1: line, city: 'Testov', countryCode: 'CZ', postalCode: '11000' },
  purposes: ['BILLING', 'DELIVERY'],
});
const email = { preferred: true, type: 'EMAIL', value: 'akros-e2e+symmy-1@example.com' };
const phone = { preferred: false, type: 'PHONE', value: '+420 555 000 103' };
/** Every kind of customer `POST /customers/batch` documents, alone in a request as Symmy sends them. */
const documentedCustomers = {
  'organization name only': { businessName: 'Org', kind: 'ORGANIZATION' },
  'organization with an address only': {
    addresses: [address('Testovací 6')],
    businessName: 'Org',
    kind: 'ORGANIZATION',
  },
  'organization with a price class and a discount': {
    businessName: 'Org',
    dealerDiscountBps: 4500,
    kind: 'ORGANIZATION',
    priceGroupCode: 'SYMMY-T26-TRIDA_3',
  },
  'organization with e-mail, phone and address': {
    addresses: [address('Testovací 3')],
    businessName: 'Org',
    contacts: [email, phone],
    kind: 'ORGANIZATION',
  },
  'organization with ICO, a phone and an address': {
    addresses: [address('Testovací 5')],
    businessName: 'Org',
    contacts: [phone],
    kind: 'ORGANIZATION',
    officialIdentifiers: [{ identifierType: 'ICO', value: '12345679' }],
  },
  'organization with ICO and DIC': {
    businessName: 'Org',
    kind: 'ORGANIZATION',
    officialIdentifiers: [
      { identifierType: 'ICO', value: '12345679' },
      { identifierType: 'CZ_DIC', value: 'CZ12345679' },
    ],
  },
  'person name only': { firstName: 'Ada', kind: 'PERSON', lastName: 'Lovelace' },
  'person with a phone only': { contacts: [phone], firstName: 'Ada', kind: 'PERSON', lastName: 'Lovelace' },
  'person with e-mail and address': {
    addresses: [address('Testovací 4')],
    contacts: [email],
    firstName: 'Ada',
    kind: 'PERSON',
    lastName: 'Lovelace',
  },
} as const;
type DocumentedCustomer = (typeof documentedCustomers)[keyof typeof documentedCustomers];
/** The internal rows the Shell hands the owner admission: every list present, empty when the body omits it. */
const rowsOf = (customer: DocumentedCustomer) =>
  Schema.decodeUnknownSync(SymmyCustomerRowsSchema)([
    { addresses: [], contacts: [], customerId: 'AKROS-E2E-1', officialIdentifiers: [], ...customer },
  ]);
const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));
const uuidOf = (seed: string) => {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** What `pin_symmy_fixture_plan` and the store's materialization make of a plan: identities and pinned intents. */
const pin = (plan: SymmyFixtureExecutionPlan): SymmyPinnedJobPlan => {
  const pinned = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
    items: plan.items.map((item) => {
      const itemId = uuidOf(`item:${item.itemKey}`);
      return {
        effects: item.effects.map((effect) => {
          const entry = {
            effectKey: effect.effectKey,
            itemId,
            ref: {
              effectId: uuidOf(`effect:${item.itemKey}:${effect.effectKey}`),
              mappingVersion: authority.mappingRevision,
              occurrence: {
                occurrenceId: item.sourceOccurrenceId,
                record: { ...item.source, route: { integrationRouteId: routeId, tenantId } },
              },
              operation: effect.operation,
              routeRevision: authority.routeRevision,
            },
          };
          if (effect.dependsOn !== undefined) {
            Object.assign(entry, { dependsOn: effect.dependsOn });
          }
          if (effect.intent !== undefined) {
            Object.assign(entry, { intent: effect.intent });
          }
          return entry;
        }),
        itemId,
        itemKey: item.itemKey,
      };
    }),
  });
  return Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
    ...pinned,
    items: pinned.items.map((item) => ({
      ...item,
      effects: item.effects.map((effect) =>
        effect.intent !== undefined && Schema.is(SymmyPartyCommerceIntentSchema)(effect.intent)
          ? { ...effect, intent: materializeSymmyPartyCommerceIntent(effect.intent, effect.ref) }
          : effect,
      ),
    })),
  });
};

it('the AKROS customers route enrolls every operation of every documented kind of customer', () => {
  for (const customer of Object.values(documentedCustomers)) {
    const rows = rowsOf(customer);
    expect(symmyCustomerPlannedOperations(rows).length).toBeGreaterThan(1);
    expect(Result.isSuccess(enrolledCustomerSource(rows, template))).toBe(true);
  }
  const withoutUpdate = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
    ...template,
    items: template.items.map((item) => ({
      ...item,
      effects: item.effects.filter(
        ({ operation: enrolled }) => enrolled.entrypointKey !== 'party.registry.update-party',
      ),
    })),
  });
  const refused = enrolledCustomerSource(rowsOf(documentedCustomers['organization name only']), withoutUpdate);
  expect(
    Result.match(refused, {
      onFailure: (missing) => missing.map(({ entrypointKey }) => entrypointKey),
      onSuccess: () => [],
    }),
  ).toEqual(['party.registry.update-party']);
});

it.effect('classifies every documented kind of customer for Privacy, an organization with contacts included', () =>
  Effect.gen(function* classifiesDocumentedCustomers() {
    for (const [name, customer] of Object.entries(documentedCustomers)) {
      const plan = yield* buildSymmyCustomerPlan({
        authority,
        digest,
        idempotencyKey: `AKROS-E2E-${name.replaceAll(/[^a-z]/gu, '-')}`,
        legalEntityId,
        priceGroups: [
          {
            code: 'SYMMY-T26-TRIDA_3',
            priceGroupRef: {
              moduleId: 'pricing.price-group-catalog',
              resourceId: '10000000-0000-4000-8000-000000000009',
              resourceType: 'pricing.price-group-catalog.price-group',
              tenantId,
            },
          },
        ],
        receivedAt: DateTime.makeUnsafe('2026-12-17T15:00:00.000Z'),
        rows: rowsOf(customer),
        template,
        tenantId,
      });
      expect(Option.isSome(plan)).toBe(true);
      const pinned = pin(Option.getOrThrow(plan));
      // An organization's customer item and its name item depend on each other's effects; that is no cycle.
      const intake = yield* projectSymmyCustomerIntake(scope, pinned).pipe(
        Effect.mapError((error) => new Error(`${name}: ${error.code} ${error.refusal ?? ''}`)),
      );
      const children =
        ('contacts' in customer ? customer.contacts.length : 0) +
        ('addresses' in customer ? customer.addresses.length : 0);
      expect(intake.admissions.flatMap(({ payload }) => payload.childSources)).toHaveLength(children);
      if (children > 0) {
        // One subject per customer: the customer record itself, every contact and address its child.
        expect(intake.admissions).toHaveLength(1);
        expect(intake.admissions[0]?.payload.source.recordId).toBe(
          pinned.items.find(({ itemKey }) => itemKey === 'customer-0')?.effects[0]?.ref.occurrence.record
            .sourceRecordId,
        );
        expect(
          intake.requests.filter(({ describedSubjectSource }) => describedSubjectSource !== undefined),
        ).toHaveLength(children);
      }
    }
  }),
);
