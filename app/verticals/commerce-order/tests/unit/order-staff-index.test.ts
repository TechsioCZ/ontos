import { AccessDeclarationSchema, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding, OperationalScope } from '@app/core-runtime';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  CORE_SEARCH_STAFF_NO_EPOCH,
  coreSearchStaffRegistrationFingerprint,
} from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffUnitRegistration,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { DateTime, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { OrderStaffRecordSchema } from '../../shared/domain/order-staff-record.ts';
import {
  orderStaffIndexRelated,
  orderStaffIndexUnit,
  upsertOrderStaffIndexEntry,
} from '../../src/search/order.staff-index.ts';
import { orderStaffIndexEntry } from '../../src/services/order-staff-index.service.ts';
import type { OrderStaffRow } from '../../src/services/order-staff-records.ts';
import { commerceOrderManifest } from '../../vertical.manifest.ts';

/*
 * The Order unit of the OntOS Search staff corpus, on Core's in-memory staff corpus (the oracle of the Core page
 * routines) with the registration the deployment publishes. A staff member granted `commerce.order.order.summary.read` in the
 * Order's selling Legal Entity finds it by a prefix of its number but never by its delivery city; without that grant, or with
 * another company selected, the page has no hit and a zero total. A changed Order is searched as changed by the next
 * page: its entry is written by the change itself, not caught up later.
 */

const tenantId = '10000000-0000-4000-8000-0000000000c1';
const companyA = '10000000-0000-4000-8000-0000000000ca';
const companyB = '10000000-0000-4000-8000-0000000000cb';
const CONSUMER = 'ontos-search';

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '10000000-0000-4000-8000-0000000000d2',
  authContextRef: 'better-auth-session:order-staff-index-test',
  authMethod: 'session',
  principalId: '10000000-0000-4000-8000-0000000000d1',
  tenantId,
});
/** The tenant-wide scope of a unit's epoch change (a first build). */
const tenantScope: OperationalScope = { ...principal, correlationId: 'order-staff-index-test' };
/** A request with the company `legalEntityId` selected. */
const scopeOf = (legalEntityId: string): OperationalScope => ({ ...tenantScope, legalEntityId });

const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'secondary', typo: true, weightClass: 'B' },
    { key: 'body', typo: false, weightClass: 'C' },
  ],
});
const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
const lexicalScopeInput = {
  actualLanguage: 'cs',
  consumer: CONSUMER,
  consumerScope: 'staff-corpus',
  tenantId,
} as const;
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScopeInput);
const binding: CoreSearchStructuredBinding = {
  fingerprint: profileFingerprint,
  lexicalScope,
  profile,
  slicePin: coreSearchStableJson(lexicalScope),
};
const corpusInput = {
  moduleId: CONSUMER,
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: CONSUMER },
  resourceType: 'ontos-search.entry',
  tenantId,
} as const;

/** The Order registrations exactly as the deployment contract publishes them. */
const registrations = projectOntosStaffSearchRegistrations(commerceOrderManifest) ?? [];
const orderRegistration = registrations.find(({ unit }) => unit.resourceType === orderStaffIndexUnit.resourceType);
if (orderRegistration === undefined) {
  throw new Error('Commerce Order registers no staff search unit for an Order');
}

/** A staff member whose `commerce.order.order.summary.read` decision admits every Order of `legalEntityIds`. */
const grantedIn = (...legalEntityIds: readonly string[]): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds,
      predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
      registrationFingerprint: coreSearchStaffRegistrationFingerprint(orderRegistration, profileFingerprint),
      tenantWide: false,
      unit: orderStaffIndexUnit,
    },
  ],
});
/** A staff member without the Order read: Core is asked with no Order unit at all. */
const ungranted: CoreSearchStaffAuthorization = { units: [] };

const textQuery = (text: string): CoreSearchStructuredPageRequestInput => ({
  binding: 'order-staff-index-test',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  lexical: {
    query: text,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix: true, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: lexicalScopeInput,
      slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
    },
  },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusInput,
});

const orderOf = (legalEntityId: string, number: string, completed: boolean, city: string): OrderStaffRow => ({
  legalEntityId,
  record: Schema.decodeUnknownSync(OrderStaffRecordSchema)({
    acceptedAt: '2026-12-11T10:00:00Z',
    bundleVersion: 'order-acceptance-bundle.v1',
    committedAt: DateTime.formatIso(DateTime.makeUnsafe('2026-12-11T10:00:00Z')),
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: '10000000-0000-4000-8000-0000000000e1',
      resourceType: 'party.registry.counterparty',
      tenantId,
    },
    deliveryAddress: { addressLine1: 'Křenová 12', city, countryCode: 'CZ', postalCode: '602 00' },
    invoiceAddress: { addressLine1: 'Na Příkopě 1', city: 'Praha', countryCode: 'CZ', postalCode: '110 00' },
    lines: [
      {
        configuration: {},
        lineId: 'one',
        lineTotal: { amount: '1210', currency: 'CZK' },
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: 'p1',
          resourceType: 'commerce.catalog.product',
          tenantId,
        },
        quantity: 1,
        tax: { amount: '210', currency: 'CZK' },
        unitPrice: { amount: '1000', currency: 'CZK' },
      },
    ],
    number,
    orderRef: {
      moduleId: 'commerce.order',
      resourceId: `order:${number}`,
      resourceType: 'commerce.order.order',
      tenantId,
    },
    purchaseValue: { amount: '1000', currency: 'CZK' },
    status: completed ? 'COMPLETED' : 'COMMITTED',
    storefrontId: 'akros-storefront',
    totals: {
      subtotal: { amount: '1000', currency: 'CZK' },
      tax: { amount: '210', currency: 'CZK' },
      total: { amount: '1210', currency: 'CZK' },
    },
  }),
  version: completed ? '2' : '1',
});

/** Party Registry's Party unit, as an Order's buyer relation names it. */
const PARTY_UNIT = orderStaffIndexRelated.buyer;
const PARTY_ID = '10000000-0000-4000-8000-0000000000f1';
/** The buyer Counterparty every Order of `orderOf` names, an alias of `PARTY_ID`. */
const BUYER_COUNTERPARTY = '10000000-0000-4000-8000-0000000000e1';
/** The Party unit's registration: a tenant-wide Party read whose title is the Party name. */
const partyRegistration: CoreSearchStaffUnitRegistration = {
  declaration: {
    dimensions: ['legal-entity', 'record-key'],
    exactLookup: true,
    fieldGrantsInexpressible: false,
    legalEntityScope: 'optional',
    searchable: true,
  },
  fields: { body: [], identifiers: [], secondary: [], title: 'title' },
  listRead: {
    accessDeclaration: Schema.decodeSync(AccessDeclarationSchema)({
      key: 'party.registry.party.search',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'parties', level: 'basic' },
      risk: 'sensitive',
      selectors: [],
    }),
    accessFieldGroups: [],
    fieldGates: [{ field: 'title', gates: [] }],
    readKey: 'party.registry.api.parties-search',
  },
  unit: PARTY_UNIT,
};
/** A tenant-wide Party search decision; `nameHidden` without the Party identity read (title and class A hidden). */
const partySearch = (nameHidden: boolean): CoreSearchStaffAuthorization['units'][number] => ({
  hiddenTitle: nameHidden,
  hiddenWeightClasses: nameHidden ? ['A'] : [],
  legalEntityIds: [],
  predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
  registrationFingerprint: coreSearchStaffRegistrationFingerprint(partyRegistration, profileFingerprint),
  tenantWide: true,
  unit: PARTY_UNIT,
});

const NUMBER_A = '1234560001';
const NUMBER_B = '1234560002';

describe('Order staff entry', () => {
  it('carries the Order number as title and codes, and omits addresses and amounts', () => {
    const entry = orderStaffIndexEntry(orderOf(companyA, NUMBER_A, false, 'Brno'));
    expect(entry.title).toContain(NUMBER_A);
    expect(entry.legalEntityId).toBe(companyA);
    expect(entry.listAccess).toEqual({ recordKey: `order:${NUMBER_A}` });
    expect(entry.fields.orderId.map(({ value }) => value)).toEqual([NUMBER_A, `order:${NUMBER_A}`]);
    expect(entry.fields.deliveryAddress).toBeUndefined();
    expect(entry.fields.invoiceAddress).toBeUndefined();
    expect(entry.fields.total).toBeUndefined();
    expect(entry.fields.status?.value).toContain('committed');
  });

  it.effect('is found only by staff granted the Order read in its company, and changes with the Order', () =>
    Effect.gen(function* orderStaffSearch() {
      const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
        binding,
        corpus: yield* Schema.decodeEffect(CoreSearchProjectionUnitSchema)(corpusInput),
        units: registrations,
      });
      const writer = corpus.writer(orderStaffIndexUnit.writerModuleKey);
      const write = (row: OrderStaffRow) =>
        upsertOrderStaffIndexEntry(orderStaffIndexEntry(row), scopeOf(row.legalEntityId)).pipe(
          Effect.provideService(CoreSearchStaffWriter, writer),
        );
      const search = (text: string, authorization: CoreSearchStaffAuthorization, legalEntityId = companyA) =>
        corpus.queryPage(textQuery(text), authorization, scopeOf(legalEntityId)).pipe(
          Effect.map((page) => ({
            hits: page.hits.map(({ document }) => document.ref.resourceId),
            total: page.total,
          })),
        );

      // The unit serves (the first build of an empty company), then the commits write their Orders' entries.
      const { buildingEpoch } = yield* writer.changeEpoch(
        { kind: 'begin-first', unit: orderStaffIndexUnit },
        tenantScope,
      );
      yield* writer.changeEpoch(
        {
          expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
          kind: 'flip',
          nextEpoch: buildingEpoch ?? '',
          unit: orderStaffIndexUnit,
        },
        tenantScope,
      );
      yield* write(orderOf(companyA, NUMBER_A, false, 'Brno'));
      yield* write(orderOf(companyB, NUMBER_B, false, 'Ostrava'));
      const found = { hits: [`order:${NUMBER_A}`], total: 1 };
      const nothing = { hits: [], total: 0 };

      // Granted in company A: a prefix of the number finds company A's Order only.
      expect(yield* search('123456', grantedIn(companyA))).toEqual(found);
      expect(yield* search('Brno', grantedIn(companyA))).toEqual(nothing);
      expect(yield* search('Ostrava', grantedIn(companyA))).toEqual(nothing);
      // Without the grant nothing is found and nothing is counted, though both Orders are indexed.
      expect(yield* search('123456', ungranted)).toEqual(nothing);
      expect(yield* search('Brno', ungranted)).toEqual(nothing);
      // A grant in company A admits nothing while company B is selected; company B's grant finds its own Order.
      expect(yield* search('Brno', grantedIn(companyA), companyB)).toEqual(nothing);
      expect(yield* search('123456', grantedIn(companyB), companyB)).toEqual({
        hits: [`order:${NUMBER_B}`],
        total: 1,
      });

      // Approval consumption does not imply fulfillment.
      expect(yield* search('dokončená', grantedIn(companyA))).toEqual(nothing);
      yield* write(orderOf(companyA, NUMBER_A, true, 'Brno'));
      expect(yield* search('spotřebováno', grantedIn(companyA))).toEqual(found);
      expect(yield* search('přijatá', grantedIn(companyA))).toEqual(found);
    }),
  );

  it.effect('is found by its buyer Party name only by staff who may see the Party name, renamed in the next page', () =>
    Effect.gen(function* orderByBuyerName() {
      const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
        binding,
        corpus: yield* Schema.decodeEffect(CoreSearchProjectionUnitSchema)(corpusInput),
        units: [...registrations, partyRegistration],
      });
      const orders = corpus.writer(orderStaffIndexUnit.writerModuleKey);
      const party = corpus.writer(PARTY_UNIT.writerModuleKey);
      yield* Effect.forEach(
        [
          [orders, orderStaffIndexUnit],
          [party, PARTY_UNIT],
        ] as const,
        ([writer, unit]) =>
          writer
            .changeEpoch({ kind: 'begin-first', unit }, tenantScope)
            .pipe(
              Effect.flatMap(({ buildingEpoch }) =>
                writer.changeEpoch(
                  { expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH, kind: 'flip', nextEpoch: buildingEpoch ?? '', unit },
                  tenantScope,
                ),
              ),
            ),
        { discard: true },
      );
      // Party Registry names the Party in its own entry and the buyer's Counterparty as its alias.
      const nameParty = (name: string, version: string) =>
        party.write(
          {
            columns: { listAccess: { recordKey: PARTY_ID, teamIds: [] }, unit: PARTY_UNIT },
            kind: 'upsert',
            resourceId: PARTY_ID,
            structured: {
              codes: [],
              facets: [],
              fields: [
                {
                  role: 'title',
                  source: { fact: 'title', grants: { display: true, match: true }, revision: version },
                  text: name,
                },
              ],
              members: [],
              metrics: [],
            },
            title: name,
            version,
          },
          tenantScope,
        );
      yield* nameParty('Novák Strojírny', '1');
      yield* party.alias(
        { aliases: [{ aliasKey: BUYER_COUNTERPARTY, recordKey: PARTY_ID }], unit: PARTY_UNIT },
        tenantScope,
      );
      yield* upsertOrderStaffIndexEntry(
        orderStaffIndexEntry(orderOf(companyA, NUMBER_A, false, 'Brno')),
        scopeOf(companyA),
      ).pipe(Effect.provideService(CoreSearchStaffWriter, orders));
      const search = (text: string, authorization: CoreSearchStaffAuthorization) =>
        corpus.queryPage(textQuery(text), authorization, scopeOf(companyA)).pipe(
          Effect.map((page) => ({
            hits: page.hits.map(({ document }) => document.ref.resourceId),
            total: page.total,
          })),
        );
      const order = `order:${NUMBER_A}`;
      const withName = { units: [...grantedIn(companyA).units, partySearch(false)] };
      const withoutName = { units: [...grantedIn(companyA).units, partySearch(true)] };

      // With the Order read and the Party name: the Party and its Order.
      expect(yield* search('Novák', withName)).toEqual({ hits: [PARTY_ID, order], total: 2 });
      // Without the Party identity read the name finds and counts nothing, the Order included.
      expect(yield* search('Novák', withoutName)).toEqual({ hits: [], total: 0 });
      // Without the Order read only the Party is found; the Order is neither returned nor counted.
      expect(yield* search('Novák', { units: [partySearch(false)] })).toEqual({ hits: [PARTY_ID], total: 1 });

      // A rename in Party Registry's own commit: the next page finds the Order by the new name only.
      yield* nameParty('Svoboda Kovárna', '2');
      expect(yield* search('Svoboda', withName)).toEqual({ hits: [order, PARTY_ID], total: 2 });
      expect(yield* search('Novák', withName)).toEqual({ hits: [], total: 0 });
    }),
  );
});
