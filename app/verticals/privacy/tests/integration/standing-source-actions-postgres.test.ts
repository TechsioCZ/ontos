import {
  DATABASE_POOLS,
  ActionAlreadyCommitted,
  ActionRequestHashConflict,
  ReadRuntime,
  TrustedPrincipalContextSchema,
  runAction,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { CoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { SourceProcessingEligibilityRequestSchema } from '@app/privacy-contracts/source-processing-eligibility';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { admitSourceProcessingSubjectAction } from '../../src/actions/admit-source-processing-subject.action.ts';
import { privacyRegistration } from '../../vertical.registration.ts';
import { PrivacyApplicabilityPolicySchema } from '../../shared/domain/privacy-applicability.ts';
import { createSourceProcessingAuthorizationAction } from '../../src/actions/create-source-processing-authorization.action.ts';
import { endSourceProcessingAuthorizationAction } from '../../src/actions/end-source-processing-authorization.action.ts';
import { sourceProcessingEligibilityRead } from '../../src/api/source-processing-eligibility.read.ts';
import {
  privacySubjects,
  sourceProcessingAdmissions,
  sourceProcessingAuthorizations,
} from '../../src/database/schema.ts';
import { privacyOperationRepositoryForScope } from '../../src/persistence/privacy-operation-postgres-repository.ts';
import { processingPurposeRepositoryForScope } from '../../src/persistence/processing-purpose-postgres-repository.ts';
import { inPrivacyLedger } from '../support/privacy-ledger-scope.ts';
import { makeStandingSourceFixture } from '../support/standing-source-fixture.ts';

/*
 * #1782: lost response, replay, stale revision and prepare-revoke-commit of the standing source authorization.
 *
 * REAL: the create, end and admit Actions through Core's Action runtime with its idempotency ledger, the governed
 * eligibility Read through Core's Read runtime, the owner service factories and repositories, native PostgreSQL as the
 * runtime role. No owner proof is needed or replaced: every use here is targetless.
 * SUBSTITUTED: the access gate's answer, the composition authority lock (the fixture's own) and the gateway assertion
 * (the verified calling module is attached as the Shell would sign it). The Controller, purpose and applicability policy
 * are explicit test facts written through the owner repositories.
 * NOT run: the HTTP handlers and the Symmy job that commits a prepared binding (C14 runs the real chain).
 */

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
);

/** True when Core refuses the call because this idempotency key already committed: nothing ran again. */
const alreadyCommitted = <Value, Failure, Requirements>(operation: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.flip(operation).pipe(Effect.map(Schema.is(ActionAlreadyCommitted)));

it.live(
  'recovers an original operation without a second effect and lets nothing new through an ended grant',
  () =>
    Effect.scoped(
      Effect.gen(function* standingSourceActions() {
        const crypto = yield* SecureRandom.SecureRandom;
        const nextId = () => crypto.uuidV4();
        // The governed Read is fenced on a published composition, so the suite owns a database that publishes one.
        const compositionSnapshot = yield* makeApplicationCompositionSnapshotFixture(['privacy']);
        const compositionRevision = compositionSnapshot.composition.revision;
        const { connections } = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot,
          mode: 'schema-only',
          purpose: 'implementation-1096-registered-workload-gateway',
        });
        const ownerDatabase = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
        const operationFixture = () =>
          makeLiveOperationFixture({
            access: 'allowed',
            actionExecutor: 'manager-only',
            actionKeys: [
              createSourceProcessingAuthorizationAction.descriptor.actionKey,
              endSourceProcessingAuthorizationAction.descriptor.actionKey,
              admitSourceProcessingSubjectAction.descriptor.actionKey,
            ],
            adminConnectionString: Redacted.make(connections.admin.connectionString),
            authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
            authenticationSubjectTypes: ['user', 'api_key'],
            compositionRevision,
            managerAuthenticationMethod: 'api_key',
            moduleKeys: ['privacy.core'],
            ownerRegistration: privacyRegistration,
            runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
          });
        const fixture = yield* operationFixture();
        yield* Effect.addFinalizer(() => fixture.close().pipe(Effect.orDie));
        const context = yield* Layer.build(fixture.layer);
        const reads = Context.get(context, ReadRuntime);
        const { legalEntityId, tenantId } = fixture;
        const { principalId } = fixture.manager;
        const trusted = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          ...fixture.manager,
          legalEntityId,
        });
        const integration = trustVerifiedGatewayPrincipalContext(
          { ...trusted, correlationId: `standing-source-actions:${tenantId}` },
          compositionRevision,
          undefined,
          { appId: 'symmy-integration', buildMarker: 'fixture', principalId },
        );

        /** The owner's own repositories over the same isolated database, in a scoped transaction of their own. */
        const ownerLedger = <Value, Failure, Requirements>(
          body: Parameters<typeof inPrivacyLedger<Value, Failure, Requirements>>[1],
        ) => inPrivacyLedger(integration, body).pipe(Effect.provideService(CoreDatabase, ownerDatabase));

        // The material scope of a purpose version, so that a later version can be recorded as its material successor.
        const materialScope = {
          applicabilityKey: 'fixture:applicability',
          consentRequired: false,
          consentScopeKey: null,
          controllerRef: 'controller:internal-test',
          dataCategoryRefs: ['party:name'],
          processingScopeRef: 'fixture:processing-scope',
          recipientRefs: ['integration.symmy'],
        };
        const authorizationId = yield* nextId();
        const now = DateTime.formatIso(yield* DateTime.now);
        const { facts, purposeRef, versionId } = yield* ownerLedger((transaction) =>
          Effect.gen(function* governedFacts() {
            const purposes = yield* processingPurposeRepositoryForScope(transaction, integration);
            const repository = yield* privacyOperationRepositoryForScope(transaction, integration);
            const purpose = yield* purposes.create(tenantId, legalEntityId, yield* nextId(), {
              businessCode: 'STANDING_SOURCE_ACTIONS',
              effectiveFrom: '2026-11-01T00:00:00.000Z',
              governanceOwnerId: principalId,
              materialScope,
              meaning: 'Explicit internal source ingestion fixture without synthetic consent',
            });
            const version = Option.getOrThrow(Option.fromUndefinedOr(purpose.versions.at(0)));
            const made = makeStandingSourceFixture({
              authorizationId,
              evaluatedAt: now,
              legalEntityId,
              principalId,
              purposeId: purpose.purposeRef.resourceId,
              responsibilityId: yield* nextId(),
              tenantId,
              versionId: version.versionId,
            });
            yield* repository.assignResponsibility(tenantId, legalEntityId, yield* nextId(), made.controller);
            yield* repository.recordApplicabilityPolicy(tenantId, legalEntityId, yield* nextId(), made.policy);
            return { facts: made, purposeRef: purpose.purposeRef, versionId: version.versionId };
          }),
        );
        const record = (recordId: string) => ({ ...facts.route, recordId });
        const contact = record('contact:one');

        const transport = (idempotencyKey: string) =>
          nextId().pipe(
            Effect.map((correlationId) => ({ correlationId, idempotencyKey, targetModuleKey: 'privacy.core' })),
          );
        /** One routed grant. A later grant of the same route names its own authorization and Controller assignment. */
        const create = Effect.fn('PrivacyTests.createGrant')(function* createGrant(
          idempotencyKey: string,
          id: string,
          governed: Pick<typeof facts, 'controller' | 'policy'>,
          assignmentId: string,
          route?: Pick<typeof facts.authorization, 'source'> & {
            readonly grants: typeof createSourceProcessingAuthorizationAction.descriptor.payloadSchema.Encoded.grants;
          },
        ) {
          return yield* runAction({
            payload: {
              applicabilityDecisionId: `fixture:applicability:${id}`,
              authorizationId: id,
              dataCategoryRefs: facts.authorization.scopeTemplate.dataCategoryRefs,
              grants: route?.grants ?? [
                {
                  allowTargetless: true,
                  consumerModuleId: 'integration.symmy',
                  operation: 'CUSTOMER_SOURCE_INTAKE',
                  targetKinds: [],
                },
              ],
              legalBasis: {
                assignmentId,
                basis: 'CONTRACT',
                basisVersion: 'internal-explicit-contract-fixture:1',
                evidenceRefs: ['fixture:explicit-contract'],
                policyRef: governed.policy.policyKey,
                policyVersion: governed.policy.policyVersion,
                reason: 'Explicit native internal contract fixture; no production assertion',
              },
              principals: [{ authMethod: 'api_key', principalId }],
              proposedActivity: true,
              purposeRef,
              purposeVersionId: versionId,
              responsibilityAssignmentRefs: [governed.controller.assignmentRef],
              source: route?.source ?? facts.authorization.source,
            },
            principal: integration,
            registration: createSourceProcessingAuthorizationAction,
            transport: yield* transport(idempotencyKey),
          }).pipe(Effect.provideContext(context));
        });
        const end = Effect.fn('PrivacyTests.endGrant')(function* endGrant(
          idempotencyKey: string,
          id: string,
          expectedRevision: number,
        ) {
          return yield* runAction({
            payload: { authorizationId: id, expectedRevision, reason: 'fixture:integration-removed' },
            principal: integration,
            registration: endSourceProcessingAuthorizationAction,
            transport: yield* transport(idempotencyKey),
          }).pipe(Effect.provideContext(context));
        });
        const admit = Effect.fn('PrivacyTests.admitSubject')(function* admitSubject(
          idempotencyKey: string,
          payload: typeof admitSourceProcessingSubjectAction.descriptor.payloadSchema.Encoded,
          principal: TrustedPrincipalContext = integration,
        ) {
          return yield* runAction({
            payload,
            principal,
            registration: admitSourceProcessingSubjectAction,
            transport: yield* transport(idempotencyKey),
          }).pipe(Effect.provideContext(context));
        });
        const root = (recordId: string) => ({ childSources: [], source: record(recordId) });
        /** Writes a candidate binding of the contact and returns the receipt the job would carry to its commit. */
        const prepare = Effect.fn('PrivacyTests.prepareChild')(function* prepareChild(idempotencyKey: string) {
          const preparation = { invocationId: yield* nextId(), preparationId: yield* nextId() };
          const receipt = yield* admit(idempotencyKey, {
            childSources: [contact],
            preparation,
            source: record('client:one'),
          });
          const bindingCommitment = Option.getOrThrow(Option.fromUndefinedOr(receipt.bindingCommitments.at(0)));
          return { ...preparation, bindingCommitment };
        });
        const contactUse = (preparation?: SourceProcessingEligibilityRequest['preparation'], describes?: string) =>
          Effect.gen(function* checkContact() {
            const input = {
              consumerModuleId: 'integration.symmy',
              operation: 'CUSTOMER_SOURCE_INTAKE',
              source: { ...contact, occurrenceId: 'occurrence:contact' },
              target: null,
            };
            if (preparation !== undefined) {
              Object.assign(input, { describedSubjectSource: record(describes ?? 'client:one'), preparation });
            }
            return yield* reads
              .runRead({
                input: yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)(input),
                principal: integration,
                registration: sourceProcessingEligibilityRead,
                transport: { correlationId: yield* nextId() },
              })
              .pipe(Effect.provideContext(context));
          });
        /** Every row an admission or an authorization can leave behind in this Tenant. */
        const ledger = () =>
          ownerLedger((transaction) =>
            Effect.all(
              {
                admissions: transaction
                  .select({
                    key: sourceProcessingAdmissions.sourceIdentityKey,
                    lastAdmittedAt: sourceProcessingAdmissions.lastAdmittedAt,
                    role: sourceProcessingAdmissions.role,
                  })
                  .from(sourceProcessingAdmissions)
                  .where(eq(sourceProcessingAdmissions.tenantId, tenantId))
                  .orderBy(sourceProcessingAdmissions.sourceIdentityKey, sourceProcessingAdmissions.lastAdmittedAt),
                authorizations: transaction
                  .select({
                    id: sourceProcessingAuthorizations.authorizationId,
                    lifecycle: sourceProcessingAuthorizations.lifecycle,
                    revision: sourceProcessingAuthorizations.revision,
                  })
                  .from(sourceProcessingAuthorizations)
                  .where(eq(sourceProcessingAuthorizations.tenantId, tenantId))
                  .orderBy(sourceProcessingAuthorizations.createdAt),
                subjects: transaction
                  .select({ id: privacySubjects.privacySubjectId })
                  .from(privacySubjects)
                  .where(eq(privacySubjects.tenantId, tenantId))
                  .orderBy(privacySubjects.privacySubjectId),
              },
              { concurrency: 1 },
            ),
          );
        const rejected = { code: 'privacy_action_rejected' };
        const refused = { outcome: 'DENIED', reason: 'AUTHORITY_NOT_CURRENT' };

        const createKey = yield* nextId();
        const assignmentId = yield* nextId();
        const original = () => create(createKey, authorizationId, facts, assignmentId);
        expect(yield* original()).toMatchObject({ lifecycle: 'ACTIVE', revision: 1 });
        expect(yield* alreadyCommitted(original())).toBe(true);
        // One route holds one active grant.
        expect(yield* Effect.flip(create(yield* nextId(), yield* nextId(), facts, yield* nextId()))).toMatchObject(
          rejected,
        );

        // Lost response after a committed admission: the original key writes nothing a second time.
        const oneKey = `privacy-source-admission:${authorizationId}:one`;
        const first = yield* admit(oneKey, root('client:one'));
        yield* admit(`privacy-source-admission:${authorizationId}:two`, root('client:two'));
        const admitted = yield* ledger();
        expect(admitted.subjects).toHaveLength(2);
        expect(admitted.admissions).toHaveLength(2);
        expect(yield* alreadyCommitted(admit(oneKey, root('client:one')))).toBe(true);
        // The same key never carries a different intent.
        const changedIntent = yield* Effect.flip(admit(oneKey, root('client:three')));
        expect(Schema.is(ActionRequestHashConflict)(changedIntent)).toBe(true);
        // Wrong actor: a principal the grant does not list admits nothing.
        const outsider = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(fixture.legalEntityOnly);
        expect(yield* Effect.flip(admit(yield* nextId(), root('client:three'), outsider))).toMatchObject(rejected);
        expect(yield* ledger()).toEqual(admitted);

        // Prepare: a candidate binding is evaluated for its customer and committed by nobody.
        const prepared = yield* prepare(yield* nextId());
        expect(yield* contactUse(prepared)).toMatchObject({ outcome: 'ALLOWED' });
        expect(yield* contactUse(prepared, 'client:two')).toMatchObject(refused);
        // The receipt holds for exactly its own job invocation, preparation attempt and sealed assertion.
        for (const altered of [
          { ...prepared, invocationId: yield* nextId() },
          { ...prepared, preparationId: yield* nextId() },
          { ...prepared, bindingCommitment: '0'.repeat(64) },
        ]) {
          expect(yield* contactUse(altered)).toMatchObject(refused);
        }
        expect(yield* contactUse()).toMatchObject(refused);

        // Wrong Tenant: another Tenant's authorized caller can neither end this grant nor admit onto its route.
        const foreign = yield* operationFixture();
        yield* Effect.addFinalizer(() => foreign.close().pipe(Effect.orDie));
        const foreignContext = yield* Layer.build(foreign.layer);
        const foreignCaller = trustVerifiedGatewayPrincipalContext(
          {
            ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
              ...foreign.manager,
              legalEntityId: foreign.legalEntityId,
            })),
            correlationId: `standing-source-actions:${foreign.tenantId}`,
          },
          compositionRevision,
          undefined,
          { appId: 'symmy-integration', buildMarker: 'fixture', principalId: foreign.manager.principalId },
        );
        const beforeForeign = yield* ledger();
        const foreignEnd = runAction({
          payload: { authorizationId, expectedRevision: 1, reason: 'fixture:foreign-tenant' },
          principal: foreignCaller,
          registration: endSourceProcessingAuthorizationAction,
          transport: yield* transport(yield* nextId()),
        }).pipe(Effect.provideContext(foreignContext));
        // Row-level security leaves the other Tenant nothing to end.
        expect(yield* Effect.flip(foreignEnd)).toMatchObject({ code: 'privacy_operation_not_found' });
        const foreignAdmission = runAction({
          payload: root('client:one'),
          principal: foreignCaller,
          registration: admitSourceProcessingSubjectAction,
          transport: yield* transport(yield* nextId()),
        }).pipe(Effect.provideContext(foreignContext));
        expect(yield* Effect.flip(foreignAdmission)).toMatchObject(rejected);
        expect(yield* ledger()).toEqual(beforeForeign);
        expect(yield* contactUse(prepared)).toMatchObject({ outcome: 'ALLOWED' });

        // A stale expected revision ends nothing.
        expect(yield* Effect.flip(end(yield* nextId(), authorizationId, 2))).toMatchObject(rejected);
        expect(yield* contactUse(prepared)).toMatchObject({ outcome: 'ALLOWED' });

        // Revocation between preparation and commit.
        const endKey = yield* nextId();
        expect(yield* end(endKey, authorizationId, 1)).toMatchObject({ lifecycle: 'ENDED', revision: 2 });
        expect(yield* alreadyCommitted(end(endKey, authorizationId, 1))).toBe(true);
        expect(yield* Effect.flip(end(yield* nextId(), authorizationId, 1))).toMatchObject(rejected);
        const ended = yield* ledger();
        expect(ended.authorizations).toEqual([{ id: authorizationId, lifecycle: 'ENDED', revision: 2 }]);
        expect(yield* contactUse(prepared)).toMatchObject(refused);
        expect(yield* Effect.flip(prepare(yield* nextId()))).toMatchObject(rejected);
        // Recovering the original admission is history, not permission for a new one.
        expect(yield* alreadyCommitted(admit(oneKey, root('client:one')))).toBe(true);
        expect(yield* Effect.flip(admit(yield* nextId(), root('client:one')))).toMatchObject(rejected);
        expect(yield* ledger()).toEqual(ended);

        // A renewed grant keeps the admitted subject and does not revive the predecessor's receipt.
        const renewedId = yield* nextId();
        const renewed = makeStandingSourceFixture({
          authorizationId: renewedId,
          evaluatedAt: now,
          legalEntityId,
          principalId,
          purposeId: purposeRef.resourceId,
          responsibilityId: yield* nextId(),
          tenantId,
          versionId,
        });
        yield* ownerLedger((transaction) =>
          Effect.gen(function* renewedFacts() {
            const repository = yield* privacyOperationRepositoryForScope(transaction, integration);
            yield* repository.assignResponsibility(tenantId, legalEntityId, yield* nextId(), renewed.controller);
            yield* repository.recordApplicabilityPolicy(tenantId, legalEntityId, yield* nextId(), renewed.policy);
          }),
        );
        yield* create(yield* nextId(), renewedId, renewed, yield* nextId());
        expect(yield* contactUse(prepared)).toMatchObject(refused);
        const readmitted = yield* admit(yield* nextId(), root('client:one'));
        expect(readmitted.subjectRef).toEqual(first.subjectRef);
        expect(yield* contactUse(yield* prepare(yield* nextId()))).toMatchObject({ outcome: 'ALLOWED' });
        expect(yield* contactUse()).toMatchObject(refused);
        expect((yield* ledger()).subjects).toEqual(admitted.subjects);

        // Unavailable owner through the governed Read: a route that also carries a Party target allows its targetless
        // use, but the targeted one needs Party's current proof, and no Party owner is reachable here.
        const partyRouteId = yield* nextId();
        const partySource = {
          ...facts.authorization.source,
          namespace: 'party-clients',
          routeRef: 'route:party-target',
        };
        const partyRoute = makeStandingSourceFixture({
          authorizationId: partyRouteId,
          evaluatedAt: now,
          legalEntityId,
          principalId,
          purposeId: purposeRef.resourceId,
          responsibilityId: yield* nextId(),
          tenantId,
          versionId,
        });
        // A route with two recipients needs a policy that names both.
        const partyPolicy = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityPolicySchema)({
          ...(yield* Schema.encodeEffect(PrivacyApplicabilityPolicySchema)(partyRoute.policy)),
          factPredicates: [
            ...partyRoute.policy.factPredicates,
            { dimension: 'RECIPIENT', operator: 'ONE_OF', values: ['integration.symmy', 'party.registry'] },
          ],
        });
        yield* ownerLedger((transaction) =>
          Effect.gen(function* partyRouteFacts() {
            const repository = yield* privacyOperationRepositoryForScope(transaction, integration);
            yield* repository.assignResponsibility(tenantId, legalEntityId, yield* nextId(), partyRoute.controller);
            yield* repository.recordApplicabilityPolicy(tenantId, legalEntityId, yield* nextId(), partyPolicy);
          }),
        );
        yield* create(yield* nextId(), partyRouteId, { ...partyRoute, policy: partyPolicy }, yield* nextId(), {
          grants: [
            { allowTargetless: true, consumerModuleId: 'party.registry', operation: 'CREATE', targetKinds: ['PARTY'] },
            // Admission of the route's records is the intake grant's.
            {
              allowTargetless: true,
              consumerModuleId: 'integration.symmy',
              operation: 'CUSTOMER_SOURCE_INTAKE',
              targetKinds: [],
            },
          ],
          source: partySource,
        });
        const partyRecord = {
          ...partyRoute.route,
          namespace: partySource.namespace,
          recordId: 'client:one',
          routeRef: partySource.routeRef,
        };
        yield* admit(yield* nextId(), { childSources: [], source: partyRecord });

        const partyCaller = trustVerifiedGatewayPrincipalContext(
          { ...trusted, correlationId: `standing-source-party:${tenantId}` },
          compositionRevision,
          undefined,
          { appId: 'party-registry', buildMarker: 'fixture', principalId },
        );
        const partyUse = (target: { readonly kind: 'PARTY'; readonly resourceId: string } | null) =>
          Effect.gen(function* checkPartyUse() {
            return yield* reads
              .runRead({
                input: yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)({
                  consumerModuleId: 'party.registry',
                  operation: 'CREATE',
                  source: { ...partyRecord, occurrenceId: 'occurrence:party' },
                  target,
                }),
                principal: partyCaller,
                registration: sourceProcessingEligibilityRead,
                transport: { correlationId: yield* nextId() },
              })
              .pipe(Effect.provideContext(context));
          });
        expect(yield* partyUse(null)).toMatchObject({ outcome: 'ALLOWED' });
        expect(yield* Effect.flip(partyUse({ kind: 'PARTY', resourceId: yield* nextId() }))).toMatchObject({
          code: 'read_handler_unavailable',
        });

        // Stale legal basis: a rejected assignment of the party route's use leaves it without one, so its admission
        // writes nothing, exactly as the eligibility Read refuses it.
        yield* ownerLedger((transaction) =>
          Effect.gen(function* rejectPartyRouteBasis() {
            const repository = yield* privacyOperationRepositoryForScope(transaction, integration);
            const assignments = yield* repository.listLegalBasisAssignments(tenantId, legalEntityId);
            const approved = Option.getOrThrow(
              Option.fromUndefinedOr(
                assignments.find(
                  ({ scope }) =>
                    scope.processingScopeRef.scopeId ===
                    partyRoute.authorization.scopeTemplate.processingScopeRef.scopeId,
                ),
              ),
            );
            yield* repository.assignLegalBasis(tenantId, legalEntityId, yield* nextId(), {
              ...approved,
              assignmentRef: { ...approved.assignmentRef, resourceId: yield* nextId() },
              decision: 'REJECTED',
            });
          }),
        );
        const notAllowed = { outcome: 'DENIED', reason: 'PROCESSING_NOT_ALLOWED' };
        expect(yield* partyUse(null)).toMatchObject(notAllowed);
        const rejectedBasis = yield* ledger();
        const partyAdmission = { childSources: [], source: { ...partyRecord, recordId: 'client:two' } };
        expect(yield* Effect.flip(admit(yield* nextId(), partyAdmission))).toMatchObject(rejected);
        const partyPreparation = () =>
          Effect.gen(function* preparePartyChild() {
            return yield* admit(yield* nextId(), {
              childSources: [{ ...partyRecord, recordId: 'contact:party' }],
              preparation: { invocationId: yield* nextId(), preparationId: yield* nextId() },
              source: partyRecord,
            });
          });
        expect(yield* Effect.flip(partyPreparation())).toMatchObject(rejected);
        // Stale Controller: a second Controller of the route's scope leaves it without one current Controller. The Read
        // reports lost authority, and the Action fails as unavailable so the caller retries, not refuses.
        const secondController = makeStandingSourceFixture({
          authorizationId: partyRouteId,
          evaluatedAt: now,
          legalEntityId,
          principalId,
          purposeId: purposeRef.resourceId,
          responsibilityId: yield* nextId(),
          tenantId,
          versionId,
        }).controller;
        yield* ownerLedger((transaction) =>
          Effect.gen(function* assignSecondController() {
            const repository = yield* privacyOperationRepositoryForScope(transaction, integration);
            yield* repository.assignResponsibility(tenantId, legalEntityId, yield* nextId(), secondController);
          }),
        );
        const unavailable = { code: 'privacy_operation_persistence_unavailable' };
        expect(yield* partyUse(null)).toMatchObject(refused);
        expect(yield* Effect.flip(admit(yield* nextId(), partyAdmission))).toMatchObject(unavailable);
        expect(yield* Effect.flip(partyPreparation())).toMatchObject(unavailable);
        expect(yield* ledger()).toEqual(rejectedBasis);

        // Stale scope: the pinned purpose version is superseded while the grant stays active.
        const latest = yield* prepare(yield* nextId());
        yield* ownerLedger((transaction) =>
          Effect.gen(function* supersedePurposeVersion() {
            const purposes = yield* processingPurposeRepositoryForScope(transaction, integration);
            yield* purposes.addVersion(tenantId, legalEntityId, purposeRef.resourceId, yield* nextId(), {
              effectiveFrom: now,
              materialChange: { affectedPrivacySubjectRefs: [], changedAt: now, changeRef: 'fixture:purpose-change' },
              materialScope: { ...materialScope, recipientRefs: ['integration.symmy', 'fixture:new-recipient'] },
              meaning: 'Superseding internal fixture purpose version',
            });
          }),
        );
        expect(yield* contactUse(latest)).toMatchObject(notAllowed);
        // A new subject and a new child preparation are refused like the Read, and neither writes a row.
        const stale = yield* ledger();
        expect(yield* Effect.flip(admit(yield* nextId(), root('client:three')))).toMatchObject(rejected);
        expect(yield* Effect.flip(prepare(yield* nextId()))).toMatchObject(rejected);
        // An admission committed before the change still recovers as the original operation.
        expect(yield* alreadyCommitted(admit(oneKey, root('client:one')))).toBe(true);
        expect(yield* ledger()).toEqual(stale);
      }),
    ).pipe(Effect.provide(services)),
  { timeout: 180_000 },
);
