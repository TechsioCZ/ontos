import type { DomainEventReference, OperationalScope } from '@app/core-runtime';
import { Effect, Match, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CorrectTaxRuleRevisionPayloadSchema,
  CreateTaxRulePayloadSchema,
  CreateTaxRuleRevisionPayloadSchema,
  EndTaxRuleRevisionPayloadSchema,
} from '@app/tax-contracts/actions/tax-governance';
import {
  DeclareSellerVatRegimePayloadSchema,
  ImportSellerVatRegimeDeclarationsPayloadSchema,
} from '../../shared/actions/seller-vat-regime-declaration.ts';
import {
  TaxGovernanceAuditEvidenceSchema,
  TaxGovernanceConflict,
  TaxSymmyFixtureAccessDenied,
} from '../../shared/domain/tax-governance-errors.ts';
import { handleCorrectTaxRuleRevision } from '../../src/actions/correct-tax-rule-revision.action.ts';
import { handleCreateTaxRuleRevision } from '../../src/actions/create-tax-rule-revision.action.ts';
import { handleCreateTaxRule } from '../../src/actions/create-tax-rule.action.ts';
import { handleDeclareSellerVatRegime } from '../../src/actions/declare-seller-vat-regime.action.ts';
import { handleEndTaxRuleRevision } from '../../src/actions/end-tax-rule-revision.action.ts';
import { ImportBuyerVatStatusPayloadSchema } from '../../shared/actions/import-buyer-vat-status.ts';
import { handleImportBuyerVatStatus } from '../../src/actions/import-buyer-vat-status.action.ts';
import { handleImportSellerVatRegimeDeclarations } from '../../src/actions/import-seller-vat-regime-declarations.action.ts';
import type { TaxRuleGovernancePersistence } from '../../src/services/tax-rule-governance.service.ts';
import type {
  SellerVatRegimeDeclarationOutcome,
  SellerVatRegimeDeclarations,
  SellerVatRegimeImportOutcome,
} from '../../src/services/seller-vat-regime-declaration.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const scope = {
  authContextRef: 'better-auth-session:tax-governance-test',
  authMethod: 'session',
  correlationId: 'tax-governance-test',
  legalEntityId,
  principalId,
  tenantId,
} satisfies OperationalScope;

const expectedBasisFingerprint = 'a'.repeat(64);
const meaningFingerprint = 'b'.repeat(64);
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.tax',
  resourceId,
  resourceType,
  tenantId,
});
const ruleRevisionRef = (resourceId: string) => ref('commerce.tax.tax-rule-revision', resourceId);
const revisionContent = {
  compositionKind: 'EXCLUSIVE',
  effectiveFrom: '2027-01-01T00:00:00.000Z',
  jurisdiction: 'CZ_DOMESTIC',
  ratePercent: '21',
  taxClassificationCode: 'cz-standard-goods',
  treatmentCategory: 'TAXABLE',
};
const attribution = { provenanceRef: 'test:tax-governance', reason: 'Governed tax change' };

const unused = () => Effect.die('unused tax governance service method');
const ruleServices = (overrides: Partial<TaxRuleGovernancePersistence>): TaxRuleGovernancePersistence => ({
  correctTaxRuleRevision: unused,
  createTaxRule: unused,
  createTaxRuleRevision: unused,
  endTaxRuleRevision: unused,
  ...overrides,
});
type DeclarationTestServices = SellerVatRegimeDeclarations & {
  readonly readFixtureWorkload: () => Effect.Effect<boolean>;
};
const declarationServices = (overrides: Partial<DeclarationTestServices>): DeclarationTestServices => ({
  atInstant: unused,
  atInstantUntilNextChange: unused,
  declare: unused,
  history: Effect.die('unused tax governance service method'),
  importDeclarations: unused,
  knownAt: unused,
  readFixtureWorkload: () => Effect.succeed(false),
  ...overrides,
});

const context = <Services>(services: Services) => {
  const audit: unknown[] = [];
  // The production collector owns this opaque reference; this handler unit harness never dereferences it.
  const eventReference: DomainEventReference = Schema.decodeSync(Schema.Any)({});
  const value = {
    actionInvocationId: 'action-invocation-1',
    addDomainEvent: () => Effect.succeed(eventReference),
    addOutboxMessage: () => Effect.void,
    compositionRevision: 'c'.repeat(64),
    recordAuditEvidence: (evidence: Readonly<Record<string, Schema.Json>>) => {
      audit.push(evidence);
      return Effect.void;
    },
    recordDataAccess: () => Effect.void,
    scope,
    services,
  };
  return { audit, value };
};

const decodeAudit = (audit: readonly unknown[]) =>
  Schema.decodeUnknownEffect(Schema.Array(TaxGovernanceAuditEvidenceSchema))(audit);

it.effect(
  '#950 F45-F47 Tax Rule correction audit names the reason, expected-current evidence and resulting revision',
  () =>
    Effect.gen(function* correctionAudit() {
      const payload = yield* Schema.decodeUnknownEffect(CorrectTaxRuleRevisionPayloadSchema)({
        ...attribution,
        confirmedAt: '2026-02-01T00:00:00.000Z',
        correctingContent: revisionContent,
        expectedBasisFingerprint,
        wrongRevisionRef: ruleRevisionRef('wrong-revision'),
      });
      const prepared = context(
        ruleServices({
          correctTaxRuleRevision: (input) => {
            expect(input.operationTime).toBeInstanceOf(Date);
            return Effect.succeed({
              correctingRevisionId: 'correcting-revision',
              created: true,
              meaningFingerprint,
              wrongRevisionId: 'wrong-revision',
            });
          },
        }),
      );
      yield* handleCorrectTaxRuleRevision(payload, prepared.value);
      expect(yield* decodeAudit(prepared.audit)).toEqual([
        {
          action: 'CORRECT_TAX_RULE_REVISION',
          changed: true,
          expectedBasisFingerprint,
          meaningFingerprint,
          operation: 'CORRECT',
          reason: attribution.reason,
          resourceId: 'wrong-revision',
          resourceType: 'commerce.tax.tax-rule-revision',
          resultingRevisionId: 'correcting-revision',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
);

const evidence = (prepared: { readonly audit: readonly unknown[] }) =>
  decodeAudit(prepared.audit).pipe(
    Effect.map(([only]) => ({
      expectedBasisFingerprint: only?.expectedBasisFingerprint,
      reason: only?.reason,
      resultingEndFactId: only?.resultingEndFactId,
      resultingRevisionId: only?.resultingRevisionId,
    })),
  );

it.effect(
  '#950 F46-F47 every governed Tax Rule mutation audits its expected-current evidence and resulting state',
  () =>
    Effect.gen(function* everyMutationAudit() {
      const rule = ruleServices({
        createTaxRule: () =>
          Effect.succeed({
            created: true,
            initialRevisionId: 'initial-revision',
            meaningFingerprint,
            revisionNumber: 1,
            taxRuleId: 'rule-1',
          }),
        createTaxRuleRevision: () =>
          Effect.succeed({ created: true, meaningFingerprint, revisionId: 'next-revision', revisionNumber: 2 }),
        endTaxRuleRevision: () =>
          Effect.succeed({ ended: true, endFactId: 'end-fact-1', meaningFingerprint, revisionId: 'ended-revision' }),
      });

      const created = context(rule);
      yield* handleCreateTaxRule(
        yield* Schema.decodeUnknownEffect(CreateTaxRulePayloadSchema)({
          ...attribution,
          initialRevision: revisionContent,
          meaningKind: 'VAT_RATE',
          stableCode: 'cz.standard',
        }),
        created.value,
      );
      const revised = context(rule);
      yield* handleCreateTaxRuleRevision(
        yield* Schema.decodeUnknownEffect(CreateTaxRuleRevisionPayloadSchema)({
          ...attribution,
          content: revisionContent,
          expectedBasisFingerprint,
          taxRuleRef: ref('commerce.tax.tax-rule', 'rule-1'),
        }),
        revised.value,
      );
      const ended = context(rule);
      yield* handleEndTaxRuleRevision(
        yield* Schema.decodeUnknownEffect(EndTaxRuleRevisionPayloadSchema)({
          ...attribution,
          endedEffectiveTo: '2028-01-01T00:00:00.000Z',
          expectedBasisFingerprint,
          taxRuleRevisionRef: ruleRevisionRef('ended-revision'),
        }),
        ended.value,
      );

      const { reason } = attribution;
      expect(yield* evidence(created)).toEqual({ reason, resultingRevisionId: 'initial-revision' });
      expect(yield* evidence(revised)).toEqual({
        expectedBasisFingerprint,
        reason,
        resultingRevisionId: 'next-revision',
      });
      expect(yield* evidence(ended)).toEqual({ expectedBasisFingerprint, reason, resultingEndFactId: 'end-fact-1' });
    }).pipe(withStandInDatabaseClock),
);

const declarePayload = Schema.decodeEffect(DeclareSellerVatRegimePayloadSchema)({
  effectiveFrom: '2026-02-01T00:00:00.000Z',
  expectedCurrentRevision: 0,
  regime: 'VAT_PAYER',
});

it.effect(
  '#907 Unit 10 a merchant-declared regime audits a merchant-declaration reason, never a verification claim',
  () =>
    Effect.gen(function* declareAudit() {
      const prepared = context(
        declarationServices({
          declare: () =>
            Effect.succeed<SellerVatRegimeDeclarationOutcome>({
              audit: {
                changed: true,
                meaningFingerprint,
                resourceId: 'declaration-1',
                resourceType: 'commerce.tax.seller-vat-regime-declaration',
              },
              result: {
                _tag: 'DECLARED',
                created: true,
                declarationRef: {
                  moduleId: 'commerce.tax',
                  resourceId: 'declaration-1',
                  resourceType: 'commerce.tax.seller-vat-regime-declaration',
                  tenantId,
                },
                replacedScheduledRevisions: [],
                revision: 1,
              },
            }),
        }),
      );
      const result = yield* handleDeclareSellerVatRegime(yield* declarePayload, prepared.value);
      const declaredResult = Match.value(result).pipe(
        Match.tag('DECLARED', ({ created, declarationRef: declared, replacedScheduledRevisions, revision }) => ({
          created,
          declarationRef: declared,
          replacedScheduledRevisions,
          revision,
        })),
        Match.orElse(() => Effect.die('expected a DECLARED result')),
      );
      expect(declaredResult).toEqual({
        created: true,
        declarationRef: ref('commerce.tax.seller-vat-regime-declaration', 'declaration-1'),
        replacedScheduledRevisions: [],
        revision: 1,
      });
      expect(yield* decodeAudit(prepared.audit)).toEqual([
        {
          action: 'DECLARE_SELLER_VAT_REGIME',
          changed: true,
          meaningFingerprint,
          operation: 'CREATE',
          reason: 'MERCHANT_DECLARATION',
          resourceId: 'declaration-1',
          resourceType: 'commerce.tax.seller-vat-regime-declaration',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
);

it.effect('#907 Unit 10 a stale CAS basis fails the Action as a typed governance error', () =>
  Effect.gen(function* staleBasisFails() {
    const prepared = context(declarationServices({ declare: () => Effect.succeed({ kind: 'stale_basis' }) }));
    const failure = yield* handleDeclareSellerVatRegime(yield* declarePayload, prepared.value).pipe(Effect.flip);
    expect(
      Schema.is(Schema.TaggedStruct('TaxGovernanceStaleBasis', { code: Schema.String, reason: Schema.String }))(
        failure,
      ),
    ).toBe(true);
    expect(prepared.audit).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('#955 G Core idempotency reuse of a declaration is the only conflict audited as nothing', () =>
  Effect.gen(function* idempotencyReuseFails() {
    const prepared = context(
      declarationServices({ declare: () => Effect.succeed({ conflict: 'IDEMPOTENCY_REUSED', kind: 'conflict' }) }),
    );
    const failure = yield* handleDeclareSellerVatRegime(yield* declarePayload, prepared.value).pipe(Effect.flip);
    expect(Schema.is(TaxGovernanceConflict)(failure)).toBe(true);
    expect(Schema.is(TaxGovernanceConflict)(failure) ? failure.conflict : undefined).toBe('IDEMPOTENCY_REUSED');
    expect(prepared.audit).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

const importPayload = Schema.decodeEffect(ImportSellerVatRegimeDeclarationsPayloadSchema)({
  declarations: [{ regime: 'NON_PAYER', sourceRecordRef: 'legacy:seller-1' }],
  migrationRunRef: 'migration-run-1',
  migrationStartedAt: '2026-03-01T00:00:00.000Z',
});

const importOutcome = (result: SellerVatRegimeImportOutcome['result'], changed: boolean) =>
  Effect.succeed<SellerVatRegimeImportOutcome>({
    audit: {
      changed,
      meaningFingerprint,
      resourceId: legalEntityId,
      resourceType: 'commerce.tax.seller-vat-regime-declaration',
    },
    result,
  });

it.effect(
  '907-Q08 #960 an import audits the source-declaration import of the seller, never a verification or confirmation',
  () =>
    Effect.gen(function* importAudit() {
      const received: unknown[] = [];
      const prepared = context(
        declarationServices({
          importDeclarations: (input) => {
            received.push(input);
            return importOutcome(
              {
                _tag: 'IMPORTED',
                created: true,
                revisions: [
                  {
                    declarationRef: {
                      moduleId: 'commerce.tax',
                      resourceId: 'declaration-1',
                      resourceType: 'commerce.tax.seller-vat-regime-declaration',
                      tenantId,
                    },
                    effectiveFrom: input.migrationStartedAt,
                    effectiveFromOrigin: 'MIGRATION_START',
                    revision: 1,
                    sourceRecordRef: 'legacy:seller-1',
                  },
                ],
              },
              true,
            );
          },
        }),
      );
      const result = yield* handleImportSellerVatRegimeDeclarations(yield* importPayload, prepared.value);
      const imported = Match.value(result).pipe(
        Match.tag('IMPORTED', (value) => value),
        Match.tag('IMPORT_REJECTED', () => expect.unreachable()),
        Match.exhaustive,
      );
      expect(imported).toMatchObject({
        created: true,
        revisions: [{ revision: 1, sourceRecordRef: 'legacy:seller-1' }],
      });
      // The seller and the operation time come from trusted Core context, never from the importer's payload.
      expect(received).toEqual([
        expect.objectContaining({
          actionInvocationId: 'action-invocation-1',
          actorPrincipalId: principalId,
          legalEntityId,
          migrationRunRef: 'migration-run-1',
          tenantId,
        }),
      ]);
      expect(yield* decodeAudit(prepared.audit)).toEqual([
        {
          action: 'IMPORT_SELLER_VAT_REGIME_DECLARATIONS',
          changed: true,
          meaningFingerprint,
          operation: 'CREATE',
          reason: 'SOURCE_DECLARATION_IMPORT',
          resourceId: legalEntityId,
          resourceType: 'commerce.tax.seller-vat-regime-declaration',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
);

it.effect('907-Q08 #960 a rejected import is a typed result audited as unchanged, never a thrown error', () =>
  Effect.gen(function* importRejectedAudit() {
    const prepared = context(
      declarationServices({
        importDeclarations: () => importOutcome({ _tag: 'IMPORT_REJECTED', reason: 'SELLER_ALREADY_DECLARED' }, false),
      }),
    );
    const result = yield* handleImportSellerVatRegimeDeclarations(yield* importPayload, prepared.value);
    expect(
      Match.value(result).pipe(
        Match.tag('IMPORT_REJECTED', ({ reason }) => reason),
        Match.tag('IMPORTED', () => 'IMPORTED'),
        Match.exhaustive,
      ),
    ).toBe('SELLER_ALREADY_DECLARED');
    expect(yield* decodeAudit(prepared.audit)).toEqual([
      expect.objectContaining({ action: 'IMPORT_SELLER_VAT_REGIME_DECLARATIONS', changed: false }),
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('a selected machine workload needs verified worker provenance before Tax persistence', () =>
  Effect.gen(function* fixtureWithoutWorkerProof() {
    const prepared = context(declarationServices({ readFixtureWorkload: () => Effect.succeed(true) }));
    const denial = yield* handleImportSellerVatRegimeDeclarations(yield* importPayload, prepared.value).pipe(
      Effect.flip,
    );
    expect(Schema.is(TaxSymmyFixtureAccessDenied)(denial)).toBe(true);
    expect(prepared.audit).toEqual([]);
  }),
);

it.effect('a session with a valid buyer receipt cannot impersonate the verified Symmy worker', () =>
  Effect.gen(function* manualBuyerImport() {
    const prepared = context({ declare: unused, history: unused, importStatus: unused, statusAt: unused });
    const receipt = yield* Schema.decodeUnknownEffect(ImportBuyerVatStatusPayloadSchema)({
      counterpartyRef: 'counterparty-1',
      issuerId: 'issuer',
      observedAt: '2026-03-01T00:00:00Z',
      routeId: 'customers',
      sourceEffectId: '80000000-0000-4000-8000-000000000001',
      sourceNamespace: 'abra',
      sourceRecordId: 'customer',
      sourceRevision: 'revision',
      vatPayer: false,
    });
    const denial = yield* handleImportBuyerVatStatus(receipt, prepared.value).pipe(Effect.flip);
    expect(Predicate.isTagged(denial, 'TaxBuyerVatImportAccessDenied')).toBe(true);
    expect(prepared.audit).toEqual([]);
  }),
);
