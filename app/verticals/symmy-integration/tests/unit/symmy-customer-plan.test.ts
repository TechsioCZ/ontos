import { createHash } from 'node:crypto';

import { DateTime, Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyCustomerRowsSchema } from '../../shared/domain/symmy-customer-batch.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyPartyCommerceIntentSchema } from '../../shared/domain/symmy-party-commerce-intents.ts';
import { buildSymmyCustomerPlan } from '../../src/persistence/symmy-customer-plan.ts';
import { symmyRequestItemKey } from '../../src/persistence/symmy-job-execution-store.ts';
import { SymmyRouteSettingsSchema } from '../../shared/actions/manage-symmy-routes.ts';
import { symmyManagedRouteRequest } from '../../src/ops/symmy-route-templates.ts';
import {
  SymmyRouteEnrollmentRequestSchema,
  symmyRouteInventoryOf,
  symmyRouteRequestRefusals,
} from '../../src/ops/symmy-route-enrollment.ts';

type PlanItem = SymmyFixtureExecutionPlan['items'][number];
type PlanEffect = PlanItem['effects'][number];

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const routeId = '33333333-3333-4333-8333-333333333333';
const authority = { mappingRevision: 'mapping-1', routeId, routeRevision: 'route-1' };
const operations = {
  address: { entrypointKey: 'commerce.customer-context.add-saved-address', moduleId: 'commerce.customer-context' },
  assignPriceGroup: {
    entrypointKey: 'commerce.customer-context.assign-counterparty-price-group',
    moduleId: 'commerce.customer-context',
  },
  buyerVat: { entrypointKey: 'commerce.tax.import-buyer-vat-status', moduleId: 'commerce.tax' },
  contact: { entrypointKey: 'party.registry.add-contact-point', moduleId: 'party.registry' },
  counterpartyProfile: {
    entrypointKey: 'commerce.customer-context.create-counterparty-purchasing-profile',
    moduleId: 'commerce.customer-context',
  },
  create: { entrypointKey: 'party.registry.create-party', moduleId: 'party.registry' },
  ico: {
    entrypointKey: 'commerce.customer-context.change-organization-customer-profile-ico',
    moduleId: 'commerce.customer-context',
  },
  onboard: { entrypointKey: 'party.registry.counterparty-customer-onboard', moduleId: 'party.registry' },
  retail: {
    entrypointKey: 'commerce.customer-context.ensure-retail-customer-profile',
    moduleId: 'commerce.customer-context',
  },
  updateName: { entrypointKey: 'party.registry.update-party', moduleId: 'party.registry' },
} as const;
const templateWith = (...enrolled: readonly (typeof operations)[keyof typeof operations][]) =>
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
          issuerId: 'route-issuer',
          sourceNamespace: 'route-namespace',
          sourceRecordId: 'enrollment',
        },
      },
    ],
    sourceRouteId: routeId,
  });
const fullTemplate = templateWith(...Object.values(operations));

const postalAddress = { addressLine1: '17 Street', city: 'Prague', countryCode: 'CZ', postalCode: '11000' };
interface RowOverrides {
  readonly addresses?: readonly unknown[];
  readonly businessName?: string;
  readonly contacts?: readonly unknown[];
  readonly customerId?: string;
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
const classThree = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
} as const;
const baseClass = { ...classThree, resourceId: '55555555-5555-4555-8555-555555555555' } as const;
const classThreeList = { code: 'SYMMY-T26-TRIDA_3', priceGroupRef: classThree };
const receivedAt = DateTime.makeUnsafe('2026-11-16T10:00:00.000Z');
/** A route without a selling legal entity. */
const noLegalEntity = Option.getOrUndefined(Option.none<string>());
interface BuildOptions {
  readonly idempotencyKey?: string;
  readonly priceGroups?: readonly {
    readonly code: string;
    readonly priceGroupRef: typeof classThree | typeof baseClass;
  }[];
  readonly template?: SymmyFixtureExecutionPlan;
  readonly withoutLegalEntity?: boolean;
}
const build = (rows: ReturnType<typeof rowsOf>, options: BuildOptions = {}) =>
  buildSymmyCustomerPlan({
    authority,
    digest,
    idempotencyKey: options.idempotencyKey ?? 'customer-key-1',
    legalEntityId: options.withoutLegalEntity === true ? noLegalEntity : legalEntityId,
    priceGroups: options.priceGroups ?? [classThreeList],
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

describe('Symmy customer plan from the public rows', () => {
  it.effect('pins explicit VAT status and receipt time only on the TAX import', () =>
    Effect.gen(function* vatPlan() {
      for (const vatPayer of [true, false]) {
        const plan = Option.getOrThrow(yield* build(rowsOf({ ...organization(), vatPayer })));
        const durable = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema, {
          onExcessProperty: 'error',
        })(plan);
        expect(
          durable.items
            .flatMap((item) => item.effects)
            .filter((effect) => JSON.stringify(effect.intent).includes('vatPayer')),
        ).toMatchObject([
          {
            effectKey: 'buyer-vat-status',
            intent: { payload: { observedAt: DateTime.formatIso(receivedAt), vatPayer } },
          },
        ]);
      }
      const omitted = Option.getOrThrow(yield* build(rowsOf(organization())));
      expect(JSON.stringify(omitted)).not.toContain('vatPayer');
      const decode = Schema.decodeUnknownOption(SymmyCustomerRowsSchema, { onExcessProperty: 'error' });
      expect(Option.isNone(decode([{ ...person(), vatPayer: false }]))).toBe(true);
      expect(Option.isNone(decode([{ ...organization(), vatPayer: 'false' }]))).toBe(true);
    }),
  );

  it.effect('delivers the effective discount only to the correct profile owner including an explicit reset', () =>
    Effect.gen(function* discountPlan() {
      const plan = Option.getOrThrow(
        yield* build(rowsOf({ ...person(), dealerDiscountBps: 1250 }, { ...organization(), dealerDiscountBps: 0 })),
      );
      const effects = plan.items.flatMap((item) => item.effects);
      expect(effects.find(({ effectKey }) => effectKey === 'retail-profile')?.intent).toMatchObject({
        payload: { dealerDiscountBps: 1250 },
      });
      expect(effects.find(({ effectKey }) => effectKey === 'counterparty-profile')?.intent).toMatchObject({
        payload: { dealerDiscountBps: 0 },
      });
    }),
  );

  it.effect('the actual managed customer template admits and plans the governed organization-name path', () =>
    Effect.gen(function* managedOrganizationPlan() {
      const route = Result.getOrThrow(
        symmyManagedRouteRequest({
          routeKey: 'customersBatch',
          scope: { legalEntityId, principalId: '44444444-4444-4444-8444-444444444444', tenantId },
          settings: yield* Schema.decodeUnknownEffect(SymmyRouteSettingsSchema)({
            retentionDays: 30,
            source: { issuerId: 'route-issuer', sourceNamespace: 'route-namespace' },
          }),
        }),
      );
      const inventory = Option.getOrThrow(symmyRouteInventoryOf('customersBatch'));
      expect(symmyRouteRequestRefusals(route, inventory)).toEqual([]);
      expect(
        inventory.operations.find(({ entrypointKey }) => entrypointKey === 'party.registry.update-party'),
      ).toMatchObject({
        reads: [{ entrypointKey: 'party.registry.api.organization-record-facts', schemaVersion: '1' }],
      });
      const template = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)(route.configuration);
      const plan = Option.getOrThrow(yield* build(rowsOf(organization()), { template }));
      expect(plan.items.flatMap(({ effects }) => effects.map(({ intent }) => intent?._tag))).toContain(
        'UpdateOrganizationNameFromParty',
      );
      const withoutNameUpdate = yield* Schema.decodeUnknownEffect(SymmyRouteEnrollmentRequestSchema)({
        ...route,
        configuration: {
          ...route.configuration,
          items: route.configuration.items.map((item) => ({
            ...item,
            effects: item.effects.filter(({ operation }) => operation.entrypointKey !== 'party.registry.update-party'),
          })),
        },
      });
      expect(symmyRouteRequestRefusals(withoutNameUpdate, inventory)).toEqual([]);
      expect(
        Option.isNone(
          yield* build(rowsOf(organization()), {
            template: yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)(
              withoutNameUpdate.configuration,
            ),
          }),
        ),
      ).toBe(true);
    }),
  );
  it.effect('plans a person as its Party, customer relationship and retail profile, in dependency order', () =>
    Effect.gen(function* plansPerson() {
      const plan = Option.getOrThrow(yield* build(rowsOf(person())));
      expect(keysOf(plan)).toEqual([
        { effects: ['party-create', 'counterparty-onboard', 'retail-profile'], itemKey: 'customer-0' },
      ]);
      const [item] = plan.items;
      const [create, onboard, profile] = item?.effects ?? [];
      expect(create?.dependsOn).toBeUndefined();
      expect(onboard?.dependsOn).toEqual(['party-create']);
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
      expect(tagOf(onboard)).toBe('OnboardCounterpartyCustomerFromParty');
      expect(onboard?.intent).toMatchObject({
        fromPartyEffect: { effectKey: 'party-create', itemKey: 'customer-0' },
        payload: {
          counterpartyProvenance: {
            evidenceReference: 'customer-1',
            method: 'APPROVED_COMMERCIAL_RELATIONSHIP',
            reason: 'The explicit Symmy customer record asserts a counterparty context for this person.',
            source: routeId,
          },
          customerEvidence: {
            evidenceReference: 'customer-1',
            method: 'APPROVED_PURCHASING_RELATIONSHIP',
            reason: 'The explicit Symmy customer record asserts the CUSTOMER role.',
            source: routeId,
          },
          sourceReference: { recordId: 'customer-1' },
          validFrom: '2026-11-16T10:00:00.000Z',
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
        { effects: ['party-create', 'counterparty-onboard', 'counterparty-profile'], itemKey: 'customer-0' },
        { effects: ['organization-name-update'], itemKey: 'customer-name-0' },
      ]);
      const [item, name] = plan.items;
      const [create, onboard, profile] = item?.effects ?? [];
      expect(onboard?.dependsOn).toEqual([
        'party-create',
        { effectKey: 'organization-name-update', itemKey: 'customer-name-0' },
      ]);
      expect(name?.effects[0]?.dependsOn).toEqual([{ effectKey: 'party-create', itemKey: 'customer-0' }]);
      const nameIntent = yield* Schema.decodeUnknownEffect(
        SymmyPartyCommerceIntentSchema.pipe(Schema.toTaggedUnion('_tag')).cases.UpdateOrganizationNameFromParty,
      )(name?.effects[0]?.intent);
      expect(nameIntent).toMatchObject({
        fromPartyEffect: { effectKey: 'party-create', itemKey: 'customer-0' },
        payload: { businessName: 'Acme', provenanceMethod: 'CLIENT_SOURCE_ASSERTION' },
      });
      expect(recordOf(name)).toBe(recordOf(item));
      expect(name?.sourceOccurrenceId).not.toBe(item?.sourceOccurrenceId);
      expect(plan.items.map(({ itemKey }) => symmyRequestItemKey(itemKey))).toEqual(['customer-0', 'customer-0']);
      expect(profile?.dependsOn).toEqual(['counterparty-onboard']);
      expect(tagOf(create)).toBe('PartyCreate');
      expect(create?.intent).toMatchObject({
        payload: { candidate: { businessName: 'Acme', evidenceRefs: [], partyType: 'ORGANIZATION' } },
      });
      expect(tagOf(onboard)).toBe('OnboardCounterpartyCustomerFromParty');
      expect(onboard?.intent).toMatchObject({
        payload: { sourceReference: { recordId: 'company-1' }, validFrom: '2026-11-16T10:00:00.000Z' },
      });
      expect(tagOf(profile)).toBe('CreateCounterpartyProfileFromCounterparty');
      expect(profile?.intent).toMatchObject({
        fromCounterpartyEffect: { effectKey: 'counterparty-onboard', itemKey: 'customer-0' },
        payload: { subject: { kind: 'COUNTERPARTY' } },
      });
    }),
  );

  it.effect('imports explicit VAT status after onboarding and profile resolution', () =>
    Effect.gen(function* planVat() {
      const template = templateWith(...Object.values(operations).filter((op) => op !== operations.buyerVat));
      for (const vatPayer of [true, false]) {
        const rows = rowsOf({ ...organization(), vatPayer });
        expect(Option.isNone(yield* build(rows, { template }))).toBe(true);
        const plan = Option.getOrThrow(yield* build(rows));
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
              sourceRevision: `symmy-customer-revision-${yield* digest('customer-revision\u0000customer-key-1')}`,
              vatPayer,
            },
          },
          operation: { ...operations.buyerVat, schemaVersion: '1' },
        });
      }
      const omitted = Option.getOrThrow(yield* build(rowsOf(organization()), { template }));
      expect(omitted.items[0]?.effects.map(({ effectKey }) => effectKey)).not.toContain('buyer-vat-status');
    }),
  );

  it.effect('assigns the price class of a company to the profile the same job returns', () =>
    Effect.gen(function* planPriceClass() {
      const rows = rowsOf({ ...organization(), dealerDiscountBps: 4500, priceGroupCode: 'SYMMY-T26-TRIDA_3' });
      const template = templateWith(...Object.values(operations).filter((op) => op !== operations.assignPriceGroup));
      expect(Option.isNone(yield* build(rows, { template }))).toBe(true);
      const plan = Option.getOrThrow(yield* build(rows));
      const assign = plan.items[0]?.effects.find(({ effectKey }) => effectKey === 'price-group-assign');
      expect(assign).toMatchObject({
        dependsOn: ['counterparty-onboard', 'counterparty-profile'],
        intent: {
          _tag: 'AssignCounterpartyPriceGroupFromProfileEffect',
          fromProfileEffect: { effectKey: 'counterparty-profile', itemKey: 'customer-0' },
          payload: { priceGroupRef: classThree, source: { recordId: 'company-1' } },
        },
        operation: { ...operations.assignPriceGroup, schemaVersion: '1' },
      });
      expect(
        plan.items[0]?.effects.find(({ effectKey }) => effectKey === 'counterparty-profile')?.intent,
      ).toMatchObject({ payload: { dealerDiscountBps: 4500 } });
      expect(plan.items[0]?.unsupportedBranches).toBeUndefined();
    }),
  );

  it.effect('reports a price class no price list answers to and still imports the company', () =>
    Effect.gen(function* unknownClass() {
      const plan = Option.getOrThrow(yield* build(rowsOf({ ...organization(), priceGroupCode: 'TRIDA_99' })));
      expect(plan.items[0]?.effects.map(({ effectKey }) => effectKey)).toEqual([
        'party-create',
        'counterparty-onboard',
        'counterparty-profile',
      ]);
      expect(plan.items[0]?.unsupportedBranches).toEqual([{ branchKey: 'price-group', kind: 'PriceHint' }]);
      const decode = Schema.decodeUnknownOption(SymmyCustomerRowsSchema);
      expect(Option.isNone(decode([{ ...person(), priceGroupCode: 'SYMMY-T26-TRIDA_3' }]))).toBe(true);
    }),
  );

  it.effect('plans a class change only for a code a price list answers to, and the discount apart from it', () =>
    Effect.gen(function* classReactions() {
      const withBase = [classThreeList, { code: 'TRIDA_1', priceGroupRef: baseClass }];
      const hint = [{ branchKey: 'price-group', kind: 'PriceHint' }];
      const cases = [
        // No code: neither an assignment nor a removal, whatever class the company holds.
        { assigned: [], hinted: false, priceGroups: withBase, stated: {} },
        // The base class is a code like any other: without its price list nothing moves the company back to it.
        { assigned: [], hinted: true, priceGroups: [classThreeList], stated: { priceGroupCode: 'TRIDA_1' } },
        { assigned: [baseClass], hinted: false, priceGroups: withBase, stated: { priceGroupCode: 'TRIDA_1' } },
        {
          assigned: [classThree],
          hinted: false,
          priceGroups: withBase,
          stated: { priceGroupCode: 'SYMMY-T26-TRIDA_3' },
        },
      ];
      for (const { assigned, hinted, priceGroups, stated } of cases) {
        for (const discount of [{}, { dealerDiscountBps: 0 }, { dealerDiscountBps: 4500 }]) {
          const plan = Option.getOrThrow(
            yield* build(rowsOf({ ...organization(), ...discount, ...stated }), { priceGroups }),
          );
          const effects = plan.items.flatMap((item) => item.effects);
          const classSteps = effects.filter(({ operation }) => operation.entrypointKey.includes('price-group'));
          expect(classSteps).toMatchObject(
            assigned.map((priceGroupRef) => ({
              intent: { payload: { priceGroupRef } },
              operation: operations.assignPriceGroup,
            })),
          );
          expect(classSteps).toHaveLength(assigned.length);
          expect(plan.items[0]?.unsupportedBranches ?? []).toEqual(hinted ? hint : []);
          const profile = effects.find(({ effectKey }) => effectKey === 'counterparty-profile')?.intent;
          expect(profile).toMatchObject({ payload: discount });
          if (!('dealerDiscountBps' in discount)) {
            expect(profile).not.toHaveProperty('payload.dealerDiscountBps');
          }
        }
      }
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
        { effects: ['party-create', 'counterparty-onboard', 'retail-profile'], itemKey: 'customer-0' },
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
      expect(recordOf(first)).toMatch(/^symmy-contact:[0-9a-f]{64}$/u);
      expect(recordOf(second)).toMatch(/^symmy-contact:[0-9a-f]{64}$/u);
      expect(recordOf(first)).not.toBe(recordOf(second));
      expect(recordOf(first)).not.toBe(recordOf(customer));
    }),
  );

  it.effect('gives the e-mail for electronic documents a record apart from the main e-mail with the same address', () =>
    Effect.gen(function* plansDocumentsEmail() {
      const email = { preferred: false, type: 'EMAIL' as const, value: 'firma@example.test' };
      const plan = Option.getOrThrow(
        yield* build(rowsOf(organization({ contacts: [email, { ...email, usage: 'DOCUMENTS' }] }))),
      );
      const contacts = plan.items.filter(({ itemKey }) => itemKey.startsWith('contact-'));
      expect(contacts[1]?.effects[0]?.intent).toMatchObject({ payload: { contactPoint: { usage: 'DOCUMENTS' } } });
      expect(recordOf(contacts[0])).not.toBe(recordOf(contacts[1]));
    }),
  );

  it.effect('classifies an organization contact as business sensitive', () =>
    Effect.gen(function* plansOrganizationContact() {
      const plan = Option.getOrThrow(yield* build(rowsOf(organization({ contacts: contactsOf(1) }))));
      const contact = plan.items.find(({ itemKey }) => itemKey === 'contact-0-0');
      expect(contact?.effects[0]?.intent).toMatchObject({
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
        { effects: ['party-create', 'counterparty-onboard', 'retail-profile'], itemKey: 'customer-0' },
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
      expect(recordOf(first)).toMatch(/^symmy-address:[0-9a-f]{64}$/u);
      expect(recordOf(second)).toMatch(/^symmy-address:[0-9a-f]{64}$/u);
      expect(recordOf(first)).not.toBe(recordOf(second));
      expect(first?.sourceOccurrenceId).not.toBe(second?.sourceOccurrenceId);
      // The saved address is its own source record: a native saved address binds one record to one address.
      expect(recordOf(first)).not.toBe(recordOf(customer));
    }),
  );

  it.effect('gives a padded address the source record and the payload of the same address without padding', () =>
    Effect.gen(function* plansPaddedAddress() {
      const planned = (address: typeof postalAddress) =>
        build(rowsOf(person({ addresses: [{ postalAddress: address, purposes: ['DELIVERY'] }] }))).pipe(
          Effect.map((plan) => Option.getOrThrow(plan).items.find(({ itemKey }) => itemKey === 'address-0-0')),
        );
      const plain = yield* planned(postalAddress);
      const padded = yield* planned({ ...postalAddress, addressLine1: ' 17 Street ', city: 'Prague\t' });
      expect(plain).toBeDefined();
      expect(padded).toEqual(plain);
    }),
  );

  it.effect('saves an organization address after both the counterparty role and the counterparty profile', () =>
    Effect.gen(function* plansOrganizationAddress() {
      const plan = Option.getOrThrow(yield* build(rowsOf(organization({ addresses: addressesOf(1) }))));
      const address = plan.items.find(({ itemKey }) => itemKey === 'address-0-0');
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

  it.effect('plans the separate organization-name occurrence, and an item per contact and address', () =>
    Effect.gen(function* plansWorstCase() {
      // 4 + 4 contacts + 10 addresses = 18 effects over 16 items.
      const plan = Option.getOrThrow(
        yield* build(rowsOf(organization({ addresses: addressesOf(10), contacts: contactsOf(4) }))),
      );
      expect(plan.items).toHaveLength(16);
      expect(plan.items.flatMap((item) => item.effects)).toHaveLength(18);
      expect(plan.items[0]?.effects).toHaveLength(3);
      const decoded = Schema.decodeUnknownResult(SymmyFixtureExecutionPlanSchema);
      expect(Result.isSuccess(decoded(yield* Schema.encodeEffect(SymmyFixtureExecutionPlanSchema)(plan)))).toBe(true);
      const widest = Option.getOrThrow(
        yield* build(rowsOf(organization({ addresses: addressesOf(10), contacts: contactsOf(10) }))),
      );
      expect(widest.items).toHaveLength(22);
    }),
  );

  it.effect('writes the ICO and the DIČ of an organization to its Party', () =>
    Effect.gen(function* plansIdentifiers() {
      const identifiers = [
        { identifierType: 'ICO', value: '27082440' },
        { identifierType: 'CZ_DIC', value: 'CZ27082440' },
      ];
      const plan = Option.getOrThrow(yield* build(rowsOf(organization({ officialIdentifiers: identifiers }))));
      const [item] = plan.items;
      expect(item?.unsupportedBranches).toBeUndefined();
      // The company ICO is no profile effect of its own: Party keeps it beside the DIČ.
      expect(item?.effects.map(({ effectKey }) => effectKey)).toEqual([
        'party-create',
        'counterparty-onboard',
        'counterparty-profile',
      ]);
      const [create] = item?.effects ?? [];
      expect(create?.intent).toMatchObject({ payload: { candidate: { officialIdentifiers: identifiers } } });
      expect(Result.isSuccess(Schema.decodeUnknownResult(SymmyPartyCommerceIntentSchema)(create?.intent))).toBe(true);
      const [without] = Option.getOrThrow(yield* build(rowsOf(person()))).items;
      expect(without?.unsupportedBranches).toBeUndefined();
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
      expect(item?.effects[0]?.intent).toMatchObject({
        payload: { candidate: { officialIdentifiers: [{ identifierType: 'ICO', value: '19' }] } },
      });
    }),
  );

  it.effect('reports an ICO it cannot write instead of dropping it', () =>
    Effect.gen(function* reportsUnwritten() {
      const ico = [{ identifierType: 'ICO', value: '27082440' }];
      const hint = [{ branchKey: 'identifier', kind: 'IdentifierHint' }];
      for (const value of ['0', '-', '---', '27082441']) {
        const [item] = Option.getOrThrow(
          yield* build(
            rowsOf(
              organization({
                businessName: 'Example  Company',
                officialIdentifiers: [{ identifierType: 'ICO', value }],
              }),
            ),
          ),
        ).items;
        expect(item?.unsupportedBranches).toEqual(hint);
        expect(item?.effects[0]?.intent).toMatchObject({
          payload: { candidate: { businessName: 'Example  Company', officialIdentifiers: [] } },
        });
      }
      // A person's ICO is not written: a person is no company.
      const [forPerson] = Option.getOrThrow(yield* build(rowsOf(person({ officialIdentifiers: ico })))).items;
      expect(forPerson?.unsupportedBranches).toEqual(hint);
      expect(forPerson?.effects.map(({ effectKey }) => effectKey)).toEqual([
        'party-create',
        'counterparty-onboard',
        'retail-profile',
      ]);
      expect(forPerson?.effects[0]?.intent).toMatchObject({ payload: { candidate: { officialIdentifiers: [] } } });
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
      expect(conflicting?.effects[0]?.intent).toMatchObject({ payload: { candidate: { officialIdentifiers: [] } } });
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

  it.effect('keeps source identity stable across organization-name changes and replays', () =>
    Effect.gen(function* stableNameIdentity() {
      const first = Option.getOrThrow(yield* build(rowsOf(organization())));
      const replay = Option.getOrThrow(yield* build(rowsOf(organization())));
      const changed = Option.getOrThrow(
        yield* build(rowsOf(organization({ businessName: 'Renamed company' })), { idempotencyKey: 'fresh-name-key' }),
      );
      expect(replay).toEqual(first);
      expect(changed.items.map(recordOf)).toEqual(first.items.map(recordOf));
      expect(changed.items.map(occurrenceOf)).not.toEqual(first.items.map(occurrenceOf));
      expect(changed.items[1]?.effects[0]?.intent).toMatchObject({ payload: { businessName: 'Renamed company' } });
      expect(changed.items[1]?.effects[0]?.intent).not.toHaveProperty('payload.partyRef');
      expect(changed.items[1]?.effects[0]?.intent).not.toHaveProperty('payload.expectedRevision');
    }),
  );

  it.effect('requires exact update enrollment even when organization creation is enrolled', () =>
    Effect.gen(function* requiresNameCapability() {
      const createOnly = templateWith(operations.create, operations.onboard, operations.counterpartyProfile);
      expect(Option.isNone(yield* build(rowsOf(organization()), { template: createOnly }))).toBe(true);
      const otherSource = templateWith(operations.updateName);
      const mixed = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
        ...createOnly,
        items: [
          ...createOnly.items,
          ...otherSource.items.map((item) => ({
            ...item,
            itemKey: 'other-source',
            source: { ...item.source, sourceNamespace: 'unrelated-source' },
          })),
        ],
      });
      expect(Option.isNone(yield* build(rowsOf(organization()), { template: mixed }))).toBe(true);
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
      const personOnly = templateWith(operations.create, operations.onboard, operations.retail);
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

  it.effect('yields no plan without a selling legal entity: the profile cannot name one', () =>
    Effect.gen(function* refusesWithoutLegalEntity() {
      expect(Option.isNone(yield* build(rowsOf(person()), { withoutLegalEntity: true }))).toBe(true);
    }),
  );
});

describe('Symmy customer rows', () => {
  const decode = Schema.decodeUnknownResult(SymmyCustomerRowsSchema);

  it('refuses no request by the plan items its customers need', () => {
    expect(Result.isSuccess(decode(Array.from({ length: 13 }, () => withAddresses(10))))).toBe(true);
    expect(Result.isSuccess(decode(Array.from({ length: 129 }, () => person())))).toBe(true);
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
      const enrolled = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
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
