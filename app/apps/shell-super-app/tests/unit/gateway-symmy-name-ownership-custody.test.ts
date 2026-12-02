import { buildApplicationCompositionCatalog, OntosRegisteredWorkloadCallSchema } from '@app/core-runtime';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { GatewayRegisteredAdmissionSubjectSchema, GatewayRegisteredWorkloadSubjectSchema } from '@app/shared-contracts';
import { Context, Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { GatewayModuleBindingSchema } from '../../api/auth/gateway-delegation-policy.ts';
import { GatewayNativeEvidenceLive } from '../../api/auth/gateway-native-evidence.service.ts';
import { GatewayNativeEvidence } from '../../api/auth/gateway-native-evidence.ts';
import type { NativeWorkloadInput } from '../../api/auth/gateway-native-evidence.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';

it.effect('requires the exact current Symmy worker operation and company before source-name proof admission', () =>
  Effect.gen(function* exactNameOwnershipCustody() {
    const operation = 'party.registry.api.organization-record-facts';
    const declaration = 'party.registry.organization-record-facts.read';
    const worker = 'integration.symmy.execute-symmy-job';
    const requirement = `integration.symmy.requirement.worker.${operation}`;
    const id = '10000000-0000-4000-8000-000000000001';
    const company = '10000000-0000-4000-8000-000000000002';
    const snapshot = yield* makeCompositionSnapshot([
      makeModuleContractFixture({ appId: 'symmy-integration', moduleId: 'integration.symmy' }),
      makeModuleContractFixture({ appId: 'party-registry', moduleId: 'party.registry' }),
      makeModuleContractFixture({ appId: 'privacy', moduleId: 'privacy.core' }),
    ]);
    const catalog = yield* buildApplicationCompositionCatalog(snapshot.composition);
    const source = yield* Effect.fromNullishOr(catalog.getByDeploymentAppId('symmy-integration'));
    const destination = yield* Effect.fromNullishOr(catalog.getByDeploymentAppId('party-registry'));
    const privacy = yield* Effect.fromNullishOr(catalog.getByDeploymentAppId('privacy'));
    const rule = yield* Schema.decodeUnknownEffect(OntosRegisteredWorkloadCallSchema)({
      audience: 'party-registry',
      declarationKey: declaration,
      entrypointKey: operation,
      jobKey: worker,
      legalEntityScope: 'optional',
      schemaVersion: '1',
      workerKey: worker,
      workloadKey: 'party.registry.source-read',
    });
    const binding = yield* Schema.decodeUnknownEffect(GatewayModuleBindingSchema)({
      compositionRevision: snapshot.composition.revision,
      providerKeyId: 'actual-symmy-module-test-key',
      registeredWorkloads: [rule],
      sourceAppId: 'symmy-integration',
      sourceBuildMarker: source.deployment.buildMarker,
    });
    const workerFrame = {
      _tag: 'RegisteredWorkload',
      claimId: 'live-claim',
      declarationKey: declaration,
      deliveryId: id,
      tenantId: id,
      workerKey: worker,
    };
    const subject = yield* Schema.decodeUnknownEffect(GatewayRegisteredWorkloadSubjectSchema)({
      ...workerFrame,
      legalEntityId: company,
      operationRequirementKey: requirement,
    });
    const admission = yield* Schema.decodeUnknownEffect(GatewayRegisteredAdmissionSubjectSchema)({
      _tag: 'RegisteredAdmission',
      actionInvocationId: id,
      declarationKey: declaration,
      legalEntityId: company,
      operationRequirementKey: requirement,
      sourceActionKey: 'integration.symmy.admit-symmy-job',
      tenantId: id,
    });
    let claimReads = 0;
    const connection = testSqlConnection((statement) => {
      if (statement.includes('from core.outbox_deliveries d')) {
        claimReads += 1;
      }
      // Never invent an admitted delivery or successful owner evidence in this shape-gate test.
      return Effect.succeed([]);
    });
    const database = Layer.effect(CoreDatabase, testCoreDatabase.pipe(Effect.map((executor) => ({ executor })))).pipe(
      Layer.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
    );
    const services = yield* Layer.build(GatewayNativeEvidenceLive.pipe(Layer.provide(database)));
    const native = Context.get(services, GatewayNativeEvidence);
    const input: NativeWorkloadInput = { binding, destination, rule, source, subject };
    const missingRequirement = yield* Schema.decodeUnknownEffect(GatewayRegisteredWorkloadSubjectSchema)({
      ...workerFrame,
      legalEntityId: company,
    });
    const missingCompany = yield* Schema.decodeUnknownEffect(GatewayRegisteredWorkloadSubjectSchema)({
      ...workerFrame,
      operationRequirementKey: requirement,
    });
    const changedRequirement = yield* Schema.decodeUnknownEffect(GatewayRegisteredWorkloadSubjectSchema)({
      ...workerFrame,
      legalEntityId: company,
      operationRequirementKey: 'integration.symmy.requirement.admission.party.registry.api.organization-record-facts',
    });
    const changedWorker = yield* Schema.decodeUnknownEffect(GatewayRegisteredWorkloadSubjectSchema)({
      ...workerFrame,
      legalEntityId: company,
      operationRequirementKey: requirement,
      workerKey: 'integration.symmy.other-worker',
    });
    const changedWorkload = yield* Schema.decodeUnknownEffect(OntosRegisteredWorkloadCallSchema)({
      ...rule,
      workloadKey: 'party.registry.customer-export',
    });
    const changedDeclaration = yield* Schema.decodeUnknownEffect(GatewayRegisteredWorkloadSubjectSchema)({
      ...workerFrame,
      declarationKey: 'party.registry.organization-ico-facts.read',
      legalEntityId: company,
      operationRequirementKey: requirement,
    });
    for (const invalid of [
      { ...input, subject: admission },
      { ...input, subject: missingRequirement },
      { ...input, subject: missingCompany },
      { ...input, subject: changedRequirement },
      { ...input, subject: changedWorker },
      { ...input, subject: changedDeclaration },
      { ...input, binding: { ...binding, sourceAppId: 'privacy' } },
      { ...input, destination: privacy },
      { ...input, rule: { ...rule, schemaVersion: '2' } },
      { ...input, rule: { ...rule, legalEntityScope: 'required' } },
      { ...input, rule: changedWorkload },
    ] satisfies readonly NativeWorkloadInput[]) {
      expect(yield* native.admitWorkload(invalid).pipe(Effect.flip)).toMatchObject({
        code: 'forbidden',
        reason: 'conditional_requirement_refused',
      });
    }
    expect(claimReads).toBe(0);
    // A well-shaped new call still needs the real existing claim, originator and owner checks.
    expect(yield* native.admitWorkload(input).pipe(Effect.flip)).toMatchObject({
      code: 'forbidden',
      reason: 'workload_source_not_admitted',
    });
    expect(claimReads).toBe(1);
    // The new Symmy-only restriction cannot replace Privacy's existing custody rules.
    expect(yield* native.admitWorkload({ ...input, source: privacy }).pipe(Effect.flip)).toMatchObject({
      code: 'forbidden',
      reason: 'workload_source_not_admitted',
    });
    expect(claimReads).toBe(2);
  }).pipe(Effect.scoped),
);
