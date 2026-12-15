import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { issueGatewayContext } from '@app/shared-contracts';
import { SwitchLegalEntityResponseSchema } from '@app/shell-super-app/api';
import { ManageSymmyRoutesPayloadSchema } from '@app/symmy-integration/actions/manage-symmy-routes';
import { executeManageSymmyRoutesWithAuthorization } from '@app/symmy-integration/api/manage-symmy-routes-action/client';
import { Effect, Redacted, Schema } from 'effect';
import { Cookies, HttpBody, HttpClient } from 'effect/http';
import { assert, expect } from 'effect-rstest';

import { resolveDeadOutboxDelivery } from '../../../packages/core-runtime/src/outbox/dead-delivery-resolution.ts';
import type { makeSymmyC14CustomerFixture } from './symmy-c14-customer-assignment-fixture.mts';
import { customerFixtureUuid } from './symmy-c14-customer-native-authority.mts';
import { customerWorkerKey } from './symmy-c14-customer-rules.mts';

const symmyAppId = 'symmy-integration';
const reason = 'Reconcile the original ERP membership pin';
type CustomerFixture = Effect.Success<ReturnType<typeof makeSymmyC14CustomerFixture>>;
type RouteChange = (typeof ManageSymmyRoutesPayloadSchema.Encoded)['changes'][number];

/** The actual signed-in issuer operates the company routes; the API-key principal only submits work. */
export const makeMembershipOperator = Effect.fn('SymmyMembershipOperator.make')(function* makeOperator(
  fixture: CustomerFixture,
) {
  const { admin, integration, legalEntityId, shell, tenantId } = fixture;
  const symmy = fixture.ownerRuntimes.get(symmyAppId);
  assert.isDefined(symmy);
  const client = yield* HttpClient.HttpClient;
  const session = yield* shell.fixtureHumanSession();
  const baseUrl = `${shell.baseUrl}/shell-super-app-api`;
  const selected = yield* client.post(`${baseUrl}/auth/legal-entity/switch`, {
    body: yield* HttpBody.json({ legalEntityId }),
    headers: { cookie: Redacted.value(session.cookie), origin: session.origin },
  });
  expect(selected.status).toBe(200);
  expect(
    yield* selected.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(SwitchLegalEntityResponseSchema))),
  ).toEqual({
    selectedLegalEntityId: legalEntityId,
  });
  const original = Cookies.fromSetCookie(Redacted.value(session.cookie).split('; '));
  const cookie = Redacted.make(Cookies.toCookieHeader(Cookies.merge(original, selected.cookies)));
  const compositionRevision = fixture.snapshot.composition.revision;
  const manage = Effect.fn('SymmyMembershipOperator.manage')(function* manage(change: RouteChange) {
    const payload = yield* Schema.decodeEffect(ManageSymmyRoutesPayloadSchema)({
      changes: [change],
      integrationPrincipalId: integration.principalId,
      reason,
    });
    const gateway = yield* issueGatewayContext(
      { audience: symmyAppId, compositionRevision, legalEntityId },
      { baseUrl, cookie: Redacted.value(cookie) },
    );
    const idempotencyKey = yield* customerFixtureUuid;
    const answer = yield* executeManageSymmyRoutesWithAuthorization(
      payload,
      `Bearer ${gateway.token}`,
      yield* customerFixtureUuid,
      { baseUrl: `http://127.0.0.1:${symmy.port}/symmy-integration-api`, compositionRevision, idempotencyKey },
    );
    expect(answer.routes).toHaveLength(1);
    const [route] = answer.routes;
    assert.isDefined(route);
    // The change token, operator and invocation must all belong to this committed, scoped runtime Action.
    expect(
      yield* admin`select r.database_session_user as writer, i.principal_id as actor
      from symmy_integration.route_enrollment_records r join core.action_invocations i
        on i.tenant_id=r.tenant_id and i.legal_entity_id=r.legal_entity_id
        and r.stated_operator_ref=i.principal_id::text || '@' || i.action_invocation_id::text
      where r.tenant_id=${tenantId} and r.legal_entity_id=${legalEntityId} and r.route_id=${route.routeId}
        and r.change_token=${route.changeToken} and i.action_key='integration.symmy.manage-symmy-routes'
        and i.idempotency_key=${idempotencyKey} and i.status='succeeded'`,
    ).toEqual([{ actor: integration.issuerPrincipalId, writer: fixture.isolated.connections.runtime.user }]);
    return route;
  });
  const workload = (_tag: 'END' | 'ENROLL', idempotencyKey: string) =>
    client.post(`${baseUrl}/auth/identity/system-workload-enrollments`, {
      body: HttpBody.jsonUnsafe({
        _tag,
        moduleKey: 'integration.symmy',
        reason: 'Reconcile the original ERP delivery before changing executor',
        workloadKey: customerWorkerKey,
      }),
      headers: { cookie: Redacted.value(cookie), 'idempotency-key': idempotencyKey, origin: session.origin },
    });
  // Core accepts a release only through its operator database role, not the route Action's runtime role.
  const core = yield* testCoreDatabase;
  const release = (outboxMessageId: string) =>
    core.transaction((transaction) =>
      resolveDeadOutboxDelivery(transaction, {
        action: 'release',
        operatorName: integration.issuerPrincipalId,
        outboxMessageId,
        reason,
        tenantId,
        workerKey: customerWorkerKey,
      }),
    );
  return { manage, release, workload };
});
