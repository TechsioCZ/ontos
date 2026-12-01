import { DateTime, Effect, Layer, Option, Redacted, Result } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';

import { executeActivateMarketWithAuthorization } from '../../src/api/activate-market-action-client.ts';
import { executeAssociateStorefrontWithAuthorization } from '../../src/api/associate-storefront-action-client.ts';
import { executeCreateMarketWithAuthorization } from '../../src/api/create-market-action-client.ts';
import { executeCurrentMarketCatalogWithAuthorization } from '../../src/api/current-market-catalog-client.ts';
import { executeMarketHistoryWithAuthorization } from '../../src/api/market-history-client.ts';
import { executeRemoveStorefrontAssociationWithAuthorization } from '../../src/api/remove-storefront-association-action-client.ts';
import { executeRetireMarketWithAuthorization } from '../../src/api/retire-market-action-client.ts';
import { executeReviseMarketDefinitionWithAuthorization } from '../../src/api/revise-market-definition-action-client.ts';
import { executeReviseStorefrontAssociationWithAuthorization } from '../../src/api/revise-storefront-association-action-client.ts';
import { executeSuspendMarketWithAuthorization } from '../../src/api/suspend-market-action-client.ts';
import {
  MarketRevisionNativeBundleLive,
  makeMarketRevisionNativeOwner,
} from '../fixtures/market-revision-native-bundle.ts';
import { marketRevisionNativeServices } from '../fixtures/market-revision-native.ts';

const nativeOwnerServices = MarketRevisionNativeBundleLive.pipe(Layer.provideMerge(marketRevisionNativeServices));

const nativeRetirementOwner = Effect.fn('NativeRetirementRecovery.owner')(function* nativeRetirementOwner(
  prefix: string,
) {
  const owner = yield* makeMarketRevisionNativeOwner();
  const admit = Effect.fn('NativeRetirementRecovery.admit')(function* admit(attempt: string, command = attempt) {
    const requestCorrelation = `${prefix}-${attempt}`;
    const admitted = yield* owner.issue({
      audience: 'commerce-market-catalog',
      compositionRevision: owner.compositionRevision,
      legalEntityId: owner.legalEntityId,
      requestCorrelation,
    });
    return {
      authorization: Redacted.value(admitted.credential),
      options: {
        baseUrl: admitted.baseUrl,
        compositionRevision: owner.compositionRevision,
        idempotencyKey: `${prefix}-${command}`,
      },
      requestCorrelation,
    };
  });
  const creation = yield* admit('create');
  const created = yield* executeCreateMarketWithAuthorization(
    {
      channels: ['B2C'],
      effectivePeriod: { startsAt: DateTime.makeUnsafe(DateTime.toEpochMillis(owner.now) - 3_600_000) },
      jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
      lifecycle: 'ACTIVE',
      marketCode: 'NATIVE_RECOVERY',
      marketId: owner.marketRef.resourceId,
      purpose: 'Recover the original retirement effect',
      reason: 'Create the real owner Market',
      sellingLegalEntityRef: owner.sellerRef,
      supportedLocales: ['cs-CZ'],
    },
    creation.authorization,
    creation.requestCorrelation,
    creation.options,
  );
  const effectiveAt = DateTime.makeUnsafe(DateTime.toEpochMillis(owner.now) + 1);
  /** `command` is the idempotency identity: resending it recovers, another one is a new command. */
  const retire = Effect.fn('NativeRetirementRecovery.retire')(function* retire(
    attempt: string,
    command: string,
    expectedRevision: number = created.revision,
  ) {
    const admitted = yield* admit(attempt, command);
    return yield* executeRetireMarketWithAuthorization(
      {
        effectiveAt,
        expectedCurrentDefinitionRevisionRef: created.definitionRevisionRef,
        expectedRevision,
        marketRef: owner.marketRef,
        reason: 'Retire with injected Customer Context transport faults',
      },
      admitted.authorization,
      admitted.requestCorrelation,
      admitted.options,
    ).pipe(Effect.result);
  });
  const currentLifecycle = Effect.fn('NativeRetirementRecovery.lifecycle')(function* currentLifecycle(attempt: string) {
    const admitted = yield* admit(attempt);
    const current = yield* executeCurrentMarketCatalogWithAuthorization(
      { at: DateTime.makeUnsafe(DateTime.toEpochMillis(effectiveAt) + 1) },
      admitted.authorization,
      admitted.requestCorrelation,
      admitted.options,
    );
    return current.markets.find((value) => value.marketRef.resourceId === owner.marketRef.resourceId)?.lifecycle;
  });
  const succeeded = Effect.fn('NativeRetirementRecovery.succeeded')(function* succeeded(actionKey: string) {
    const { invocations } = yield* owner.evidence();
    return invocations.filter((value) => value.actionKey === actionKey && value.status === 'succeeded').length;
  });
  return { created, currentLifecycle, effectiveAt, owner, retire, succeeded };
});

const abortedRetirement = (code: string, pendingCleanup: boolean) => ({
  failure: { code, retirementSettlement: { pendingCleanup, retryCommand: false, state: 'ABORTED' }, status: 409 },
});

// Each test starts its own owner child, but the child bundle is identical for all of them: the
// retirement-management executor is chosen by the spawned process's environment. The suite builds it
// once, which no longer fits the 10 s default hook timeout.
it.layer(nativeOwnerServices, { excludeTestServices: true, timeout: '120 seconds' })((suite) => {
  suite.effect(
    'runs all eight public Market Actions with original-actor owner receiving and exact retirement recovery',
    () =>
      Effect.gen(function* nativeMarketAdministration() {
        const owner = yield* makeMarketRevisionNativeOwner();
        expect(owner.relaySourcePrincipalId).not.toBe(owner.principal.principalId);
        const admit = Effect.fn('NativeMarketActions.admit')(function* admit(
          requestCorrelation: string,
          idempotencyKey = requestCorrelation,
        ) {
          const admitted = yield* owner.issue({
            audience: 'commerce-market-catalog',
            compositionRevision: owner.compositionRevision,
            legalEntityId: owner.legalEntityId,
            requestCorrelation,
          });
          return {
            authorization: Redacted.value(admitted.credential),
            options: { baseUrl: admitted.baseUrl, compositionRevision: owner.compositionRevision, idempotencyKey },
            requestCorrelation,
          };
        });
        const at = (offset: number) => DateTime.makeUnsafe(DateTime.toEpochMillis(owner.now) + offset);
        const createPayload = {
          channels: ['B2C'] as const,
          effectivePeriod: { startsAt: at(-3_600_000) },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' as const }],
          lifecycle: 'ACTIVE' as const,
          marketCode: 'NATIVE_HTTP',
          marketId: owner.marketRef.resourceId,
          purpose: 'Public native Market acceptance',
          reason: 'Create the real owner Market',
          sellingLegalEntityRef: owner.sellerRef,
          supportedLocales: ['cs-CZ'],
        };
        const crypto = yield* SecureRandom.SecureRandom;
        const foreignTenantId = yield* crypto.uuidV4();
        const crossScope = yield* admit('native-cross-scope');
        const crossScopeCreation = yield* executeCreateMarketWithAuthorization(
          { ...createPayload, sellingLegalEntityRef: { ...owner.sellerRef, tenantId: foreignTenantId } },
          crossScope.authorization,
          crossScope.requestCorrelation,
          crossScope.options,
        ).pipe(Effect.result);
        expect(Result.isFailure(crossScopeCreation)).toBe(true);
        const creation = yield* admit('native-create');
        const created = yield* executeCreateMarketWithAuthorization(
          createPayload,
          creation.authorization,
          creation.requestCorrelation,
          creation.options,
        );
        expect(created).toMatchObject({ created: true, marketRef: owner.marketRef, revision: 1 });
        const beforeCreationRetry = yield* owner.evidence();
        // The same caller resending the same creation with its committed key gets the original answer back,
        // and nothing is written again: one invocation, one success audit, no new outbox message.
        const creationRetry = yield* admit('native-create-retry', 'native-create');
        const repeatedCreation = yield* executeCreateMarketWithAuthorization(
          createPayload,
          creationRetry.authorization,
          creationRetry.requestCorrelation,
          creationRetry.options,
        );
        expect(repeatedCreation).toEqual(created);
        const afterCreationRetry = yield* owner.evidence();
        expect(afterCreationRetry.invocations).toEqual(beforeCreationRetry.invocations);
        expect(afterCreationRetry.outboxCount).toBe(beforeCreationRetry.outboxCount);
        const createInvocations = afterCreationRetry.invocations.filter(
          (value) => value.actionKey === 'commerce.market-catalog.create-market' && value.status === 'succeeded',
        );
        expect(createInvocations).toHaveLength(1);
        expect(
          afterCreationRetry.audits.filter(
            (audit) =>
              audit.outcome === 'succeeded' &&
              createInvocations.some((invocation) =>
                Option.contains(audit.actionInvocationId, invocation.actionInvocationId),
              ),
          ),
        ).toHaveLength(1);

        const associationPayload = {
          associationId: owner.associationRef.resourceId,
          channel: 'B2C',
          effectivePeriod: { startsAt: owner.now },
          expectedMarketDefinitionRevisionRef: created.definitionRevisionRef,
          marketRef: owner.marketRef,
          provenance: { kind: 'CONFIGURATION_ACTION', reference: 'native-http' },
          reason: 'Use actual registered Storefront evidence',
          sellingLegalEntityRef: owner.sellerRef,
          storefrontRef: owner.storefrontRef,
        } as const;
        const observeMarket = Effect.fn('NativeMarketActions.observeMarket')(function* observeMarket(suffix: string) {
          const read = yield* admit(`native-boundary-${suffix}`);
          const history = yield* executeMarketHistoryWithAuthorization(
            { marketRef: owner.marketRef },
            read.authorization,
            read.requestCorrelation,
            read.options,
          );
          const { outboxCount } = yield* owner.evidence();
          return { history, outboxCount };
        });
        const beforeBoundaryProbes = yield* observeMarket('before');
        const incompatibleAssociation = yield* admit('native-cross-scope-association');
        // These are internally coherent incompatible claims, not facts about foreign owners.
        // Keeping all reference tenants equal passes client validation and reaches receiving scope checks.
        const crossScopeAssociation = yield* executeAssociateStorefrontWithAuthorization(
          {
            ...associationPayload,
            expectedMarketDefinitionRevisionRef: { ...created.definitionRevisionRef, tenantId: foreignTenantId },
            marketRef: { ...owner.marketRef, tenantId: foreignTenantId },
            sellingLegalEntityRef: { ...owner.sellerRef, tenantId: foreignTenantId },
            storefrontRef: { ...owner.storefrontRef, tenantId: foreignTenantId },
          },
          incompatibleAssociation.authorization,
          incompatibleAssociation.requestCorrelation,
          incompatibleAssociation.options,
        ).pipe(Effect.result);
        expect(Result.isFailure(crossScopeAssociation)).toBe(true);
        expect(crossScopeAssociation).toMatchObject({ failure: { status: expect.any(Number) } });
        expect(yield* observeMarket('after-incompatible-association')).toEqual(beforeBoundaryProbes);

        // v2 Market capabilities have no record selectors: the owner's company-wide grant admits a suspension of
        // any Market, so the owner itself refuses a basis that belongs to another Market, without effect.
        const foreignBasis = yield* admit('native-foreign-basis-market-suspend');
        const otherMarketRef = { ...owner.marketRef, resourceId: yield* crypto.uuidV4() };
        const foreignBasisSuspension = yield* executeSuspendMarketWithAuthorization(
          {
            effectiveAt: owner.now,
            expectedCurrentDefinitionRevisionRef: created.definitionRevisionRef,
            expectedRevision: created.revision,
            marketRef: otherMarketRef,
            reason: 'Reject a basis that belongs to another Market',
          },
          foreignBasis.authorization,
          foreignBasis.requestCorrelation,
          foreignBasis.options,
        ).pipe(Effect.result);
        expect(Result.isFailure(foreignBasisSuspension)).toBe(true);
        expect(foreignBasisSuspension).toMatchObject({
          failure: { code: 'cross_tenant_reference', status: 422 },
        });
        expect(yield* observeMarket('after-foreign-basis')).toEqual(beforeBoundaryProbes);

        const association = yield* admit('native-associate');
        const associated = yield* executeAssociateStorefrontWithAuthorization(
          associationPayload,
          association.authorization,
          association.requestCorrelation,
          association.options,
        );
        expect(associated).toMatchObject({ associationRef: owner.associationRef, changed: true, revision: 1 });
        const definition = yield* admit('native-revise');
        const revisionPayload = {
          channels: ['B2C'],
          effectivePeriod: { startsAt: at(1) },
          expectedCurrentDefinitionRevisionRef: created.definitionRevisionRef,
          expectedRevision: created.revision,
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          marketRef: owner.marketRef,
          purpose: 'Revised public native Market',
          reason: 'Retain the original definition in history',
          supportedLocales: ['cs-CZ'],
        } as const;
        const concurrentDefinition = yield* admit('native-revise-concurrent');
        const revisions = yield* Effect.all(
          [
            executeReviseMarketDefinitionWithAuthorization(
              revisionPayload,
              definition.authorization,
              definition.requestCorrelation,
              definition.options,
            ).pipe(Effect.result),
            executeReviseMarketDefinitionWithAuthorization(
              revisionPayload,
              concurrentDefinition.authorization,
              concurrentDefinition.requestCorrelation,
              concurrentDefinition.options,
            ).pipe(Effect.result),
          ],
          { concurrency: 2 },
        );
        const successfulRevisions = revisions.filter(Result.isSuccess);
        expect(successfulRevisions).toHaveLength(1);
        expect(revisions.filter(Result.isFailure)).toHaveLength(1);
        const [winningRevision] = successfulRevisions;
        if (winningRevision === undefined) {
          return;
        }
        const revised = winningRevision.success;
        const suspension = yield* admit('native-suspend');
        const suspended = yield* executeSuspendMarketWithAuthorization(
          {
            effectiveAt: at(2),
            expectedCurrentDefinitionRevisionRef: revised.definitionRevisionRef,
            expectedRevision: revised.revision,
            marketRef: owner.marketRef,
            reason: 'Suspend the real Market',
          },
          suspension.authorization,
          suspension.requestCorrelation,
          suspension.options,
        );
        expect(suspended.lifecycle).toBe('SUSPENDED');
        const activation = yield* admit('native-activate');
        const activated = yield* executeActivateMarketWithAuthorization(
          {
            effectiveAt: at(3),
            expectedCurrentDefinitionRevisionRef: suspended.definitionRevisionRef,
            expectedRevision: suspended.revision,
            marketRef: owner.marketRef,
            reason: 'Explicitly reactivate the Market',
          },
          activation.authorization,
          activation.requestCorrelation,
          activation.options,
        );
        expect(activated.lifecycle).toBe('ACTIVE');
        const associationRevision = yield* admit('native-revise-association');
        const revisedAssociation = yield* executeReviseStorefrontAssociationWithAuthorization(
          {
            associationRef: associated.associationRef,
            channel: 'B2C',
            effectivePeriod: { startsAt: at(4) },
            expectedRevision: associated.revision,
            marketRef: owner.marketRef,
            provenance: { kind: 'CONFIGURATION_ACTION', reference: 'native-http-revised' },
            reason: 'Revalidate the actual Storefront',
            storefrontRef: owner.storefrontRef,
          },
          associationRevision.authorization,
          associationRevision.requestCorrelation,
          associationRevision.options,
        );
        const removal = yield* admit('native-remove-association');
        const removed = yield* executeRemoveStorefrontAssociationWithAuthorization(
          {
            associationRef: associated.associationRef,
            effectiveAt: at(5),
            expectedRevision: revisedAssociation.revision,
            marketRef: owner.marketRef,
            reason: 'End the owned association',
            storefrontRef: owner.storefrontRef,
          },
          removal.authorization,
          removal.requestCorrelation,
          removal.options,
        );
        expect(removed).toMatchObject({ changed: true, revision: revisedAssociation.revision + 1 });
        const beforeOutageRead = yield* admit('native-before-storefront-outage');
        const beforeOutageHistory = yield* executeMarketHistoryWithAuthorization(
          { marketRef: owner.marketRef },
          beforeOutageRead.authorization,
          beforeOutageRead.requestCorrelation,
          beforeOutageRead.options,
        );
        const beforeOutageEvidence = yield* owner.evidence();
        yield* owner.closeStorefront();
        const unavailableAssociation = yield* admit('native-storefront-unavailable');
        const rejectedAssociation = yield* executeReviseStorefrontAssociationWithAuthorization(
          {
            associationRef: associated.associationRef,
            channel: 'B2C',
            effectivePeriod: { startsAt: at(4) },
            expectedRevision: removed.revision,
            marketRef: owner.marketRef,
            provenance: { kind: 'CONFIGURATION_ACTION', reference: 'native-owner-unavailable-after-removal' },
            reason: 'Prove actual Storefront outage does not write Market truth',
            storefrontRef: owner.storefrontRef,
          },
          unavailableAssociation.authorization,
          unavailableAssociation.requestCorrelation,
          unavailableAssociation.options,
        ).pipe(Effect.result);
        expect(rejectedAssociation).toMatchObject({
          failure: { code: 'storefront_application_validation_unavailable', status: 503 },
        });
        const afterOutageRead = yield* admit('native-after-storefront-outage');
        const afterOutageHistory = yield* executeMarketHistoryWithAuthorization(
          { marketRef: owner.marketRef },
          afterOutageRead.authorization,
          afterOutageRead.requestCorrelation,
          afterOutageRead.options,
        );
        expect(afterOutageHistory).toEqual(beforeOutageHistory);
        const afterOutageEvidence = yield* owner.evidence();
        expect(afterOutageEvidence.outboxCount).toBe(beforeOutageEvidence.outboxCount);
        const retirePayload = {
          effectiveAt: at(6),
          expectedCurrentDefinitionRevisionRef: activated.definitionRevisionRef,
          expectedRevision: activated.revision,
          marketRef: owner.marketRef,
          reason: 'Retire with real CCC admission and finalization',
        };
        const retirement = yield* admit('native-retire');
        const retirementResult = yield* executeRetireMarketWithAuthorization(
          retirePayload,
          retirement.authorization,
          retirement.requestCorrelation,
          retirement.options,
        ).pipe(Effect.result);
        if (Result.isFailure(retirementResult)) {
          yield* Effect.logInfo('Native retirement stage metadata', yield* owner.evidence());
          expect(Result.isSuccess(retirementResult)).toBe(true);
          return;
        }
        const retired = retirementResult.success;
        expect(retired).toMatchObject({ changed: true, lifecycle: 'RETIRED', marketRef: owner.marketRef });
        const retirementRetry = yield* admit('native-retire-retry', 'native-retire');
        const recovered = yield* executeRetireMarketWithAuthorization(
          retirePayload,
          retirementRetry.authorization,
          retirementRetry.requestCorrelation,
          retirementRetry.options,
        );
        expect(recovered).toEqual(retired);
        const readback = yield* admit('native-readback');
        const history = yield* executeMarketHistoryWithAuthorization(
          { marketRef: owner.marketRef },
          readback.authorization,
          readback.requestCorrelation,
          readback.options,
        );
        expect(
          history.definitions.some(
            (value) => value.definitionRevisionRef.resourceId === created.definitionRevisionRef.resourceId,
          ),
        ).toBe(true);
        expect(
          history.definitions.some(
            (value) => value.definitionRevisionRef.resourceId === revised.definitionRevisionRef.resourceId,
          ),
        ).toBe(true);
        const currentAdmission = yield* admit('native-current');
        const current = yield* executeCurrentMarketCatalogWithAuthorization(
          { at: at(7) },
          currentAdmission.authorization,
          currentAdmission.requestCorrelation,
          currentAdmission.options,
        );
        expect(
          current.markets.find((value) => value.marketRef.resourceId === owner.marketRef.resourceId),
        ).toMatchObject({
          definitionRevisionRef: revised.definitionRevisionRef,
          lifecycle: 'RETIRED',
          marketRef: owner.marketRef,
        });
        expect(retired.revision).toBe(activated.revision + 1);
        expect(history.definitions).toHaveLength(2);
        const evidence = yield* owner.evidence();
        expect(evidence.admissions).toEqual([{ status: 'COMMITTED' }]);
        expect(evidence.outboxCount).toBeGreaterThan(0);
        const publicActions = [
          'create-market',
          'associate-storefront',
          'revise-market-definition',
          'suspend-market',
          'activate-market',
          'revise-storefront-association',
          'remove-storefront-association',
          'retire-market',
        ];
        for (const action of publicActions) {
          const invocations = evidence.invocations.filter(
            (value) => value.actionKey === `commerce.market-catalog.${action}` && value.status === 'succeeded',
          );
          expect(invocations).toHaveLength(1);
          for (const invocation of invocations) {
            expect(invocation.principalId).toEqual(Option.some(owner.principal.principalId));
            expect(
              evidence.audits.some(
                (audit) =>
                  Option.contains(audit.actionInvocationId, invocation.actionInvocationId) &&
                  Option.contains(audit.principalId, owner.principal.principalId) &&
                  audit.outcome === 'succeeded',
              ),
            ).toBe(true);
          }
        }
        for (const module of ['commerce.storefront-registry', 'commerce.customer-context']) {
          const accesses = evidence.accesses.filter((value) => value.servingModuleKey === module);
          expect(accesses.length).toBeGreaterThan(0);
          expect(accesses.every((value) => value.principalId === owner.principal.principalId)).toBe(true);
          expect(accesses.some((value) => value.outcome === 'allowed')).toBe(true);
        }
      }).pipe(Effect.scoped),
  );

  suite.effect('keeps an installed suspended Customer Context owner mandatory without future dummy providers', () =>
    Effect.gen(function* suspendedInstalledReferenceOwner() {
      const owner = yield* makeMarketRevisionNativeOwner();
      expect(owner.snapshot.composition.modules).toHaveLength(3);
      expect(owner.snapshot.composition.modules.map((module) => module.moduleId)).toEqual(
        expect.arrayContaining([
          'commerce.customer-context',
          'commerce.market-catalog',
          'commerce.storefront-registry',
        ]),
      );
      const admit = Effect.fn('NativeSuspendedOwner.admit')(function* admit(suffix: string) {
        const requestCorrelation = `native-suspended-${suffix}`;
        const admitted = yield* owner.issue({
          audience: 'commerce-market-catalog',
          compositionRevision: owner.compositionRevision,
          legalEntityId: owner.legalEntityId,
          requestCorrelation,
        });
        return {
          authorization: Redacted.value(admitted.credential),
          options: {
            baseUrl: admitted.baseUrl,
            compositionRevision: owner.compositionRevision,
            idempotencyKey: requestCorrelation,
          },
          requestCorrelation,
        };
      });
      const creation = yield* admit('create');
      const created = yield* executeCreateMarketWithAuthorization(
        {
          channels: ['B2C'],
          effectivePeriod: { startsAt: DateTime.makeUnsafe(DateTime.toEpochMillis(owner.now) - 3_600_000) },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          lifecycle: 'ACTIVE',
          marketCode: 'NATIVE_SUSPENDED_OWNER',
          marketId: owner.marketRef.resourceId,
          purpose: 'Retain installed reference-owner obligations',
          reason: 'Create a Market without future Cart or Order providers',
          sellingLegalEntityRef: owner.sellerRef,
          supportedLocales: ['cs-CZ'],
        },
        creation.authorization,
        creation.requestCorrelation,
        creation.options,
      );
      const before = yield* owner.evidence();
      yield* owner.setCustomerContextState('suspended');
      const retirementPayload = {
        effectiveAt: DateTime.makeUnsafe(DateTime.toEpochMillis(owner.now) + 1),
        expectedCurrentDefinitionRevisionRef: created.definitionRevisionRef,
        expectedRevision: created.revision,
        marketRef: owner.marketRef,
        reason: 'Require the installed Customer Context owner even while suspended',
      };
      const blockedAdmission = yield* admit('blocked');
      const blocked = yield* executeRetireMarketWithAuthorization(
        retirementPayload,
        blockedAdmission.authorization,
        blockedAdmission.requestCorrelation,
        blockedAdmission.options,
      ).pipe(Effect.result);
      expect(blocked).toMatchObject({
        failure: { code: 'market_retirement_impact_assessment_unavailable', status: 503 },
      });
      const blockedEvidence = yield* owner.evidence();
      expect(blockedEvidence.admissions).toEqual([]);
      expect(blockedEvidence.outboxCount).toBe(before.outboxCount);
      const readback = yield* admit('readback');
      const current = yield* executeCurrentMarketCatalogWithAuthorization(
        { at: DateTime.makeUnsafe(DateTime.toEpochMillis(owner.now) + 2) },
        readback.authorization,
        readback.requestCorrelation,
        readback.options,
      );
      expect(current.markets.find((value) => value.marketRef.resourceId === owner.marketRef.resourceId)).toMatchObject({
        definitionRevisionRef: created.definitionRevisionRef,
        lifecycle: 'ACTIVE',
        marketRef: owner.marketRef,
      });
      const historyAdmission = yield* admit('history');
      const history = yield* executeMarketHistoryWithAuthorization(
        { marketRef: owner.marketRef },
        historyAdmission.authorization,
        historyAdmission.requestCorrelation,
        historyAdmission.options,
      );
      expect(history.definitions).toHaveLength(1);
      yield* owner.setCustomerContextState('active');
      const restoredAdmission = yield* admit('restored');
      const retired = yield* executeRetireMarketWithAuthorization(
        retirementPayload,
        restoredAdmission.authorization,
        restoredAdmission.requestCorrelation,
        restoredAdmission.options,
      );
      expect(retired).toMatchObject({ changed: true, lifecycle: 'RETIRED', marketRef: owner.marketRef });
      const restoredEvidence = yield* owner.evidence();
      expect(restoredEvidence.admissions).toEqual([{ status: 'COMMITTED' }]);
      expect(restoredEvidence.outboxCount).toBeGreaterThan(before.outboxCount);
      expect(owner.compositionRevision).toBe(owner.snapshot.composition.revision);
    }).pipe(Effect.scoped),
  );

  suite.effect('denies private retirement management for the real actor while retaining public Retire rights', () =>
    Effect.gen(function* deniedRetirementManagement() {
      const owner = yield* makeMarketRevisionNativeOwner({ retirementManagementExecutor: 'denied' });
      expect(owner.relaySourcePrincipalId).not.toBe(owner.principal.principalId);
      const admit = Effect.fn('NativeManageDenial.admit')(function* admit(suffix: string) {
        const requestCorrelation = `native-manage-denied-${suffix}`;
        const proof = yield* owner.issue({
          audience: 'commerce-market-catalog',
          compositionRevision: owner.compositionRevision,
          legalEntityId: owner.legalEntityId,
          requestCorrelation,
        });
        return {
          authorization: Redacted.value(proof.credential),
          options: {
            baseUrl: proof.baseUrl,
            compositionRevision: owner.compositionRevision,
            idempotencyKey: requestCorrelation,
          },
          requestCorrelation,
        };
      });
      const create = yield* admit('create');
      const created = yield* executeCreateMarketWithAuthorization(
        {
          channels: ['B2C'],
          effectivePeriod: { startsAt: owner.now },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          lifecycle: 'ACTIVE',
          marketCode: 'MANAGE_DENIED',
          marketId: owner.marketRef.resourceId,
          purpose: 'Verify the independent management executor boundary',
          reason: 'Create the same real actor-owned Market before denying management',
          sellingLegalEntityRef: owner.sellerRef,
          supportedLocales: ['cs-CZ'],
        },
        create.authorization,
        create.requestCorrelation,
        create.options,
      );
      const before = yield* owner.evidence();
      const historyBeforeProof = yield* admit('history-before');
      const historyBefore = yield* executeMarketHistoryWithAuthorization(
        { marketRef: owner.marketRef },
        historyBeforeProof.authorization,
        historyBeforeProof.requestCorrelation,
        historyBeforeProof.options,
      );
      const retire = yield* admit('retire');
      const denial = yield* executeRetireMarketWithAuthorization(
        {
          effectiveAt: DateTime.makeUnsafe(DateTime.toEpochMillis(owner.now) + 1),
          expectedCurrentDefinitionRevisionRef: created.definitionRevisionRef,
          expectedRevision: created.revision,
          marketRef: owner.marketRef,
          reason: 'Retire is granted but the independent private Manage executor is absent',
        },
        retire.authorization,
        retire.requestCorrelation,
        retire.options,
      ).pipe(Effect.result);
      expect(denial).toMatchObject({ failure: { code: 'action_permission_denied', status: 403 } });
      const after = yield* owner.evidence();
      expect(after.admissions).toEqual(before.admissions);
      expect(after.outboxCount).toBe(before.outboxCount);
      expect(
        after.invocations.filter(
          (invocation) => invocation.actionKey === 'commerce.customer-context.reserve-market-retirement',
        ),
      ).toEqual(
        before.invocations.filter(
          (invocation) => invocation.actionKey === 'commerce.customer-context.reserve-market-retirement',
        ),
      );
      expect(after.accesses.filter((access) => access.servingModuleKey === 'commerce.customer-context')).toEqual(
        before.accesses.filter((access) => access.servingModuleKey === 'commerce.customer-context'),
      );
      expect(
        after.invocations.filter(
          (invocation) =>
            invocation.actionKey === 'commerce.market-catalog.retire-market' && invocation.status === 'succeeded',
        ),
      ).toEqual([]);
      const historyAfterProof = yield* admit('history-after');
      const historyAfter = yield* executeMarketHistoryWithAuthorization(
        { marketRef: owner.marketRef },
        historyAfterProof.authorization,
        historyAfterProof.requestCorrelation,
        historyAfterProof.options,
      );
      expect(historyAfter).toEqual(historyBefore);
    }).pipe(Effect.scoped),
  );

  suite.effect(
    'keeps a committed retirement pending while settlement is unreachable and settles the original reservation',
    () =>
      Effect.gen(function* settlementOutage() {
        const market = yield* nativeRetirementOwner('native-settlement-outage');
        const { owner, retire } = market;
        const settlementPending = {
          failure: {
            code: 'market_retirement_settlement_unavailable',
            committedResult: { lifecycle: 'RETIRED', revision: market.created.revision + 1 },
            pendingSettlement: true,
            retryCommand: false,
            status: 503,
          },
        };
        yield* owner.setCustomerContextFault(Option.some({ mode: 'OUTAGE', operation: 'COMMIT' }));
        expect(yield* retire('first', 'original')).toMatchObject(settlementPending);
        expect(yield* retire('resent-during-outage', 'original')).toMatchObject(settlementPending);

        const pending = yield* owner.evidence();
        expect(pending.injectedFaults).toBe(1);
        expect(pending.admissions).toEqual([{ status: 'COMMITTED' }]);
        expect(pending.reservations).toMatchObject([
          {
            evaluatedAt: market.effectiveAt,
            lifecycle: 'RESERVED',
            marketResourceId: owner.marketRef.resourceId,
            marketRevision: market.created.revision,
            reservationVersion: 1,
          },
        ]);
        expect(yield* market.currentLifecycle('pending-current')).toBe('RETIRED');

        // A different command is not a recovery: it neither releases nor replaces the held reservation.
        yield* owner.setCustomerContextFault(Option.none());
        expect(Result.isFailure(yield* retire('other-command', 'other'))).toBe(true);
        expect((yield* owner.evidence()).reservations).toEqual(pending.reservations);

        const recovered = yield* retire('recovered', 'original');
        assert(Result.isSuccess(recovered));
        expect(recovered.success).toMatchObject({ lifecycle: 'RETIRED', revision: market.created.revision + 1 });
        const settled = yield* owner.evidence();
        const [reservation] = pending.reservations;
        expect(settled.reservations).toEqual([{ ...reservation, lifecycle: 'COMMITTED', reservationVersion: 2 }]);
        expect(settled.outboxCount).toBe(pending.outboxCount);

        const repeated = yield* retire('repeated', 'original');
        assert(Result.isSuccess(repeated));
        expect(repeated.success).toEqual(recovered.success);
        const afterRepeat = yield* owner.evidence();
        expect(afterRepeat.reservations).toEqual(settled.reservations);
        expect(afterRepeat.outboxCount).toBe(pending.outboxCount);
        const [original, ...others] = afterRepeat.invocations.filter(
          (value) => value.actionKey === 'commerce.market-catalog.retire-market' && value.status === 'succeeded',
        );
        assert(original !== undefined);
        expect(others).toEqual([]);
        expect(reservation?.sourceActionInvocationId).toEqual(Option.some(original.actionInvocationId));
        // One RESERVE and one COMMIT: recovery and repetition never write a second effect.
        expect(yield* market.succeeded('commerce.customer-context.reserve-market-retirement')).toBe(2);
      }).pipe(Effect.scoped),
    120_000,
  );

  suite.effect(
    'releases an aborted reservation and settles lost acknowledgements from the original evidence',
    () =>
      Effect.gen(function* abortReleaseAndLostAcknowledgements() {
        const market = yield* nativeRetirementOwner('native-abort-release');
        const { owner, retire } = market;
        const staleRevision = market.created.revision + 1;
        // The owner rejects the command after Customer Context reserved, and the RELEASE cannot be delivered.
        yield* owner.setCustomerContextFault(Option.some({ mode: 'OUTAGE', operation: 'RELEASE' }));
        expect(yield* retire('stale', 'stale', staleRevision)).toMatchObject(
          abortedRetirement('revision_conflict', true),
        );
        const held = yield* owner.evidence();
        expect(held.injectedFaults).toBe(1);
        expect(held.admissions).toEqual([{ status: 'ABORTED' }]);
        expect(held.reservations).toMatchObject([{ lifecycle: 'RESERVED', reservationVersion: 1 }]);
        expect(yield* market.currentLifecycle('after-abort')).toBe('ACTIVE');

        yield* owner.setCustomerContextFault(Option.none());
        expect(Result.isFailure(yield* retire('blocked', 'blocked'))).toBe(true);
        expect((yield* owner.evidence()).reservations).toEqual(held.reservations);

        // Resending the aborted command delivers its own RELEASE; it never reopens the retirement.
        expect(yield* retire('cleanup', 'stale', staleRevision)).toMatchObject(
          abortedRetirement('invalid_lifecycle_transition', false),
        );
        const [first] = held.reservations;
        const released = { ...first, lifecycle: 'RELEASED' as const, reservationVersion: 2 };
        expect((yield* owner.evidence()).reservations).toEqual([released]);

        yield* owner.setCustomerContextFault(Option.some({ mode: 'LOST_ACK', operation: 'RELEASE' }));
        expect(yield* retire('lost-release', 'lost-release', staleRevision)).toMatchObject(
          abortedRetirement('revision_conflict', false),
        );
        const afterLostRelease = yield* owner.evidence();
        expect(afterLostRelease.injectedFaults).toBe(2);
        expect(afterLostRelease.reservations).toMatchObject([
          released,
          { lifecycle: 'RELEASED', reservationVersion: 2 },
        ]);

        // The reservation is applied but unconfirmed: nothing is retired and nothing is aborted.
        yield* owner.setCustomerContextFault(Option.some({ mode: 'LOST_ACK_THEN_OUTAGE', operation: 'RESERVE' }));
        expect(yield* retire('lost-reserve', 'final')).toMatchObject({
          failure: { code: 'market_retirement_impact_assessment_unavailable', status: 503 },
        });
        const unconfirmed = yield* owner.evidence();
        expect(unconfirmed.injectedFaults).toBe(3);
        expect(unconfirmed.reservations).toHaveLength(3);
        expect(unconfirmed.reservations[2]).toMatchObject({ lifecycle: 'RESERVED', reservationVersion: 1 });
        expect(unconfirmed.admissions.filter(({ status }) => status === 'PENDING')).toHaveLength(1);
        expect(yield* market.currentLifecycle('after-lost-reserve')).toBe('ACTIVE');

        // The same command adopts that reservation; the COMMIT acknowledgement is then lost too.
        yield* owner.setCustomerContextFault(Option.some({ mode: 'LOST_ACK', operation: 'COMMIT' }));
        const retired = yield* retire('lost-commit', 'final');
        assert(Result.isSuccess(retired));
        const settled = yield* owner.evidence();
        expect(settled.injectedFaults).toBe(4);
        expect(settled.reservations).toEqual([
          ...afterLostRelease.reservations,
          { ...unconfirmed.reservations[2], lifecycle: 'COMMITTED', reservationVersion: 2 },
        ]);
        expect(settled.admissions.filter(({ status }) => status === 'COMMITTED')).toHaveLength(1);

        const repeated = yield* retire('repeated', 'final');
        assert(Result.isSuccess(repeated));
        expect(repeated.success).toEqual(retired.success);
        expect((yield* owner.evidence()).reservations).toEqual(settled.reservations);
        expect(yield* market.currentLifecycle('retired')).toBe('RETIRED');
        expect(yield* market.succeeded('commerce.market-catalog.retire-market')).toBe(1);
      }).pipe(Effect.scoped),
    120_000,
  );
});
