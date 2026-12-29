import { tokenizeLexicalText } from '@app/core-runtime/search/lexical/text';
import type { CoreSearchStructuredBinding, OperationalScope } from '@app/core-runtime';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { coreSearchStaffRegistrationFingerprint } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPage } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { Effect, Schema } from 'effect';

import { dsrCaseStaffIndexUnit } from '../../src/search/dsr-case.staff-index.ts';
import { privacyNoticeVersionStaffIndexUnit } from '../../src/search/privacy-notice-version.staff-index.ts';
import { processingPurposeStaffIndexUnit } from '../../src/search/processing-purpose.staff-index.ts';
import { privacyManifest } from '../../vertical.manifest.ts';

/*
 * Core's in-memory staff corpus (the oracle of the Core definer routines) admitting exactly Promotion's registrations,
 * serving its Promotion and Voucher units, and the OntOS Search request the Shell sends: the query as text with typed
 * prefixes and as an exact code.
 */

const CONSUMER = 'ontos-search';
const MODULE = 'privacy.core';
const registrations = projectOntosStaffSearchRegistrations(privacyManifest) ?? [];
const units = [dsrCaseStaffIndexUnit, processingPurposeStaffIndexUnit, privacyNoticeVersionStaffIndexUnit];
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

const termSlot = (text: string, index: number) => ({
  alternatives: [{ kind: 'token', text }] as const,
  id: `slot-${index}`,
});

/** One mandatory slot per term of `query`, as OntOS Search asks. */
const termSlots = (query: string): LexicalRequestInput['slots'] => {
  const [first = query, ...rest] = tokenizeLexicalText(query).map(({ surface }) => surface);
  return [termSlot(first, 0), ...rest.map((term, index) => termSlot(term, index + 1))];
};

/** A staff caller granted the Case, Purpose and Notice Version reads in the companies `legalEntityIds`. */
export const privacyStaffReader = (legalEntityIds: readonly string[]): CoreSearchStaffAuthorization => ({
  units: registrations
    .filter(({ unit }) => units.some(({ resourceType }) => resourceType === unit.resourceType))
    .map((registration) => ({
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds,
      predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
      registrationFingerprint: coreSearchStaffRegistrationFingerprint(registration, profileFingerprint),
      tenantWide: false,
      unit: registration.unit,
    })),
});

/** The Privacy staff corpus of the Tenant `tenantId`, serving both units from an empty first build. */
export const makePrivacyStaffCorpus = Effect.fn('PrivacyStaffCorpus.make')(function* makePrivacyStaffCorpus(
  tenantScope: OperationalScope,
) {
  const lexicalScopeInput = {
    actualLanguage: 'cs',
    consumer: CONSUMER,
    consumerScope: 'staff-corpus',
    tenantId: tenantScope.tenantId,
  } as const;
  const lexicalScope = yield* Schema.decodeEffect(LexicalScopeSchema)(lexicalScopeInput);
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
    tenantId: tenantScope.tenantId,
  } as const;
  const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
    binding,
    corpus: yield* Schema.decodeEffect(CoreSearchProjectionUnitSchema)(corpusInput),
    units: registrations,
  });
  const writer = corpus.writer(MODULE);
  for (const unit of units) {
    const opened = yield* writer.changeEpoch({ kind: 'begin-first', unit }, tenantScope);
    if (opened.buildingEpoch !== undefined) {
      yield* writer.changeEpoch(
        { expectedEpoch: opened.servingEpoch, kind: 'flip', nextEpoch: opened.buildingEpoch, unit },
        tenantScope,
      );
    }
  }
  const writers: CoreSearchStaffWritersService = { forTransaction: () => Effect.succeed(writer) };
  /** The records one search finds, as the caller `reader` sees them in the session `scope`. */
  const search = (query: string, reader: CoreSearchStaffAuthorization, scope: OperationalScope) =>
    corpus
      .queryPage(
        {
          binding: 'privacy-staff-search',
          codes: { compatibility: 'strict', prefix: false, probes: [query] as const },
          counts: [],
          filters: [],
          include: { matchedMembers: 0, total: true },
          lexical: {
            query,
            request: {
              policy: { morphology: { kind: 'disabled' }, prefix: true, synonyms: false, typo: { kind: 'disabled' } },
              rules: [],
              scope: lexicalScopeInput,
              slots: termSlots(query),
            } satisfies LexicalRequestInput,
          },
          order: { kind: 'name' },
          pageSize: 10,
          profileFingerprint,
          unit: corpusInput,
        },
        reader,
        scope,
      )
      .pipe(
        Effect.map((page: CoreSearchStructuredPage) => ({
          ids: page.hits.map(({ document }) => document.ref.resourceId).toSorted(),
          total: page.total ?? 0,
        })),
      );
  return { search, writers };
});
