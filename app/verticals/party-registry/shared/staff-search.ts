import type { LegalEntityScope, OntosResourceType } from '@app/core-runtime';

/*
 * The OntOS Search staff registrations of Party Registry (F-3, F-4, F-8) that name no text to
 * search, as the module manifest declares them (`publicSurface.staffSearch`). Only the Party is
 * indexed, and its registration and writer are generated (`src/search/party.staff-index.ts`).
 * Every other resource type has no text of its own: it is a fact of a Party, found through the
 * Party entry. This module carries declarations only, so the manifest stays free of server code.
 */

/** The visibility dimensions of a Party Registry unit: its Legal Entity (or none) and its record key. */
const DIMENSIONS = ['legal-entity', 'record-key'];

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
