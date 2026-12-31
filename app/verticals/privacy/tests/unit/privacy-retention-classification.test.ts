import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  RetentionClassificationRequestSchema,
  RetentionClassificationResponseSchema,
} from '@app/privacy-contracts/retention-classification';
import { ConfigProvider, Effect, Option, Schema, Struct } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import {
  AuthoritativePrivacyRetentionRuleVersionSchema,
  PrivacyRetentionRuleUpsertRequestSchema,
  RetentionRuleAuthorityResolutionSchema,
} from '../../shared/domain/privacy-retention-rule.ts';
import type { AuthoritativePrivacyRetentionRuleVersion } from '../../shared/domain/privacy-retention-rule.ts';
import {
  RETENTION_RULE_APPROVALS_KEY,
  retentionRuleGovernanceAuthorityFromApprovals,
} from '../../src/actions/retention-rule-approvals.ts';
import {
  handleRetentionClassification,
  retentionClassificationCheckWorkload,
} from '../../src/api/retention-classification.read.ts';
import { PrivacyOperationPersistenceError } from '../../src/persistence/privacy-operation-repository.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * Which approved Retention Rule covers the records a module keeps (#1734, #1737), and where an approval comes from
 * (#586, #587). The periods here are test data; the software states none of its own.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000002';
const principalId = '30000000-0000-4000-8000-000000000003';
const scopeRef = 'commerce.channel-publication.record:REVISION';
const readKey = 'privacy.core.api.retention-classification';

const rule = (overrides: Readonly<Partial<Record<string, string | number | null>>> = {}) =>
  Schema.decodeUnknownSync(AuthoritativePrivacyRetentionRuleVersionSchema)({
    applicability: 'PROSPECTIVE_ONLY',
    authorityRef: 'retention-governance:test',
    businessStartAt: '2025-12-01T00:00:00Z',
    businessStartRef: 'event:revision-superseded',
    contentScopeRef: scopeRef,
    controllerRef: 'controller:test',
    dispositionOutcome: 'DELETE',
    effectiveFrom: '2026-01-01T00:00:00Z',
    effectiveTo: null,
    evidenceRefs: ['evidence:test'],
    policyRef: 'policy:test',
    policyVersion: 1,
    provenanceRef: 'provenance:test',
    retentionWindow: { durationDays: 30, kind: 'DURATION' },
    retroactiveApprovalRef: null,
    ruleRef: 'rule:test',
    ruleVersion: 1,
    ruleVersionId: 'rule-version:test:1',
    ...overrides,
  });

const session: OperationalScope = {
  authMethod: 'session',
  correlationId: 'retention-classification',
  legalEntityId,
  principalId,
  tenantId,
};

const uuid = (prefix: string) => `${prefix}-0000-4000-8000-000000000000`;

/** The scope Core builds for Channel Publication's enrolled builder; `claim` states who else asks in its place. */
const workloadScope = (
  claim: { readonly sourceAppId?: string; readonly sourceMode?: string; readonly workloadKey?: string } = {},
): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(
    { ...session, authContextRef: `job:builder:run:${uuid('c3000000')}`, authMethod: 'system' as const },
    'a'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: uuid('c4000000'),
      bindingIncarnation: uuid('c5000000'),
      declarationKey: 'privacy.core.retention-classification.read',
      entrypointKey: 'privacy.core.api.retention-classification',
      jobKey: 'commerce.channel-publication.revision-builder',
      legalEntityId,
      legalEntityScope: 'required',
      originalOwnerBindingIncarnation: uuid('c6000000'),
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: uuid('c7000000'),
      originalWorkloadKey: retentionClassificationCheckWorkload,
      runReference: uuid('c3000000'),
      schemaVersion: '1',
      sourceAppId: 'channel-publication',
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workerKey: 'commerce.channel-publication.build-revision',
      workloadKey: retentionClassificationCheckWorkload,
      ...claim,
    }),
  );

const ask = (
  rules: readonly AuthoritativePrivacyRetentionRuleVersion[],
  { refs = [scopeRef], scope = workloadScope() }: { refs?: readonly string[]; scope?: OperationalScope } = {},
) =>
  TestClock.setTime(Date.parse('2026-03-01T00:00:00Z')).pipe(
    Effect.andThen(
      handleRetentionClassification(
        Schema.decodeUnknownSync(RetentionClassificationRequestSchema)({ contentScopeRefs: refs }),
        { readKey, scope, services: { listRetentionRules: () => Effect.succeed(rules) } },
      ),
    ),
    Effect.map(({ result }) => Schema.encodeUnknownSync(RetentionClassificationResponseSchema)(result)),
  );

const statusOf = (rules: readonly AuthoritativePrivacyRetentionRuleVersion[]) =>
  ask(rules).pipe(Effect.map((answer) => (answer.outcome === 'ANSWERED' ? answer.scopes : [])));

describe('Retention classification (#1734, #1737)', () => {
  it.effect('names the one approved current rule of a record category', () =>
    Effect.gen(function* approved() {
      expect(yield* statusOf([rule()])).toEqual([
        {
          contentScopeRef: scopeRef,
          rule: {
            businessStartRef: 'event:revision-superseded',
            controllerRef: 'controller:test',
            dispositionOutcome: 'DELETE',
            effectiveFrom: '2026-01-01T00:00:00.000Z',
            policyRef: 'policy:test',
            policyVersion: 1,
            retentionWindow: { durationDays: 30, kind: 'DURATION' },
            ruleRef: 'rule:test',
            ruleVersion: 1,
          },
          status: 'RULE_APPROVED',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('approves nothing without a current rule and never ranks two of them', () =>
    Effect.gen(function* unapproved() {
      for (const rules of [
        [],
        [rule({ contentScopeRef: 'commerce.channel-publication.record:TARGET' })],
        [rule({ effectiveTo: '2026-02-01T00:00:00Z' })],
        [rule({ effectiveFrom: '2099-01-01T00:00:00Z' })],
      ]) {
        expect(yield* statusOf(rules)).toEqual([{ contentScopeRef: scopeRef, status: 'NO_APPROVED_RULE' }]);
      }
      expect(yield* statusOf([rule(), rule({ ruleRef: 'rule:other', ruleVersionId: 'rule-version:other:1' })])).toEqual(
        [{ contentScopeRef: scopeRef, status: 'CONFLICTING_RULES' }],
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('reads the latest effective version of one rule, and none once that version ended', () =>
    Effect.gen(function* versions() {
      const second = { ruleVersion: 2, ruleVersionId: 'rule-version:test:2' };
      for (const [later, expected] of [
        [second, { rule: { ruleVersion: 2 }, status: 'RULE_APPROVED' }],
        [
          { ...second, effectiveFrom: '2099-01-01T00:00:00Z' },
          { rule: { ruleVersion: 1 }, status: 'RULE_APPROVED' },
        ],
        [{ ...second, effectiveTo: '2026-02-01T00:00:00Z' }, { status: 'NO_APPROVED_RULE' }],
        [{ ...second, contentScopeRef: 'customer.email' }, { status: 'NO_APPROVED_RULE' }],
      ] as const) {
        expect(yield* statusOf([rule(), rule(later)])).toMatchObject([expected]);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('admits a person and the enrolled builder, about its own records only', () =>
    Effect.gen(function* admission() {
      expect((yield* ask([], { refs: ['customer.email'], scope: session })).outcome).toBe('ANSWERED');
      const { legalEntityId: _none, ...tenantWide } = session;
      for (const refused of [
        ask([], { refs: ['customer.email'] }),
        ask([], { scope: tenantWide }),
        ask([], { scope: { ...session, authMethod: 'system' } }),
        ask([], { scope: workloadScope({ workloadKey: 'privacy.core.other' }) }),
        ask([], { scope: workloadScope({ sourceAppId: 'storefront-registry' }) }),
        ask([], { scope: workloadScope({ sourceMode: 'admission' }) }),
      ]) {
        expect(Schema.is(ReadPermissionDenied)(yield* Effect.flip(refused))).toBe(true);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('says it cannot answer, not that there is no rule, when the catalog cannot be read', () =>
    Effect.gen(function* unavailable() {
      const { result } = yield* handleRetentionClassification(
        yield* Schema.decodeUnknownEffect(RetentionClassificationRequestSchema)({ contentScopeRefs: [scopeRef] }),
        {
          readKey,
          scope: workloadScope(),
          services: {
            listRetentionRules: () =>
              Effect.fail(
                new PrivacyOperationPersistenceError({
                  code: 'privacy_operation_persistence_unavailable',
                  reason: 'test',
                }),
              ),
          },
        },
      );
      expect(result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
    }).pipe(withStandInDatabaseClock),
  );
});

const approval = (overrides: { readonly legalEntityId?: string } = {}) => {
  const approved = rule();
  return {
    legalEntityId,
    rule: {
      ...approved,
      effectiveTo: Option.getOrNull(approved.effectiveTo),
      retroactiveApprovalRef: Option.getOrNull(approved.retroactiveApprovalRef),
    },
    tenantId,
    ...overrides,
  };
};

const governanceQuestion = {
  ...Schema.decodeUnknownSync(
    RetentionRuleAuthorityResolutionSchema.mapFields(Struct.pick(['asOf', 'legalEntityId', 'tenantId'])),
  )({ asOf: '2026-03-01T00:00:00Z', legalEntityId, tenantId }),
  actionInvocationId: '40000000-0000-4000-8000-000000000004',
  principalId,
  request: Schema.decodeUnknownSync(PrivacyRetentionRuleUpsertRequestSchema)({
    applicability: 'PROSPECTIVE_ONLY',
    businessStartRef: 'event:revision-superseded',
    contentScopeRef: scopeRef,
    effectiveFrom: '2026-01-01T00:00:00Z',
    effectiveTo: null,
    retentionWindow: { durationDays: 30, kind: 'DURATION' },
    retroactiveApprovalRef: null,
    ruleRef: 'rule:test',
    ruleVersion: 1,
  }),
};

const resolve = (approvals: string | undefined) =>
  retentionRuleGovernanceAuthorityFromApprovals
    .resolveRule(governanceQuestion)
    .pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(approvals === undefined ? {} : { [RETENTION_RULE_APPROVALS_KEY]: approvals }),
      ),
    );

describe('Operator-stated Retention Rule approvals (#586, #587)', () => {
  it.effect('answers the exact version the operator stated for this Legal Entity', () =>
    Effect.gen(function* stated() {
      const resolution = yield* resolve(JSON.stringify([approval()]));
      expect(resolution).toMatchObject({ rule: { ruleRef: 'rule:test' }, status: 'CURRENT' });
    }),
  );

  it.effect('has no authority without a readable statement, and reports two statements as a conflict', () =>
    Effect.gen(function* refused() {
      for (const approvals of [
        undefined,
        '[]',
        'not json',
        JSON.stringify([approval({ legalEntityId: '20000000-0000-4000-8000-000000000009' })]),
      ]) {
        const error = yield* Effect.flip(resolve(approvals));
        expect(error.reason).toBeTruthy();
      }
      expect((yield* resolve(JSON.stringify([approval(), approval()]))).status).toBe('CONFLICT');
    }),
  );
});
