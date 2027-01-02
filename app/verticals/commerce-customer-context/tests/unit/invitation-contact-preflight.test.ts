import {
  defineTenantModuleEntrypoint,
  loadCheckedActiveApplicationComposition,
  OntosOperationContractSchema,
  PrincipalEligibility,
  trustVerifiedGatewayPrincipalContext,
  unavailablePrincipalEligibility,
} from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { AccessPortalProjection } from '@app/core-runtime/access/portal';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { getActionHandler } from '@app/core-runtime/testing/actions';
import {
  makeModuleContractFixture,
  makeOwnerApplicationCompositionFixture,
} from '@app/core-runtime/testing/module-contract';
import { NodeCrypto } from '@effect/platform-node';
import { Clock, Cause, ConfigProvider, DateTime, Effect, Exit, Layer, Match, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import type { ActionOwnerTransaction } from '../../../../packages/core-runtime/src/actions/context.ts';
import {
  getActionServiceFactory,
  getActionServicePreflight,
} from '../../../../packages/core-runtime/src/actions/definition.ts';
import {
  installOperationalScopeFromTransactionService,
  OperationalScopeTransaction,
} from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  insideDatabaseTransaction,
  OpenDatabaseTransaction,
} from '../../../../packages/core-runtime/src/db/transaction-io-guard.ts';
import { withModuleOperationExecution } from '../../../../packages/core-runtime/src/modules/module-operation-execution.ts';
import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';
import { CounterpartyInvitationProofSealer } from '../../shared/domain/access-port.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { B2B_APPROVAL_PERMISSIONS } from '../../shared/domain/b2b-registration-approval.ts';
import { approveB2bRegistrationAction as approve } from '../../src/actions/approve-b2b-registration.action.ts';
import { createCounterpartyAccessInvitationAction as create } from '../../src/actions/create-counterparty-access-invitation.action.ts';
import { resendCounterpartyAccessInvitationAction as resend } from '../../src/actions/resend-counterparty-access-invitation.action.ts';
import { commerceAuthSha256Live } from '../../src/portal-auth/sha256.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '20000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000002';
const principalId = '20000000-0000-4000-8000-000000000003';
const actionInvocationId = '20000000-0000-4000-8000-000000000004';
const contactPointId = '20000000-0000-4000-8000-000000000005';
const now = '2026-12-10T00:00:00.000Z';
const end = '2026-12-10T00:00:05.000Z';
const millis = (instant: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(instant));
const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: '20000000-0000-4000-8000-000000000006',
  resourceType: 'party.registry.counterparty',
  tenantId,
} as const;
const invitationRef = {
  moduleId: 'commerce.customer-context',
  resourceId: '20000000-0000-4000-8000-000000000007',
  resourceType: 'commerce.customer-context.counterparty-access-invitation',
  tenantId,
} as const;
const scope = { kind: 'counterparty' } as const;
const createPayload = {
  counterpartyRef,
  deliveryMethod: 'VERIFIED_CONTACT_POINT',
  deliveryReference: `${contactPointId}:2`,
  expiresAt: '2026-12-11T00:00:00.000Z',
  intendedPermissions: ['counterparty.purchase.prepare'],
  reason: 'Invite buyer',
  scope,
} as const;
const approvePayload = {
  counterpartyRef,
  deliveryReference: `${contactPointId}:2`,
  requestReference: 'b2b-request-1',
} as const;
const resendPayload = { counterpartyRef, expectedRevision: 1, invitationRef, scope } as const;
const grant = {
  counterparty_resource_id: counterpartyRef.resourceId,
  grant_id: 'grant-1',
  granted_at: now,
  granted_by: principalId,
  permission_code: 'counterparty.access.manage',
  principal_id: principalId,
  reason: null,
  revision: 1,
  revoked_at: null,
  revoked_by: null,
  state: 'ACTIVE',
  storefront_resource_id: null,
};
const invitation = {
  claimed_at: null,
  claimed_by_principal_id: null,
  counterparty_resource_id: counterpartyRef.resourceId,
  created_at: now,
  delivery_method: createPayload.deliveryMethod,
  delivery_reference: `${contactPointId}:2`,
  expires_at: createPayload.expiresAt,
  grant_progress: [],
  invitation_id: invitationRef.resourceId,
  invited_by: principalId,
  reason: createPayload.reason,
  requested_permission_codes: createPayload.intendedPermissions,
  revision: 1,
  state: 'PENDING',
  storefront_resource_id: null,
};
const contactPointRef = {
  moduleId: 'party.registry',
  resourceId: contactPointId,
  resourceType: 'party.registry.party-contact-point',
  tenantId,
};
const partyRef = {
  moduleId: 'party.registry',
  resourceId: '20000000-0000-4000-8000-000000000008',
  resourceType: 'party.registry.party',
  tenantId,
};
const detail = {
  contactPointRef,
  current: true,
  end: null,
  partyRef,
  privacyClassification: 'PERSONAL',
  provenance: { authoritative: false, method: 'MANUAL_CONFIRMATION', source: 'USER_ASSERTION' },
  recordedAt: now,
  revision: 2,
  state: 'ACTIVE',
  storedPartyRef: partyRef,
  validFrom: now,
  validTo: end,
  value: { displayValue: 'buyer@example.test', lookupValue: 'buyer@example.test', preferred: false, type: 'EMAIL' },
};
const tied = { current: true, outcome: 'TIED', revision: 2, state: 'ACTIVE', type: 'EMAIL' };
const dependencies = Layer.mergeAll(
  Layer.effectDiscard(TestClock.setTime(millis(now))),
  NodeCrypto.layer,
  commerceAuthSha256Live,
  Layer.succeed(PrincipalEligibility, unavailablePrincipalEligibility()),
  Layer.succeed(AccessPortalProjection, { project: () => Effect.die('Projection belongs to post-attempt') }),
  Layer.succeed(CounterpartyInvitationProofSealer, {
    open: () => Effect.die('No proof is opened'),
    seal: () => Effect.succeed('test-sealed'),
  }),
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({ ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api' }),
  ),
);
// Only the two public Party Read contracts participate; the caller's requirements come from its real registration.
const party = makeModuleContractFixture({ appId: 'party-registry', moduleId: 'party.registry' });
const partyRead = (name: string, operationKey: string) =>
  Schema.decodeUnknownSync(OntosOperationContractSchema)({
    apiKey: `party.registry.${name}`,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: `party.registry.api.${name}`,
      moduleKey: 'party.registry',
      role: 'api',
    }),
    operationKey,
    schemaVersion: '1',
  });
const composition = makeOwnerApplicationCompositionFixture({
  additionalOwners: [
    {
      appId: party.deployment.appId,
      descriptors: {
        actions: [],
        moduleId: party.manifest.module.id,
        operationContracts: [
          partyRead('party-contact-point-detail', 'partyContactPointDetail.execute'),
          partyRead('contact-point-counterparty-link', 'contactPointCounterpartyLink.execute'),
        ],
        outboxSubscriptions: [],
        shellContributions: party.manifest.publicSurface.shellContributions,
      },
    },
  ],
  appId: 'commerce-customer-context',
  ownerRegistration: commerceCustomerContextRegistration,
});
const unexpectedCrud = (): never => {
  throw new Error('Invitations must use scoped routines');
};

const scenario = Effect.fn('InvitationTest.scenario')(function* scenario(
  registration: typeof approve | typeof create | typeof resend,
  inviter: 'staff' | 'portal' = 'staff',
) {
  const { applicationComposition } = yield* composition;
  const { catalog, snapshot } = yield* loadCheckedActiveApplicationComposition(applicationComposition);
  const { revision: compositionRevision } = snapshot.composition;
  const verified = trustVerifiedGatewayPrincipalContext(
    {
      authBindingId: '20000000-0000-4000-8000-000000000009',
      authContextRef: 'better-auth-session:invitation-test',
      authenticationNamespaceId:
        inviter === 'portal' ? COMMERCE_AUTHENTICATION_NAMESPACE_ID : STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'session' as const,
      correlationId: 'invitation-test',
      legalEntityId,
      principalId,
      tenantId,
    },
    compositionRevision,
    { assertion: Redacted.make('test-only-source-assertion'), audience: 'commerce-customer-context' },
  );
  const calls: string[] = [];
  const questions: unknown[] = [];
  const rules: unknown[] = [];
  const state = {
    allowed: true,
    answer: inviter === 'portal' || registration === approve ? tied : detail,
    created: 'CREATED',
    grantRevision: 1,
    outcome: 'RESENT',
    row: { ...invitation },
  };
  const invoke: ScopedTransactionExecutor['invoke'] = (routine, values) =>
    Effect.gen(function* invokeOwner() {
      expect(Option.isSome(yield* OpenDatabaseTransaction)).toBe(true);
      calls.push(routine.name);
      const rows = Match.value(routine.name).pipe(
        Match.when('list_access_grants', () => {
          expect(values).toEqual([counterpartyRef.resourceId, principalId]);
          return state.allowed ? [{ ...grant, revision: state.grantRevision }] : [];
        }),
        Match.when('read_access_invitation', () => {
          expect(values).toEqual([invitationRef.resourceId, counterpartyRef.resourceId, null]);
          return [state.row];
        }),
        Match.when('create_access_invitation', () => [{ ...state.row, operation_outcome: state.created }]),
        Match.when('mutate_access_invitation', () => {
          expect(values.slice(0, 7)).toEqual([
            invitationRef.resourceId,
            counterpartyRef.resourceId,
            null,
            1,
            'RESEND',
            principalId,
            actionInvocationId,
          ]);
          return [{ ...state.row, mutation_id: null, operation_outcome: state.outcome, revision: 2 }];
        }),
        Match.when('register_invitation_claim_proof', () => [
          { operation_outcome: 'REGISTERED', proof_reference: values.at(9) },
        ]),
        Match.when('stage_invitation_claim_proof_delivery', () => {
          rules.push(values.at(5));
          return [{ issued_at: now, operation_outcome: 'STAGED', proof_reference: values.at(1) }];
        }),
        Match.when('read_invitation_claim_redemptions', () => []),
        Match.when('record_invitation_communication_outcome', () => [{ operation_outcome: 'RECORDED' }]),
        Match.orElse((name) => {
          throw new Error(`Unexpected routine ${name}`);
        }),
      );
      return yield* Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(rows).pipe(Effect.orDie);
    });
  const executor = installOperationalScopeFromTransactionService(verified).pipe(
    Effect.provideService(OperationalScopeTransaction, {
      delete: unexpectedCrud,
      insert: unexpectedCrud,
      install: () => Effect.succeed('session_setting' as const),
      scopedRoutineInvoker: () => ({ invoke }),
      select: unexpectedCrud,
      update: unexpectedCrud,
      verify: Effect.succeed(Option.some({ legal_entity_id: legalEntityId, tenant_id: tenantId })),
    }),
  );
  const mark = insideDatabaseTransaction(registration.descriptor.actionKey);
  const transaction: ActionOwnerTransaction = (operation) => executor.pipe(Effect.flatMap(operation), mark);
  const context = {
    actionInvocationId,
    compositionRevision,
    evaluatePolicy: () => Effect.die('No Policy'),
    scope: verified,
    transaction,
  };
  const fakeFetch: typeof fetch = (target, init) => {
    const request = new Request(target, init);
    const { pathname } = new URL(request.url);
    calls.push(pathname);
    if (pathname === '/shell-super-app-api/auth/delegated/gateway-context') {
      return Promise.resolve(
        Response.json({
          apiBaseUrl: '/party-registry-api',
          compositionRevision,
          expiresAt: millis(now) / 1000 + 30,
          token: 'test-only-issued',
        }),
      );
    }
    return request.json().then((body) => {
      questions.push(body);
      return Response.json(state.answer);
    });
  };
  const prepare = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    withModuleOperationExecution(
      {
        loadCatalog: Effect.succeed(catalog),
        ownerRegistration: commerceCustomerContextRegistration,
        phase: 'execution',
        registration,
        revision: compositionRevision,
        scope: verified,
      },
      effect,
    );
  const withFetch = Effect.provideService(FetchHttpClient.Fetch, fakeFetch);
  const prepareCreate = getActionServicePreflight(create);
  const prepareResend = getActionServicePreflight(resend);
  const prepareApprove = getActionServicePreflight(approve);
  if (prepareCreate === undefined || prepareResend === undefined || prepareApprove === undefined) {
    throw new Error('Every invitation Action must register service preparation');
  }
  const createEffect = prepare(prepareCreate(createPayload, context));
  return {
    approve: prepare(prepareApprove(approvePayload, context)).pipe(withFetch),
    calls,
    context,
    create: createEffect.pipe(withFetch),
    createWith: (payload: Parameters<typeof prepareCreate>[0]) =>
      prepare(prepareCreate(payload, context)).pipe(withFetch),
    guarded: createEffect.pipe(mark, withFetch),
    questions,
    resend: prepare(prepareResend(resendPayload, context)).pipe(withFetch),
    rules,
    state,
    verified,
  };
});

const delegate = '/shell-super-app-api/auth/delegated/gateway-context';
const read = '/party-registry-api/reads/party-contact-point-detail';
const link = '/party-registry-api/reads/contact-point-counterparty-link';

const runResend = Effect.fn('InvitationTest.runResend')(function* runResend(
  test: Effect.Success<ReturnType<typeof scenario>>,
  change?: () => void,
) {
  const factory = yield* test.resend;
  change?.();
  const collector = createActionCollector(
    resend.descriptor.domainEvents,
    'commerce.customer-context',
    resend.descriptor.accessEvidencePolicy,
    resend.descriptor.auditEvidenceSchema,
    test.context.compositionRevision,
  );
  const result = yield* test.context.transaction((tx) =>
    Effect.gen(function* commit() {
      const services = yield* factory(tx, test.verified, test.context.compositionRevision);
      return yield* getActionHandler(resend)(resendPayload, { ...test.context, ...collector, services });
    }),
  );
  return { material: collector.snapshot(), result };
});

const runCreate = Effect.fn('InvitationTest.runCreate')(function* runCreate(
  test: Effect.Success<ReturnType<typeof scenario>>,
  factory: Effect.Success<ReturnType<typeof test.createWith>>,
  payload: Parameters<typeof test.createWith>[0],
) {
  const collector = createActionCollector(
    create.descriptor.domainEvents,
    'commerce.customer-context',
    create.descriptor.accessEvidencePolicy,
    create.descriptor.auditEvidenceSchema,
    test.context.compositionRevision,
  );
  const result = yield* test.context.transaction((tx) =>
    Effect.gen(function* commit() {
      const services = yield* factory(tx, test.verified, test.context.compositionRevision);
      return yield* getActionHandler(create)(payload, { ...test.context, ...collector, services });
    }),
  );
  return { material: collector.snapshot(), result };
});

const runApprove = Effect.fn('InvitationTest.runApprove')(function* runApprove(
  test: Effect.Success<ReturnType<typeof scenario>>,
) {
  const factory = yield* test.approve;
  const collector = createActionCollector(
    approve.descriptor.domainEvents,
    'commerce.customer-context',
    approve.descriptor.accessEvidencePolicy,
    approve.descriptor.auditEvidenceSchema,
    test.context.compositionRevision,
  );
  const result = yield* test.context.transaction((tx) =>
    Effect.gen(function* commit() {
      const services = yield* factory(tx, test.verified, test.context.compositionRevision);
      return yield* getActionHandler(approve)(approvePayload, { ...test.context, ...collector, services });
    }),
  );
  return { material: collector.snapshot(), result };
});

const { expiresAt: _chosenEnd, ...openEndedPayload } = createPayload;

const prepareInvitationTest = holdTestModuleCredentials({
  'commerce-customer-context': 'test-only-customer-context-module-key',
});

it.layer(dependencies)((suite) => {
  suite.effect.each([
    ['a chosen end', createPayload],
    ['the owner lifetime', openEndedPayload],
  ] as const)(
    'prepares the staff Read between transactions and stages only its exact Create proof under the guard, with %s',
    ([, payload]) =>
      Effect.gen(function* staffCreate() {
        yield* prepareInvitationTest;
        const test = yield* scenario(create);
        const factory = yield* test.createWith(payload);
        expect(test.calls).toEqual(['list_access_grants', delegate, read]);
        expect(test.questions).toEqual([{ contactPointRef }]);
        const { material, result } = yield* runCreate(test, factory, payload);
        expect(result).toMatchObject({ outcome: 'CREATED' });
        expect(test.rules).toEqual(['PARTY_READ']);
        expect(test.calls.slice(3)).toEqual([
          'list_access_grants',
          'create_access_invitation',
          'register_invitation_claim_proof',
          'stage_invitation_claim_proof_delivery',
        ]);
        expect(material.outboxMessages).toHaveLength(2);
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect(
    'uses the stored binding and the resending portal actor, checks it again under SQL and rotates only once',
    () =>
      Effect.gen(function* portalResend() {
        yield* prepareInvitationTest;
        const test = yield* scenario(resend, 'portal');
        test.state.row.invited_by = '20000000-0000-4000-8000-000000000010';
        const { material, result } = yield* runResend(test);
        expect(test.calls.slice(0, 4)).toEqual(['list_access_grants', 'read_access_invitation', delegate, link]);
        expect(test.questions).toEqual([{ contactPointRef, counterpartyRef }]);
        expect(result).toMatchObject({ invitation: { revision: 2 }, outcome: 'RESENT' });
        expect(test.rules).toEqual(['COMPANY_TIE']);
        expect(test.calls.slice(4)).toEqual([
          'list_access_grants',
          'read_access_invitation',
          'mutate_access_invitation',
          'register_invitation_claim_proof',
          'stage_invitation_claim_proof_delivery',
          'read_invitation_claim_redemptions',
        ]);
        expect(material.outboxMessages).toHaveLength(2);
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect('a B2B approval invites the applicant of a company its approver holds no right on', () =>
    Effect.gen(function* approval() {
      yield* prepareInvitationTest;
      const test = yield* scenario(approve);
      test.state.allowed = false;
      Object.assign(test.state.row, {
        reason: 'Schválení B2B registrace, žádost b2b-request-1',
        requested_permission_codes: B2B_APPROVAL_PERMISSIONS,
      });
      const { material, result } = yield* runApprove(test);
      expect(result).toMatchObject({
        invitation: { intendedPermissions: B2B_APPROVAL_PERMISSIONS },
        outcome: 'CREATED',
      });
      // no grant is asked or written: the contact is tied to the company first, then the one invitation is stored
      expect(test.calls).toEqual([
        delegate,
        link,
        'create_access_invitation',
        'register_invitation_claim_proof',
        'stage_invitation_claim_proof_delivery',
      ]);
      expect(test.questions).toEqual([{ contactPointRef, counterpartyRef }]);
      expect(test.rules).toEqual(['B2B_APPROVAL']);
      expect(material.outboxMessages).toHaveLength(2);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('a B2B approval reuses only a pending invitation that still gives the approved buyer access', () =>
    Effect.gen(function* pendingInvitation() {
      yield* prepareInvitationTest;
      const buyer = { requested_permission_codes: [...B2B_APPROVAL_PERMISSIONS, 'counterparty.cart.read'] };
      for (const [row, reused] of [
        [buyer, true],
        [{ requested_permission_codes: ['counterparty.profile.read'] }, false],
        [{ ...buyer, storefront_resource_id: 'shop' }, false],
        [{ ...buyer, expires_at: now }, false],
        [{ ...buyer, delivery_method: 'APPROVED_RECIPIENT_DISCOVERY' }, false],
      ] as const) {
        const test = yield* scenario(approve);
        test.state.created = 'ALREADY_PENDING';
        Object.assign(test.state.row, row);
        const exit = yield* runApprove(test).pipe(Effect.result);
        expect(exit).toMatchObject(
          reused
            ? { success: { result: { outcome: 'ALREADY_PENDING' } } }
            : { failure: { code: 'invitation_revision_conflict' } },
        );
        expect(test.rules).toEqual([]);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it('only a granted cell admits the B2B approval, never ownership or company administration', () => {
    expect(approve.descriptor.accessDeclaration).toMatchObject({ kind: 'action', risk: 'critical' });
  });

  suite.effect('a B2B approval is refused for a contact of another company and for anybody but the staff', () =>
    Effect.gen(function* refusedApproval() {
      yield* prepareInvitationTest;
      const untied = yield* scenario(approve);
      Object.assign(untied.state, { answer: { outcome: 'NOT_TIED' } });
      expect(yield* untied.approve.pipe(Effect.flip)).toMatchObject({ code: 'invitation_invalid' });
      const customer = yield* scenario(approve, 'portal');
      expect(yield* customer.approve.pipe(Effect.flip)).toMatchObject({ code: 'inviter_authority_denied' });
      expect(customer.calls).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('the same delegated call still dies if preparation is moved under the transaction guard', () =>
    Effect.gen(function* guarded() {
      yield* prepareInvitationTest;
      const test = yield* scenario(create);
      const exit = yield* test.guarded.pipe(Effect.exit);
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain('IoInsideDatabaseTransaction');
      expect(test.calls).toEqual(['list_access_grants']);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect(
    'never asks Party or reads a binding without the scoped owner grant; no factory fallback bypasses preparation',
    () =>
      Effect.gen(function* noAuthority() {
        yield* prepareInvitationTest;
        const test = yield* scenario(resend);
        test.state.allowed = false;
        const denied = yield* test.resend;
        test.state.allowed = true;
        for (const factory of [denied, getActionServiceFactory(resend)]) {
          const failure = yield* test.context
            .transaction((tx) => factory(tx, test.verified, test.context.compositionRevision))
            .pipe(Effect.flip);
          expect(failure).toMatchObject({ code: 'operation_context_unavailable' });
        }
        expect(test.calls).toEqual(['list_access_grants']);
        const otherStore = yield* scenario(create);
        expect(
          yield* otherStore
            .createWith({ ...createPayload, scope: { kind: 'storefront', storefrontKey: 'not-trusted' } })
            .pipe(Effect.flip),
        ).toMatchObject({ code: 'counterparty_scope_mismatch' });
        expect(otherStore.calls).toEqual([]);
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect('a changed Party revision or the other Action’s operation lease cannot authorize issuance', () =>
    Effect.gen(function* refused() {
      yield* prepareInvitationTest;
      const portal = yield* scenario(create, 'portal');
      portal.state.answer = { ...tied, revision: 3 };
      expect(yield* portal.create.pipe(Effect.flip)).toMatchObject({ code: 'invitation_invalid' });
      expect(portal.calls).toEqual(['list_access_grants', delegate, link]);
      const wrongAction = yield* scenario(create);
      expect(yield* wrongAction.resend.pipe(Effect.flip)).toMatchObject({ code: 'counterparty_access_unavailable' });
      expect(wrongAction.calls).toEqual(['list_access_grants', 'read_access_invitation']);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('rejects a changed company, composition, or grant revision before binding a write', () =>
    Effect.gen(function* rebound() {
      yield* prepareInvitationTest;
      const test = yield* scenario(create);
      const factory = yield* test.create;
      const { verified } = test;
      yield* test.context.transaction((tx) =>
        Effect.gen(function* bind() {
          for (const attempt of [
            factory(tx, { ...verified, legalEntityId: actionInvocationId }, test.context.compositionRevision),
            factory(tx, verified, 'd'.repeat(64)),
            factory(
              { ...tx, scope: { legalEntityId: actionInvocationId, tenantId } },
              verified,
              test.context.compositionRevision,
            ),
          ]) {
            expect(yield* Effect.flip(attempt)).toMatchObject({ code: 'operation_context_unavailable' });
          }
          test.state.grantRevision += 1;
          expect(yield* Effect.flip(factory(tx, verified, test.context.compositionRevision))).toMatchObject({
            code: 'operation_context_unavailable',
          });
        }),
      );
      expect(test.calls).toEqual(['list_access_grants', delegate, read, 'list_access_grants']);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('binds the whole Create command and refuses a contact that ended while waiting for the owner lock', () =>
    Effect.gen(function* staleCommand() {
      yield* prepareInvitationTest;
      const test = yield* scenario(create);
      const factory = yield* test.create;
      const afterExpiry = yield* TestClock.make();
      yield* afterExpiry.setTime(millis(end));
      const command = {
        ...createPayload,
        actionInvocationId,
        actor: { principalId, tenantId },
        contactRule: 'PARTY_READ',
        legalEntityId,
      } as const;
      yield* test.context.transaction((tx) =>
        Effect.gen(function* changed() {
          const services = yield* factory(tx, test.verified, test.context.compositionRevision);
          for (const candidate of [
            { ...command, actionInvocationId: principalId },
            { ...command, actor: { principalId: actionInvocationId, tenantId } },
            { ...command, contactRule: 'COMPANY_TIE' },
            { ...command, intendedPermissions: ['counterparty.access.manage'] },
            { ...command, deliveryReference: 'not-messageable' },
            { ...command, reason: 'Different purpose' },
          ] as const) {
            expect(yield* services.create(candidate).pipe(Effect.flip)).toMatchObject({
              code: 'counterparty_access_unavailable',
            });
          }
          expect(
            yield* services.create(command).pipe(Effect.provideService(Clock.Clock, afterExpiry), Effect.flip),
          ).toMatchObject({ code: 'invitation_invalid' });
        }),
      );
      expect(test.calls).not.toContain('create_access_invitation');
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses a changed stored contact even at the same invitation revision, before rotation', () =>
    Effect.gen(function* changedContact() {
      yield* prepareInvitationTest;
      const test = yield* scenario(resend);
      const failure = yield* runResend(test, () => {
        test.state.row.delivery_reference = `${contactPointId}:3`;
      }).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: 'invitation_revision_conflict' });
      expect(test.calls).toEqual([
        'list_access_grants',
        'read_access_invitation',
        delegate,
        read,
        'list_access_grants',
        'read_access_invitation',
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect(
    'leaves stale revisions to the SQL replay/CAS decision without asking Party or staging another proof',
    () =>
      Effect.gen(function* replay() {
        yield* prepareInvitationTest;
        const test = yield* scenario(resend);
        test.state.row.revision = 2;
        test.state.outcome = 'ALREADY_SENT';
        const replayed = yield* runResend(test);
        expect(replayed.result).toMatchObject({ outcome: 'ALREADY_SENT' });
        expect(replayed.material.outboxMessages).toHaveLength(0);
        test.state.outcome = 'REVISION_CONFLICT';
        expect(yield* runResend(test).pipe(Effect.flip)).toMatchObject({ code: 'invitation_revision_conflict' });
        expect(test.calls).not.toContain(delegate);
        expect(test.rules).toEqual([]);
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect('a non-messageable stored binding rotates but records only the message stop', () =>
    Effect.gen(function* noMessage() {
      yield* prepareInvitationTest;
      const test = yield* scenario(resend);
      test.state.row.delivery_reference = 'legacy-binding';
      const resent = yield* runResend(test);
      expect(resent.result).toMatchObject({ outcome: 'RESENT' });
      expect(test.calls).not.toContain(delegate);
      expect(test.calls.at(-1)).toBe('record_invitation_communication_outcome');
      expect(resent.material.outboxMessages.map(({ message }) => message.topic)).toEqual([
        'commerce.customer-context.counterparty-access-invitation-resent.v1',
      ]);
    }).pipe(withStandInDatabaseClock),
  );
});
