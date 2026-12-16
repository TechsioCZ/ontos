import type { OperationalScope } from '@app/core-runtime';
import { OntosStaffSearchRegistrationSchema } from '@app/core-runtime/modules/manifest';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffUnitInput,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { Schema } from 'effect';

// A two-unit release with Order's declared buyer relation and Party's separate name grant (ADR-0040).
export const ORDER_READ = 'commerce.order.order.read';
export const PARTY_READ = 'party.registry.party.search';
export const PARTY_NAME = 'party.registry.party-search-identity.read';
const party = { moduleId: 'party.registry', resourceType: 'party.registry.party', writerModuleKey: 'party.registry' };
const order = { moduleId: 'commerce.order', resourceType: 'commerce.order.order', writerModuleKey: 'commerce.order' };
const indexed = {
  dimensions: ['legal-entity', 'record-key'],
  exactLookup: true,
  fieldGrantsInexpressible: false,
  searchable: true,
};
const decodeRegistration = Schema.decodeUnknownSync(OntosStaffSearchRegistrationSchema, { onExcessProperty: 'error' });
export const parties = decodeRegistration({
  declaration: { ...indexed, legalEntityScope: 'optional' },
  fields: { body: [], identifiers: [], secondary: [], title: 'title' },
  listRead: {
    accessDeclaration: {
      key: PARTY_READ,
      kind: 'read',
      modes: ['run'],
      placement: { group: 'party-identity', level: 'basic' },
      risk: 'sensitive',
      selectors: ['all'],
    },
    accessFieldGroups: [
      {
        fieldClass: 'personal_data',
        fields: ['title'],
        key: PARTY_NAME,
        kind: 'field_read',
        modes: ['run'],
        placement: { group: 'sensitive-fields', level: 'extended' },
        risk: 'sensitive',
        selectors: [],
      },
    ],
    fieldGates: [{ field: 'title', gates: [PARTY_NAME] }],
    readKey: 'party.registry.search.parties',
  },
  unit: party,
});
export const orders = decodeRegistration({
  declaration: { ...indexed, legalEntityScope: 'required' },
  fields: { body: [], identifiers: ['order-id'], secondary: [], title: 'number' },
  listRead: {
    accessDeclaration: {
      key: ORDER_READ,
      kind: 'read',
      meaningVersion: 'scope.required',
      modes: ['run'],
      placement: { group: 'orders', level: 'basic' },
      risk: 'sensitive',
      selectors: [],
    },
    accessFieldGroups: [],
    fieldGates: [
      { field: 'number', gates: [] },
      { field: 'order-id', gates: [] },
    ],
    readKey: 'commerce.order.api.order-detail',
  },
  relations: [party],
  unit: order,
});

export const staffContracts = [orders, parties].map((registration) => {
  const { moduleId, resourceType } = registration.unit;
  const contract = makeModuleContractFixture({ appId: moduleId.replaceAll('.', '-'), moduleId });
  return {
    ...contract,
    manifest: {
      ...contract.manifest,
      publicSurface: {
        ...contract.manifest.publicSurface,
        resourceTypes: [
          {
            capabilities: {
              graphVisible: false,
              linkable: true,
              mediaAttachable: false,
              searchable: true,
              timelineVisible: false,
            },
            description: resourceType,
            key: resourceType,
            label: resourceType,
            owningModuleId: moduleId,
          },
        ],
        staffSearch: [registration],
      },
    },
  };
});

export const ORDER_CODE = 'KVX721';
export const PRIVATE_TERM = 'Skrytazasilka';
export const VISIBLE_PARTY = 'party-visible';

const entry = (
  unit: CoreSearchStaffUnitInput,
  legalEntityId: string,
  resourceId: string,
  title: string,
  options: { readonly buyer?: string; readonly code?: string } = {},
): CoreSearchStaffEntryWriteInput => {
  const columns = { legalEntityId, listAccess: { recordKey: resourceId, teamIds: [] }, unit };
  return {
    columns:
      options.buyer === undefined ? columns : { ...columns, related: [{ recordKey: options.buyer, unit: party }] },
    kind: 'upsert',
    resourceId,
    structured: {
      codes:
        options.code === undefined
          ? []
          : [
              {
                kind: 'order-id',
                source: { fact: 'order-id', grants: { display: true, match: true }, revision: '1' },
                state: 'current',
                target: resourceId,
                value: options.code,
              },
            ],
      facets: [],
      fields: [{ role: 'title', text: title }],
      members: [],
      metrics: [],
    },
    title,
    version: '1',
  };
};

// The exact hit has no lexical match and would sort last by title. Both related Orders are independently readable.
export const orderEntries = (company: string) => [
  entry(order, company, 'order-denied-buyer', 'A100', { buyer: 'buyer-private' }),
  entry(order, company, 'order-related', 'B200', { buyer: 'buyer-visible' }),
  entry(order, company, 'order-direct', `${ORDER_CODE} servis`),
  entry(order, company, 'order-exact', 'Z900', { code: ORDER_CODE }),
];
export const visibleParty = (company: string) => entry(party, company, VISIBLE_PARTY, ORDER_CODE);
export const deniedParty = (company: string) => entry(party, company, 'party-private', `${ORDER_CODE} ${PRIVATE_TERM}`);

export const writeBuyers = (writer: CoreSearchStaffWriterService, scope: OperationalScope) =>
  writer.alias(
    {
      aliases: [
        { aliasKey: 'buyer-visible', recordKey: VISIBLE_PARTY },
        { aliasKey: 'buyer-private', recordKey: 'party-private' },
      ],
      complete: true,
      unit: party,
    },
    scope,
  );

/** The entire wire answer, including the displayed title of the Order, never its buyer's name. */
export const staffAnswers = (tenantId: string, nameVisible: boolean) => {
  const hit = ({ moduleId, resourceType }: CoreSearchStaffUnitInput, resourceId: string, title: string) => ({
    kind: 'resource',
    ref: { moduleId, resourceId, resourceType, tenantId },
    title,
  });
  const results = [
    hit(order, 'order-exact', 'Z900'),
    ...(nameVisible ? [hit(party, VISIBLE_PARTY, ORDER_CODE)] : []),
    hit(order, 'order-direct', `${ORDER_CODE} servis`),
    ...(nameVisible ? [hit(order, 'order-related', 'B200')] : []),
  ];
  return { hints: { suggestions: results }, page: { partial: false, reports: [], results, total: results.length } };
};
