import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import {
  DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
  GATEWAY_ASSERTION_TTL_SECONDS,
  SupportedGatewayContextClaimsSchema,
  originalAdmissionCustodyFromClaims,
} from '@app/shared-contracts';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { bindActionTestCommitTransaction } from '@app/core-runtime/testing/actions';
import {
  SourceProcessingEligibilityRequestSchema,
  sourceProcessingEligibilityOperation,
} from '@app/privacy-contracts/source-processing-eligibility';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import { PrivacyLegalBasisAssignmentSchema } from '../../shared/domain/privacy-legal-basis.ts';
import {
  SourceProcessingAuthorizationSchema,
  sourceProcessingIdentityKey,
  sourceProcessingIntendedScope,
} from '../../shared/domain/privacy-source-processing-authorization.ts';
import { PrivacySubjectRecordSchema } from '../../shared/domain/privacy-subject.ts';
import {
  evaluateSourceProcessingEligibility,
  sourceProcessingEligibilityServices,
} from '../../src/api/source-processing-eligibility.read.ts';
import type { SourceProcessingEligibilityServices } from '../../src/api/source-processing-eligibility.read.ts';
import { privacySubjects } from '../../src/database/schema.ts';
import { privacyOperationRepositoryForScope } from '../../src/persistence/privacy-operation-postgres-repository.ts';
import { admitSourceProcessingSubjectsAction } from '../../src/actions/admit-source-processing-subjects.action.ts';
import { processingPurposeRepositoryForScope } from '../../src/persistence/processing-purpose-postgres-repository.ts';
import { sourceProcessingAuthorizationRepositoryForScope } from '../../src/persistence/source-processing-authorization-postgres-repository.ts';
import {
  freshPrivacyLedgerScope,
  inPrivacyLedger,
  privacyLedgerDatabaseLive,
} from '../support/privacy-ledger-scope.ts';
import { makeStandingSourceFixture } from '../support/standing-source-fixture.ts';

/**
 * The standing source authorization against Privacy's REAL ledgers in PostgreSQL, through the same owner-local services
 * the governed Read builds: the route history, the admissions, the subject records and the intervention ledger. Only the
 * owner proofs of Party and Commerce are replaced (they are other deployments, proven by their own suites and by C14):
 * here an owner proof always holds, so every denial below is Privacy's own decision.
 */
const layer = Layer.mergeAll(NodeCrypto.layer, privacyLedgerDatabaseLive);
const customerRoute = { recordType: 'CUSTOMER', routeRef: '10000000-0000-4000-8000-000000000006' };
const receiver = { authMethod: 'system', principalId: '10000000-0000-4000-8000-000000000005' } as const;

/** The route also carries the Party target of an export and the personal Symmy intake. */
const withRouteGrants = (authorization: ReturnType<typeof makeStandingSourceFixture>['authorization']) =>
  Schema.decodeUnknownSync(SourceProcessingAuthorizationSchema)({
    ...Schema.encodeSync(SourceProcessingAuthorizationSchema)(authorization),
    grants: [
      { allowTargetless: true, consumerModuleId: 'party.registry', operation: 'CREATE', targetKinds: ['PARTY'] },
      {
        allowTargetless: true,
        consumerModuleId: 'integration.symmy',
        operation: 'CUSTOMER_SOURCE_INTAKE',
        targetKinds: [],
      },
    ],
    principals: [...authorization.principals, receiver],
    source: { ...authorization.source, recordTypes: [customerRoute.recordType], routeRef: customerRoute.routeRef },
  });

const otherCustomer = (recordId: string) => (recordId === 'client:one' ? 'client:two' : 'client:one');

/** The original API principal, Symmy actor and Privacy receiver are distinct on a native route Read. */
const nativeIntakeCaller = (
  scope: OperationalScope,
  request: SourceProcessingEligibilityRequest,
  evaluatedAt: string,
  jti: string,
) => {
  const { principalId, tenantId } = scope;
  const legalEntityId = Option.getOrThrow(Option.fromUndefinedOr(scope.legalEntityId));
  const iat = Date.parse(evaluatedAt) / 1000;
  const { entrypointKey, schemaVersion } = sourceProcessingEligibilityOperation.provider;
  const claims = Schema.decodeUnknownSync(SupportedGatewayContextClaimsSchema)({
    act: { appId: 'symmy-integration', buildMarker: 'fixture', principalId: '10000000-0000-4000-8000-000000000010' },
    aud: 'privacy',
    compositionRevision: 'e'.repeat(64),
    exp: iat + GATEWAY_ASSERTION_TTL_SECONDS,
    iat,
    iss: 'fixture',
    jti,
    principal: { ...receiver, authContextRef: `job:integration.symmy.route-read:run:${jti}`, tenantId },
    routeScope: {
      legalEntityId,
      nativeReadReceiver: {
        bindingIncarnation: '10000000-0000-4000-8000-000000000007',
        enrollmentLegalEntityId: legalEntityId,
        originalPrincipalId: principalId,
        originalWorkloadBindingIncarnation: '10000000-0000-4000-8000-000000000008',
        originalWorkloadKey: 'integration.symmy-admit',
        requestHash: computeCanonicalValueHash(request),
        workloadKey: 'privacy.core.source-processing-check',
      },
      operations: [{ entrypointKey, schemaVersion }],
      principalId: receiver.principalId,
      routeId: '10000000-0000-4000-8000-000000000009',
      routeKey: 'customersBatch',
      routeRevision: '1',
      sourceRouteId: customerRoute.routeRef,
      sourceRouteRevision: '1',
      tenantId,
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

it.live(
  'keeps a restriction across both subject references and a renewal, and commits no binding by evaluating a use',
  () =>
    Effect.gen(function* subjectReferences() {
      const crypto = yield* SecureRandom.SecureRandom;
      const nextId = () => crypto.uuidV4();
      const scope = yield* freshPrivacyLedgerScope('api_key');
      const { principalId, tenantId } = scope;
      const legalEntityId = Option.getOrThrow(Option.fromUndefinedOr(scope.legalEntityId));
      const partyCaller = trustVerifiedGatewayPrincipalContext(scope, 'e'.repeat(64), undefined, {
        appId: 'party-registry',
        buildMarker: 'fixture',
        principalId,
      });
      const subjectRef = (resourceId: string) => ({
        moduleId: 'privacy.core' as const,
        resourceId,
        resourceType: 'privacy.core.privacy-subject' as const,
        tenantId,
      });
      const partyRef = (resourceId: string) => ({
        moduleId: 'party.registry' as const,
        resourceId,
        resourceType: 'party.registry.party' as const,
        tenantId,
      });
      const [assertedOne, assertedTwo, reconciledOne, reconciledTwo, partyOne, partyTwo] = yield* Effect.all(
        [nextId(), nextId(), nextId(), nextId(), nextId(), nextId()],
        { concurrency: 1 },
      );
      yield* inPrivacyLedger(
        scope,
        Effect.fn('PrivacyTests.standingSourceSubjectReferences')(function* inLedger(
          transaction: ScopedTransactionExecutor,
        ) {
          const purposes = yield* processingPurposeRepositoryForScope(transaction, scope);
          const repository = yield* privacyOperationRepositoryForScope(transaction, scope);
          const authorizations = yield* sourceProcessingAuthorizationRepositoryForScope(transaction, scope);
          const purpose = yield* purposes.create(tenantId, legalEntityId, yield* nextId(), {
            businessCode: 'STANDING_SOURCE_SUBJECT_REFERENCES',
            effectiveFrom: '2026-11-01T00:00:00.000Z',
            governanceOwnerId: principalId,
            meaning: 'Explicit internal source ingestion fixture without synthetic consent',
          });
          const { versionId } = Option.getOrThrow(Option.fromUndefinedOr(purpose.versions.at(0)));

          /** Records the governed facts of one grant of the route and returns it. */
          const grantRoute = Effect.fn('PrivacyTests.grantRoute')(function* grantRoute() {
            const facts = makeStandingSourceFixture({
              authorizationId: yield* nextId(),
              basisId: yield* nextId(),
              legalEntityId,
              principalId,
              purposeId: purpose.purposeRef.resourceId,
              recipientRefs: ['integration.symmy', 'party.registry'],
              responsibilityId: yield* nextId(),
              tenantId,
              versionId,
            });
            const authorization = withRouteGrants(facts.authorization);
            yield* repository.assignResponsibility(tenantId, legalEntityId, yield* nextId(), facts.controller);
            yield* repository.recordApplicabilityPolicy(tenantId, legalEntityId, yield* nextId(), facts.policy);
            yield* repository.recordApplicability(
              tenantId,
              legalEntityId,
              yield* nextId(),
              authorization.applicability.decisionRef,
              facts.decision,
            );
            yield* repository.assignLegalBasis(
              tenantId,
              legalEntityId,
              yield* nextId(),
              Schema.decodeUnknownSync(PrivacyLegalBasisAssignmentSchema)({
                actor: { principalId, tenantId },
                applicabilityDecision: facts.decision,
                assignmentRef: authorization.legalBasisAssignmentRef,
                basis: 'CONTRACT',
                basisVersion: 'internal-explicit-contract-fixture:1',
                decision: 'APPROVED',
                effectiveFrom: facts.from,
                effectiveTo: facts.until,
                provenance: {
                  decisionEvidenceRefs: ['internal-fixture:governance-decision'],
                  policyRef: facts.policy.policyKey,
                  policyVersion: facts.policy.policyVersion,
                  reason: 'Explicit native internal contract fixture; no production assertion',
                  recordedAt: facts.from,
                },
                scope: {
                  controllerRef: authorization.scopeTemplate.controllerRef,
                  operation: authorization.scopeTemplate.operation,
                  processingScopeRef: authorization.scopeTemplate.processingScopeRef,
                  purposeRef: purpose.purposeRef,
                  purposeVersionId: versionId,
                },
              }),
            );
            yield* authorizations.create(authorization, yield* nextId());
            return { ...facts, authorization };
          });
          const first = yield* grantRoute();
          const customer = (recordId: string) => ({ ...first.route, ...customerRoute, recordId });
          const occurrence = (recordId: string) => ({ ...customer(recordId), occurrenceId: `occurrence:${recordId}` });

          // First contact: one admission gives each customer its own asserted source subject. Nothing else is bound.
          const customers = [
            { recordId: 'client:one', subjectId: assertedOne },
            { recordId: 'client:two', subjectId: assertedTwo },
          ];
          const admitCustomers = Effect.fn('PrivacyTests.admitCustomers')(function* admitCustomers(admittedAt: string) {
            return yield* authorizations.admit({
              actionInvocationId: yield* nextId(),
              admittedAt,
              authorizationId: first.authorization.authorizationRef.resourceId,
              items: customers.map(({ recordId, subjectId }) => ({
                sources: [{ role: 'SUBJECT', source: customer(recordId) }],
                subjectId,
              })),
            });
          });
          expect(yield* authorizations.sourceSubjectIds(customers.map(({ recordId }) => customer(recordId)))).toEqual(
            new Map(),
          );
          yield* authorizations.createSourceSubjects(
            customers.map(({ recordId, subjectId }) => ({
              createdAt: first.from,
              subject: { kind: 'SOURCE_ASSERTED', source: customer(recordId) },
              subjectRef: subjectRef(subjectId),
              updatedAt: first.from,
            })),
          );
          yield* admitCustomers(first.from);
          expect(yield* authorizations.sourceSubjectIds(customers.map(({ recordId }) => customer(recordId)))).toEqual(
            new Map(
              customers.map(({ recordId, subjectId }) => [sourceProcessingIdentityKey(customer(recordId)), subjectId]),
            ),
          );
          // A repeat refreshes both rows in place: the same subjects, first admitted when they were.
          expect(yield* admitCustomers(first.evaluatedAt)).toEqual(
            customers.map(({ subjectId }) => ({
              firstAdmittedAt: first.from,
              lastAdmittedAt: first.evaluatedAt,
              role: 'SUBJECT',
              subjectId,
            })),
          );

          // Both customers prepare a contact in one admission. A job that never committed binds neither of them.
          const action = bindActionTestCommitTransaction(transaction, {
            actionInvocationId: yield* nextId(),
            registration: admitSourceProcessingSubjectsAction,
            scope,
          });
          const preparing = yield* sourceProcessingAuthorizationRepositoryForScope(action.transaction, scope);
          const prepare = Effect.fn('PrivacyTests.prepareContacts')(function* prepareContacts(
            contactOf: (recordId: string) => string,
          ) {
            return yield* preparing.admit({
              actionInvocationId: yield* nextId(),
              admittedAt: first.evaluatedAt,
              authorizationId: first.authorization.authorizationRef.resourceId,
              items: customers.map(({ recordId, subjectId }) => ({
                sources: [
                  { role: 'SUBJECT', source: customer(recordId) },
                  { role: 'CHILD', source: customer(contactOf(recordId)) },
                ],
                subjectId,
              })),
              preparation: { invocationId: yield* nextId(), preparationId: yield* nextId() },
            });
          });
          const contacts = customers.map(({ recordId }) => customer(`contact:prepared:${recordId}`));
          expect(yield* prepare((recordId) => `contact:prepared:${recordId}`)).toHaveLength(customers.length);
          expect(yield* preparing.admissions(contacts)).toEqual(new Map());
          // Another attempt may still prepare either contact for the other customer, but never a customer as a contact.
          expect(yield* prepare((recordId) => `contact:prepared:${otherCustomer(recordId)}`)).toHaveLength(
            customers.length,
          );
          expect(yield* prepare(otherCustomer).pipe(Effect.flip)).toMatchObject({ code: 'privacy_operation_conflict' });
          action.close();

          const evaluate = Effect.fn('PrivacyTests.evaluateStandingUse')(function* evaluate(
            request: SourceProcessingEligibilityRequest,
            caller: OperationalScope,
          ) {
            const real = yield* sourceProcessingEligibilityServices(transaction, caller);
            const services: SourceProcessingEligibilityServices = {
              ...real,
              // Only targeted external Party proof is replaced here. Targetless processing must still load the real
              // Privacy subject and validate the admitted role: a CHILD source is not the parent's own source record.
              subjectExists: (subjectId, use, targetAdmission, admittedAs) =>
                use.target?.kind === 'PARTY'
                  ? Effect.succeed(true)
                  : real.subjectExists(subjectId, use, targetAdmission, admittedAs),
            };
            return yield* evaluateSourceProcessingEligibility(request, caller, services, first.evaluatedAt);
          });
          const subjectOf = (result: Effect.Success<ReturnType<typeof evaluate>>) => {
            if (result.outcome === 'DENIED') {
              return result.reason;
            }
            // A personal answer names its subject; any other evidence names its kind.
            return 'evaluatedScope' in result.evidence
              ? result.evidence.evaluatedScope.subjectRef.resourceId
              : result.evidence._tag;
          };
          const intake = Effect.fn('PrivacyTests.evaluateNativeIntake')(function* intake(
            recordId: string,
            describes: string,
          ) {
            const request = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
              consumerModuleId: 'integration.symmy',
              describedSubjectSource: customer(describes),
              operation: 'CUSTOMER_SOURCE_INTAKE',
              source: occurrence(recordId),
              target: null,
            });
            const caller = nativeIntakeCaller(scope, request, first.evaluatedAt, yield* nextId());
            return yield* evaluate(request, caller);
          });
          const processing = (recordId: string) =>
            Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
              consumerModuleId: 'party.registry',
              operation: 'CREATE',
              source: occurrence(recordId),
              target: null,
            });
          const exportOf = (recordId: string, partyId: string) =>
            Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
              ...processing(recordId),
              target: { kind: 'PARTY', resourceId: partyId },
            });
          const bound = (recordId: string) =>
            authorizations.admission(customer(recordId)).pipe(Effect.map(Option.isSome));

          // A use of a contact is evaluated for the customer it describes, and evaluating it commits nothing.
          expect(subjectOf(yield* intake('contact:two', 'client:two'))).toBe(assertedTwo);
          expect(yield* bound('contact:two')).toBe(false);
          expect(yield* intake('contact:two', 'client:unadmitted')).toMatchObject({
            outcome: 'DENIED',
            reason: 'AUTHORITY_NOT_CURRENT',
          });
          expect(yield* bound('contact:two')).toBe(false);

          // The restriction is recorded for the asserted source, before the Party owner reconciles the person.
          const restrictionRef = `fixture:restriction:${tenantId}`;
          const restrictionInvocation = yield* nextId();
          yield* repository.recordProcessingIntervention(tenantId, legalEntityId, restrictionInvocation, {
            actionInvocationId: restrictionInvocation,
            asOf: first.from,
            authorityRef: restrictionRef,
            evidenceRefs: [restrictionRef],
            intervention: {
              currentness: {
                authoritative: true,
                observedAt: first.from,
                revision: 'ACTIVE',
                sourceRef: restrictionRef,
              },
              interventionRef: restrictionRef,
              kind: 'RESTRICTION',
              scope: sourceProcessingIntendedScope(first.authorization.scopeTemplate, subjectRef(assertedOne)),
              status: 'ACTIVE',
            },
            legalEntityId,
            receiptRef: restrictionRef,
            tenantId,
          });
          // A refused plan leaves no binding behind: the contact of the restricted customer stays unbound.
          expect(yield* intake('contact:one', 'client:one')).toMatchObject({
            outcome: 'DENIED',
            reason: 'PROCESSING_NOT_ALLOWED',
          });
          expect(yield* bound('contact:one')).toBe(false);

          // Reconciliation: the Party owner's person becomes a Data Subject that keeps its asserted source anchor.
          for (const [dataSubjectId, sourceSubjectId, partyId, recordId] of [
            [reconciledOne, assertedOne, partyOne, 'client:one'],
            [reconciledTwo, assertedTwo, partyTwo, 'client:two'],
          ] as const) {
            const reconciled = Schema.decodeUnknownSync(PrivacySubjectRecordSchema)({
              createdAt: first.from,
              subject: {
                kind: 'DATA_SUBJECT',
                partyRef: partyRef(partyId),
                sourceAdmission: {
                  occurrenceId: `occurrence:${recordId}`,
                  sourceSubjectRef: subjectRef(sourceSubjectId),
                },
              },
              subjectRef: subjectRef(dataSubjectId),
              updatedAt: first.from,
            });
            yield* transaction.insert(privacySubjects).values({
              createdAt: new Date(first.from),
              legalEntityId,
              privacySubjectId: dataSubjectId,
              sourceIdentityKey: null,
              subjectKind: 'DATA_SUBJECT',
              subjectRecord: Schema.encodeSync(PrivacySubjectRecordSchema)(reconciled),
              tenantId,
              updatedAt: new Date(first.from),
            });
          }
          const restrictedEverywhere = Effect.fn('PrivacyTests.restrictedEverywhere')(function* restrictedEverywhere() {
            // The targetless use resolves the asserted source; the export resolves the reconciled Data Subject.
            expect(yield* evaluate(processing('client:one'), partyCaller)).toMatchObject({
              outcome: 'DENIED',
              reason: 'PROCESSING_NOT_ALLOWED',
            });
            expect(yield* evaluate(exportOf('client:one', partyOne), partyCaller)).toMatchObject({
              outcome: 'DENIED',
              reason: 'PROCESSING_NOT_ALLOWED',
            });
            // The other customer is untouched, through either of its references.
            expect(subjectOf(yield* evaluate(processing('client:two'), partyCaller))).toBe(assertedTwo);
            expect(subjectOf(yield* evaluate(exportOf('client:two', partyTwo), partyCaller))).toBe(reconciledTwo);
          });
          yield* restrictedEverywhere();

          // Renewal: the grant ends and a new one starts its own ledger. Nobody is re-admitted, nothing is forgotten.
          yield* authorizations.end(
            Schema.decodeUnknownSync(SourceProcessingAuthorizationSchema)({
              ...Schema.encodeSync(SourceProcessingAuthorizationSchema)(first.authorization),
              endedAt: first.from,
              endedBy: { principalId, tenantId },
              endReason: 'fixture:renewed',
              lifecycle: 'ENDED',
              revision: 2,
            }),
            1,
            yield* nextId(),
          );
          expect(yield* evaluate(processing('client:two'), partyCaller)).toMatchObject({
            outcome: 'DENIED',
            reason: 'AUTHORITY_NOT_CURRENT',
          });
          yield* grantRoute();
          yield* restrictedEverywhere();
        }),
      );
    }).pipe(Effect.provide(layer)),
  { timeout: 60_000 },
);
