import { NodeServices } from '@effect/platform-node';
import { Context, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import {
  ActionMandateDispatcher,
  makeOwnerActionApprovalsLive,
  OwnerActionApprovalError,
  OwnerActionApprovals,
} from '@app/core-runtime/access/approvals/owner-runtime';
import { OwnerActionApprovalRequestSchema } from '@app/core-runtime/access/approvals/owner-api';
import { AccessIntent } from '../../src/access/decision/authority.ts';
import { DecisionCheck } from '../../src/access/decision/engine.ts';
import { AccessPrincipalKindSource } from '../../src/access/enforcement/actor.ts';
import { AccessDecisionLog } from '../../src/access/enforcement/decision-log.ts';
import { LegalEntityCandidates } from '../../src/access/enforcement/legal-entities.ts';
import { AccessDecisionLive } from '../../src/access/enforcement/service.ts';
import { AccessScopeIdSchema, CommandDigestSchema, ModuleKeySchema, ProposalIdSchema } from '../../src/access/ids.ts';
import { GatewayAssertionReplayError } from '../../src/auth/gateway-assertion-redemption.ts';
import {
  trustRepeatableReadPrincipalContext,
  trustStorefrontSearchReadPrincipalContext,
  trustVerifiedGatewayPrincipalContext,
} from '../../src/auth/system-principal-context-provenance.ts';
import type { GatewayReadLease } from '../../src/auth/system-principal-context-provenance.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../src/db/database-identities.ts';
import { ActiveApplicationCompositionService } from '../../src/modules/active-application-composition.ts';
import { OperationalScopeResolver } from '../../src/operations/context.ts';
import { inertAccessEnforcementPorts } from '../../src/testing/access-gate.ts';
import { actionFor, ownerKey, principal, readFor } from '../support/action-command-v2.ts';
import { makeTestOperationOwner } from '../support/action-runtime-options.ts';
import { makeTestDatabase } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

const build = Effect.gen(function* publicNativeComposition() {
  let statements = 0;
  let scopeResolutions = 0;
  const executor = yield* makeTestDatabase(() => {
    statements += 1;
    return Effect.die('These pre-admission refusals must not acquire a SQL lease');
  });
  const read = readFor();
  const action = actionFor(read);
  const owner = makeTestOperationOwner({ actions: [action], moduleId: ownerKey, reads: [read] });
  const ports = inertAccessEnforcementPorts();
  const gate = AccessDecisionLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(AccessIntent, ports.intent),
        Layer.succeed(DecisionCheck, ports.check),
        Layer.succeed(AccessPrincipalKindSource, ports.principalKinds),
        Layer.succeed(AccessDecisionLog, ports.decisionLog),
        Layer.succeed(LegalEntityCandidates, ports.candidates),
      ),
    ),
  );
  const provider = makeOwnerActionApprovalsLive(owner.expectedDeployment, owner.ownerRegistration).pipe(
    Layer.provide(gate),
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        SecureRandom.layerWebCrypto,
        Layer.succeed(CoreDatabase, { executor }),
        Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
        Layer.succeed(ActiveApplicationCompositionService, owner.applicationComposition),
        Layer.succeed(OperationalScopeResolver, {
          resolve: () => {
            scopeResolutions += 1;
            return Effect.die('An unsealed or foreign-owner request must stop before scope resolution');
          },
        }),
      ),
    ),
  );
  const context = yield* Layer.build(provider);
  // Both services must be available before admission, without a lease or scope lookup.
  expect(Context.get(context, ActionMandateDispatcher)).toBeDefined();
  const request = yield* Schema.decodeUnknownEffect(OwnerActionApprovalRequestSchema)({
    compositionRevision: 'a'.repeat(64),
    expectedCommandDigest: CommandDigestSchema.make('b'.repeat(64)),
    expectedOwner: { deployment: owner.expectedDeployment, moduleKey: ModuleKeySchema.make(ownerKey) },
    expectedStatus: 'pending',
    proposalId: ProposalIdSchema.make('00000000-0000-4000-8000-000000000010'),
    scopeId: AccessScopeIdSchema.make('00000000-0000-4000-8000-000000000011'),
  });
  return {
    approvals: Context.get(context, OwnerActionApprovals),
    request,
    scopeResolutions: () => scopeResolutions,
    statements: () => statements,
  };
});

it.effect(
  'inspection and approval reject unredeemed principals and foreign releases before scope resolution or SQL',
  () =>
    Effect.gen(function* preAdmissionRefusals() {
      const { approvals, request, scopeResolutions, statements } = yield* build;
      const sealed = trustVerifiedGatewayPrincipalContext(principal, request.compositionRevision);
      const { expectedOwner } = request;
      for (const [candidate, command, code] of [
        [principal, request, 'authentication_required'],
        [{ ...sealed }, request, 'authentication_required'],
        [sealed, { ...request, compositionRevision: 'c'.repeat(64) }, 'authentication_required'],
        [
          sealed,
          { ...request, expectedOwner: { ...expectedOwner, moduleKey: ModuleKeySchema.make('demo.other') } },
          'approval_refused',
        ],
        [
          sealed,
          {
            ...request,
            expectedOwner: {
              ...expectedOwner,
              deployment: { ...expectedOwner.deployment, buildMarker: 'other-release' },
            },
          },
          'approval_refused',
        ],
      ] as const) {
        const input = {
          principal: candidate,
          request: command,
          requestHeaders: { 'x-correlation-id': 'public-owner-runtime' },
        };
        const inspection = yield* Effect.flip(approvals.inspect(input));
        const approval = yield* Effect.flip(approvals.approve(input));
        for (const refusal of [inspection, approval]) {
          expect(Schema.is(OwnerActionApprovalError)(refusal)).toBe(true);
          expect(refusal.code).toBe(code);
        }
      }
      expect(statements()).toBe(0);
      expect(scopeResolutions()).toBe(0);
    }),
);

it.effect('inspection and approval refuse an assertion only a read may present, ended or still usable', () =>
  Effect.gen(function* readAssertionRefusals() {
    const { approvals, request, scopeResolutions, statements } = yield* build;
    const delegated = trustVerifiedGatewayPrincipalContext(principal, request.compositionRevision, undefined, {
      appId: 'demo-caller',
      buildMarker: 'demo-caller@1',
      principalId: '10000000-0000-4000-8000-000000000002',
    });
    const ended: GatewayReadLease = {
      admit: () => Effect.fail(new GatewayAssertionReplayError({ reason: 'The assertion has ended' })),
      admitted: Effect.succeed(false),
    };
    const usable: GatewayReadLease = { admit: () => Effect.void, admitted: Effect.succeed(true) };
    for (const candidate of [
      trustRepeatableReadPrincipalContext(delegated, ended),
      trustRepeatableReadPrincipalContext(delegated, usable),
      trustStorefrontSearchReadPrincipalContext(delegated, { expiresAtEpochSeconds: 1, jti: 'ended' }, ended),
    ]) {
      const input = {
        principal: candidate,
        request,
        requestHeaders: { 'x-correlation-id': 'public-owner-runtime' },
      };
      expect((yield* Effect.flip(approvals.inspect(input))).code).toBe('authentication_required');
      expect((yield* Effect.flip(approvals.approve(input))).code).toBe('authentication_required');
    }
    expect(statements()).toBe(0);
    expect(scopeResolutions()).toBe(0);
  }),
);
