import type { LexicalPolicy } from '@app/core-runtime/search/lexical/contracts';
import type { CoreSearchStructuredOrderInput } from '@app/core-runtime/search/structured/contracts';

/*
 * The query-time configuration of OntOS Search, the staff consumer module of the one Core Search
 * engine (F-3, F-4): the lexical policy and the order of a discovery page. Its index-time
 * deployment (identity, neutral staff profile, corpus scope and generation) is Core's
 * (`@app/core-runtime/search/foundation/staff-corpus`), shared with every owner's staff writers.
 * The class weights and the tier permutation are query-time.
 */

/** The binding name every page request of the module carries; it is bound into every Core cursor. */
export const ONTOS_SEARCH_BINDING = 'ontos-search.discovery';

/** How a discovery request is matched: surface tokens with prefixes and bounded typos, no morphology or synonyms. */
export const ONTOS_SEARCH_LEXICAL_POLICY: LexicalPolicy = {
  morphology: { kind: 'disabled' },
  prefix: true,
  synonyms: false,
  typo: { exceptions: [], kind: 'enabled', long: 2, medium: 1 },
};

/** Relevance with the protected exact code first; no merchandising adjustment exists for staff search. */
export const ONTOS_SEARCH_ORDER: CoreSearchStructuredOrderInput = {
  adjustments: [],
  classWeights: { A: 1000, B: 400, C: 100, D: 10 },
  kind: 'relevance',
  priorities: ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'],
};

/** Hits of one discovery page. */
export const ONTOS_SEARCH_PAGE_SIZE = 24;
/** At most this many query terms; each is one mandatory slot of the lexical request. */
export const ONTOS_SEARCH_MAX_TERMS = 32;
