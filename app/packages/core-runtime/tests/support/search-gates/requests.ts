import { Effect, Schema } from 'effect';

import { TrustedPrincipalContextSchema } from '../../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../../src/operations/context.ts';
import { ontosSearchCorpusUnit, ontosSearchLexicalScope } from '../../../src/search/foundation/staff-corpus.ts';
import { LexicalScopeSchema } from '../../../src/search/lexical/contracts.ts';
import type { LexicalRequestInput } from '../../../src/search/lexical/contracts.ts';
import { CS_LEXICON_DATA_V1 } from '../../../src/search/lexical/morphology/cs-data-v1.ts';
import {
  CS_MORPHOLOGY_ANALYZER_ID,
  CS_MORPHOLOGY_ANALYZER_VERSION,
  CS_MORPHOLOGY_DICTIONARY_ID,
} from '../../../src/search/lexical/morphology/cs-lexicon.ts';
import type { CoreSearchProjectionRegistration } from '../../../src/search/projection.ts';
import {
  CORE_SEARCH_TIER_MECHANISMS,
  coreSearchStructuredProfileFingerprint,
} from '../../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredOrderInput,
  CoreSearchStructuredPageRequestInput,
} from '../../../src/search/structured/contracts.ts';
import { SEARCH_WORST_CASE_TENANT_ID, searchWorstCaseProfile } from '../search-worst-case-fixture.ts';

/*
 * The governed read requests the gates measure, on the shared worst-case fixture (G-BOUND): the
 * storefront listing, full search and suggestions over one public slice, and the staff discovery
 * full search and suggestions over the tenant's OntOS Search corpus. Query-time settings mirror the
 * consumers' own: the staff ones are those of the Shell's OntOS Search module
 * (`api/ontos-search/configuration.ts`: binding, relevance order, lexical policy, page size), the
 * storefront ones those Commerce Search sends to Core (morphology, prefixes and bounded typos,
 * matched members on listing and full search, no total on suggestions). A change of either consumer
 * that alters the request shape belongs here too.
 */

export const SEARCH_GATE_TENANT_ID = SEARCH_WORST_CASE_TENANT_ID;

/** The trusted principal every gate request runs as: tenant-wide, no company selected. */
export const searchGateScope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: 'd2600000-0000-4000-8000-0000000000b1',
    authContextRef: 'better-auth-session:search-gates',
    authMethod: 'session',
    principalId: 'd2600000-0000-4000-8000-0000000000b2',
    tenantId: SEARCH_GATE_TENANT_ID,
  }),
  correlationId: 'search-gates',
};

/* The storefront slice --------------------------------------------------------------------------- */

const SLICE_MODULE = 'test.catalog';
const SLICE_RESOURCE_TYPE = 'test.catalog.product';
const SLICE_TOPIC = 'test.catalog.changed.v1';
const SLICE_WORKER = 'test.discovery.project-products';
const SLICE_WRITER = 'test.discovery';

export const searchGateSliceProjection = {
  projectionKey: 'test.products',
  sliceKey: 'store-one/cs',
  writerModuleKey: SLICE_WRITER,
} as const;

/** The public slice unit of the fixture's Products in Czech. */
export const searchGateSliceUnit = {
  moduleId: SLICE_MODULE,
  projection: searchGateSliceProjection,
  resourceType: SLICE_RESOURCE_TYPE,
  tenantId: SEARCH_GATE_TENANT_ID,
} as const;

/** The worker the slice's generation is written under. */
export const searchGateSliceWorker = {
  producerModuleKey: SLICE_MODULE,
  topic: SLICE_TOPIC,
  workerKey: SLICE_WORKER,
} as const;

const sliceLexicalScopeInput = {
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'store-one',
  tenantId: SEARCH_GATE_TENANT_ID,
} as const;
const sliceLexicalScope = Schema.decodeSync(LexicalScopeSchema)(sliceLexicalScopeInput);
const sliceProfile = searchWorstCaseProfile('cs');
export const searchGateSliceFingerprint = coreSearchStructuredProfileFingerprint(sliceProfile);

/** The deployment registration of the slice: the fixture's Czech profile under a storefront lexical scope. */
export const searchGateSliceRegistration: CoreSearchProjectionRegistration = {
  projectionKey: searchGateSliceProjection.projectionKey,
  sources: [{ moduleId: SLICE_MODULE, resourceType: SLICE_RESOURCE_TYPE }],
  structured: { lexicalScope: () => sliceLexicalScope, profile: () => sliceProfile },
  validateCoverage: () => Effect.void,
  workers: [searchGateSliceWorker],
  writerModuleKey: SLICE_WRITER,
};

const STOREFRONT_PAGE_SIZE = 24;
const SUGGESTION_PAGE_SIZE = 8;
const MATCHED_MEMBERS = 50;

const storefrontPolicy: LexicalRequestInput['policy'] = {
  morphology: {
    identity: {
      analyzerId: CS_MORPHOLOGY_ANALYZER_ID,
      analyzerVersion: CS_MORPHOLOGY_ANALYZER_VERSION,
      dictionaryId: CS_MORPHOLOGY_DICTIONARY_ID,
      dictionaryVersion: CS_LEXICON_DATA_V1.dataVersion,
    },
    kind: 'enabled',
  },
  prefix: true,
  synonyms: false,
  typo: { exceptions: [], kind: 'enabled', long: 2, medium: 1 },
};

const storefrontRelevance: CoreSearchStructuredOrderInput = {
  adjustments: [],
  classWeights: { A: 1000, B: 300, C: 100, D: 10 },
  kind: 'relevance',
  priorities: CORE_SEARCH_TIER_MECHANISMS,
};

type Slot = LexicalRequestInput['slots'][number];
const slot = (text: string, index: number): Slot => ({
  alternatives: [{ kind: 'token', text }],
  id: `slot-${String(index)}`,
});
/** Every whitespace-separated term of `query` is one mandatory slot. */
const slots = (query: string): LexicalRequestInput['slots'] => {
  const [first = query, ...rest] = query.split(/\s+/u);
  return [slot(first, 0), ...rest.map((text, index) => slot(text, index + 1))];
};

const sliceLexical = (query: string): NonNullable<CoreSearchStructuredPageRequestInput['lexical']> => ({
  query,
  request: { policy: storefrontPolicy, rules: [], scope: sliceLexicalScopeInput, slots: slots(query) },
});

/** What a storefront operation chooses besides its text: code probes, counts, filters and the order. */
export type StorefrontSelection = Partial<
  Pick<CoreSearchStructuredPageRequestInput, 'codes' | 'counts' | 'filters' | 'order'>
>;

const storefrontBase = (
  selection: StorefrontSelection,
  include: CoreSearchStructuredPageRequestInput['include'],
  pageSize: number,
): CoreSearchStructuredPageRequestInput => {
  const request: CoreSearchStructuredPageRequestInput = {
    binding: 'commerce-search.storefront',
    counts: selection.counts ?? [],
    filters: selection.filters ?? [],
    include,
    order: selection.order ?? { kind: 'name' },
    pageSize,
    profileFingerprint: searchGateSliceFingerprint,
    unit: searchGateSliceUnit,
  };
  return selection.codes === undefined ? request : { ...request, codes: selection.codes };
};

/** A storefront listing: no text, filters and prospective counts, matched members of the page rows. */
export const storefrontListing = (selection: StorefrontSelection): CoreSearchStructuredPageRequestInput =>
  storefrontBase(selection, { matchedMembers: MATCHED_MEMBERS, total: true }, STOREFRONT_PAGE_SIZE);

/** A storefront full search: text in relevance order, counts, total and matched members. */
export const storefrontFullSearch = (
  query: string,
  selection: StorefrontSelection = {},
): CoreSearchStructuredPageRequestInput => ({
  ...storefrontBase(
    { order: storefrontRelevance, ...selection },
    { matchedMembers: MATCHED_MEMBERS, total: true },
    STOREFRONT_PAGE_SIZE,
  ),
  lexical: sliceLexical(query),
});

/** A storefront search for one exact code: the strict code probe alone, in relevance order. */
export const storefrontCodeSearch = (code: string): CoreSearchStructuredPageRequestInput =>
  storefrontBase(
    { codes: { compatibility: 'strict', prefix: false, probes: [code] }, order: storefrontRelevance },
    { matchedMembers: MATCHED_MEMBERS, total: true },
    STOREFRONT_PAGE_SIZE,
  );

/** Storefront suggestions: text in relevance order, a short page, no counts, total or members. */
export const storefrontSuggestions = (query: string): CoreSearchStructuredPageRequestInput => ({
  ...storefrontBase({ order: storefrontRelevance }, { matchedMembers: 0, total: false }, SUGGESTION_PAGE_SIZE),
  lexical: sliceLexical(query),
});

/* The staff corpus ------------------------------------------------------------------------------- */

/** OntOS Search query-time configuration (`api/ontos-search/configuration.ts` of the Shell). */
const STAFF_BINDING = 'ontos-search.discovery';
const STAFF_PAGE_SIZE = 24;
const staffPolicy: LexicalRequestInput['policy'] = {
  morphology: { kind: 'disabled' },
  prefix: true,
  synonyms: false,
  typo: { exceptions: [], kind: 'enabled', long: 2, medium: 1 },
};
const staffOrder: CoreSearchStructuredOrderInput = {
  adjustments: [],
  classWeights: { A: 1000, B: 400, C: 100, D: 10 },
  kind: 'relevance',
  priorities: ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'],
};

const staffRequest = (
  query: string,
  fingerprint: string,
  include: CoreSearchStructuredPageRequestInput['include'],
  pageSize: number,
): CoreSearchStructuredPageRequestInput => ({
  binding: STAFF_BINDING,
  codes: { compatibility: 'strict', prefix: false, probes: [query] },
  counts: [],
  filters: [],
  include,
  lexical: {
    query,
    request: {
      policy: staffPolicy,
      rules: [],
      scope: ontosSearchLexicalScope(SEARCH_GATE_TENANT_ID),
      slots: slots(query),
    },
  },
  order: staffOrder,
  pageSize,
  profileFingerprint: fingerprint,
  unit: ontosSearchCorpusUnit(SEARCH_GATE_TENANT_ID),
});

/** One OntOS discovery page: every term a mandatory slot, the whole query an exact identifier probe. */
export const staffFullSearch = (query: string, fingerprint: string): CoreSearchStructuredPageRequestInput =>
  staffRequest(query, fingerprint, { matchedMembers: 0, total: true }, STAFF_PAGE_SIZE);

/** OntOS suggestions: the discovery request on a short page without a total. */
export const staffSuggestions = (query: string, fingerprint: string): CoreSearchStructuredPageRequestInput =>
  staffRequest(query, fingerprint, { matchedMembers: 0, total: false }, SUGGESTION_PAGE_SIZE);
