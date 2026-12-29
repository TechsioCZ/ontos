import { crmRegistration } from '../../vertical.registration.ts';
import { makeTestAccessGateLayers } from '@app/core-runtime/testing/access-gate';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { Effect, Layer, Predicate, Schema } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { expect, it } from 'effect-rstest';
import {
  ActiveApplicationCompositionService,
  ContextAccess,
  agentGrantRelationships,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import type { AgentGrantWritePolicy } from '@app/core-runtime';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { GatewayPrincipalVerifierConfiguration } from '@app/gateway-principal-verifier/server';
import {
  ApplyCommandPayloadSchema,
  ApplyCommandResultSchema,
  CrmCommandSchema,
} from '../../shared/actions/apply-command.ts';
import type { ApplyCommandPayload } from '../../shared/actions/apply-command.ts';
import { applyCommandAction } from '../../src/actions/apply-command.action.ts';
import { assignmentPolicy } from '../../src/services/assignment-policy.ts';
import {
  crmApplyCommandDeclaration,
  crmClientOwnerAssignGroup,
  crmRecordsReadDeclaration,
} from '../../shared/domain/access-declarations.ts';

const principal = {
  authBindingId: '10000000-0000-4000-8000-000000000001',
  authContextRef: 'api-key:crm-command-test',
  authMethod: 'api_key',
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId: '40000000-0000-4000-8000-000000000001',
} as const;
const payload = Schema.decodeUnknownSync(ApplyCommandPayloadSchema)({
  command: { _tag: 'UpdateClient', id: 'client-native-grant', patch: { name: 'Native grant client' } },
  expectedRevision: 0,
});
const request = {
  payload,
  principal,
  registration: applyCommandAction,
  transport: { correlationId: 'crm-command-test', idempotencyKey: 'crm-command-once' },
};

// Only transaction-scoped owner services are bound below. The real preparation still evaluates
// its registered Policy and canonical capability questions before any owner write.
const unused = () => Effect.die('Unexpected production-factory dependency');
const unusedProductionServices = Layer.mergeAll(
  UnrecordedStaffWritersLive,
  Layer.succeed(ActiveApplicationCompositionService, makeActiveApplicationCompositionService(unused())),
  Layer.succeed(ContextAccess, {
    legalEntities: unused,
    modules: unused,
    resources: unused,
    tenants: unused,
  }),
  Layer.succeed(GatewayPrincipalVerifierConfiguration, { configuration: unused() }),
  Layer.succeed(
    HttpServerRequest.HttpServerRequest,
    HttpServerRequest.fromWeb(new Request('https://ontos.test/actions')),
  ),
);
const commandAccess = () =>
  makeTestAccessGateLayers({
    spec: {
      answers: {
        [crmApplyCommandDeclaration.key]: { outcome: 'ALLOWED' },
        [crmClientOwnerAssignGroup.key]: { outcome: 'ALLOWED' },
        [crmRecordsReadDeclaration.key]: { outcome: 'ALLOWED', predicate: { groups: [] } },
      },
    },
  });
const profileActionGrants = (writePolicy: AgentGrantWritePolicy) =>
  agentGrantRelationships({
    actions: [applyCommandAction.descriptor],
    legalEntityId: principal.legalEntityId,
    legalEntityWriteRelations: new Map(),
    modules: [{ access: 'write', moduleId: 'demo.crm' }],
    principalId: principal.principalId,
    template: [],
    tenantId: principal.tenantId,
    writePolicy,
  }).filter((relationship) => relationship.resource?.objectType === 'action_grant');

it.layer(unusedProductionServices)((suite) => {
  suite.effect('executes an API-key principal through the real Action when native execute is allowed', () =>
    Effect.gen(function* apiKeyCommand() {
      const access = yield* Layer.build(commandAccess());
      const calls: { readonly command: ApplyCommandPayload['command']; readonly invocationId: string }[] = [];
      expect(profileActionGrants('direct').map(({ relation }) => relation)).toEqual(['role']);
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        compositionRevision: 'a'.repeat(64),
        ownerRegistration: crmRegistration,
        services: [
          bindActionTestServices(applyCommandAction, {
            apply: (command, expectedRevision, invocationId) =>
              Effect.gen(function* apply() {
                calls.push({ command, invocationId });
                const result = yield* Schema.decodeUnknownEffect(ApplyCommandResultSchema)({
                  entityIds: ['client-native-grant'],
                  revision: expectedRevision + 1,
                }).pipe(Effect.orDie);
                return { ...result, entityIds: [...result.entityIds] };
              }),
            loadAssignmentDirectory: unused,
            loadRecords: unused,
          }),
        ],
      });

      expect(yield* harness.runtime.runAction(request).pipe(Effect.provideContext(access))).toEqual({
        entityIds: ['client-native-grant'],
        revision: 1,
      });
      const snapshot = harness.snapshot();
      expect(calls).toEqual([{ command: payload.command, invocationId: snapshot.invocations[0]?.actionInvocationId }]);
      expect(applyCommandAction.descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
      expect(snapshot.invocations[0]?.principalId).toBe(principal.principalId);
      expect(snapshot.invocations[0]?.status).toBe('succeeded');
      expect(snapshot.transactionCount).toBe(1);
      expect(snapshot.committed).toHaveLength(1);
      expect(snapshot.committed[0]?.allowedPolicies).toContainEqual({
        owningModuleKey: 'demo.crm',
        policyKey: assignmentPolicy.policyKey,
        scope: 'microvertical',
      });
      expect(snapshot.stages).toContain('handler_executed');
    }),
  );

  for (const authMethod of ['api_key', 'session'] as const) {
    suite.effect(`native Action denial blocks an authenticated ${authMethod} principal before owner services`, () =>
      Effect.gen(function* nativeDenial() {
        const access = yield* Layer.build(commandAccess());
        const harness = yield* makeActionTestHarness({
          access: 'denied',
          compositionRevision: 'a'.repeat(64),
          ownerRegistration: crmRegistration,
        });
        const failure = yield* harness.runtime
          .runAction({ ...request, principal: { ...principal, authMethod } })
          .pipe(Effect.provideContext(access), Effect.flip);
        const snapshot = harness.snapshot();

        expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
        expect(snapshot.permissionDenials).toHaveLength(1);
        expect(snapshot.invocations[0]?.status).toBe('rejected');
        expect(snapshot.transactionCount).toBe(0);
        expect(snapshot.committed).toHaveLength(0);
        expect(snapshot.stages).not.toContain('handler_executed');
      }),
    );
  }

  suite.effect('a proposal-only approval profile cannot execute CRM commands with an API key', () =>
    Effect.gen(function* approvalProfile() {
      const access = yield* Layer.build(commandAccess());
      // The actual profile materializer grants propose only, never execute. The harness scripts
      // the native execute denial; this unit test does not evaluate the SpiceDB schema itself.
      expect(profileActionGrants('approval').map(({ relation }) => relation)).toEqual(['proposer_role']);
      const harness = yield* makeActionTestHarness({
        access: 'denied',
        compositionRevision: 'a'.repeat(64),
        ownerRegistration: crmRegistration,
      });
      const failure = yield* harness.runtime.runAction(request).pipe(Effect.provideContext(access), Effect.flip);
      const snapshot = harness.snapshot();

      expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
      expect(snapshot.transactionCount).toBe(0);
      expect(snapshot.committed).toHaveLength(0);
      expect(snapshot.stages).not.toContain('handler_executed');
    }),
  );

  suite.effect.each([
    { _tag: 'CreateClient', kind: 'organization', name: 'Firma' },
    { _tag: 'CreateClient', kind: 'organization', name: 'Firma', ownerSalespersonId: 'target' },
  ] as const)('fails closed before owner writes for an unverified explicit or actor-default assignment %j', (command) =>
    Effect.gen(function* unavailableAssignment() {
      const access = yield* Layer.build(commandAccess());
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        compositionRevision: 'a'.repeat(64),
        ownerRegistration: crmRegistration,
      });
      const failure = yield* harness.runtime
        .runAction({
          ...request,
          payload: { ...payload, command: yield* Schema.decodeUnknownEffect(CrmCommandSchema)(command) },
        })
        .pipe(Effect.provideContext(access), Effect.flip);
      expect(Predicate.isTagged(failure, 'ActionPolicyDenied')).toBe(true);
      expect(harness.snapshot().policyDenials).toHaveLength(1);
      expect(harness.snapshot().policyDenials[0]).toMatchObject({
        actionKey: applyCommandAction.descriptor.actionKey,
        policy: { owningModuleKey: 'demo.crm', policyKey: assignmentPolicy.policyKey, scope: 'microvertical' },
        reasonCode: 'assignment_unavailable',
      });
      expect(harness.snapshot().transactionCount).toBe(0);
      expect(harness.snapshot().stages).not.toContain('handler_executed');
    }),
  );
});
