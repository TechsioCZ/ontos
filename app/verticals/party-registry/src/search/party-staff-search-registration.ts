import type { LegalEntityScope, OntosResourceType } from '@app/core-runtime';

/*
 * The OntOS Search staff registrations of Party Registry (F-3, F-4, F-8), as the module manifest
 * declares them (`publicSurface.staffSearch`). Only the Party is indexed; its writer is
 * `party-staff-index.ts`. Every other resource type has no text of its own: it is a fact of a
 * Party, found through the Party entry. This module carries declarations only, so the manifest
 * stays free of server code.
 */

/** The staff search unit `party.registry.party`; Core admits only `party.registry` to write its entries. */
export const partyStaffIndexUnit = {
  moduleId: 'party.registry',
  resourceType: 'party.registry.party',
  writerModuleKey: 'party.registry',
} as const;

/** The fact keys of the Party entry, each mapped to one role of the neutral staff profile. */
export const PARTY_STAFF_INDEX_FACTS = {
  aliasName: 'alias-name',
  displayName: 'display-name',
  officialIdentifier: 'official-identifier',
  publicContact: 'public-contact',
} as const;

/** The visibility dimensions of a Party Registry unit: its Legal Entity (or none) and its record key. */
const DIMENSIONS = ['legal-entity', 'record-key'];

/**
 * The Party unit. Its LIST read (Party Search) is `optional`, and a Party has no Legal Entity, so
 * every entry is company-less and visible to a caller the read admits tenant-wide; the read has no
 * row selector. The name, alias names, identifiers and public contacts share one field gate, so
 * they are the title, secondary and body text and no exact code (O17, O25).
 */
export const partyStaffSearchRegistration = {
  declaration: {
    dimensions: DIMENSIONS,
    exactLookup: true,
    fieldGrantsInexpressible: false,
    legalEntityScope: 'optional',
    searchable: true,
  },
  fields: {
    body: [PARTY_STAFF_INDEX_FACTS.officialIdentifier, PARTY_STAFF_INDEX_FACTS.publicContact],
    identifiers: [],
    secondary: [PARTY_STAFF_INDEX_FACTS.aliasName],
    title: PARTY_STAFF_INDEX_FACTS.displayName,
  },
  unit: partyStaffIndexUnit,
} as const;

/**
 * A resource type with no text of its own to search: the staff corpus holds no entry of it.
 * `legalEntityScope` is the scope of the read its records are reached by; `exactLookup` states
 * whether the module serves a governed read of one record of it.
 */
export const partyRegistryNothingToSearch = (
  resource: Pick<OntosResourceType, 'key' | 'owningModuleId'>,
  legalEntityScope: LegalEntityScope,
  exactLookup: boolean,
) => ({
  declaration: {
    dimensions: DIMENSIONS,
    exactLookup,
    fieldGrantsInexpressible: false,
    legalEntityScope,
    searchable: false,
  },
  fields: { body: [], identifiers: [], secondary: [], title: 'record-id' },
  unit: { moduleId: resource.owningModuleId, resourceType: resource.key, writerModuleKey: resource.owningModuleId },
});
