import type { OperationalScope } from '@app/core-runtime/operations/context';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { LegalEntityCandidates } from '@app/core-runtime/access/enforcement';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { admitCoreSearchStaffUnit } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { getActionServiceFactory, installOperationalScope } from '@app/core-runtime/testing/actions';
import { Array as EffectArray, DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  CorrectTaxRuleRevisionPayloadSchema,
  CreateTaxRulePayloadSchema,
  CreateTaxRuleRevisionPayloadSchema,
} from '../../shared/actions/tax-governance.ts';
import { TaxGovernancePersistenceUnavailable } from '../../shared/domain/tax-governance-errors.ts';
import { correctTaxRuleRevisionAction } from '../../src/actions/correct-tax-rule-revision.action.ts';
import { createTaxRuleAction } from '../../src/actions/create-tax-rule.action.ts';
import { createTaxRuleRevisionAction } from '../../src/actions/create-tax-rule-revision.action.ts';
import { taxRulesStaffIndexUnit } from '../../src/search/tax-rules.staff-index.ts';
import { unavailable } from '../../src/services/tax-governance-persistence.ts';
import type { GovernedInvocation, PersistenceUnavailable } from '../../src/services/tax-governance-persistence.ts';
import { indexTaxRuleWrites, taxRuleGovernanceServiceFactory } from '../../src/services/tax-rule-governance.service.ts';
import type { TaxRuleGovernancePersistence } from '../../src/services/tax-rule-governance.service.ts';
import {
  rebuildTaxRuleStaffIndex,
  TAX_RULE_STAFF_REBUILD_PAGE_SIZE,
  taxRuleStaffIndexEntry,
  taxRuleStaffIndexerForTransaction,
  taxRuleStaffSourceForTransaction,
} from '../../src/services/tax-rule-staff-index.service.ts';
import type {
  TaxRuleStaffRevision,
  TaxRuleStaffSource,
  TaxRuleStaffState,
  TaxRuleStaffTransactions,
} from '../../src/services/tax-rule-staff-index.service.ts';
import {
  byCode,
  byPhrase,
  byText,
  finalizationRegistration,
  resources,
  TAX_MODULE_ID as MODULE_ID,
  TAX_RULE_TYPE,
  taxRuleRegistration,
  taxRuleStaffCorpus,
} from '../support/tax-rule-staff-corpus.ts';

/*
 * The Tax Rule unit of the OntOS Search staff corpus, written by the Tax Rule governance changes
 * through the Core staff writer (here the in-memory staff corpus, the oracle of the Core routine)
 * and rebuilt from the owner seller by seller. The registrations are the module's own: the
 * corpus admits exactly what `taxManifest` registers. Each change writes the rule's entry in the
 * same step as the change itself; a staff write that fails fails the change.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const otherLegalEntityId = '30000000-0000-4000-8000-000000000002';
const taxRuleId = '40000000-0000-4000-8000-000000000001';
const otherSellerRuleId = '40000000-0000-4000-8000-000000000002';
const firstRevisionId = '50000000-0000-4000-8000-000000000001';
const secondRevisionId = '50000000-0000-4000-8000-000000000002';
const correctingRevisionId = '50000000-0000-4000-8000-000000000003';
const FOURTH_REVISION_ID = '50000000-0000-4000-8000-000000000004';
const STABLE_CODE = 'cz.vat.standard';
const OTHER_STABLE_CODE = 'cz.vat.reduced';
const CLASSIFICATION = 'cz-standard-goods';
const STANDARD_RATE = '21';
const REDUCED_RATE = '12';
const CORRECTED_RATE = '15';
const RATE_FACT = 'rate-percent';
const meaningFingerprint = 'b'.repeat(64);
const GRANTED = { display: true, match: true } as const;

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '20000000-0000-4000-8000-000000000002',
  authContextRef: 'better-auth-session:tax-rule-staff-index-test',
  authMethod: 'session',
  principalId,
  tenantId,
});
/** The Tax Rule Actions run company-scoped; a rebuild's epoch changes and the staff reads here run tenant-wide. */
const tenantScope: OperationalScope = { ...principal, correlationId: 'tax-rule-staff-index-test' };
const scopeOf = (seller: string): OperationalScope => ({ ...tenantScope, legalEntityId: seller });
const sellerScope = scopeOf(legalEntityId);

const revision = (
  taxRuleRevisionId: string,
  revisionNumber: number,
  ratePercent: string,
  corrected = false,
): TaxRuleStaffRevision => ({
  corrected,
  ratePercent,
  revisionNumber,
  taxClassificationCode: CLASSIFICATION,
  taxRuleRevisionId,
});
const ruleState = (
  id: string,
  seller: string,
  stableCode: string,
  revisions: readonly TaxRuleStaffRevision[],
): TaxRuleStaffState => ({ legalEntityId: seller, revisions, stableCode, taxRuleId: id });

const holdsRevision =
  (revisionId: string) =>
  ({ revisions }: TaxRuleStaffState): boolean =>
    revisions.some(({ taxRuleRevisionId }) => taxRuleRevisionId === revisionId);

const byRuleId = (left: TaxRuleStaffState, right: TaxRuleStaffState): number =>
  left.taxRuleId < right.taxRuleId ? -1 : 1;
const ruleIdOf = ({ taxRuleId: id }: TaxRuleStaffState): string => id;
const isAfter =
  (after: string | undefined) =>
  ({ taxRuleId: id }: TaxRuleStaffState): boolean =>
    after === undefined || id > after;

/** The rules of one seller in rule id order: what row security lets a transaction of that seller see. */
const rulesOf = (rules: ReadonlyMap<string, TaxRuleStaffState>, seller: string | undefined) =>
  [...rules.values()].filter((rule) => rule.legalEntityId === seller).toSorted(byRuleId);

const sellerSource = (
  rules: ReadonlyMap<string, TaxRuleStaffState>,
  seller: string | undefined,
): TaxRuleStaffSource => ({
  page: (after, limit) => Effect.sync(() => rulesOf(rules, seller).filter(isAfter(after)).slice(0, limit)),
  ruleOfRevision: (revisionId) =>
    Effect.sync(() =>
      Option.map(Option.fromNullishOr(rulesOf(rules, seller).find(holdsRevision(revisionId))), ruleIdOf),
    ),
  states: (taxRuleIds) =>
    Effect.sync(() => {
      const selected = new Set(taxRuleIds);
      return rulesOf(rules, seller).filter((rule) => selected.has(rule.taxRuleId));
    }),
});

/**
 * The committed owner state of the Tax Rules of every seller. A transaction of a seller sees only
 * that seller's rules, as row security makes the PostgreSQL source see them.
 */
const ownerState = (existing: readonly TaxRuleStaffState[] = []) => {
  const rules = new Map(existing.map((rule) => [rule.taxRuleId, rule] as const));
  return { rules, sourceFor: (scope: OperationalScope) => sellerSource(rules, scope.legalEntityId) };
};
type OwnerState = ReturnType<typeof ownerState>;

/** The staff corpus of the tenant with the writer bound to `writerModuleKey`. */
const staffCorpus = (writerModuleKey: string) =>
  taxRuleStaffCorpus({ legalEntityIds: [legalEntityId, otherLegalEntityId], tenantScope, writerModuleKey });

/** Every short owner transaction of a rebuild: the seller's owner state and the staff writer. */
const transactionsOver =
  (state: OwnerState, writer: CoreSearchStaffWriterService): TaxRuleStaffTransactions =>
  (scope, body) =>
    body(state.sourceFor(scope)).pipe(Effect.provideService(CoreSearchStaffWriter, writer));

/** The transactions of a rebuild whose seller pages are read through `pageOf`. */
const transactionsWithPages =
  (
    state: OwnerState,
    writer: CoreSearchStaffWriterService,
    pageOf: (scope: OperationalScope, source: TaxRuleStaffSource) => TaxRuleStaffSource['page'],
  ): TaxRuleStaffTransactions =>
  (scope, body) => {
    const source = state.sourceFor(scope);
    return body({ ...source, page: pageOf(scope, source) }).pipe(Effect.provideService(CoreSearchStaffWriter, writer));
  };

const holdsTheRule = ({ taxRuleId: id }: TaxRuleStaffState): boolean => id === taxRuleId;

/** Seller pages that run `interleave` once, right after reading the first page holding `taxRuleId`. */
const interleavedPages = (interleave: Effect.Effect<unknown, PersistenceUnavailable>) => {
  let interleaved = false;
  return (_scope: OperationalScope, source: TaxRuleStaffSource): TaxRuleStaffSource['page'] =>
    (after, limit) =>
      Effect.tap(source.page(after, limit), (page) => {
        if (interleaved || !page.some(holdsTheRule)) {
          return Effect.void;
        }
        interleaved = true;
        return Effect.asVoid(interleave);
      });
};

/** Seller pages that fail for `seller` and read the owner for every other seller. */
const failingPagesOf =
  (seller: string) =>
  (scope: OperationalScope, source: TaxRuleStaffSource): TaxRuleStaffSource['page'] =>
    scope.legalEntityId === seller ? () => Effect.fail(unavailable()) : source.page;

/** Core's company list of the Tenant. */
const companies = (sellers: readonly string[]) => ({
  listCandidateIds: () => Effect.succeed(sellers.map((seller) => Schema.decodeSync(LegalEntityIdSchema)(seller))),
});
const rebuild = (transactions: TaxRuleStaffTransactions, sellers = [legalEntityId, otherLegalEntityId]) =>
  rebuildTaxRuleStaffIndex(transactions, tenantScope).pipe(
    Effect.provideService(LegalEntityCandidates, companies(sellers)),
  );

const invocation = (actionInvocationId: string): GovernedInvocation => ({
  actionInvocationId,
  actorPrincipalId: principalId,
  legalEntityId,
  operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-08T00:00:00.000Z')),
  tenantId,
});
const attribution = { provenanceRef: 'test:tax-rule-staff-index', reason: 'Governed tax change' };
const content = (ratePercent: string, effectiveFrom: string) => ({
  compositionKind: 'EXCLUSIVE',
  effectiveFrom,
  jurisdiction: 'CZ_DOMESTIC',
  ratePercent,
  taxClassificationCode: CLASSIFICATION,
  treatmentCategory: 'TAXABLE',
});
const ruleRef = { moduleId: MODULE_ID, resourceId: taxRuleId, resourceType: TAX_RULE_TYPE, tenantId };
const revisionRef = (resourceId: string) =>
  ({ moduleId: MODULE_ID, resourceId, resourceType: 'commerce.tax.tax-rule-revision', tenantId }) as const;

const createPayloadAt = (ratePercent: string) =>
  Schema.decodeUnknownSync(CreateTaxRulePayloadSchema)({
    ...attribution,
    initialRevision: content(ratePercent, '2027-01-01T00:00:00.000Z'),
    meaningKind: 'VAT_RATE',
    stableCode: STABLE_CODE,
  });
const createPayload = createPayloadAt(STANDARD_RATE);
/** A legal owner rate of 6,000 digits: one Core text value, three of them exceed 16,000 UTF-16 units. */
const longRate = (digit: string) => `${digit}${'0'.repeat(5999)}`;
/** A legal owner rate longer than one Core text value. */
const BEYOND_RATE = `9${'0'.repeat(16_000)}`;
const revisionPayload = (ratePercent: string) =>
  Schema.decodeUnknownSync(CreateTaxRuleRevisionPayloadSchema)({
    ...attribution,
    content: content(ratePercent, '2028-01-01T00:00:00.000Z'),
    expectedBasisFingerprint: 'a'.repeat(64),
    taxRuleRef: ruleRef,
  });
const correctionPayload = Schema.decodeUnknownSync(CorrectTaxRuleRevisionPayloadSchema)({
  ...attribution,
  confirmedAt: '2027-06-01T00:00:00.000Z',
  correctingContent: content(CORRECTED_RATE, '2028-01-01T00:00:00.000Z'),
  expectedBasisFingerprint: 'c'.repeat(64),
  wrongRevisionRef: revisionRef(secondRevisionId),
});

/**
 * The Tax Rule persistence of the business transaction: each successful change commits its rows
 * into the owner state; a replay answers the earlier outcome and a refused change commits nothing.
 */
const governance = (state: OwnerState): TaxRuleGovernancePersistence => {
  const committed = () => state.rules.get(taxRuleId)?.revisions ?? [];
  const ruleWith = (revisions: readonly TaxRuleStaffRevision[]) => {
    state.rules.set(taxRuleId, ruleState(taxRuleId, legalEntityId, STABLE_CODE, revisions));
  };
  return {
    correctTaxRuleRevision: () =>
      Effect.sync(() => {
        ruleWith([
          ...committed().map((own) => (own.taxRuleRevisionId === secondRevisionId ? { ...own, corrected: true } : own)),
          revision(correctingRevisionId, committed().length + 1, CORRECTED_RATE),
        ]);
        return { correctingRevisionId, created: true, meaningFingerprint, wrongRevisionId: secondRevisionId };
      }),
    createTaxRule: (input) =>
      Effect.sync(() => {
        if (input.actionInvocationId === 'replay') {
          return {
            created: false,
            initialRevisionId: firstRevisionId,
            meaningFingerprint,
            revisionNumber: 1,
            taxRuleId,
          };
        }
        if (state.rules.has(taxRuleId)) {
          return { conflict: 'STABLE_CODE', kind: 'conflict' } as const;
        }
        ruleWith([revision(firstRevisionId, 1, input.initialRevision.ratePercent)]);
        return { created: true, initialRevisionId: firstRevisionId, meaningFingerprint, revisionNumber: 1, taxRuleId };
      }),
    createTaxRuleRevision: (input) =>
      Effect.sync(() => {
        const revisionNumber = committed().length + 1;
        const revisionId = `50000000-0000-4000-8000-${String(revisionNumber + 100).padStart(12, '0')}`;
        ruleWith([
          ...committed(),
          revision(revisionNumber === 2 ? secondRevisionId : revisionId, revisionNumber, input.content.ratePercent),
        ]);
        return { created: true, meaningFingerprint, revisionId, revisionNumber };
      }),
    endTaxRuleRevision: () =>
      Effect.succeed({ ended: true, endFactId: 'end-fact-1', meaningFingerprint, revisionId: firstRevisionId }),
  };
};

/** The Tax Rule changes of a business transaction of the seller, writing through `writer`. */
const liveRules = (state: OwnerState, writer: CoreSearchStaffWriterService) =>
  indexTaxRuleWrites(
    governance(state),
    taxRuleStaffIndexerForTransaction({
      scope: sellerScope,
      source: state.sourceFor(sellerScope),
      writer: Effect.succeed(writer),
    }),
  );

/** One revision row of the scripted revisions statement, in its selection order. */
const revisionRow = (index: number) => ({
  corrected: index === 0,
  legalEntityId,
  ratePercent: String(index + 1),
  revisionNumber: index + 1,
  taxClassificationCode: CLASSIFICATION,
  taxRuleId,
  taxRuleRevisionId: `51000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  tenantId,
});

/** Reads one rule with `revisionCount` revisions through the PostgreSQL source over a scripted connection. */
const scriptedRuleRead = Effect.fn('TaxRuleStaffIndexTest.scriptedRuleRead')(function* scriptedRuleRead(
  revisionCount: number,
) {
  const statements: { readonly params: readonly unknown[]; readonly statement: string }[] = [];
  const database = yield* makeTestDatabase((statement, params) => {
    if (statement.includes('current_setting')) {
      return Effect.succeed([{ legal_entity_id: legalEntityId, role: 'ontos_runtime', tenant_id: tenantId }]);
    }
    if (statement.includes('set_config')) {
      return Effect.succeed([]);
    }
    statements.push({ params, statement });
    if (statement.includes('from "tax"."tax_rule_revisions"')) {
      return Effect.succeed(EffectArray.makeBy(revisionCount, revisionRow));
    }
    if (statement.includes('from "tax"."tax_rules"')) {
      return Effect.succeed([{ legalEntityId, stableCode: STABLE_CODE, taxRuleId, tenantId }]);
    }
    return Effect.die(`Unexpected Tax Rule staff query: ${statement}`);
  });
  const transaction = yield* installOperationalScope(database, sellerScope);
  const states = yield* taxRuleStaffSourceForTransaction(transaction, sellerScope).states([taxRuleId]);
  return { statements, states };
});

describe('Tax Rule OntOS Search staff index', () => {
  it('registers the Tax Rule unit indexed with its mapping and order tax finalizations blocked', () => {
    expect(taxRuleRegistration).toStrictEqual({
      declaration: {
        dimensions: ['legal-entity', 'record-key'],
        exactLookup: true,
        fieldGrantsInexpressible: false,
        legalEntityScope: 'required',
        searchable: true,
      },
      fields: {
        body: [],
        identifiers: ['tax-classification-code', 'tax-rule-code'],
        secondary: [RATE_FACT],
        title: 'stable-code',
      },
      unit: taxRulesStaffIndexUnit,
    });
    expect(admitCoreSearchStaffUnit(taxRuleRegistration.declaration)).toStrictEqual({ kind: 'indexed' });
    expect(finalizationRegistration.declaration.dimensions).toContain('originating-buyer');
    expect(finalizationRegistration.declaration.exactLookup).toBe(false);
    expect(admitCoreSearchStaffUnit(finalizationRegistration.declaration)).toStrictEqual({
      kind: 'blocked',
      reason: 'Core Access does not evaluate the visibility dimension originating-buyer',
    });
    // The Tax Rule Actions write through the registered governance factory.
    expect(getActionServiceFactory(createTaxRuleAction)).toBe(taxRuleGovernanceServiceFactory);
    expect(getActionServiceFactory(createTaxRuleRevisionAction)).toBe(taxRuleGovernanceServiceFactory);
    expect(getActionServiceFactory(correctTaxRuleRevisionAction)).toBe(taxRuleGovernanceServiceFactory);
  });

  it('derives one rate value per uncorrected revision in revision order, and the stable code as an exact code', () => {
    const entry = taxRuleStaffIndexEntry(
      ruleState(taxRuleId, legalEntityId, STABLE_CODE, [
        revision(correctingRevisionId, 4, CORRECTED_RATE),
        revision(firstRevisionId, 1, STANDARD_RATE),
        revision(secondRevisionId, 3, STANDARD_RATE, true),
        revision(FOURTH_REVISION_ID, 2, STANDARD_RATE),
      ]),
    );
    expect(entry).toStrictEqual({
      fields: {
        // Two revisions with the same rate stay two values; only the corrected one is gone.
        ratePercent: [
          { grants: GRANTED, locus: firstRevisionId, revision: '1', value: STANDARD_RATE },
          { grants: GRANTED, locus: FOURTH_REVISION_ID, revision: '2', value: STANDARD_RATE },
          { grants: GRANTED, locus: correctingRevisionId, revision: '4', value: CORRECTED_RATE },
        ],
        stableCode: { grants: GRANTED, value: STABLE_CODE },
        taxClassificationCode: [{ grants: GRANTED, value: CLASSIFICATION }],
        taxRuleCode: [{ grants: GRANTED, value: STABLE_CODE }],
      },
      legalEntityId,
      listAccess: { recordKey: taxRuleId },
      resourceId: taxRuleId,
      title: STABLE_CODE,
      version: '4',
    });
    // A classification code Core cannot hold as an exact code is not offered to the probe.
    const long = 'x'.repeat(241);
    const [code] = taxRuleStaffIndexEntry(
      ruleState(taxRuleId, legalEntityId, STABLE_CODE, [
        { ...revision(firstRevisionId, 1, STANDARD_RATE), taxClassificationCode: long },
      ]),
    ).fields.taxClassificationCode;
    expect(code).toStrictEqual({ grants: { display: true, match: false }, value: long });
  });

  it.effect('writes each create, revision and correction in the step of the change; a rebuild serves the unit', () =>
    Effect.gen(function* liveTaxRuleWrites() {
      const state = ownerState();
      const { read, received, writer } = yield* staffCorpus(MODULE_ID);
      const rules = liveRules(state, writer);

      // Before the unit's first rebuild no epoch takes the write: nothing is served.
      yield* rules.createTaxRule({ ...createPayload, ...invocation('create') });
      expect(received).toHaveLength(1);
      expect(resources(yield* read())).toStrictEqual([]);

      // The rebuild reads the owner after it opened its epoch and serves it by compare-and-set.
      expect(yield* rebuild(transactionsOver(state, writer))).toStrictEqual({ servingEpoch: '1' });
      expect(resources(yield* read(byCode(CLASSIFICATION)))).toStrictEqual([taxRuleId]);
      expect(resources(yield* read(byText(STANDARD_RATE)))).toStrictEqual([taxRuleId]);
      const [hit] = (yield* read()).hits;
      expect(hit?.document.title).toBe(STABLE_CODE);

      // A new revision: its rate is found in the same step.
      yield* rules.createTaxRuleRevision({ ...revisionPayload(REDUCED_RATE), ...invocation('revision') });
      expect(resources(yield* read(byText(REDUCED_RATE)))).toStrictEqual([taxRuleId]);

      // A confirmed correction revokes the wrong revision's rate in the same step.
      yield* rules.correctTaxRuleRevision({ ...correctionPayload, ...invocation('correction') });
      expect(resources(yield* read(byText(REDUCED_RATE)))).toStrictEqual([]);
      expect(resources(yield* read(byText(CORRECTED_RATE)))).toStrictEqual([taxRuleId]);
      expect(resources(yield* read(byText(STANDARD_RATE)))).toStrictEqual([taxRuleId]);
      // The evidence of a rate is its own revision's occurrence: its revision number and identity.
      const [corrected] = (yield* read(byText(CORRECTED_RATE))).hits;
      expect(corrected?.slots?.[0]?.occurrences).toMatchObject([
        {
          kind: 'unique',
          occurrence: { fact: RATE_FACT, locus: correctingRevisionId, revision: '3', target: { role: 'secondary' } },
        },
      ]);

      // Two rates are two values: a phrase across them matches nothing, unlike a phrase of one value.
      expect(resources(yield* read(byPhrase(`${STANDARD_RATE} ${CORRECTED_RATE}`)))).toStrictEqual([]);
      expect(resources(yield* read(byPhrase(STANDARD_RATE)))).toStrictEqual([taxRuleId]);

      // A replay, a refused change and ending a revision write nothing.
      const writes = received.length;
      yield* rules.createTaxRule({ ...createPayload, ...invocation('replay') });
      yield* rules.createTaxRule({ ...createPayload, ...invocation('duplicate') });
      yield* rules.endTaxRuleRevision({
        ...attribution,
        ...invocation('end'),
        endedEffectiveTo: correctionPayload.confirmedAt,
        expectedBasisFingerprint: 'd'.repeat(64),
        taxRuleRevisionRef: revisionRef(firstRevisionId),
      });
      expect(received).toHaveLength(writes);

      // The entry is visible only to callers who may read the Tax Rules of its Legal Entity.
      expect(resources(yield* read(byCode(CLASSIFICATION), [otherLegalEntityId]))).toStrictEqual([]);
    }),
  );

  it.effect('finds a Tax Rule by its stable code as a strict exact code, not by its title text', () =>
    Effect.gen(function* strictStableCode() {
      const state = ownerState();
      const { read, writer } = yield* staffCorpus(MODULE_ID);
      yield* rebuild(transactionsOver(state, writer));
      yield* liveRules(state, writer).createTaxRule({ ...createPayload, ...invocation('create') });
      const page = yield* read(byCode(STABLE_CODE));
      expect(resources(page)).toStrictEqual([taxRuleId]);
      const [hit] = page.hits;
      expect(hit?.codeMatches).toStrictEqual([{ kind: 'tax-rule-code', state: 'current', target: taxRuleId }]);
      // Not a lexical or title match: the hit carries no text evidence.
      expect(hit?.slots).toBeUndefined();
      expect(resources(yield* read(byCode(CLASSIFICATION)))).toStrictEqual([taxRuleId]);
    }),
  );

  it.effect('indexes a long history of rates and commits a revision whose rate Core cannot hold as one text', () =>
    Effect.gen(function* longRateHistory() {
      const state = ownerState();
      const { read, received, writer } = yield* staffCorpus(MODULE_ID);
      yield* rebuild(transactionsOver(state, writer));
      const rules = liveRules(state, writer);
      yield* rules.createTaxRule({ ...createPayloadAt(longRate('1')), ...invocation('create') });
      yield* rules.createTaxRuleRevision({ ...revisionPayload(longRate('2')), ...invocation('second') });
      yield* rules.createTaxRuleRevision({ ...revisionPayload(longRate('3')), ...invocation('third') });
      // A rate beyond one Core text value is a legal owner revision: it commits, unindexed.
      yield* rules.createTaxRuleRevision({ ...revisionPayload(BEYOND_RATE), ...invocation('beyond') });
      yield* rules.createTaxRuleRevision({ ...revisionPayload(REDUCED_RATE), ...invocation('short') });
      expect(state.rules.get(taxRuleId)?.revisions.map(({ ratePercent }) => ratePercent.length)).toStrictEqual([
        6000,
        6000,
        6000,
        BEYOND_RATE.length,
        REDUCED_RATE.length,
      ]);
      const last = received.at(-1);
      expect(
        last?.kind === 'upsert'
          ? last.structured.fields.flatMap(({ role, text }) => (role === 'secondary' ? [text.length] : []))
          : [],
      ).toStrictEqual([6000, 6000, 6000, REDUCED_RATE.length]);
      expect(resources(yield* read(byText(REDUCED_RATE)))).toStrictEqual([taxRuleId]);
      // A rebuild writes the same history again.
      expect(yield* rebuild(transactionsOver(state, writer))).toStrictEqual({ servingEpoch: '2' });
      expect(resources(yield* read(byText(REDUCED_RATE)))).toStrictEqual([taxRuleId]);
    }),
  );

  it.effect('rebuilds every seller page by page and keeps a live change committed during the rebuild', () =>
    Effect.gen(function* sellerPages() {
      // Existing rules before the unit has any epoch: more than two pages for one seller, one for another.
      const many = TAX_RULE_STAFF_REBUILD_PAGE_SIZE * 2 + 5;
      const state = ownerState([
        ...EffectArray.makeBy(many, (index) =>
          ruleState(
            `41000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
            legalEntityId,
            `cz.vat.r${String(index)}`,
            [revision(firstRevisionId, 1, STANDARD_RATE)],
          ),
        ),
        ruleState(otherSellerRuleId, otherLegalEntityId, OTHER_STABLE_CODE, [revision(secondRevisionId, 1, '10')]),
        ruleState(taxRuleId, legalEntityId, STABLE_CODE, [revision(firstRevisionId, 1, STANDARD_RATE)]),
      ]);
      const { read, writer } = yield* staffCorpus(MODULE_ID);

      // The page of the seller holding the rule is read, then a live revision of that rule commits
      // before the stale page is written into the rebuild epoch.
      let committedLive = false;
      const live = liveRules(state, writer)
        .createTaxRuleRevision({ ...revisionPayload(REDUCED_RATE), ...invocation('live') })
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              committedLive = true;
            }),
          ),
        );
      expect(yield* rebuild(transactionsWithPages(state, writer, interleavedPages(live)))).toStrictEqual({
        servingEpoch: '1',
      });
      expect(committedLive).toBe(true);
      expect((yield* read()).total).toBe(many + 2);
      expect(resources(yield* read(byCode(OTHER_STABLE_CODE)))).toStrictEqual([otherSellerRuleId]);
      // The live revision's version wins over the stale backfill of the rule.
      expect(resources(yield* read(byText(REDUCED_RATE)))).toStrictEqual([taxRuleId]);
    }),
  );

  it.effect('leaves the serving epoch served when a seller page fails', () =>
    Effect.gen(function* failedSellerPage() {
      const state = ownerState([
        ruleState(taxRuleId, legalEntityId, STABLE_CODE, [revision(firstRevisionId, 1, STANDARD_RATE)]),
        ruleState(otherSellerRuleId, otherLegalEntityId, OTHER_STABLE_CODE, [revision(secondRevisionId, 1, '10')]),
      ]);
      const { read, writer } = yield* staffCorpus(MODULE_ID);
      expect(yield* rebuild(transactionsOver(state, writer))).toStrictEqual({ servingEpoch: '1' });

      const failure = yield* Effect.flip(
        rebuild(transactionsWithPages(state, writer, failingPagesOf(otherLegalEntityId))),
      );
      expect(Schema.is(TaxGovernancePersistenceUnavailable)(failure)).toBe(true);
      // Had the rebuild epoch been served, the other seller's rule would be gone.
      expect(resources(yield* read(byCode(OTHER_STABLE_CODE)))).toStrictEqual([otherSellerRuleId]);
      expect(resources(yield* read(byCode(STABLE_CODE)))).toStrictEqual([taxRuleId]);
      // A rebuild without a tenant-wide scope opens nothing.
      const refused = yield* Effect.flip(
        rebuildTaxRuleStaffIndex(transactionsOver(state, writer), sellerScope).pipe(
          Effect.provideService(LegalEntityCandidates, companies([legalEntityId])),
        ),
      );
      expect(Schema.is(TaxGovernancePersistenceUnavailable)(refused)).toBe(true);
    }),
  );

  it.effect('reads a rule and all its revisions with parameters that do not grow with its history', () =>
    Effect.gen(function* boundedParameters() {
      const short = yield* scriptedRuleRead(3);
      const long = yield* scriptedRuleRead(600);
      expect(long.statements).toStrictEqual(short.statements);
      expect(short.statements.map(({ params }) => params.length)).toStrictEqual([3, 3]);
      const [state] = long.states;
      expect(state?.revisions).toHaveLength(600);
      expect(state?.revisions.filter(({ corrected }) => corrected)).toHaveLength(1);
      expect(taxRuleStaffIndexEntry(state ?? ruleState(taxRuleId, legalEntityId, STABLE_CODE, [])).version).toBe('600');
    }),
  );

  it.effect('fails the change when its staff entry cannot be written', () =>
    Effect.gen(function* staffWriteFailsTheChange() {
      const state = ownerState();
      // A writer bound to another module: Core refuses the Tax Rule unit.
      const { writer } = yield* staffCorpus('commerce.order');
      const failure = yield* Effect.flip(
        liveRules(state, writer).createTaxRule({ ...createPayload, ...invocation('create') }),
      );
      expect(Schema.is(TaxGovernancePersistenceUnavailable)(failure)).toBe(true);
    }),
  );

  it.effect('never indexes an order tax finalization', () =>
    Effect.gen(function* finalizationNeverIndexed() {
      const { writer } = yield* staffCorpus(MODULE_ID);
      const refused = yield* Effect.flip(
        writer.write(
          { kind: 'tombstone', resourceId: 'submission-1', unit: finalizationRegistration.unit, version: '1' },
          sellerScope,
        ),
      );
      // Core never provisions a blocked unit: a write to it finds no unit to write.
      expect(Schema.is(CoreSearchStaffNotProvisioned)(refused)).toBe(true);
    }),
  );
});
