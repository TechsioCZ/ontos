import { OntosStaffSearchRegistrationSchema } from '@app/core-runtime/modules/manifest';
import type { OperationalScope } from '@app/core-runtime/operations/context';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffUnitRegistration,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { Array as EffectArray, Effect, Option, Schema } from 'effect';

import { taxRulesStaffIndexUnit } from '../../src/search/tax-rules.staff-index.ts';
import { taxManifest } from '../../vertical.manifest.ts';

/*
 * The OntOS Search staff corpus the Tax Rule tests write to and read from: the in-memory staff
 * corpus (the oracle of the Core routines) under the neutral staff profile, admitting exactly the
 * units `taxManifest` registers.
 */

export const TAX_MODULE_ID = 'commerce.tax';
export const TAX_RULE_TYPE = 'commerce.tax.tax-rule';
const STAFF_CONSUMER = 'ontos-search';

/** The module's staff search registrations as its manifest publishes them. */
const registrations = Schema.decodeUnknownSync(
  Schema.Struct({ staffSearch: Schema.Array(OntosStaffSearchRegistrationSchema) }),
  { onExcessProperty: 'ignore' },
)(taxManifest.publicSurface).staffSearch;

/** The one registration of the unit with this full identity: owner module, resource type and writer. */
const registered = (resourceType: string) =>
  Option.getOrThrow(
    EffectArray.findFirst(
      registrations,
      ({ unit }) =>
        unit.moduleId === TAX_MODULE_ID && unit.resourceType === resourceType && unit.writerModuleKey === TAX_MODULE_ID,
    ),
  );
export const taxRuleRegistration = registered(TAX_RULE_TYPE);
export const finalizationRegistration = registered('commerce.tax.order-tax-finalization');
const corpusUnits: readonly CoreSearchStaffUnitRegistration[] = [taxRuleRegistration, finalizationRegistration].map(
  ({ declaration, unit }) => ({ declaration, unit }),
);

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
const lexicalScopeOf = (tenantId: string) =>
  ({ actualLanguage: 'cs', consumer: STAFF_CONSUMER, consumerScope: 'staff-corpus', tenantId }) as const;
const corpusUnitOf = (tenantId: string) => ({
  moduleId: STAFF_CONSUMER,
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: STAFF_CONSUMER },
  resourceType: 'ontos-search.entry',
  tenantId,
});

/** A staff caller who may read every Tax Rule of the given Legal Entities. */
const readerOf = (legalEntityIds: readonly string[]): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds,
      predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
      tenantWide: false,
      unit: taxRulesStaffIndexUnit,
    },
  ],
});

/** The query of one staff read: its lexical slot or its exact code probe; the tenant is the reader's. */
export type StaffQuery =
  | { readonly code: string; readonly kind: 'code' }
  | { readonly kind: 'phrase' | 'token'; readonly text: string };

export const byText = (text: string): StaffQuery => ({ kind: 'token', text });
export const byPhrase = (text: string): StaffQuery => ({ kind: 'phrase', text });
export const byCode = (code: string): StaffQuery => ({ code, kind: 'code' });

const queryOf = (tenantId: string, query: StaffQuery | undefined): Partial<CoreSearchStructuredPageRequestInput> => {
  if (query === undefined) {
    return {};
  }
  if (query.kind === 'code') {
    return { codes: { compatibility: 'strict', probes: [query.code] } };
  }
  const request: LexicalRequestInput = {
    policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
    rules: [],
    scope: lexicalScopeOf(tenantId),
    slots: [{ alternatives: [{ kind: query.kind, text: query.text }], id: 'slot-0' }],
  };
  return { lexical: { query: query.text, request } };
};

export const resources = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);

export interface TaxRuleStaffCorpusInput {
  /** The Legal Entities a staff read may see unless it names others. */
  readonly legalEntityIds: readonly string[];
  /** The tenant-wide scope the staff reads run in. */
  readonly tenantScope: OperationalScope;
  /** The writer module key the deployment binds the corpus writer to. */
  readonly writerModuleKey: string;
}

/**
 * A staff corpus of one tenant with its writer bound to `writerModuleKey`: `writers` binds it to
 * every owner transaction, `received` is every write sent to it.
 */
export const taxRuleStaffCorpus = Effect.fn('TaxRuleStaffCorpus.make')(function* taxRuleStaffCorpus(
  input: TaxRuleStaffCorpusInput,
) {
  const { tenantId } = input.tenantScope;
  const lexicalScope = yield* Schema.decodeEffect(LexicalScopeSchema)(lexicalScopeOf(tenantId));
  const corpusUnit = yield* Schema.decodeEffect(CoreSearchProjectionUnitSchema)(corpusUnitOf(tenantId));
  const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
    binding: {
      fingerprint: profileFingerprint,
      lexicalScope,
      profile,
      slicePin: coreSearchStableJson(lexicalScope),
    },
    corpus: corpusUnit,
    units: corpusUnits,
  });
  const bound = corpus.writer(input.writerModuleKey);
  const received: CoreSearchStaffEntryWriteInput[] = [];
  const writer: CoreSearchStaffWriterService = {
    changeEpoch: bound.changeEpoch,
    write: (write, scope) =>
      Effect.suspend(() => {
        received.push(write);
        return bound.write(write, scope);
      }),
  };
  const writers: CoreSearchStaffWritersService = { forTransaction: () => Effect.succeed(writer) };
  const read = (query?: StaffQuery, legalEntityIds: readonly string[] = input.legalEntityIds) =>
    corpus.queryPage(
      {
        binding: 'staff-index',
        counts: [],
        filters: [],
        include: { matchedMembers: 50, total: true },
        order: { kind: 'name' },
        pageSize: 10,
        profileFingerprint,
        unit: corpusUnitOf(tenantId),
        ...queryOf(tenantId, query),
      },
      readerOf(legalEntityIds),
      input.tenantScope,
    );
  return { read, received, writer, writers };
});
