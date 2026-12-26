import { createHash } from 'node:crypto';

import { DateTime, Effect, Option, Result, Schema } from 'effect';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { describe, expect, it } from 'effect-rstest';

import {
  SymmyCustomerRowsSchema,
  symmyCustomerAddressRecordId,
  symmyCustomerChildSeed,
  symmyCustomerContactRecordId,
} from '../../shared/domain/symmy-customer-batch.ts';
import { SymmyCustomerFactsSchema } from '../../shared/domain/symmy-customer-facts.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyPartyCommerceIntentSchema } from '../../shared/domain/symmy-party-commerce-intents.ts';
import { buildSymmyCustomerPlan } from '../../src/persistence/symmy-customer-plan.ts';
import { symmyRequestItemKey } from '../../src/persistence/symmy-job-execution-store.ts';

type PlanItem = SymmyFixtureExecutionPlan['items'][number];
type PlanEffect = PlanItem['effects'][number];

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const routeId = '33333333-3333-4333-8333-333333333333';
const authority = { mappingRevision: 'mapping-1', routeId, routeRevision: 'route-1' };
const operations = {
  address: { entrypointKey: 'commerce.customer-context.add-saved-address', moduleId: 'commerce.customer-context' },
  addressRemove: {
    entrypointKey: 'commerce.customer-context.remove-saved-address',
    moduleId: 'commerce.customer-context',
  },
  addressUpdate: {
    entrypointKey: 'commerce.customer-context.update-saved-address',
    moduleId: 'commerce.customer-context',
  },
  buyerVat: { entrypointKey: 'commerce.tax.import-buyer-vat-status', moduleId: 'commerce.tax' },
  contact: { entrypointKey: 'party.registry.add-contact-point', moduleId: 'party.registry' },
  contactEnd: { entrypointKey: 'party.registry.end-contact-point', moduleId: 'party.registry' },
  contactUpdate: { entrypointKey: 'party.registry.update-contact-point', moduleId: 'party.registry' },
  counterpartyProfile: {
    entrypointKey: 'commerce.customer-context.create-counterparty-purchasing-profile',
    moduleId: 'commerce.customer-context',
  },
  create: { entrypointKey: 'party.registry.create-party', moduleId: 'party.registry' },
  dic: { entrypointKey: 'party.registry.replace-party-official-identifier', moduleId: 'party.registry' },
  ico: {
    entrypointKey: 'commerce.customer-context.change-organization-customer-profile-ico',
    moduleId: 'commerce.customer-context',
  },
  note: {
    entrypointKey: 'commerce.customer-context.set-customer-profile-note',
    moduleId: 'commerce.customer-context',
  },
  onboard: { entrypointKey: 'party.registry.counterparty-customer-onboard', moduleId: 'party.registry' },
  retail: {
    entrypointKey: 'commerce.customer-context.ensure-retail-customer-profile',
    moduleId: 'commerce.customer-context',
  },
  update: { entrypointKey: 'party.registry.update-party', moduleId: 'party.registry' },
} as const;
const templateWithIssuer = (issuerId: string, ...enrolled: readonly (typeof operations)[keyof typeof operations][]) =>
  Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
    items: [
      {
        effects: enrolled.map((operation, index) => ({
          effectKey: `enrolled-${index}`,
          operation: { ...operation, schemaVersion: '1' },
        })),
        itemKey: 'customer',
        source: {
          entityKind: 'CUSTOMER',
          issuerId,
          sourceNamespace: 'route-namespace',
          sourceRecordId: 'enrollment',
        },
      },
    ],
    sourceRouteId: routeId,
  });
const templateWith = (...enrolled: readonly (typeof operations)[keyof typeof operations][]) =>
  templateWithIssuer('route-issuer', ...enrolled);
const fullTemplate = templateWith(...Object.values(operations));

const postalAddress = { addressLine1: '17 Street', city: 'Prague', countryCode: 'CZ', postalCode: '11000' };
interface RowOverrides {
  readonly addresses?: readonly unknown[];
  readonly contacts?: readonly unknown[];
  readonly customerId?: string;
  readonly note?: string;
  readonly officialIdentifiers?: readonly unknown[];
}
const base = { addresses: [], contacts: [], officialIdentifiers: [] };
const person = (overrides: RowOverrides = {}) => ({
  ...base,
  customerId: 'customer-1',
  firstName: 'Ada',
  kind: 'PERSON',
  lastName: 'Lovelace',
  ...overrides,
});
const organization = (overrides: RowOverrides = {}) => ({
  ...base,
  businessName: 'Acme',
  customerId: 'company-1',
  kind: 'ORGANIZATION',
  ...overrides,
});
const contactsOf = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    preferred: index === 0,
    type: 'EMAIL',
    value: `office-${index}@example.test`,
  }));
const addressesOf = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    postalAddress: { ...postalAddress, addressLine1: `${index} Street` },
    purposes: ['BILLING'],
  }));
const rowsOf = (...rows: readonly unknown[]) => Schema.decodeUnknownSync(SymmyCustomerRowsSchema)(rows);
const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));
const receivedAt = DateTime.makeUnsafe('2026-11-16T10:00:00.000Z');
/** A route without a selling legal entity. */
const noLegalEntity = Option.getOrUndefined(Option.none<string>());
interface BuildOptions {
  readonly facts?: typeof SymmyCustomerFactsSchema.Type;
  readonly idempotencyKey?: string;
  readonly template?: SymmyFixtureExecutionPlan;
  readonly withoutLegalEntity?: boolean;
}
const build = (rows: ReturnType<typeof rowsOf>, options: BuildOptions = {}) =>
  buildSymmyCustomerPlan({
    authority,
    digest,
    facts: options.facts ?? { customers: [] },
    idempotencyKey: options.idempotencyKey ?? 'customer-key-1',
    legalEntityId: options.withoutLegalEntity === true ? noLegalEntity : legalEntityId,
    receivedAt,
    rows,
    template: options.template ?? fullTemplate,
    tenantId,
  });
const keysOf = (plan: SymmyFixtureExecutionPlan) =>
  plan.items.map((item) => ({ effects: item.effects.map(({ effectKey }) => effectKey), itemKey: item.itemKey }));
const tagOf = (effect: PlanEffect | undefined) => effect?.intent?._tag;
const recordOf = (item: PlanItem | undefined) => item?.source.sourceRecordId;
const occurrenceOf = (item: PlanItem) => item.sourceOccurrenceId;
const withAddresses = (count: number) => person({ addresses: addressesOf(count) });

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const childDigest = (recordId: string) => sha(symmyCustomerChildSeed(recordId));
const partyRef = {
  moduleId: 'party.registry',
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'party.registry.party',
  tenantId,
};
const profileRef = {
  moduleId: 'commerce.customer-context',
  resourceId: '55555555-5555-4555-8555-555555555555',
  resourceType: 'commerce.customer-context.retail-customer-profile',
  tenantId,
};
const heldProfile = { kind: 'RETAIL', profileRef };
const uuidOf = (seed: number) => `66666666-6666-4666-8666-6666666666${String(seed).padStart(2, '0')}`;

interface HeldContact {
  readonly correctedOutsideSource?: boolean;
  readonly recordId: string;
  readonly seed: number;
  readonly usage?: string;
  readonly value: string;
}
const phoneValue = (value: string) => ({
  countryCode: 'CZ',
  displayValue: value,
  extension: null,
  lookupValue: `+420${value}`,
  preferred: false,
  type: 'PHONE',
});
const heldPhone = ({ correctedOutsideSource = false, recordId, seed, usage, value }: HeldContact) => ({
  contactPointRef: {
    moduleId: 'party.registry',
    resourceId: uuidOf(seed),
    resourceType: 'party.registry.party-contact-point',
    tenantId,
  },
  correctedOutsideSource,
  kind: 'PHONE',
  privacyClassification: 'PERSONAL',
  recordId,
  revision: 3,
  validFrom: '2026-01-01T00:00:00.000Z',
  value: usage === undefined ? phoneValue(value) : { ...phoneValue(value), usage },
});
const phoneRecord = (usage: 'FAX' | 'LANDLINE' | 'MOBILE', ordinal = 0, recordId = 'customer-1') =>
  symmyCustomerContactRecordId(childDigest(recordId), { type: 'PHONE', usage }, ordinal);
const phone = (value: string, usage: string) => ({
  countryCode: 'CZ',
  preferred: false,
  type: 'PHONE',
  usage,
  value,
});

const heldAddress = (
  overrides: {
    readonly companyName?: string;
    readonly label?: string;
    readonly lifecycle?: 'ACTIVE' | 'REMOVED';
    readonly sourceOrder?: number;
  },
  recordId = symmyCustomerAddressRecordId(childDigest('customer-1'), { purposes: ['BILLING'] }, 0),
) => ({
  lifecycle: 'ACTIVE',
  originKind: 'COMMERCE_ONLY',
  postalAddress,
  purposes: ['BILLING'],
  recordId,
  revision: 2,
  savedAddressRef: {
    moduleId: 'commerce.customer-context',
    resourceId: uuidOf(90),
    resourceType: 'commerce.customer-context.saved-address',
    tenantId,
  },
  sourceOrder: 1,
  sourceRevision: 'symmy-customer-revision-old',
  ...overrides,
});

interface Held {
  readonly addresses?: readonly unknown[];
  readonly contacts?: readonly unknown[];
  readonly ico?: string;
  readonly icoRevision?: number;
  readonly note?: string;
  readonly ownsTaxIdentifier?: boolean;
  readonly recordId?: string;
}
const factsOf = ({ addresses = [], contacts = [], recordId = 'customer-1', ...rest }: Held) =>
  Schema.decodeUnknownSync(SymmyCustomerFactsSchema)({
    customers: [{ addresses, contacts, partyRef, profile: heldProfile, recordId, ...rest }],
  });
const noteOf = (plan: SymmyFixtureExecutionPlan) =>
  plan.items[0]?.effects.find(({ effectKey }) => effectKey === 'profile-note');
const effectsOf = (plan: SymmyFixtureExecutionPlan, prefix: string) =>
  plan.items.filter(({ itemKey }) => itemKey.startsWith(prefix)).flatMap(({ effects }) => effects);

describe('Symmy customer plan from the public rows', () => {
  it.effect('plans a person as a Party create then its retail profile, in dependency order', () =>
    Effect.gen(function* plansPerson() {
      const plan = Option.getOrThrow(yield* build(rowsOf(person())));
      expect(keysOf(plan)).toEqual([
        { effects: ['party-create', 'party-names', 'retail-profile'], itemKey: 'customer-0' },
      ]);
      const [item] = plan.items;
      const [create, names] = item?.effects ?? [];
      const profile = item?.effects[2];
      expect(names?.dependsOn).toEqual(['party-create']);
      expect(tagOf(names)).toBe('AlignPartyNamesFromParty');
      expect(create?.dependsOn).toBeUndefined();
      expect(profile?.dependsOn).toEqual(['party-create']);
      expect(tagOf(create)).toBe('PartyCreate');
      expect(create?.intent).toMatchObject({
        payload: {
          candidate: {
            evidenceRefs: ['SYMMY_EXPLICIT_CLIENT_RECORD'],
            firstName: 'Ada',
            lastName: 'Lovelace',
            officialIdentifiers: [],
            partyType: 'PERSON',
            provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: routeId },
            subjectEvidence: [
              {
                kind: 'CLIENT_SOURCE_ASSERTION',
                observedSubject: 'PERSON',
                recordId: 'customer-1',
                source: {
                  issuer: 'route-issuer',
                  namespace: 'route-namespace',
                  recordType: 'CUSTOMER',
                  routeRef: routeId,
                },
                sourceObservedAt: '2026-11-16T10:00:00.000Z',
                subjectKey: 'customer-1',
              },
            ],
            validFrom: '2026-11-16T10:00:00.000Z',
          },
        },
      });
      expect(tagOf(profile)).toBe('EnsureRetailProfileFromParty');
      expect(profile?.intent).toMatchObject({
        fromPartyEffect: { effectKey: 'party-create', itemKey: 'customer-0' },
        payload: {
          effectiveAt: '2026-11-16T10:00:00.000Z',
          source: { mappingRevision: 'mapping-1', recordId: 'customer-1', route: { id: routeId, revision: 'route-1' } },
          subject: {
            kind: 'RETAIL',
            sellingLegalEntityRef: { moduleId: 'core.identity', resourceId: legalEntityId, tenantId },
          },
          trigger: 'AUTHORIZED_ONBOARDING',
        },
      });
      // Every effect states a typed owner intent.
      for (const { effects } of plan.items) {
        for (const { intent } of effects) {
          expect(Schema.is(SymmyPartyCommerceIntentSchema)(intent)).toBe(true);
        }
      }
    }),
  );

  it.effect('plans an organization as its Party, the counterparty role and the counterparty profile', () =>
    Effect.gen(function* plansOrganization() {
      const plan = Option.getOrThrow(yield* build(rowsOf(organization())));
      expect(keysOf(plan)).toEqual([
        {
          effects: ['party-create', 'party-names', 'counterparty-onboard', 'counterparty-profile'],
          itemKey: 'customer-0',
        },
      ]);
      const [item] = plan.items;
      const [create] = item?.effects ?? [];
      const [onboard, counterparty] = item?.effects.slice(2) ?? [];
      expect(onboard?.dependsOn).toEqual(['party-create']);
      expect(counterparty?.dependsOn).toEqual(['counterparty-onboard']);
      expect(tagOf(create)).toBe('PartyCreate');
      expect(create?.intent).toMatchObject({
        payload: { candidate: { businessName: 'Acme', evidenceRefs: [], partyType: 'ORGANIZATION' } },
      });
      expect(tagOf(onboard)).toBe('OnboardCounterpartyCustomerFromParty');
      expect(onboard?.intent).toMatchObject({
        payload: { sourceReference: { recordId: 'company-1' }, validFrom: '2026-11-16T10:00:00.000Z' },
      });
      expect(tagOf(counterparty)).toBe('CreateCounterpartyProfileFromCounterparty');
      expect(counterparty?.intent).toMatchObject({
        fromCounterpartyEffect: { effectKey: 'counterparty-onboard', itemKey: 'customer-0' },
        payload: { subject: { kind: 'COUNTERPARTY' } },
      });
    }),
  );

  it.effect('imports explicit VAT status after onboarding and profile resolution, including existing buyers', () =>
    Effect.gen(function* planVat() {
      const profile = {
        counterpartyRef: { ...partyRef, resourceId: uuidOf(1), resourceType: 'party.registry.counterparty' },
        kind: 'COUNTERPARTY',
        profileRef: { ...profileRef, resourceType: 'commerce.customer-context.counterparty-purchasing-profile' },
      };
      const existing = Schema.decodeUnknownSync(SymmyCustomerFactsSchema)({
        customers: [{ addresses: [], contacts: [], partyRef, profile, recordId: 'company-1' }],
      });
      const template = templateWith(...Object.values(operations).filter((op) => op !== operations.buyerVat));
      for (const vatPayer of [true, false]) {
        const rows = rowsOf({ ...organization(), vatPayer });
        expect(Option.isNone(yield* build(rows, { template }))).toBe(true);
        for (const facts of [{ customers: [] }, existing]) {
          const plan = Option.getOrThrow(yield* build(rows, { facts }));
          expect(plan.items[0]?.effects.find(({ effectKey }) => effectKey === 'buyer-vat-status')).toMatchObject({
            dependsOn: ['counterparty-onboard', 'counterparty-profile'],
            intent: {
              _tag: 'ImportBuyerVatStatusFromCounterparty',
              fromCounterpartyEffect: { effectKey: 'counterparty-onboard', itemKey: 'customer-0' },
              payload: {
                issuerId: 'route-issuer',
                observedAt: DateTime.formatIso(receivedAt),
                routeId,
                sourceNamespace: 'route-namespace',
                sourceRecordId: 'company-1',
                sourceRevision: `symmy-customer-revision-${sha('customer-revision\u0000customer-key-1')}`,
                vatPayer,
              },
            },
            operation: { ...operations.buyerVat, schemaVersion: '1' },
          });
        }
      }
      const omitted = Option.getOrThrow(yield* build(rowsOf(organization()), { facts: existing, template }));
      expect(omitted.items[0]?.effects.map(({ effectKey }) => effectKey)).not.toContain('buyer-vat-status');
    }),
  );

  it('rejects VAT status on people and non-boolean organization values', () => {
    const decode = Schema.decodeUnknownOption(SymmyCustomerRowsSchema);
    expect(Option.isNone(decode([{ ...person(), vatPayer: false }]))).toBe(true);
    expect(Option.isNone(decode([{ ...organization(), vatPayer: 'true' }]))).toBe(true);
  });

  it.effect('adds each contact in an item of its own, after the Party effect of the customer', () =>
    Effect.gen(function* plansContacts() {
      const plan = Option.getOrThrow(
        yield* build(
          rowsOf(
            person({
              contacts: [
                { preferred: true, type: 'EMAIL', value: 'ada@example.test' },
                { countryCode: 'CZ', preferred: false, type: 'PHONE', value: '603123456' },
              ],
            }),
          ),
        ),
      );
      expect(keysOf(plan)).toEqual([
        { effects: ['party-create', 'party-names', 'retail-profile'], itemKey: 'customer-0' },
        { effects: ['contact-add'], itemKey: 'contact-0-0' },
        { effects: ['contact-add'], itemKey: 'contact-0-1' },
      ]);
      // The poll folds the contact items back into the customer: items[n] is request item n.
      expect(plan.items.map(({ itemKey }) => symmyRequestItemKey(itemKey))).toEqual([
        'customer-0',
        'customer-0',
        'customer-0',
      ]);
      const [customer, first, second] = plan.items;
      const [contact] = first?.effects ?? [];
      expect(contact?.dependsOn).toEqual([{ effectKey: 'party-create', itemKey: 'customer-0' }]);
      expect(tagOf(contact)).toBe('AddPartyContactPointFromParty');
      expect(contact?.intent).toMatchObject({
        fromPartyEffect: { effectKey: 'party-create', itemKey: 'customer-0' },
        payload: {
          contactPoint: { type: 'EMAIL', value: 'ada@example.test' },
          privacyClassification: 'PERSONAL',
          provenance: { authoritative: false, method: 'PROVIDER_OBSERVATION', source: 'EXTERNAL_EVIDENCE' },
          sourceReference: { recordId: recordOf(first) },
        },
      });
      // The Party binds one contact point to a source record: each contact is a record of its own.
      // The record names the customer, the kind, the usage and the position, never the value.
      const customer1 = childDigest('customer-1');
      expect(recordOf(first)).toBe(symmyCustomerContactRecordId(customer1, { type: 'EMAIL' }, 0));
      expect(recordOf(second)).toBe(symmyCustomerContactRecordId(customer1, { type: 'PHONE' }, 0));
      expect(recordOf(first)).not.toBe(recordOf(second));
      expect(recordOf(first)).not.toBe(recordOf(customer));
    }),
  );

  it.effect('classifies an organization contact as business sensitive', () =>
    Effect.gen(function* plansOrganizationContact() {
      const plan = Option.getOrThrow(yield* build(rowsOf(organization({ contacts: contactsOf(1) }))));
      expect(plan.items[1]?.effects[0]?.intent).toMatchObject({
        payload: { privacyClassification: 'BUSINESS_SENSITIVE' },
      });
    }),
  );

  it.effect('saves each address on the profile in an item of its own, after the profile effect', () =>
    Effect.gen(function* plansAddresses() {
      const plan = Option.getOrThrow(
        yield* build(
          rowsOf(
            person({
              addresses: [
                { label: 'Home', postalAddress, purposes: ['BILLING', 'DELIVERY'] },
                { postalAddress: { ...postalAddress, city: 'Brno' }, purposes: ['DELIVERY'] },
              ],
            }),
          ),
        ),
      );
      expect(keysOf(plan)).toEqual([
        { effects: ['party-create', 'party-names', 'retail-profile'], itemKey: 'customer-0' },
        { effects: ['address-add'], itemKey: 'address-0-0' },
        { effects: ['address-add'], itemKey: 'address-0-1' },
      ]);
      const [customer, first, second] = plan.items;
      const [address] = first?.effects ?? [];
      expect(address?.dependsOn).toEqual([{ effectKey: 'retail-profile', itemKey: 'customer-0' }]);
      expect(tagOf(address)).toBe('AddSavedRetailAddressFromProfileEffect');
      expect(address?.intent).toMatchObject({
        fromProfileEffect: { effectKey: 'retail-profile', itemKey: 'customer-0' },
        payload: {
          label: 'Home',
          postalAddress,
          purposes: ['BILLING', 'DELIVERY'],
          reason: 'Qualified Symmy source explicitly imports this postal address',
          source: {
            identity: { recordType: 'CUSTOMER', routeRef: routeId },
            mappingRevision: 'mapping-1',
            purposes: ['BILLING', 'DELIVERY'],
            routeRevision: 'route-1',
          },
        },
      });
      const customer1 = childDigest('customer-1');
      expect(recordOf(first)).toBe(symmyCustomerAddressRecordId(customer1, { purposes: ['BILLING', 'DELIVERY'] }, 0));
      expect(recordOf(second)).toBe(symmyCustomerAddressRecordId(customer1, { purposes: ['DELIVERY'] }, 0));
      expect(recordOf(first)).not.toBe(recordOf(second));
      expect(first?.sourceOccurrenceId).not.toBe(second?.sourceOccurrenceId);
      // The saved address is its own source record: a native saved address binds one record to one address.
      expect(recordOf(first)).not.toBe(recordOf(customer));
    }),
  );

  it.effect('saves an organization address after both the counterparty role and the counterparty profile', () =>
    Effect.gen(function* plansOrganizationAddress() {
      const plan = Option.getOrThrow(yield* build(rowsOf(organization({ addresses: addressesOf(1) }))));
      const [, address] = plan.items;
      const [effect] = address?.effects ?? [];
      expect(effect?.dependsOn).toEqual([
        { effectKey: 'counterparty-onboard', itemKey: 'customer-0' },
        { effectKey: 'counterparty-profile', itemKey: 'customer-0' },
      ]);
      expect(tagOf(effect)).toBe('AddSavedCounterpartyAddressFromProfileEffect');
      expect(effect?.intent).toMatchObject({
        fromCounterpartyEffect: { effectKey: 'counterparty-onboard', itemKey: 'customer-0' },
        fromProfileEffect: { effectKey: 'counterparty-profile', itemKey: 'customer-0' },
      });
    }),
  );

  it.effect('holds the worst case of one customer inside one plan', () =>
    Effect.gen(function* plansWorstCase() {
      // 5 customer effects + 5 contacts + 10 addresses = 20 effects over 16 items.
      const officialIdentifiers = [{ identifierType: 'CZ_DIC', value: 'CZ27082440' }];
      const plan = Option.getOrThrow(
        yield* build(
          rowsOf(organization({ addresses: addressesOf(10), contacts: contactsOf(5), officialIdentifiers })),
        ),
      );
      expect(plan.items).toHaveLength(16);
      expect(plan.items.flatMap((item) => item.effects)).toHaveLength(20);
      expect(plan.items[0]?.effects).toHaveLength(5);
      const decoded = Schema.decodeUnknownResult(SymmyFixtureExecutionPlanSchema);
      expect(Result.isSuccess(decoded(Schema.encodeSync(SymmyFixtureExecutionPlanSchema)(plan)))).toBe(true);
      // The most one customer can state, ten contacts and ten addresses, stays inside its effect and item bounds.
      const decode = Schema.decodeUnknownResult(SymmyCustomerRowsSchema);
      expect(Result.isSuccess(decode([organization({ addresses: addressesOf(10), contacts: contactsOf(10) })]))).toBe(
        true,
      );
    }),
  );

  it.effect('writes the ICO of an organization to its profile and keeps the other identifiers on the Party', () =>
    Effect.gen(function* plansIdentifiers() {
      const plan = Option.getOrThrow(
        yield* build(
          rowsOf(
            organization({
              officialIdentifiers: [
                { identifierType: 'ICO', value: '27082440' },
                { identifierType: 'CZ_DIC', value: 'CZ27082440' },
              ],
            }),
          ),
        ),
      );
      const [item] = plan.items;
      expect(item?.unsupportedBranches).toBeUndefined();
      expect(item?.effects.map(({ effectKey }) => effectKey)).toEqual([
        'party-create',
        'party-names',
        'party-dic',
        'counterparty-onboard',
        'counterparty-profile',
        'ico-set',
      ]);
      expect(item?.effects[0]?.intent).toMatchObject({
        payload: { candidate: { officialIdentifiers: [{ identifierType: 'CZ_DIC', value: 'CZ27082440' }] } },
      });
      const ico = item?.effects[5];
      expect(ico?.dependsOn).toEqual(['counterparty-profile']);
      expect(ico?.operation).toMatchObject(operations.ico);
      expect(tagOf(ico)).toBe('OrganizationCustomerProfileIcoFromProfileEffect');
      expect(ico?.intent).toMatchObject({
        fromProfileEffect: { effectKey: 'counterparty-profile', itemKey: 'customer-0' },
        payload: {
          countryCode: 'CZ',
          effectiveAt: '2026-11-16T10:00:00.000Z',
          expectedRevision: 0,
          identifier: { identifierType: 'ICO', value: '27082440' },
          operation: 'SET',
          originalInput: '27082440',
        },
        sourceReference: { occurrenceId: item?.sourceOccurrenceId, recordId: 'company-1' },
      });
      expect(Result.isSuccess(Schema.decodeUnknownResult(SymmyPartyCommerceIntentSchema)(ico?.intent))).toBe(true);
      const [without] = Option.getOrThrow(yield* build(rowsOf(person()))).items;
      expect(without?.unsupportedBranches).toBeUndefined();
    }),
  );

  it.effect('replaces the DIC of a Party that already existed, under an occurrence of its own', () =>
    Effect.gen(function* plansDic() {
      const officialIdentifiers = [{ identifierType: 'CZ_DIC', value: 'CZ12345678' }];
      const [item] = Option.getOrThrow(yield* build(rowsOf(person({ officialIdentifiers })))).items;
      const dic = item?.effects.find(({ effectKey }) => effectKey === 'party-dic');
      expect(dic?.dependsOn).toEqual(['party-create']);
      expect(dic?.operation).toMatchObject(operations.dic);
      expect(dic?.intent).toMatchObject({
        payload: {
          identifierType: 'CZ_DIC',
          sourceReference: { occurrenceId: `${item?.sourceOccurrenceId}:dic`, recordId: 'customer-1' },
          value: 'CZ12345678',
        },
        sourceReference: { occurrenceId: item?.sourceOccurrenceId },
      });
      // A record that wrote no DIC and states none plans nothing: it may end nobody else's.
      for (const facts of [{ customers: [] }, factsOf({}), factsOf({ ownsTaxIdentifier: false })]) {
        const [never] = Option.getOrThrow(yield* build(rowsOf(person()), { facts })).items;
        expect(never?.effects.map(({ effectKey }) => effectKey)).not.toContain('party-dic');
      }
      // A record that wrote one and no longer states it ends it: the intent carries no value.
      const [without] = Option.getOrThrow(
        yield* build(rowsOf(person()), { facts: factsOf({ ownsTaxIdentifier: true }) }),
      ).items;
      const cleared = without?.effects.find(({ effectKey }) => effectKey === 'party-dic')?.intent;
      expect(cleared).toBeDefined();
      expect(JSON.stringify(cleared)).not.toContain('"value"');
      // Two different DICs of one record name no single one: nothing is written and it is reported.
      const [two] = Option.getOrThrow(
        yield* build(
          rowsOf(
            person({
              officialIdentifiers: [...officialIdentifiers, { identifierType: 'CZ_DIC', value: 'CZ87654321' }],
            }),
          ),
        ),
      ).items;
      expect(two?.effects.map(({ effectKey }) => effectKey)).not.toContain('party-dic');
      expect(two?.unsupportedBranches).toEqual([{ branchKey: 'identifier', kind: 'IdentifierHint' }]);
    }),
  );

  it.effect('writes one ICO once, however many times and in whatever zero padding it is stated', () =>
    Effect.gen(function* plansOneIco() {
      const [item] = Option.getOrThrow(
        yield* build(
          rowsOf(
            organization({
              officialIdentifiers: [
                { identifierType: 'ICO', value: '19' },
                { identifierType: 'ICO', value: '00000019' },
              ],
            }),
          ),
        ),
      ).items;
      expect(item?.unsupportedBranches).toBeUndefined();
      expect(item?.effects.filter(({ effectKey }) => effectKey === 'ico-set')).toHaveLength(1);
      expect(item?.effects[4]?.intent).toMatchObject({ payload: { identifier: { value: '19' }, originalInput: '19' } });
    }),
  );

  it.effect('reports an ICO it cannot write instead of dropping it', () =>
    Effect.gen(function* reportsUnwritten() {
      const ico = [{ identifierType: 'ICO', value: '27082440' }];
      const hint = [{ branchKey: 'identifier', kind: 'IdentifierHint' }];
      // A person's ICO is not written: the Retail profile is no company profile.
      const [forPerson] = Option.getOrThrow(yield* build(rowsOf(person({ officialIdentifiers: ico })))).items;
      expect(forPerson?.unsupportedBranches).toEqual(hint);
      expect(forPerson?.effects.map(({ effectKey }) => effectKey)).toEqual([
        'party-create',
        'party-names',
        'retail-profile',
      ]);
      // Two different ICOs of one organization name no single company ICO.
      const [conflicting] = Option.getOrThrow(
        yield* build(
          rowsOf(
            organization({
              officialIdentifiers: [...ico, { identifierType: 'ICO', value: '00000019' }],
            }),
          ),
        ),
      ).items;
      expect(conflicting?.unsupportedBranches).toEqual(hint);
      expect(conflicting?.effects.map(({ effectKey }) => effectKey)).not.toContain('ico-set');
      // A route that does not enroll the company ICO change cannot write it.
      const { ico: _enrolled, ...others } = operations;
      const [unenrolled] = Option.getOrThrow(
        yield* build(rowsOf(organization({ officialIdentifiers: ico })), {
          template: templateWith(...Object.values(others)),
        }),
      ).items;
      expect(unenrolled?.unsupportedBranches).toEqual(hint);
      expect(unenrolled?.effects.map(({ effectKey }) => effectKey)).toEqual([
        'party-create',
        'party-names',
        'counterparty-onboard',
        'counterparty-profile',
      ]);
    }),
  );

  it.effect('derives ids from the Idempotency-Key and the customer, so a replayed key reproduces them', () =>
    Effect.gen(function* derivesIds() {
      const rows = rowsOf(person({ addresses: addressesOf(1) }));
      const first = Option.getOrThrow(yield* build(rows));
      const again = Option.getOrThrow(yield* build(rows));
      const other = Option.getOrThrow(yield* build(rows, { idempotencyKey: 'customer-key-2' }));
      expect(again).toEqual(first);
      // A new key is a new observation of the same record: new occurrences and a new profile revision, same records.
      expect(other.items.map(occurrenceOf)).not.toEqual(first.items.map(occurrenceOf));
      expect(other.items.map(recordOf)).toEqual(first.items.map(recordOf));
      expect(JSON.stringify(other.items[0]?.effects[1])).not.toBe(JSON.stringify(first.items[0]?.effects[1]));
    }),
  );

  it.effect('keeps two issuers that send the same customer id, e-mail and ICO apart', () =>
    Effect.gen(function* keepsIssuersApart() {
      const rows = rowsOf(
        person({ contacts: [{ preferred: true, type: 'EMAIL', value: 'shared.mailbox@example.test' }] }),
        organization({ officialIdentifiers: [{ identifierType: 'ICO', value: '27082440' }] }),
      );
      const first = Option.getOrThrow(
        yield* build(rows, { template: templateWithIssuer('issuer-a', ...Object.values(operations)) }),
      );
      const second = Option.getOrThrow(
        yield* build(rows, { template: templateWithIssuer('issuer-b', ...Object.values(operations)) }),
      );
      // The same record ids are qualified by the issuer, and a plan never names the other issuer.
      expect(first.items.map(recordOf)).toEqual(second.items.map(recordOf));
      expect(new Set(first.items.map(({ source }) => source.issuerId))).toEqual(new Set(['issuer-a']));
      expect(new Set(second.items.map(({ source }) => source.issuerId))).toEqual(new Set(['issuer-b']));
      expect(JSON.stringify(first)).not.toContain('issuer-b');
      expect(JSON.stringify(second)).not.toContain('issuer-a');
      for (const plan of [first, second]) {
        const partyCreates = plan.items.flatMap(({ effects }) =>
          effects.filter(({ operation }) => operation.entrypointKey === operations.create.entrypointKey),
        );
        expect(partyCreates).toHaveLength(2);
        // Neither an e-mail nor an ICO is evidence the Party owner could correlate or merge on.
        for (const create of partyCreates) {
          expect(JSON.stringify(create.intent)).not.toContain('shared.mailbox@example.test');
          expect(JSON.stringify(create.intent)).not.toContain('27082440');
        }
        // Every parent a dependent effect names is an item of the same plan.
        const itemKeys = new Set<string>(plan.items.map(({ itemKey }) => itemKey));
        const referenced = [
          ...JSON.stringify(plan).matchAll(/"from\w+Effect":\{"effectKey":"[^"]+","itemKey":"(?<itemKey>[^"]+)"/gu),
        ];
        expect(referenced.length).toBeGreaterThan(0);
        for (const match of referenced) {
          expect(itemKeys.has(match.groups?.['itemKey'] ?? '')).toBe(true);
        }
      }
    }),
  );

  it.effect('derives a source record for a customer id the owners cannot take as it is', () =>
    Effect.gen(function* derivesRecord() {
      const plan = Option.getOrThrow(
        yield* build(rowsOf(person({ customerId: 'x'.repeat(250) }), person({ customerId: ' padded ' }))),
      );
      for (const item of plan.items) {
        expect(recordOf(item)).toMatch(/^symmy-customer:[0-9a-f]{64}$/u);
      }
      expect(recordOf(plan.items[0])).not.toBe(recordOf(plan.items[1]));
    }),
  );

  it.effect('yields no plan when the route does not enroll an operation the rows need', () =>
    Effect.gen(function* refusesWithoutEnrollment() {
      const common = [operations.create, operations.update, operations.dic];
      const company = [operations.onboard, operations.counterpartyProfile];
      const both = [...common, operations.retail, ...company];
      for (const omitted of both) {
        const template = templateWith(...both.filter((op) => op !== omitted));
        expect(Option.isSome(yield* build(rowsOf(person()), { template })), omitted.entrypointKey).toBe(
          company.some((op) => op === omitted),
        );
        expect(Option.isSome(yield* build(rowsOf(organization()), { template })), omitted.entrypointKey).toBe(
          omitted === operations.retail,
        );
      }
      const personOnly = templateWith(...common, operations.retail);
      expect(Option.isSome(yield* build(rowsOf(person()), { template: personOnly }))).toBe(true);
      expect(Option.isNone(yield* build(rowsOf(organization()), { template: personOnly }))).toBe(true);
      expect(Option.isNone(yield* build(rowsOf(person({ addresses: addressesOf(1) })), { template: personOnly }))).toBe(
        true,
      );
      expect(Option.isNone(yield* build(rowsOf(person({ contacts: contactsOf(1) })), { template: personOnly }))).toBe(
        true,
      );
      expect(Option.isNone(yield* build(rowsOf(person()), { template: templateWith(operations.retail) }))).toBe(true);
    }),
  );

  it.effect('writes nothing for contacts Party already holds as the row states them', () =>
    Effect.gen(function* keepsContacts() {
      const plan = Option.getOrThrow(
        yield* build(rowsOf(person({ contacts: [phone('603123456', 'MOBILE')] })), {
          facts: factsOf({
            contacts: [heldPhone({ recordId: phoneRecord('MOBILE'), seed: 1, usage: 'MOBILE', value: '603123456' })],
          }),
        }),
      );
      expect(effectsOf(plan, 'contact-')).toEqual([]);
    }),
  );

  it.effect(
    'updates a changed value on its record, also after a hand correction, and ends what is no longer sent',
    () =>
      Effect.gen(function* changesContacts() {
        const plan = Option.getOrThrow(
          yield* build(rowsOf(person({ contacts: [phone('777000000', 'MOBILE'), phone('224000000', 'FAX')] })), {
            facts: factsOf({
              contacts: [
                heldPhone({
                  correctedOutsideSource: true,
                  recordId: phoneRecord('MOBILE'),
                  seed: 1,
                  usage: 'MOBILE',
                  value: '603123456',
                }),
                heldPhone({ recordId: phoneRecord('LANDLINE'), seed: 2, usage: 'LANDLINE', value: '224111111' }),
                // Another customer of the same source added this one: it is left alone.
                heldPhone({ recordId: phoneRecord('MOBILE', 0, 'customer-2'), seed: 3, value: '608000000' }),
              ],
            }),
          }),
        );
        const contacts = effectsOf(plan, 'contact-');
        expect(contacts.map(({ effectKey }) => effectKey)).toEqual(['contact-update', 'contact-update']);
        const [mobile, fax] = contacts;
        expect(mobile?.originalTarget?.resourceId).toBe(uuidOf(1));
        expect(mobile?.intent).toMatchObject({
          payload: {
            change: { replacement: { contactPoint: { value: '777000000' } }, type: 'CORRECT_CONTACT_POINT' },
            expectedRevision: 3,
            sourceReference: { recordId: phoneRecord('MOBILE') },
          },
        });
        // The fax takes over the landline's record: same kind, no longer sent under its usage.
        expect(fax?.intent).toMatchObject({ payload: { sourceReference: { recordId: phoneRecord('LANDLINE') } } });
        expect(recordOf(plan.items[1])).toBe(phoneRecord('MOBILE'));

        const ended = Option.getOrThrow(
          yield* build(rowsOf(person()), {
            facts: factsOf({
              contacts: [heldPhone({ recordId: phoneRecord('MOBILE'), seed: 1, usage: 'MOBILE', value: '603123456' })],
            }),
          }),
        );
        const [end] = effectsOf(ended, 'contact-');
        expect(end?.operation).toMatchObject(operations.contactEnd);
        expect(end?.dependsOn).toEqual([{ effectKey: 'party-create', itemKey: 'customer-0' }]);
        expect(tagOf(end)).toBe('EndPartyContactPoint');
        expect(end?.originalTarget?.resourceId).toBe(uuidOf(1));
      }),
  );

  it.effect('changes only the usage on the same record and keeps one number sent under two usages', () =>
    Effect.gen(function* handlesUsage() {
      const usageChange = Option.getOrThrow(
        yield* build(rowsOf(person({ contacts: [phone('603123456', 'LANDLINE')] })), {
          facts: factsOf({
            contacts: [heldPhone({ recordId: phoneRecord('MOBILE'), seed: 1, usage: 'MOBILE', value: '603123456' })],
          }),
        }),
      );
      expect(effectsOf(usageChange, 'contact-').map(({ effectKey }) => effectKey)).toEqual(['contact-update']);
      const twice = Option.getOrThrow(
        yield* build(rowsOf(person({ contacts: [phone('603123456', 'FAX'), phone('+420603123456', 'MOBILE')] }))),
      );
      const [add, duplicate] = effectsOf(twice, 'contact-');
      expect(add?.intent).toMatchObject({ payload: { contactPoint: { usage: 'MOBILE' } } });
      expect(duplicate?.intent).toHaveProperty('status', 'duplicate');
    }),
  );

  it.effect('compares addresses with what Commerce holds: same is nothing, changed is updated, gone is removed', () =>
    Effect.gen(function* changesAddresses() {
      const same = Option.getOrThrow(
        yield* build(rowsOf(person({ addresses: [{ postalAddress, purposes: ['BILLING'] }] })), {
          facts: factsOf({ addresses: [heldAddress({})] }),
        }),
      );
      expect(effectsOf(same, 'address-')).toEqual([]);

      const changed = Option.getOrThrow(
        yield* build(rowsOf(person({ addresses: [{ postalAddress, purposes: ['BILLING'], recipientName: 'Ada' }] })), {
          facts: factsOf({ addresses: [heldAddress({ companyName: 'Hand made' })] }),
        }),
      );
      const [update] = effectsOf(changed, 'address-');
      expect(update?.operation).toMatchObject(operations.addressUpdate);
      expect(update?.intent).toMatchObject({
        payload: {
          expectedRevision: 2,
          recipient: { recipientName: 'Ada' },
          source: { nativeAddressId: uuidOf(90) },
        },
      });

      const gone = Option.getOrThrow(
        yield* build(rowsOf(person()), { facts: factsOf({ addresses: [heldAddress({})] }) }),
      );
      const [removal] = effectsOf(gone, 'address-');
      expect(removal?.operation).toMatchObject(operations.addressRemove);
      expect(tagOf(removal)).toBe('RemoveSavedAddress');
    }),
  );

  it.effect('adds a removed address again on its record, after its order, and replaces one that lost its label', () =>
    Effect.gen(function* revivesAddress() {
      const revived = Option.getOrThrow(
        yield* build(rowsOf(person({ addresses: [{ postalAddress, purposes: ['BILLING'] }] })), {
          facts: factsOf({ addresses: [heldAddress({ lifecycle: 'REMOVED', sourceOrder: 2_000_000_000 })] }),
        }),
      );
      const [add] = effectsOf(revived, 'address-');
      expect(add?.intent).toMatchObject({ payload: { source: { order: 2_000_000_001 } } });
      expect(recordOf(revived.items[1])).toBe(
        symmyCustomerAddressRecordId(childDigest('customer-1'), { purposes: ['BILLING'] }, 0),
      );

      const unlabelled = Option.getOrThrow(
        yield* build(rowsOf(person({ addresses: [{ postalAddress, purposes: ['BILLING'] }] })), {
          facts: factsOf({ addresses: [heldAddress({ label: 'Home' })] }),
        }),
      );
      expect(effectsOf(unlabelled, 'address-').map(({ effectKey }) => effectKey)).toEqual([
        'address-remove',
        'address-add',
      ]);
    }),
  );

  it.effect('writes the note only when it differs and clears one the row no longer states', () =>
    Effect.gen(function* plansNote() {
      expect(noteOf(Option.getOrThrow(yield* build(rowsOf(person()))))).toBeUndefined();
      const written = noteOf(Option.getOrThrow(yield* build(rowsOf(person({ note: 'Prefers invoices' })))));
      expect(written?.dependsOn).toEqual(['retail-profile']);
      expect(written?.intent).toMatchObject({ payload: { note: 'Prefers invoices' } });
      const same = Option.getOrThrow(
        yield* build(rowsOf(person({ note: 'Kept' })), { facts: factsOf({ note: 'Kept' }) }),
      );
      expect(noteOf(same)).toBeUndefined();
      const cleared = Option.getOrThrow(yield* build(rowsOf(person()), { facts: factsOf({ note: 'Old' }) }));
      expect(noteOf(cleared)).toBeDefined();
      expect(noteOf(cleared)?.intent).not.toHaveProperty('payload.note');
    }),
  );

  it.effect('ends a company ICO the row no longer states', () =>
    Effect.gen(function* endsIco() {
      const facts = factsOf({ ico: '27082440', icoRevision: 3, recordId: 'company-1' });
      const [item] = Option.getOrThrow(yield* build(rowsOf(organization()), { facts })).items;
      const ico = item?.effects.find(({ effectKey }) => effectKey === 'ico-set');
      expect(ico?.intent).toMatchObject({ payload: { countryCode: 'CZ', expectedRevision: 3, operation: 'END' } });
      const [without] = Option.getOrThrow(yield* build(rowsOf(organization()))).items;
      expect(without?.effects.map(({ effectKey }) => effectKey)).not.toContain('ico-set');
    }),
  );

  it.effect('yields no plan when what Party holds needs an operation the route does not enroll', () =>
    Effect.gen(function* refusesUnenrolledEnd() {
      const { contactEnd: _end, ...others } = operations;
      const facts = factsOf({
        contacts: [heldPhone({ recordId: phoneRecord('MOBILE'), seed: 1, usage: 'MOBILE', value: '603123456' })],
      });
      expect(
        Option.isNone(yield* build(rowsOf(person()), { facts, template: templateWith(...Object.values(others)) })),
      ).toBe(true);
    }),
  );

  it.effect('yields no plan without a selling legal entity: the profile cannot name one', () =>
    Effect.gen(function* refusesWithoutLegalEntity() {
      expect(Option.isNone(yield* build(rowsOf(person()), { withoutLegalEntity: true }))).toBe(true);
    }),
  );
});

/** A request names each customer once. */
const distinct = (rows: readonly object[]) => rows.map((row, index) => ({ ...row, customerId: `customer-${index}` }));

describe('Symmy customer rows', () => {
  const decode = Schema.decodeUnknownResult(SymmyCustomerRowsSchema);

  it('refuses a request whose customers, contacts and addresses need more plan items than one plan holds', () => {
    // A customer with ten addresses is eleven items; the last customer fills the plan exactly or passes it by one.
    const full = Array.from({ length: Math.floor(SYMMY_BATCH_MAX_PLAN_ITEMS / 11) }, () => withAddresses(10));
    const remaining = SYMMY_BATCH_MAX_PLAN_ITEMS % 11;
    const persons = (count: number) => distinct(Array.from({ length: count }, () => person()));
    expect(Result.isSuccess(decode(distinct([...full, withAddresses(remaining - 1)])))).toBe(true);
    expect(Result.isFailure(decode(distinct([...full, withAddresses(remaining)])))).toBe(true);
    expect(Result.isSuccess(decode(persons(SYMMY_BATCH_MAX_PLAN_ITEMS)))).toBe(true);
    expect(Result.isFailure(decode(persons(SYMMY_BATCH_MAX_PLAN_ITEMS + 1)))).toBe(true);
  });

  it('refuses two rows of one customer: they would be compared with the same facts', () => {
    expect(Result.isFailure(decode([person(), person({ note: 'Other' })]))).toBe(true);
    expect(Result.isSuccess(decode([person(), person({ customerId: 'customer-2' })]))).toBe(true);
  });

  it('refuses an empty request', () => {
    expect(Result.isFailure(decode([]))).toBe(true);
  });
});

describe('Symmy customer import without a buyer VAT status (#2396)', () => {
  const taxDeclare = { entrypointKey: 'commerce.tax.declare-buyer-vat-status', moduleId: 'commerce.tax' } as const;
  const identified = organization({
    officialIdentifiers: [
      { identifierType: 'ICO', value: '27082440' },
      { identifierType: 'CZ_DIC', value: 'CZ27082440' },
    ],
  });

  it.effect('plans a company with an ICO and a DIC and no status, and no effect reaches TAX or states a status', () =>
    Effect.gen(function* withoutStatus() {
      // Even a route that enrolled the TAX declaration gets no TAX effect: nothing in the row states a status.
      const enrolled = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
        ...fullTemplate,
        items: fullTemplate.items.map((item) => ({
          ...item,
          effects: [...item.effects, { effectKey: 'enrolled-tax', operation: { ...taxDeclare, schemaVersion: '1' } }],
        })),
      });
      for (const template of [fullTemplate, enrolled]) {
        const plan = Option.getOrThrow(yield* build(rowsOf(identified), { template }));
        const effects = plan.items.flatMap((item) => item.effects);
        expect(plan.items[0]?.unsupportedBranches).toBeUndefined();
        expect(effects.map(({ effectKey }) => effectKey)).toContain('counterparty-profile');
        expect(effects.some(({ operation }) => operation.moduleId === 'commerce.tax')).toBe(false);
        const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(effects);
        expect(encoded).not.toMatch(/VAT_PAYER|NON_PAYER|vatStatus|buyerVat|vatPayer/u);
      }
    }),
  );

  it('rejects alternate VAT status fields', () => {
    const strict = Schema.decodeUnknownResult(SymmyCustomerRowsSchema, { onExcessProperty: 'error' });
    expect(Result.isSuccess(strict([identified]))).toBe(true);
    for (const stated of [{ vatStatus: 'VAT_PAYER' }, { buyerVatStatus: 'NON_PAYER' }, { vat_payer: true }]) {
      expect(Result.isFailure(strict([{ ...identified, ...stated }])), JSON.stringify(stated)).toBe(true);
    }
  });
});
