import {
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
  TrustedClock,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { bindActionTestCommitTransaction } from '@app/core-runtime/testing/actions';
import { CoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { getReadHandler, getReadServiceFactory } from '@app/core-runtime/testing/reads';
import {
  DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
  GATEWAY_ASSERTION_TTL_SECONDS,
  SupportedGatewayContextClaimsSchema,
  originalAdmissionCustodyFromClaims,
} from '@app/shared-contracts';
import {
  SourceProcessingEligibilityRequestSchema,
  sourceProcessingEligibilityOperation,
} from '@app/privacy-contracts/source-processing-eligibility';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import { sourceProcessingEligibilitySetOperation } from '@app/privacy-contracts/source-processing-eligibility-set';
import { SourceSyncProcessingPolicySchema } from '@app/privacy-contracts/domain/source-sync-processing-policy';
import { PgClient } from '@effect/sql-pg';
import {
  Clock,
  ConfigProvider,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { Statement } from 'effect/sql';

import { bindScopedWorkloadAdmission } from '../../../../packages/core-runtime/src/access/enforcement/workload-admission.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  AntiResurrectionProtectionSchema,
  createAntiResurrectionProtection,
} from '../../shared/domain/anti-resurrection.ts';
import { PrivacyLegalBasisAssignmentSchema } from '../../shared/domain/privacy-legal-basis.ts';
import {
  SourceProcessingAuthorizationSchema,
  sourceProcessingIdentityKey,
  sourceProcessingIntendedScope,
} from '../../shared/domain/privacy-source-processing-authorization.ts';
import { admitSourceProcessingSubjectsAction } from '../../src/actions/admit-source-processing-subjects.action.ts';
import { sourceProcessingEligibilitySetRead } from '../../src/api/source-processing-eligibility-set.read.ts';
import { sourceProcessingEligibilityRead } from '../../src/api/source-processing-eligibility.read.ts';
import { antiResurrectionProtections } from '../../src/database/schema.ts';
import { privacyOperationRepositoryForScope } from '../../src/persistence/privacy-operation-postgres-repository.ts';
import { processingPurposeRepositoryForScope } from '../../src/persistence/processing-purpose-postgres-repository.ts';
import { sourceProcessingAuthorizationRepositoryForScope } from '../../src/persistence/source-processing-authorization-postgres-repository.ts';
import { sourceChildBindingCommitment } from '../../src/services/source-child-binding-commitment.ts';
import { freshPrivacyLedgerScope, inPrivacyLedger } from './privacy-ledger-scope.ts';
import type { makeStandingSourceFixture } from './standing-source-fixture.ts';

const receiver = { authMethod: 'system', principalId: '10000000-0000-4000-8000-000000000005' } as const;
const symmyActor = {
  appId: 'symmy-integration',
  buildMarker: 'fixture',
  principalId: '10000000-0000-4000-8000-000000000010',
};
const symmyConsumer = 'integration.symmy';
const customerRoute = { recordType: 'CUSTOMER', routeRef: '10000000-0000-4000-8000-000000000006' };
/** How many single checks the intake asked at once before it asked in sets. */
const SCALAR_CONCURRENCY = 8;
const decodeRequest = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema);

type SignedBody =
  | SourceProcessingEligibilityRequest
  | { readonly requests: readonly SourceProcessingEligibilityRequest[] };

/** The Symmy actor, the original API principal and the Privacy receiver, sealed for exactly one body and operation. */
const nativeIntakeCaller = (scope: OperationalScope, body: SignedBody, evaluatedAt: string, jti: string) => {
  const legalEntityId = Option.getOrThrow(Option.fromUndefinedOr(scope.legalEntityId));
  const iat = Date.parse(evaluatedAt) / 1000;
  const { entrypointKey, schemaVersion } =
    'requests' in body
      ? sourceProcessingEligibilitySetOperation.provider
      : sourceProcessingEligibilityOperation.provider;
  const claims = Schema.decodeUnknownSync(SupportedGatewayContextClaimsSchema)({
    act: symmyActor,
    aud: 'privacy',
    compositionRevision: 'e'.repeat(64),
    exp: iat + GATEWAY_ASSERTION_TTL_SECONDS,
    iat,
    iss: 'fixture',
    jti,
    principal: {
      ...receiver,
      authContextRef: `job:integration.symmy.route-read:run:${jti}`,
      tenantId: scope.tenantId,
    },
    routeScope: {
      legalEntityId,
      nativeReadReceiver: {
        bindingIncarnation: '10000000-0000-4000-8000-000000000007',
        enrollmentLegalEntityId: legalEntityId,
        originalPrincipalId: scope.principalId,
        originalWorkloadBindingIncarnation: '10000000-0000-4000-8000-000000000008',
        originalWorkloadKey: 'integration.symmy-admit',
        requestHash: computeCanonicalValueHash(body),
        workloadKey: 'privacy.core.source-processing-check',
      },
      operations: [{ entrypointKey, schemaVersion }],
      principalId: receiver.principalId,
      routeId: '10000000-0000-4000-8000-000000000009',
      routeKey: 'customersBatch',
      routeRevision: '1',
      sourceRouteId: customerRoute.routeRef,
      sourceRouteRevision: '1',
      tenantId: scope.tenantId,
    },
    sub: receiver.principalId,
    targetBuildMarker: 'fixture',
    ver: DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
  });
  if (claims.ver !== DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION) {
    throw new Error('Expected delegated native route claims');
  }
  return trustVerifiedGatewayPrincipalContext(
    { ...claims.principal, correlationId: scope.correlationId, legalEntityId },
    claims.compositionRevision,
    { assertion: Redacted.make('fixture'), audience: claims.aud },
    claims.act,
    undefined,
    claims.routeScope,
    undefined,
    undefined,
    originalAdmissionCustodyFromClaims(claims),
  );
};

/** Counts the statements `self` sends, unchanged. */
const counted = <Value, Failure, Requirements>(self: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.gen(function* countStatements() {
    const sent = yield* Ref.make(0);
    const value = yield* Effect.provideService(self, Statement.CurrentTransformer, (statement) =>
      Ref.update(sent, (count) => count + 1).pipe(Effect.as(statement)),
    );
    return { statements: yield* Ref.get(sent), value };
  });

/** One real transaction of a native Read, bound live as the Read runtime binds it; only the owner step is counted. */
const inNativeRead = <Value, Failure, Requirements>(
  caller: OperationalScope,
  carrier: Parameters<typeof bindScopedWorkloadAdmission>[1]['carrier'],
  body: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.flatMap(Effect.service(CoreDatabase), (database) =>
    database.executor.transaction((transaction) =>
      Effect.gen(function* nativeRead() {
        const scoped = yield* installOperationalScope(transaction, caller, defineDatabaseIdentityEnrollment([]));
        const bound = bindScopedWorkloadAdmission(scoped, { carrier, scope: caller });
        return yield* counted(body(bound.transaction)).pipe(Effect.ensuring(Effect.sync(bound.close)));
      }),
    ),
  );

/** A valid owner-enforced erasure of one subject; no statement about any real erasure. */
export const ownerErasureProtection = Effect.fn('PrivacyTests.ownerErasureProtection')(function* erasure(input: {
  readonly at: string;
  readonly contentScopeRefs: readonly string[];
  readonly subjectId: string;
  readonly tenantId: string;
}) {
  const { at, contentScopeRefs, subjectId, tenantId } = input;
  const key = `${tenantId}:${subjectId}`;
  const handoff = {
    contentScopeRefs,
    controllerObligationRef: 'fixture:erasure-obligation',
    dispositionDecision: 'DELETE' as const,
    expectedEvidenceRefs: ['fixture:owner-erasure-proof'],
    idempotencyKey: `fixture:erasure:${key}`,
    kind: 'DELETE' as const,
    measureId: `fixture:erasure:${key}`,
    owningCapability: 'party.registry',
    preconditionRefs: ['fixture:erasure-authorized'],
    requestedAt: at,
    requestedResult: 'irreversible disposition',
    resourceRefs: [subjectId],
    right: 'ERASURE' as const,
    sourceDecisionRef: 'fixture:erasure-decision',
    sourceDecisionRevision: 1,
    subjectRef: subjectId,
    taskId: `fixture:erase-task:${key}`,
    tenantId,
  };
  const outcome = {
    attempt: 1,
    evidenceRefs: ['fixture:owner-erasure-proof'],
    idempotencyKey: handoff.idempotencyKey,
    includedResourceRefs: handoff.resourceRefs,
    measureId: handoff.measureId,
    occurredAt: at,
    outcomeId: `fixture:erased:${key}`,
    owningCapability: handoff.owningCapability,
    reason: 'Explicit native erasure-enforcement receipt fixture',
    recordedAt: at,
    remainingResourceRefs: [],
    sourceDecisionRef: handoff.sourceDecisionRef,
    sourceDecisionRevision: 1,
    status: 'SUCCEEDED' as const,
    taskId: handoff.taskId,
  };
  return yield* createAntiResurrectionProtection({
    authority: {
      authorityRef: 'fixture:owner-erasure-authority',
      contentScopeRefs,
      evidenceRefs: outcome.evidenceRefs,
      outcome,
      receiptRef: outcome.outcomeId,
      resourceRefs: handoff.resourceRefs,
      subjectRef: subjectId,
      tenantId,
    },
    enforcementReceipt: {
      authorityRef: 'fixture:owner-enforcement',
      contentScopeRefs,
      evidenceRefs: ['fixture:all-recovery-gates'],
      measure: 'DELETE',
      operations: ['IMPORT', 'REPLAY', 'PROJECTION_REBUILD', 'BACKUP_RECOVERY'],
      ownerModuleId: handoff.owningCapability,
      receiptRef: 'fixture:all-recovery-enforced',
      resourceRefs: handoff.resourceRefs,
      subjectRef: subjectId,
      taskId: handoff.taskId,
      tenantId,
    },
    handoff,
    protectedAt: at,
    protectionId: `fixture:protection:${key}`,
  });
});

/**
 * One company whose customers route holds a current Symmy intake grant, `size` admitted customers and one contact each
 * that is prepared but not committed, as the admission's recheck finds them. The eligibility Reads run their registered
 * handlers and service factories against the real ledgers; their access gate and HTTP boundary are other seams.
 */
export const makeSymmyIntakeSetLedger = Effect.fn('PrivacyTests.symmyIntakeSetLedger')(function* makeLedger(
  size: number,
  standingSource: typeof makeStandingSourceFixture,
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const nextId = () => crypto.uuidV4();
  const scope = yield* freshPrivacyLedgerScope('api_key');
  const { principalId, tenantId } = scope;
  const legalEntityId = Option.getOrThrow(Option.fromUndefinedOr(scope.legalEntityId));
  const subjectRef = (resourceId: string) => ({
    moduleId: 'privacy.core' as const,
    resourceId,
    resourceType: 'privacy.core.privacy-subject' as const,
    tenantId,
  });

  const facts = yield* inPrivacyLedger(
    scope,
    Effect.fn('PrivacyTests.grantIntakeRoute')(function* grantRoute(transaction) {
      const purposes = yield* processingPurposeRepositoryForScope(transaction, scope);
      const repository = yield* privacyOperationRepositoryForScope(transaction, scope);
      const authorizations = yield* sourceProcessingAuthorizationRepositoryForScope(transaction, scope);
      const purpose = yield* purposes.create(tenantId, legalEntityId, yield* nextId(), {
        businessCode: 'SYMMY_INTAKE_SET',
        effectiveFrom: '2026-11-01T00:00:00.000Z',
        governanceOwnerId: principalId,
        meaning: 'Explicit internal source ingestion fixture without synthetic consent',
      });
      const { versionId } = Option.getOrThrow(Option.fromUndefinedOr(purpose.versions.at(0)));
      const fixture = standingSource({
        authorizationId: yield* nextId(),
        basisId: yield* nextId(),
        legalEntityId,
        principalId,
        purposeId: purpose.purposeRef.resourceId,
        recipientRefs: [symmyConsumer, 'party.registry'],
        responsibilityId: yield* nextId(),
        tenantId,
        versionId,
      });
      const authorization = yield* Schema.decodeUnknownEffect(SourceProcessingAuthorizationSchema)({
        ...(yield* Schema.encodeEffect(SourceProcessingAuthorizationSchema)(fixture.authorization)),
        grants: [
          {
            allowTargetless: true,
            consumerModuleId: symmyConsumer,
            operation: 'CUSTOMER_SOURCE_INTAKE',
            targetKinds: [],
          },
        ],
        principals: [...fixture.authorization.principals, receiver],
        source: {
          ...fixture.authorization.source,
          recordTypes: [customerRoute.recordType],
          routeRef: customerRoute.routeRef,
        },
      });
      const { scopeTemplate } = authorization;
      yield* repository.assignResponsibility(tenantId, legalEntityId, yield* nextId(), fixture.controller);
      yield* repository.recordApplicabilityPolicy(tenantId, legalEntityId, yield* nextId(), fixture.policy);
      yield* repository.recordApplicability(
        tenantId,
        legalEntityId,
        yield* nextId(),
        authorization.applicability.decisionRef,
        fixture.decision,
      );
      yield* repository.assignLegalBasis(
        tenantId,
        legalEntityId,
        yield* nextId(),
        yield* Schema.decodeUnknownEffect(PrivacyLegalBasisAssignmentSchema)({
          actor: { principalId, tenantId },
          applicabilityDecision: fixture.decision,
          assignmentRef: authorization.legalBasisAssignmentRef,
          basis: 'CONTRACT',
          basisVersion: 'internal-explicit-contract-fixture:1',
          decision: 'APPROVED',
          effectiveFrom: fixture.from,
          effectiveTo: fixture.until,
          provenance: {
            decisionEvidenceRefs: ['internal-fixture:governance-decision'],
            policyRef: fixture.policy.policyKey,
            policyVersion: fixture.policy.policyVersion,
            reason: 'Explicit native internal contract fixture; no production assertion',
            recordedAt: fixture.from,
          },
          scope: {
            controllerRef: scopeTemplate.controllerRef,
            operation: scopeTemplate.operation,
            processingScopeRef: scopeTemplate.processingScopeRef,
            purposeRef: purpose.purposeRef,
            purposeVersionId: versionId,
          },
        }),
      );
      yield* authorizations.create(authorization, yield* nextId());
      return { ...fixture, authorization };
    }),
  );
  const { authorization, evaluatedAt, from } = facts;
  const authorizationId = authorization.authorizationRef.resourceId;
  const sourceOf = (recordId: string) => ({ ...facts.route, ...customerRoute, recordId });

  const customers = yield* Effect.forEach(
    Array.from({ length: size }, (_, index) => index),
    (index) =>
      Effect.map(nextId(), (subjectId) => ({
        contact: sourceOf(`contact:${index}`),
        source: sourceOf(`customer:${index}`),
        subjectId,
      })),
    { concurrency: 1 },
  );
  const preparation = { invocationId: yield* nextId(), preparationId: yield* nextId() };
  const admissionInvocationId = yield* nextId();
  yield* inPrivacyLedger(
    scope,
    Effect.fn('PrivacyTests.prepareIntake')(function* prepare(transaction) {
      const action = bindActionTestCommitTransaction(transaction, {
        actionInvocationId: admissionInvocationId,
        registration: admitSourceProcessingSubjectsAction,
        scope,
      });
      const authorizations = yield* sourceProcessingAuthorizationRepositoryForScope(action.transaction, scope);
      yield* authorizations.createSourceSubjects(
        customers.map(({ source, subjectId }) => ({
          createdAt: from,
          subject: { kind: 'SOURCE_ASSERTED', source },
          subjectRef: subjectRef(subjectId),
          updatedAt: from,
        })),
      );
      yield* authorizations.admit({
        actionInvocationId: admissionInvocationId,
        admittedAt: from,
        authorizationId,
        items: customers.map(({ contact, source, subjectId }) => ({
          sources: [
            { role: 'SUBJECT', source },
            { role: 'CHILD', source: contact },
          ],
          subjectId,
        })),
        preparation,
      });
      action.close();
    }),
  );

  const intake = (
    source: ReturnType<typeof sourceOf>,
    child: Pick<SourceProcessingEligibilityRequest, 'describedSubjectSource' | 'preparation'> = {},
  ) =>
    decodeRequest({
      ...child,
      consumerModuleId: symmyConsumer,
      operation: 'CUSTOMER_SOURCE_INTAKE',
      source: { ...source, occurrenceId: `occurrence:${source.recordId}` },
      target: null,
    });
  const roots = customers.map(({ source }) => intake(source));
  const children = customers.map(({ contact, source, subjectId }) =>
    intake(contact, {
      describedSubjectSource: source,
      preparation: {
        ...preparation,
        bindingCommitment: sourceChildBindingCommitment(
          authorizationId,
          admissionInvocationId,
          sourceProcessingIdentityKey(contact),
          subjectId,
        ),
      },
    }),
  );

  const onIntakeStage = <Value, Failure, Requirements>(
    self: Effect.Effect<Value, Failure, Requirements>,
    enabled = true,
  ) =>
    self.pipe(
      Effect.provideService(TrustedClock, Effect.succeed(DateTime.makeUnsafe(evaluatedAt))),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: enabled,
          ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
        }),
      ),
    );

  /** One set, in one transaction, under a credential for `signed` (the same ordered envelope unless a test alters it). */
  const checkSet = Effect.fn('PrivacyTests.checkIntakeSet')(function* checkSet(
    requests: readonly SourceProcessingEligibilityRequest[],
    options: {
      readonly signed?: readonly SourceProcessingEligibilityRequest[];
      readonly syncEnabled?: boolean;
    } = {},
  ) {
    const caller = nativeIntakeCaller(scope, { requests: options.signed ?? requests }, evaluatedAt, yield* nextId());
    const { statements, value } = yield* inNativeRead(
      caller,
      sourceProcessingEligibilitySetRead.descriptor,
      Effect.fnUntraced(function* setRead(transaction) {
        const services = yield* getReadServiceFactory(sourceProcessingEligibilitySetRead)(
          transaction,
          caller,
          'offline-composition',
        );
        return yield* getReadHandler(sourceProcessingEligibilitySetRead)(
          { requests },
          { readKey: sourceProcessingEligibilitySetRead.descriptor.readKey, scope: caller, services },
        );
      }),
    ).pipe((read) => onIntakeStage(read, options.syncEnabled));
    return { decisions: value.result.decisions, statements };
  });

  /** The previous protocol: each request under its own credential in its own transaction, at most eight at once. */
  const checkEach = Effect.fn('PrivacyTests.checkIntakeEach')(function* checkEach(
    requests: readonly SourceProcessingEligibilityRequest[],
  ) {
    const answers = yield* Effect.forEach(
      requests,
      Effect.fnUntraced(function* singleRead(request) {
        const caller = nativeIntakeCaller(scope, request, evaluatedAt, yield* nextId());
        return yield* inNativeRead(
          caller,
          sourceProcessingEligibilityRead.descriptor,
          Effect.fnUntraced(function* read(transaction) {
            const services = yield* getReadServiceFactory(sourceProcessingEligibilityRead)(
              transaction,
              caller,
              'offline-composition',
            );
            return yield* getReadHandler(sourceProcessingEligibilityRead)(request, {
              readKey: sourceProcessingEligibilityRead.descriptor.readKey,
              scope: caller,
              services,
            });
          }),
        );
      }),
      { concurrency: SCALAR_CONCURRENCY },
    ).pipe(onIntakeStage);
    return {
      decisions: answers.map(({ value }) => value.result),
      statements: answers.reduce((total, answer) => total + answer.statements, 0),
    };
  });

  // A separate pool holds the representative admission row. The real owner Reads above must still open
  // independent transactions on CoreDatabase, not savepoints on the connection holding this lock.
  const connections = yield* loadDatabaseConnectionPair();
  const admin = Context.get(
    yield* Layer.build(
      PgClient.layer({ maxConnections: 1, url: Redacted.make(connections.admin.connectionString) }).pipe(
        Layer.provide(Reactivity.layer),
      ),
    ),
    PgClient.PgClient,
  );
  const underRowLock = <A, E, R>(read: Effect.Effect<A, E, R>) =>
    Effect.gen(function* measureResidence() {
      const { started: lockedAt, value } = yield* admin.withTransaction(
        Effect.gen(function* holdRow() {
          const locked = yield* admin`select policy_id from privacy.demo_source_processing_policies
          where tenant_id = ${tenantId} and legal_entity_id = ${legalEntityId} for update`;
          if (locked.length !== 1) {
            return yield* Effect.die('Expected exactly one lock row');
          }
          const started = yield* Clock.currentTimeNanos;
          return { started, value: yield* read };
        }),
      );
      return { elapsed: Duration.nanos((yield* Clock.currentTimeNanos) - lockedAt), value };
    });

  /**
   * The record the stage deployment provisions, already ended, so the standing authorization decides every use. Its
   * contract pins the demo company's ids, so a fresh company can hold the record but never match it. Only the
   * administrative role may write it.
   */
  const recordEndedSourceSyncPolicy = Effect.scoped(
    Effect.gen(function* recordPolicy() {
      const policy = yield* Schema.decodeUnknownEffect(SourceSyncProcessingPolicySchema)({
        active: true,
        callers: [{ authMethod: 'api_key', principalId }, receiver],
        customerRouteId: '5158ef08-7315-57e1-a9ed-b0fef8cd9ac1',
        dataUse: 'SOURCE_CUSTOMER_SYNC',
        effectiveFrom: from,
        groupRouteId: '5a6fb39a-c26e-4186-9dc2-5e410210d36c',
        issuer: 'symmy-akros',
        legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
        namespace: 'akros-erp',
        policyId: 'akros-symmy-source-sync-v3',
        purpose: 'CUSTOMER_IMPORT',
        reason: 'Explicit ended fixture policy; no production assertion',
        revision: 'v3',
        tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
        validUntil: '2026-11-02T00:00:00.000Z',
      });
      const record = yield* Schema.encodeEffect(SourceSyncProcessingPolicySchema)(policy);
      yield* admin`insert into privacy.demo_source_processing_policies
        (tenant_id, legal_entity_id, policy_id, policy_record)
        values (${tenantId}, ${legalEntityId}, ${policy.policyId}, ${admin.json(record)})`;
    }),
  );

  const restrict = (subjectId: string) =>
    inPrivacyLedger(
      scope,
      Effect.fn('PrivacyTests.restrictSubject')(function* restrictSubject(transaction) {
        const repository = yield* privacyOperationRepositoryForScope(transaction, scope);
        const actionInvocationId = yield* nextId();
        const ref = `fixture:restriction:${subjectId}`;
        yield* repository.recordProcessingIntervention(tenantId, legalEntityId, actionInvocationId, {
          actionInvocationId,
          asOf: from,
          authorityRef: ref,
          evidenceRefs: [ref],
          intervention: {
            currentness: { authoritative: true, observedAt: from, revision: 'ACTIVE', sourceRef: ref },
            interventionRef: ref,
            kind: 'RESTRICTION',
            scope: sourceProcessingIntendedScope(authorization.scopeTemplate, subjectRef(subjectId)),
            status: 'ACTIVE',
          },
          legalEntityId,
          receiptRef: ref,
          tenantId,
        });
      }),
    );

  const protect = (subjectId: string) =>
    inPrivacyLedger(
      scope,
      Effect.fn('PrivacyTests.protectSubject')(function* protectSubject(transaction) {
        const protection = yield* ownerErasureProtection({
          at: from,
          contentScopeRefs: authorization.scopeTemplate.dataCategoryRefs,
          subjectId,
          tenantId,
        });
        yield* transaction.insert(antiResurrectionProtections).values({
          legalEntityId,
          measure: protection.measure,
          protectedAt: new Date(protection.protectedAt),
          protectionId: protection.protectionId,
          protectionRecord: yield* Schema.encodeEffect(AntiResurrectionProtectionSchema)(protection),
          subjectRef: protection.subjectRef,
          tenantId,
        });
      }),
    );

  const revoke = inPrivacyLedger(
    scope,
    Effect.fn('PrivacyTests.revokeIntake')(function* revokeIntake(transaction) {
      const authorizations = yield* sourceProcessingAuthorizationRepositoryForScope(transaction, scope);
      const ended = yield* Schema.decodeUnknownEffect(SourceProcessingAuthorizationSchema)({
        ...(yield* Schema.encodeEffect(SourceProcessingAuthorizationSchema)(authorization)),
        endedAt: from,
        endedBy: { principalId, tenantId },
        endReason: 'fixture:integration-removed',
        lifecycle: 'ENDED',
        revision: 2,
      });
      yield* authorizations.end(ended, 1, yield* nextId());
    }),
  );

  return {
    checkEach,
    checkSet,
    children,
    protect,
    recordEndedSourceSyncPolicy,
    restrict,
    revoke,
    roots,
    subjectIds: customers.map(({ subjectId }) => subjectId),
    unadmitted: intake(sourceOf('customer:unadmitted')),
    underRowLock,
  };
});
