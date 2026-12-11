import { Effect, Schema } from 'effect';

import { LexicalScopeSchema } from '../lexical/contracts.ts';
import type { CoreSearchStructuredBinding } from '../projection.ts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '../structured/contracts.ts';

/*
 * The index-time deployment of the OntOS Search staff corpus (F-3, F-4): the identity of its
 * consumer module, the neutral staff profile every owner maps its fields to, the one corpus scope
 * per tenant and the served generation. The Shell reads the corpus under exactly this deployment
 * and every owner's staff writers write it, so both sides pin the same profile fingerprint. No
 * permission, eligibility, configuration, scope, dictionary or statistic is shared with a public
 * corpus.
 *
 * The profile is index-time configuration: a change needs a new corpus generation, checked by
 * fingerprint.
 */

/** The module key of OntOS Search: the consumer of its lexical scope and the writer of its corpus scope. */
export const ONTOS_SEARCH_MODULE_ID = 'ontos-search';
/** The consumer scope of the staff corpus; a public corpus never has it. */
const STAFF_CONSUMER_SCOPE = 'staff-corpus';
/**
 * The served corpus generation. Profile format 2 (64-bit typo keys) is served only from a
 * generation built under it; there is no format 1 generation to fall back to.
 */
export const ONTOS_SEARCH_CORPUS_GENERATION = 'staff-corpus-2';
/** The language of the neutral profile and of every lexical request. */
const STAFF_LANGUAGE = 'cs';

/** The text roles of the neutral staff profile, as owners register their fields (`publicSurface.staffSearch`). */
export const ONTOS_SEARCH_ROLES = { body: 'body', secondary: 'secondary', title: 'title' } as const;

/** The neutral staff profile: title A, secondary B, body C; identifiers are exact codes, never text. */
const staffProfile = {
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: STAFF_LANGUAGE,
  metrics: [],
  roles: [
    { key: ONTOS_SEARCH_ROLES.title, typo: true, weightClass: 'A' },
    { key: ONTOS_SEARCH_ROLES.secondary, typo: true, weightClass: 'B' },
    { key: ONTOS_SEARCH_ROLES.body, typo: false, weightClass: 'C' },
  ],
} as const;

const STRICT = { onExcessProperty: 'error' } as const;

/** The lexical scope of a tenant's staff corpus: tenant-wide, so every legal entity reads the same scope. */
export const ontosSearchLexicalScope = (tenantId: string) =>
  ({
    actualLanguage: STAFF_LANGUAGE,
    consumer: ONTOS_SEARCH_MODULE_ID,
    consumerScope: STAFF_CONSUMER_SCOPE,
    tenantId,
  }) as const;

/** The one corpus scope of a tenant: every page request names exactly this unit. */
export const ontosSearchCorpusUnit = (tenantId: string) =>
  ({
    moduleId: ONTOS_SEARCH_MODULE_ID,
    projection: {
      projectionKey: 'ontos-search.staff',
      sliceKey: STAFF_CONSUMER_SCOPE,
      writerModuleKey: ONTOS_SEARCH_MODULE_ID,
    },
    resourceType: 'ontos-search.entry',
    tenantId,
  }) as const;

const decodeProfile = Schema.decodeUnknownEffect(CoreSearchStructuredProfileSchema, STRICT);
const decodeLexicalScope = Schema.decodeUnknownEffect(LexicalScopeSchema, STRICT);
const decodeCorpusUnit = Schema.decodeUnknownEffect(CoreSearchProjectionUnitSchema, STRICT);

/** The fingerprint of the neutral profile, pinned on the corpus scope row and on every page request. */
export const ontosSearchProfileFingerprint = decodeProfile(staffProfile).pipe(
  Effect.map(coreSearchStructuredProfileFingerprint),
);

/**
 * The deployment of a tenant's staff corpus: the neutral profile with its fingerprint, the
 * tenant's `ontos-search` lexical scope (pinned as the slice pin), the corpus unit and the served
 * generation. A tenant id outside the Core domains is a schema failure, never a corpus. The staff
 * writers of every owner are provisioned with exactly this mapping.
 */
export const ontosSearchCorpusDeployment = Effect.fn('OntosSearch.corpusDeployment')(function* corpusDeployment(
  tenantId: string,
) {
  const [profile, lexicalScope, corpus] = yield* Effect.all(
    [
      decodeProfile(staffProfile),
      decodeLexicalScope(ontosSearchLexicalScope(tenantId)),
      decodeCorpusUnit(ontosSearchCorpusUnit(tenantId)),
    ],
    { concurrency: 3 },
  );
  const binding: CoreSearchStructuredBinding = {
    fingerprint: coreSearchStructuredProfileFingerprint(profile),
    lexicalScope,
    profile,
    slicePin: coreSearchStableJson(lexicalScope),
  };
  return { binding, corpus, generationKey: ONTOS_SEARCH_CORPUS_GENERATION } as const;
});
