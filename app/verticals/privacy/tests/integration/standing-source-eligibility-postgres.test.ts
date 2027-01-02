import { ReadHandlerUnavailable, trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { Duration, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import {
  evaluateSourceProcessingEligibility,
  readSourceProtections,
  sourceProcessingEligibilityServices,
} from '../../src/api/source-processing-eligibility.read.ts';
import { AntiResurrectionProtectionSchema } from '../../shared/domain/anti-resurrection.ts';
import { PrivacySubjectRecordSchema } from '../../shared/domain/privacy-subject.ts';
import { antiResurrectionProtections, privacySubjects } from '../../src/database/schema.ts';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import { sourceProcessingIntendedScope } from '../../shared/domain/privacy-source-processing-authorization.ts';
import { sourceProcessingAuthorizationRepositoryForScope } from '../../src/persistence/source-processing-authorization-postgres-repository.ts';
import { PrivacyLegalBasisAssignmentSchema } from '../../shared/domain/privacy-legal-basis.ts';
import { privacyOperationRepositoryForScope } from '../../src/persistence/privacy-operation-postgres-repository.ts';
import { processingPurposeRepositoryForScope } from '../../src/persistence/processing-purpose-postgres-repository.ts';
import {
  freshPrivacyLedgerScope,
  inPrivacyLedger,
  privacyLedgerDatabaseLive,
} from '../support/privacy-ledger-scope.ts';
import type { PrivacyLedgerScope } from '../support/privacy-ledger-scope.ts';
import { makeStandingSourceFixture } from '../support/standing-source-fixture.ts';
import { makeSymmyIntakeSetLedger, ownerErasureProtection } from '../support/symmy-intake-set-ledger.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * The standing source authorization against Privacy's REAL ledgers in PostgreSQL, through the owner's own repositories
 * and the same owner-local services the governed Read builds. The governed Read runtime and its access gate are a
 * separate seam (they need an approved Application Composition; C14 proves them with the real owners).
 */
const layer = Layer.mergeAll(NodeCrypto.layer, privacyLedgerDatabaseLive);

const subjectRefOf = (tenantId: string) => (resourceId: string) => ({
  moduleId: 'privacy.core' as const,
  resourceId,
  resourceType: 'privacy.core.privacy-subject' as const,
  tenantId,
});

const nativeSourceProcessingScenario = Effect.gen(function* nativeSourceProcessing() {
  const ledgerScope = yield* freshPrivacyLedgerScope('api_key');
  /** Each step commits in its own owner transaction, as separate governed operations would. */
  const prepareOwner = <Value, Failure, Requirements>(
    body: (
      transaction: ScopedTransactionExecutor,
      scope: PrivacyLedgerScope,
    ) => Effect.Effect<Value, Failure, Requirements>,
  ) => inPrivacyLedger(ledgerScope, (transaction) => body(transaction, ledgerScope));
  const crypto = yield* SecureRandom.SecureRandom;
  const nextId = () => crypto.uuidV4();
  const { principalId, tenantId } = ledgerScope;
  const legalEntityId = Option.getOrThrow(Option.fromUndefinedOr(ledgerScope.legalEntityId));
  const subjectRefOfTenant = subjectRefOf(tenantId);
  const subjectOne = yield* nextId();
  const subjectTwo = yield* nextId();
  const subjects = [
    { recordId: 'client:one', subjectId: subjectOne },
    { recordId: 'client:two', subjectId: subjectTwo },
  ];
  let fixture = yield* prepareOwner((transaction, scope) =>
    Effect.gen(function* setupPrivacyFacts() {
      const purposes = yield* processingPurposeRepositoryForScope(transaction, scope);
      const repository = yield* privacyOperationRepositoryForScope(transaction, scope);
      const purpose = yield* purposes.create(tenantId, legalEntityId, yield* nextId(), {
        businessCode: 'SYMMY_INTEGRATION',
        effectiveFrom: '2026-11-01T00:00:00.000Z',
        governanceOwnerId: principalId,
        meaning: 'Explicit internal source ingestion fixture without synthetic consent',
      });
      const firstVersion = Option.getOrThrow(Option.fromUndefinedOr(purpose.versions.at(0)));
      const facts = makeStandingSourceFixture({
        authorizationId: yield* nextId(),
        legalEntityId,
        principalId,
        purposeId: purpose.purposeRef.resourceId,
        tenantId,
        versionId: firstVersion.versionId,
      });
      for (const { recordId, subjectId } of subjects) {
        yield* repository.createSubject(
          { legalEntityId, tenantId },
          {
            actionInvocationId: yield* nextId(),
            subject: {
              createdAt: facts.from,
              subject: { kind: 'SOURCE_ASSERTED', source: { ...facts.route, recordId } },
              subjectRef: subjectRefOfTenant(subjectId),
              updatedAt: facts.from,
            },
          },
        );
      }
      const collided = yield* Effect.flip(
        repository.createSubject(
          { legalEntityId, tenantId },
          {
            actionInvocationId: yield* nextId(),
            subject: {
              createdAt: facts.from,
              subject: { kind: 'SOURCE_ASSERTED', source: { ...facts.route, recordId: 'client:one' } },
              subjectRef: subjectRefOfTenant(yield* nextId()),
              updatedAt: facts.from,
            },
          },
        ),
      );
      expect(collided.code).toBe('privacy_operation_conflict');
      yield* repository.assignResponsibility(tenantId, legalEntityId, yield* nextId(), facts.controller);
      yield* repository.recordApplicabilityPolicy(tenantId, legalEntityId, yield* nextId(), facts.policy);
      yield* repository.recordApplicability(
        tenantId,
        legalEntityId,
        yield* nextId(),
        facts.authorization.applicability.decisionRef,
        facts.decision,
      );
      const assignment = yield* Schema.decodeUnknownEffect(PrivacyLegalBasisAssignmentSchema)({
        actor: { principalId, tenantId },
        applicabilityDecision: facts.decision,
        assignmentRef: facts.authorization.legalBasisAssignmentRef,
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
          controllerRef: facts.authorization.scopeTemplate.controllerRef,
          operation: facts.authorization.scopeTemplate.operation,
          processingScopeRef: facts.authorization.scopeTemplate.processingScopeRef,
          purposeRef: purpose.purposeRef,
          purposeVersionId: firstVersion.versionId,
        },
      });
      yield* repository.assignLegalBasis(tenantId, legalEntityId, yield* nextId(), assignment);
      return { ...facts, assignment };
    }),
  );
  const intendedScope = sourceProcessingIntendedScope(
    fixture.authorization.scopeTemplate,
    subjectRefOfTenant(subjectOne),
  );
  // The integration acts with its own machine credential; no setting names a context, subject or occurrence.
  const caller = trustVerifiedGatewayPrincipalContext(ledgerScope, 'e'.repeat(64), undefined, {
    appId: 'party-registry',
    buildMarker: 'fixture',
    principalId,
  });
  const read = (input: SourceProcessingEligibilityRequest = fixture.request) =>
    prepareOwner((transaction, scope) =>
      Effect.flatMap(sourceProcessingEligibilityServices(transaction, scope), (services) =>
        evaluateSourceProcessingEligibility(input, caller, services, fixture.evaluatedAt),
      ),
    );
  const intervention = (kind: 'RESTRICTION' | 'OBJECTION', status: 'ACTIVE' | 'RESOLVED', scopeOfUse = intendedScope) =>
    prepareOwner((transaction, scope) =>
      Effect.gen(function* recordIntervention() {
        const repository = yield* privacyOperationRepositoryForScope(transaction, scope);
        const actionInvocationId = yield* nextId();
        const asOf = status === 'ACTIVE' ? fixture.from : '2026-11-02T00:00:00.000Z';
        const ref = `fixture:${kind}:${status}:${scopeOfUse.processingScopeRef.scopeId}:${tenantId}`;
        yield* repository.recordProcessingIntervention(tenantId, legalEntityId, actionInvocationId, {
          actionInvocationId,
          asOf,
          authorityRef: ref,
          evidenceRefs: [ref],
          intervention: {
            currentness: {
              authoritative: true,
              observedAt: asOf.replace('.000Z', 'Z'),
              revision: status,
              sourceRef: ref,
            },
            interventionRef: ref,
            kind,
            scope: scopeOfUse,
            status,
          },
          legalEntityId,
          receiptRef: ref,
          tenantId,
        });
      }),
    );
  // No exact source context is configured. Only the original, exact-use interventions are retained.
  const exactScope = {
    ...intendedScope,
    dataCategoryRefs: ['previous:customer-name'],
    operation: fixture.request.operation,
    processingScopeRef: { ...intendedScope.processingScopeRef, scopeId: 'previous:exact' },
    purposeRef: yield* nextId(),
    purposeVersionId: yield* nextId(),
    recipientRefs: ['previous:customer-registry'],
  };
  // This other controller's restriction remains active throughout the test. It cannot govern the first grant.
  yield* intervention('RESTRICTION', 'ACTIVE', {
    ...exactScope,
    controllerRef: 'controller:independent',
    processingScopeRef: { ...exactScope.processingScopeRef, scopeId: 'independent:exact' },
  });
  yield* intervention('RESTRICTION', 'ACTIVE', exactScope);
  yield* prepareOwner((transaction, scope) =>
    Effect.gen(function* firstStandingGrant() {
      const authorizations = yield* sourceProcessingAuthorizationRepositoryForScope(transaction, scope);
      yield* authorizations.create(fixture.authorization, yield* nextId());
      for (const { recordId, subjectId } of subjects) {
        yield* authorizations.admit({
          actionInvocationId: yield* nextId(),
          admittedAt: fixture.from,
          authorizationId: fixture.authorization.authorizationRef.resourceId,
          items: [{ sources: [{ role: 'SUBJECT', source: { ...fixture.route, recordId } }], subjectId }],
        });
      }
    }),
  );
  yield* intervention('RESTRICTION', 'RESOLVED', {
    ...exactScope,
    processingScopeRef: { ...exactScope.processingScopeRef, scopeId: 'another:exact' },
  });
  expect(yield* read()).toMatchObject({ outcome: 'DENIED', reason: 'PROCESSING_NOT_ALLOWED' });
  yield* intervention('OBJECTION', 'ACTIVE', exactScope);
  expect((yield* read(fixture.requestFor('client:two', 'occurrence:cutover'))).outcome).toBe('ALLOWED');
  yield* intervention('RESTRICTION', 'RESOLVED', exactScope);
  expect(yield* read()).toMatchObject({ outcome: 'DENIED', reason: 'PROCESSING_NOT_ALLOWED' });
  yield* intervention('OBJECTION', 'RESOLVED', exactScope);
  expect((yield* read()).outcome).toBe('ALLOWED');
  const second = yield* read(fixture.requestFor('client:two', 'occurrence:second-idempotency-key'));
  expect(second.outcome).toBe('ALLOWED');
  expect(
    second.outcome === 'ALLOWED' && 'evaluatedScope' in second.evidence
      ? second.evidence.evaluatedScope.subjectRef.resourceId
      : '',
  ).toBe(subjectTwo);
  expect((yield* read(fixture.requestFor('client:unadmitted', 'occurrence:three'))).outcome).toBe('DENIED');
  const oneSource = { ...fixture.route, occurrenceId: 'occurrence:one', recordId: 'client:one' };
  expect((yield* read({ ...fixture.request, source: { ...oneSource, issuer: 'foreign:issuer' } })).outcome).toBe(
    'DENIED',
  );
  expect((yield* read({ ...fixture.request, source: { ...oneSource, routeRef: 'route:other' } })).outcome).toBe(
    'DENIED',
  );
  expect(
    (yield* read({ ...fixture.request, target: { kind: 'PARTY', resourceId: 'fixture:party-target' } })).outcome,
  ).toBe('DENIED');
  expect((yield* read({ ...fixture.request, operation: 'READ' })).outcome).toBe('DENIED');
  yield* intervention('OBJECTION', 'ACTIVE');
  yield* intervention('RESTRICTION', 'ACTIVE');
  expect(yield* read()).toMatchObject({ outcome: 'DENIED', reason: 'PROCESSING_NOT_ALLOWED' });
  const other = fixture.requestFor('client:two', 'occurrence:carry-forward');
  expect((yield* read(other)).outcome).toBe('ALLOWED');
  yield* prepareOwner((transaction, scope) =>
    Effect.gen(function* revoke() {
      const a = yield* sourceProcessingAuthorizationRepositoryForScope(transaction, scope);
      yield* a.end(fixture.ended, 1, yield* nextId());
    }),
  );
  expect((yield* read(other)).outcome).toBe('DENIED');
  fixture = yield* prepareOwner((transaction, scope) =>
    Effect.gen(function* replaceGrant() {
      const next = makeStandingSourceFixture({
        authorizationId: yield* nextId(),
        basisId: yield* nextId(),
        evaluatedAt: fixture.evaluatedAt,
        legalEntityId,
        principalId,
        purposeId: fixture.purpose.purposeRef.resourceId,
        responsibilityId: yield* nextId(),
        tenantId,
        versionId: fixture.authorization.scopeTemplate.purposeVersionId,
      });
      const r = yield* privacyOperationRepositoryForScope(transaction, scope);
      const a = yield* sourceProcessingAuthorizationRepositoryForScope(transaction, scope);
      yield* r.assignResponsibility(tenantId, legalEntityId, yield* nextId(), next.controller);
      yield* r.recordApplicabilityPolicy(tenantId, legalEntityId, yield* nextId(), next.policy);
      const assignment = {
        ...fixture.assignment,
        applicabilityDecision: next.decision,
        assignmentRef: next.authorization.legalBasisAssignmentRef,
        scope: {
          ...fixture.assignment.scope,
          processingScopeRef: next.authorization.scopeTemplate.processingScopeRef,
        },
      };
      yield* r.recordApplicability(
        tenantId,
        legalEntityId,
        yield* nextId(),
        next.authorization.applicability.decisionRef,
        next.decision,
      );
      yield* r.assignLegalBasis(tenantId, legalEntityId, yield* nextId(), assignment);
      yield* a.create(next.authorization, yield* nextId());
      return { ...next, assignment };
    }),
  );
  // No record was re-admitted. Only the original subject with active interventions stays blocked.
  expect((yield* read(other)).outcome).toBe('ALLOWED');
  expect((yield* read()).outcome).toBe('DENIED');
  yield* intervention('OBJECTION', 'RESOLVED');
  expect((yield* read()).outcome).toBe('DENIED');
  yield* intervention('RESTRICTION', 'RESOLVED');
  const allowed = yield* read();
  expect(allowed.outcome).toBe('ALLOWED');
  expect(yield* read()).toMatchObject({
    authorityIncarnation: fixture.authorization.authorizationRef.resourceId,
    authorityRevision: '1',
    outcome: 'ALLOWED',
  });
  yield* prepareOwner((transaction, scope) =>
    Effect.gen(function* rejectCurrentBasis() {
      const repository = yield* privacyOperationRepositoryForScope(transaction, scope);
      yield* repository.assignLegalBasis(
        tenantId,
        legalEntityId,
        yield* nextId(),
        yield* Schema.decodeUnknownEffect(PrivacyLegalBasisAssignmentSchema)({
          ...fixture.assignment,
          assignmentRef: { ...fixture.assignment.assignmentRef, resourceId: yield* nextId() },
          decision: 'REJECTED',
        }),
      );
    }),
  );
  expect(yield* read()).toMatchObject({ outcome: 'DENIED', reason: 'PROCESSING_NOT_ALLOWED' });

  // Valid owner-enforcement receipt fixture persisted only inside this owner's native setup.
  const protection = yield* ownerErasureProtection({
    at: fixture.from,
    contentScopeRefs: fixture.authorization.scopeTemplate.dataCategoryRefs,
    subjectId: subjectOne,
    tenantId,
  });
  yield* prepareOwner((transaction) =>
    transaction.insert(antiResurrectionProtections).values({
      legalEntityId,
      measure: protection.measure,
      protectedAt: new Date(protection.protectedAt),
      protectionId: protection.protectionId,
      protectionRecord: Schema.encodeSync(AntiResurrectionProtectionSchema)(protection),
      subjectRef: protection.subjectRef,
      tenantId,
    }),
  );
  expect(yield* read()).toMatchObject({ outcome: 'DENIED', reason: 'PROTECTED_MATERIAL' });
  // Replays and later occurrences of the protected record stay blocked; the protection follows the subject.
  expect(yield* read(fixture.requestFor('client:one', 'occurrence:two'))).toMatchObject({
    outcome: 'DENIED',
    reason: 'PROTECTED_MATERIAL',
  });
  expect(yield* read()).toMatchObject({ outcome: 'DENIED', reason: 'PROTECTED_MATERIAL' });
  // Storage-level negative: a retained DATA_SUBJECT link must preserve its original source
  // tombstone even if a new request names a different source. This does not assert admission.
  const sourceBridge = yield* prepareOwner((transaction, scope) =>
    Effect.gen(function* originalSourceProtectionBridge() {
      const dataSubjectId = yield* nextId();
      const partyId = yield* nextId();
      const retained = yield* Schema.decodeUnknownEffect(PrivacySubjectRecordSchema)({
        createdAt: fixture.from,
        subject: {
          kind: 'DATA_SUBJECT',
          partyRef: {
            moduleId: 'party.registry',
            resourceId: partyId,
            resourceType: 'party.registry.party',
            tenantId,
          },
          sourceAdmission: {
            occurrenceId: 'occurrence:one',
            sourceSubjectRef: subjectRefOfTenant(subjectOne),
          },
        },
        subjectRef: { ...subjectRefOfTenant(subjectOne), resourceId: dataSubjectId },
        updatedAt: fixture.from,
      });
      yield* transaction.insert(privacySubjects).values({
        createdAt: new Date(fixture.from),
        legalEntityId,
        privacySubjectId: dataSubjectId,
        sourceIdentityKey: null,
        subjectKind: 'DATA_SUBJECT',
        subjectRecord: yield* Schema.encodeEffect(PrivacySubjectRecordSchema)(retained),
        tenantId,
        updatedAt: new Date(fixture.from),
      });
      const admittedProtection = yield* Schema.decodeUnknownEffect(AntiResurrectionProtectionSchema)({
        ...protection,
        enforcementReceipt: { ...protection.enforcementReceipt, subjectRef: dataSubjectId },
        protectionId: `fixture:admitted-protection:${tenantId}`,
        subjectRef: dataSubjectId,
      });
      yield* transaction.insert(antiResurrectionProtections).values({
        legalEntityId,
        measure: admittedProtection.measure,
        protectedAt: new Date(admittedProtection.protectedAt),
        protectionId: admittedProtection.protectionId,
        protectionRecord: yield* Schema.encodeEffect(AntiResurrectionProtectionSchema)(admittedProtection),
        subjectRef: admittedProtection.subjectRef,
        tenantId,
      });
      const preTarget = yield* readSourceProtections(transaction, scope, subjectOne, fixture.request);
      const incoming = {
        ...fixture.request,
        source: { ...fixture.route, occurrenceId: 'occurrence:one', recordId: 'alias:new-source-record' },
        target: { kind: 'PARTY' as const, resourceId: partyId },
      };
      const alias = yield* readSourceProtections(transaction, scope, dataSubjectId, incoming);
      const nativeOwner = yield* readSourceProtections(transaction, scope, dataSubjectId, {
        ...incoming,
        source: null,
      });
      return { admittedProtection, alias, dataSubjectId, nativeOwner, preTarget };
    }),
  );
  for (const lookup of [sourceBridge.alias, sourceBridge.nativeOwner]) {
    expect(lookup.sourceSubjectRefs).toContain(subjectOne);
    expect(lookup.items.map((item) => item.protectionId)).toContain(protection.protectionId);
  }
  expect(sourceBridge.preTarget.sourceSubjectRefs).toContain(sourceBridge.dataSubjectId);
  expect(sourceBridge.preTarget.items.map((item) => item.protectionId)).toContain(
    sourceBridge.admittedProtection.protectionId,
  );
  yield* prepareOwner((transaction, scope) =>
    Effect.gen(function* endAuthorization() {
      const authorizations = yield* sourceProcessingAuthorizationRepositoryForScope(transaction, scope);
      yield* authorizations.end(
        {
          ...fixture.authorization,
          endedAt: fixture.evaluatedAt,
          endedBy: { principalId, tenantId },
          endReason: 'fixture:integration-removed',
          lifecycle: 'ENDED',
          revision: 2,
        },
        1,
        yield* nextId(),
      );
    }),
  );
  expect(yield* read(fixture.requestFor('client:two', 'occurrence:after-end'))).toMatchObject({
    outcome: 'DENIED',
    reason: 'AUTHORITY_NOT_CURRENT',
  });
});

type IntakeLedger = Effect.Success<ReturnType<typeof makeSymmyIntakeSetLedger>>;
type IntakeRequests = IntakeLedger['roots'];
type IntakeDecision = Effect.Success<ReturnType<IntakeLedger['checkEach']>>['decisions'][number];

/** The subject an allowed answer was decided for, or the reason of a refusal. */
const answerOf = (decision: IntakeDecision) => {
  if (decision.outcome === 'DENIED') {
    return decision.reason;
  }
  return 'evaluatedScope' in decision.evidence
    ? decision.evidence.evaluatedScope.subjectRef.resourceId
    : 'no evaluated subject';
};

/** Asks both protocols the same requests: the set must return the complete single answers, evidence included, in order. */
const sameAnswers = Effect.fn('PrivacyTests.sameIntakeAnswers')(function* sameAnswers(
  ledger: IntakeLedger,
  requests: IntakeRequests,
) {
  const each = yield* ledger.checkEach(requests);
  const set = yield* ledger.checkSet(requests);
  expect(set.decisions).toEqual(each.decisions);
  return { answers: set.decisions.map(answerOf), each: each.statements, set: set.statements };
});

const INTAKE_SIZES = [1, 10, 16] as const;
const TIMED_ROUNDS = 5;
const median = (values: readonly number[]) =>
  values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0;

const intakeSetScenario = Effect.gen(function* intakeSets() {
  const ledger = yield* makeSymmyIntakeSetLedger(16, makeStandingSourceFixture);
  const { checkEach, checkSet, children, roots, subjectIds, unadmitted } = ledger;

  // Without the stage switch, or with the switch but no provisioned record, no set is answered at all.
  for (const syncEnabled of [false, true]) {
    const refused = yield* checkSet(roots, { syncEnabled }).pipe(Effect.flip);
    expect(refused).toBeInstanceOf(ReadHandlerUnavailable);
  }
  yield* ledger.recordEndedSourceSyncPolicy;

  // Same answers as one at a time; the round trips of a set do not grow with it, those of single checks do.
  const statements: Record<string, { readonly each: number; readonly set: number; readonly size: number }[]> = {};
  for (const [use, all] of Object.entries({ children, roots })) {
    const sizes = [];
    for (const size of INTAKE_SIZES) {
      const { answers, each, set } = yield* sameAnswers(ledger, all.slice(0, size));
      expect(answers).toEqual(subjectIds.slice(0, size));
      sizes.push({ each, set, size });
    }
    statements[use] = sizes;
    const [one] = sizes;
    expect(one?.set).toBeGreaterThan(0);
    expect(one?.each).toBeGreaterThan(0);
    for (const { each, set, size } of sizes) {
      if (size > 1) {
        expect(set).toBeLessThan(each);
      }
    }
    expect(sizes.map(({ set }) => set)).toEqual(sizes.map(() => one?.set));
    expect(sizes.map(({ each }) => each)).toEqual(sizes.map(({ size }) => size * (one?.each ?? 0)));
  }

  // One set carries customers and their prepared contacts, and refuses one use without touching its neighbours.
  const [contactOne, contactTwo] = children;
  const [customerOne] = roots;
  if (
    contactOne?.preparation === undefined ||
    contactTwo?.preparation === undefined ||
    contactTwo.describedSubjectSource === undefined ||
    customerOne === undefined
  ) {
    return expect.unreachable('Expected two prepared contacts and their customer');
  }
  const mixed = [...roots.slice(0, 4), ...children.slice(0, 6)];
  const owners = [...subjectIds.slice(0, 4), ...subjectIds.slice(0, 6)];
  expect((yield* sameAnswers(ledger, mixed)).answers).toEqual(owners);
  expect((yield* sameAnswers(ledger, mixed.toReversed())).answers).toEqual(owners.toReversed());
  const foreignCommitment = { ...contactOne, preparation: contactTwo.preparation };
  const otherPreparation = {
    ...contactOne,
    preparation: { ...contactOne.preparation, preparationId: contactOne.preparation.invocationId },
  };
  const otherParent = { ...contactOne, describedSubjectSource: contactTwo.describedSubjectSource };
  const notPrepared = [unadmitted, foreignCommitment, otherPreparation, otherParent];
  expect((yield* sameAnswers(ledger, [customerOne, ...notPrepared, contactTwo])).answers).toEqual([
    subjectIds[0],
    ...notPrepared.map(() => 'AUTHORITY_NOT_CURRENT'),
    subjectIds[1],
  ]);

  // The credential seals the whole ordered envelope: no reordered, shortened, extended or altered set is answered.
  const pair = [customerOne, contactTwo];
  for (const altered of [[contactTwo, customerOne], [customerOne], [...pair, contactOne], [customerOne, contactOne]]) {
    const { decisions } = yield* checkSet(altered, { signed: pair });
    expect(decisions.map(answerOf)).toEqual(altered.map(() => 'AUTHORITY_NOT_CURRENT'));
  }

  // A row held while Privacy answers, through the commit that releases it. Not a measurement of HTTP or
  // the rest of the production Action. Alternate order so one path does not always pay the first-read cost.
  const eachMillis: number[] = [];
  const setMillis: number[] = [];
  for (let round = 0; round < TIMED_ROUNDS; round += 1) {
    const protocols = [
      { read: checkEach(mixed), times: eachMillis },
      { read: checkSet(mixed), times: setMillis },
    ];
    for (const { read, times } of round % 2 === 0 ? protocols : protocols.toReversed()) {
      const { elapsed, value } = yield* ledger.underRowLock(read);
      expect(value.decisions.map(answerOf)).toEqual(owners);
      times.push(Duration.toMillis(elapsed));
    }
  }
  yield* Effect.logInfo(
    'Privacy intake set evidence',
    JSON.stringify({
      eachMillis,
      medianLockMillisOfTen: { eachEightWide: median(eachMillis), set: median(setMillis) },
      setMillis,
      statements,
    }),
  );

  // Facts that change after the preparation decide the recheck: each customer's own, for its record and its contact.
  const [restricted = '', erased = ''] = subjectIds.slice(1, 3);
  yield* ledger.restrict(restricted);
  yield* ledger.protect(erased);
  const afterwards = owners.map(
    (owner) =>
      new Map([
        [restricted, 'PROCESSING_NOT_ALLOWED'],
        [erased, 'PROTECTED_MATERIAL'],
      ]).get(owner) ?? owner,
  );
  expect((yield* sameAnswers(ledger, mixed)).answers).toEqual(afterwards);
  yield* ledger.revoke;
  expect((yield* sameAnswers(ledger, mixed)).answers).toEqual(mixed.map(() => 'AUTHORITY_NOT_CURRENT'));
  return yield* Effect.void;
});

it.layer(Layer.merge(layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'checks standing source-route authorization against the native Privacy ledgers',
    () => nativeSourceProcessingScenario,
  );
  suite.effect(
    'answers a signed Symmy intake set exactly as its single checks, in a fixed number of statements',
    () => intakeSetScenario,
    { timeout: 120_000 },
  );
});
