import { randomUUID } from 'node:crypto';

import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeGatewayScopeGrantRegistrar } from '@app/core-runtime/testing/gateway-scope-grant';
import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { GatewayDelegatedContextRequestSchema, shellGatewayContextContract } from '@app/shared-contracts';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Config, ConfigProvider, Context, Effect, Layer, Match, Option, Redacted, Schema } from 'effect';
import type { Scope } from 'effect';
import { PartyContactPointDetailResponseSchema } from '@app/party-registry/api/client';
import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { decodeJwt, importJWK, jwtVerify } from 'jose';

import defaultApi from '../../api/index.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { INVITATION_PROOF_SEAL_KEY } from '../../src/integrations/invitation-proof-sealer.ts';
import type { CounterpartyInvitationRealm } from './counterparty-invitation-acceptance.ts';
import type { EnrollmentAcceptanceFixture } from './enrollment-acceptance-fixture.ts';
import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from './database-identities.ts';
import { acquireFixturePgClient } from './fixture-pg-client.ts';
import { issueAcceptanceGatewayAssertion } from './enrollment-acceptance-identity-gateway-assertion.ts';
import type { AcceptanceGatewayIssuer } from './enrollment-acceptance-identity-gateway-assertion.ts';
import { testInvitationSealSecret } from './invitation-proof-sealer.fixture.ts';

const PARTY_APP = 'party-registry';
const PARTY_API_PREFIX = '/party-registry-api';
const CUSTOMER_CONTEXT_APP = 'commerce-customer-context';

/** The two Party Registry capabilities an inviter needs to read a contact and its address. */
export const PARTY_CONTACT_READ = 'party.registry.contact-point.read';
export const PARTY_CONTACT_VALUE_READ = 'party.registry.contact-point-value.read';

/** The Party Registry API this deployment calls, made once the environment it reads is the fixture's. */
export type PartyRegistryDeployment = (
  configuration: Layer.Layer<never>,
) => Effect.Effect<(request: Request) => Effect.Effect<Response>, never, Scope.Scope>;

/** One Tenant, its inviting administrator, the gateway keys and the release both APIs run in, built by the suite. */
export interface InvitationScenario {
  readonly fixture: EnrollmentAcceptanceFixture;
  readonly gateway: AcceptanceGatewayIssuer;
  /** Who invites: a portal (customer) administrator by default, or a staff user (#1405 inviter rule, T2-9). */
  readonly inviterKind?: 'PORTAL' | 'STAFF';
  readonly label: string;
  readonly realm: CounterpartyInvitationRealm;
  readonly snapshot: ActiveApplicationCompositionSnapshot;
}

const ContactQuestionSchema = Schema.Struct({
  contactPointRef: PartyContactPointDetailResponseSchema.fields.contactPointRef,
});

/**
 * LABELLED DOUBLE of Party Registry's two contact Reads, for a suite that proves something else: every asked revision 1
 * is a Current e-mail the asker may read and one that belongs to the Counterparty. Who may use which contact is proven
 * against the real API in `scripts/integration/invitation-contact-authority.test.mts`.
 */
export const readableContactPartyDouble: PartyRegistryDeployment = () =>
  Effect.succeed((request: Request) =>
    Effect.gen(function* answerContact() {
      const { contactPointRef } = yield* Schema.decodeUnknownEffect(ContactQuestionSchema)(
        yield* Effect.promise(async () => await request.json()),
      ).pipe(Effect.orDie);
      const partyRef = {
        moduleId: 'party.registry',
        resourceId: randomUUID(),
        resourceType: 'party.registry.party',
        tenantId: contactPointRef.tenantId,
      };
      const at = '2026-01-01T00:00:00.000Z';
      if (new URL(request.url).pathname.endsWith('/contact-point-counterparty-link')) {
        return Response.json({ current: true, outcome: 'TIED', revision: 1, state: 'ACTIVE', type: 'EMAIL' });
      }
      return Response.json({
        contactPointRef,
        current: true,
        end: null,
        partyRef,
        privacyClassification: 'PERSONAL',
        provenance: { authoritative: false, method: 'MANUAL_CONFIRMATION', source: 'USER_ASSERTION' },
        recordedAt: at,
        revision: 1,
        state: 'ACTIVE',
        storedPartyRef: partyRef,
        validFrom: at,
        validTo: null,
        value: {
          displayValue: 'fictional.double@example.test',
          lookupValue: 'fictional.double@example.test',
          preferred: false,
          type: 'EMAIL',
        },
      });
    }),
  );

/**
 * The create and resend invitation Actions of the DEPLOYED default API over real PostgreSQL and real access decisions,
 * beside the given Party Registry API. The gateway keys, the composition source and the TEST seal secret are the
 * fixture's. LABELLED STAND-IN: the Shell's delegated issuance is a loopback endpoint that verifies the assertion the
 * module relayed, signs the same person for Party Registry with Customer Context as the actor and registers the scope
 * grant. The APIs build their layers once per process, so a file deploys this once.
 */
export const deployedInvitationOwner = Effect.fnUntraced(function* deployedInvitationOwner(
  { fixture, gateway, inviterKind = 'PORTAL', label, realm, snapshot }: InvitationScenario,
  partyRegistry: PartyRegistryDeployment,
) {
  const { revision } = snapshot.composition;
  const partyBuildMarker =
    snapshot.composition.modules.find(({ deployment }) => deployment.appId === PARTY_APP)?.deployment.buildMarker ?? '';
  const customerContextActor = randomUUID();
  yield* fixture.admin.execute(
    sql`insert into core.tenant_module_states (tenant_id, module_key, state)
        values (${realm.tenantId}::uuid, 'party.registry', 'active')`,
    'objects',
  );
  yield* fixture.admin.execute(
    sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
        values (${customerContextActor}::uuid, ${realm.tenantId}::uuid, 'service', 'FICTIONAL module', 'active')`,
    'objects',
  );

  const releaseOf = (targetBuildMarker: string) => ({ compositionRevision: revision, targetBuildMarker });
  const snapshotDocument = yield* Schema.encodeEffect(
    Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema),
  )(snapshot);
  const sourceContext = yield* Layer.build(NodeHttpServer.layerTest);
  const source = Context.get(sourceContext, HttpServer.HttpServer);
  const { port } = yield* Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Number }))(source.address);
  const origin = `http://127.0.0.1:${port}`;
  const sealSecret = testInvitationSealSecret();
  yield* holdTestModuleCredentials({ 'commerce-customer-context': 'FICTIONAL-module-key' });
  // Effect's default provider may already have captured the runner's gateway keys during database setup.
  // Both independent HTTP handlers must verify this deployment's issuer and release.
  const configuration = ConfigProvider.layer(
    ConfigProvider.orElse(
      ConfigProvider.fromUnknown({
        [INVITATION_PROOF_SEAL_KEY]: sealSecret,
        ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `${origin}/active-composition`,
        ONTOS_GATEWAY_ISSUER: gateway.issuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [gateway.publicJwk] }),
        ONTOS_SHELL_GATEWAY_BASE_URL: `${origin}${shellGatewayContextContract.apiPrefix}`,
      }),
      ConfigProvider.fromEnv(),
    ),
  );
  // the Shell registers a scope grant for every assertion it issues; Party Registry's database role requires it
  const issuerUrl = Redacted.value(yield* Config.Redacted('SHELL_GATEWAY_ISSUER_DATABASE_URL'));
  const issuerClient = yield* acquireFixturePgClient(issuerUrl, 2);
  const scopeGrants = makeGatewayScopeGrantRegistrar(issuerClient, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);

  // the realm binds the inviter as a portal user only; a staff session is the Shell's staff binding of the same person,
  // and Core refuses a session whose namespace is not its persisted binding's
  const authBindingId = inviterKind === 'STAFF' ? randomUUID() : realm.inviterAuthBindingId;
  if (inviterKind === 'STAFF') {
    yield* fixture.admin.execute(
      sql`insert into core.principal_auth_bindings
            (principal_auth_binding_id, tenant_id, principal_id, provider, subject_type, provider_subject_id, status,
             authentication_namespace_id)
          values (${authBindingId}::uuid, ${realm.tenantId}::uuid, ${realm.inviterPrincipalId}::uuid, 'better_auth',
                  'user', ${`counterparty-invitation-staff-inviter-${realm.inviterPrincipalId}`}, 'active',
                  ${STAFF_AUTHENTICATION_NAMESPACE_ID})`,
      'objects',
    );
  }

  /** The inviting administrator's own session (portal or staff), the only person this deployment serves. */
  const inviter = {
    authBindingId,
    authContextRef:
      inviterKind === 'STAFF'
        ? `staff-session:${realm.inviterPrincipalId}`
        : `portal-session:${realm.inviterPrincipalId}`,
    authenticationNamespaceId:
      inviterKind === 'STAFF' ? STAFF_AUTHENTICATION_NAMESPACE_ID : COMMERCE_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'session' as const,
    legalEntityId: realm.legalEntityId,
    principalId: realm.inviterPrincipalId,
    tenantId: realm.tenantId,
  };

  /** The Shell stand-in: only the inviter relayed to Party Registry, exactly as the module asked. */
  const relayToParty = Effect.fnUntraced(function* relayToParty(body: Schema.Json) {
    const { audience, subject } = yield* Schema.decodeUnknownEffect(GatewayDelegatedContextRequestSchema)(body);
    const sourceAssertion = Match.value(subject).pipe(
      Match.tag('Assertion', (asserted) => Option.some(asserted.sourceAssertion)),
      Match.orElse(() => Option.none()),
    );
    if (audience !== PARTY_APP || Option.isNone(sourceAssertion)) {
      return HttpServerResponse.empty({ status: 403 });
    }
    const relayed = Redacted.value(sourceAssertion.value).replace(/^Bearer /u, '');
    const verified = yield* Effect.promise(
      async () =>
        await jwtVerify(relayed, await importJWK(gateway.publicJwk, 'EdDSA'), {
          audience: CUSTOMER_CONTEXT_APP,
          issuer: gateway.issuer,
        }),
    );
    if (verified.payload.sub !== inviter.principalId) {
      return HttpServerResponse.empty({ status: 403 });
    }
    const token = yield* issueAcceptanceGatewayAssertion(
      fixture.admin,
      gateway,
      PARTY_APP,
      inviter,
      { appId: CUSTOMER_CONTEXT_APP, buildMarker: ultramodernApiMarker.buildMarker, principalId: customerContextActor },
      releaseOf(partyBuildMarker),
    );
    const { exp = 0, jti = '' } = decodeJwt(token);
    yield* scopeGrants.register({
      assertion: Redacted.make(token),
      audience: PARTY_APP,
      expiresAtEpochSeconds: exp,
      jti,
      legalEntityId: inviter.legalEntityId,
      principalId: inviter.principalId,
      tenantId: inviter.tenantId,
    });
    return HttpServerResponse.jsonUnsafe({
      apiBaseUrl: PARTY_API_PREFIX,
      compositionRevision: revision,
      expiresAt: exp,
      token,
    });
  });

  const answerAsParty = yield* partyRegistry(configuration);
  yield* source.serve(
    Effect.gen(function* route() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.url === shellGatewayContextContract.issueDelegatedGatewayContextPath) {
        return yield* relayToParty(yield* request.json);
      }
      if (request.url.startsWith(`${PARTY_API_PREFIX}/`)) {
        const incoming = yield* HttpServerRequest.toWeb(request);
        const target = incoming.url.replace(PARTY_API_PREFIX, '');
        return HttpServerResponse.fromWeb(yield* answerAsParty(new Request(target, incoming)));
      }
      return HttpServerResponse.text(snapshotDocument, { contentType: 'application/json' });
    }).pipe(Effect.orDie),
  );

  /** A role of exactly these capabilities for the inviting administrator, added to the roles already held. */
  const inviterServices = yield* Layer.build(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer));
  const grantInviter = (capabilityKeys: readonly string[]) =>
    environmentTestAccessTarget.pipe(
      Effect.flatMap((target) =>
        grantTestTenantRoleAccess({
          ...target,
          holders: [{ capabilityKeys, principalId: realm.inviterPrincipalId }],
          legalEntityIds: [realm.legalEntityId],
          tenantId: realm.tenantId,
        }),
      ),
      Effect.provideContext(inviterServices),
    );
  yield* grantInviter([
    'commerce.customer-context.counterparty-access-invitation.create',
    'commerce.customer-context.counterparty-access-invitation.resend',
    'commerce.customer-context.counterparty-access-invitation.revoke',
  ]);

  /** One Current e-mail Contact Point of a Party of the Tenant, written as Party Registry's own rows. */
  const seedContact = Effect.fnUntraced(function* seedContact(tenantId: string, address: string) {
    const partyId = randomUUID();
    const contactPointId = randomUUID();
    yield* fixture.admin.execute(
      sql`insert into party.parties (party_id, tenant_id, current_type)
          values (${partyId}::uuid, ${tenantId}::uuid, 'PERSON')`,
      'objects',
    );
    yield* fixture.admin.execute(
      sql`insert into party.party_contact_points (contact_point_id, tenant_id, party_id, contact_point_type, display_value, normalized_value, normalization_version, privacy_classification, provenance_method, provenance_source, policy_version, accepted_by_action_invocation_id, accepted_by_principal_id, valid_from)
          values (${contactPointId}::uuid, ${tenantId}::uuid, ${partyId}::uuid, 'EMAIL', ${address}, ${address}, 'v1', 'PERSONAL', 'MANUAL_CONFIRMATION', 'USER_ASSERTION', 'party-contact-point.v1', ${randomUUID()}::uuid, ${realm.inviterPrincipalId}::uuid, now() - interval '1 day')`,
      'objects',
    );
    return contactPointId;
  });

  const runtime = defineEffectBff({
    ...defaultApi,
    layer: defaultApi.layer.pipe(Layer.provide(configuration)),
  }).createHandler();
  yield* Effect.addFinalizer(() => Effect.promise(async () => await runtime.dispose()));
  /** One governed invitation Action, asked by the inviting administrator's own portal session. */
  const runAction = Effect.fnUntraced(function* runAction(
    action:
      | 'create-counterparty-access-invitation'
      | 'resend-counterparty-access-invitation'
      | 'revoke-counterparty-access-invitation',
    payload: Schema.Json,
    idempotencyKey: string,
  ) {
    const assertion = yield* issueAcceptanceGatewayAssertion(
      fixture.admin,
      gateway,
      CUSTOMER_CONTEXT_APP,
      inviter,
      undefined,
      releaseOf(ultramodernApiMarker.buildMarker),
    );
    const response = yield* Effect.promise(
      async () =>
        await runtime.handler(
          new Request(`http://localhost:3020/commerce-customer-context/actions/${action}`, {
            body: JSON.stringify(payload),
            headers: {
              authorization: `Bearer ${assertion}`,
              'content-type': 'application/json',
              'idempotency-key': idempotencyKey,
              'x-correlation-id': `${label}-${randomUUID()}`,
            },
            method: 'POST',
          }),
        ),
    );
    const body = yield* Schema.decodeUnknownEffect(Schema.Json)(
      yield* Effect.promise(async () => await response.json()),
    );
    return { body, status: response.status };
  });

  /** One governed Customer Context Read, asked by the inviting administrator's own portal session. */
  const runRead = Effect.fnUntraced(function* runRead(
    read: 'counterparty-invitation-history-visibility',
    payload: Schema.Json,
  ) {
    const assertion = yield* issueAcceptanceGatewayAssertion(
      fixture.admin,
      gateway,
      CUSTOMER_CONTEXT_APP,
      inviter,
      undefined,
      releaseOf(ultramodernApiMarker.buildMarker),
    );
    const response = yield* Effect.promise(
      async () =>
        await runtime.handler(
          new Request(`http://localhost:3020/reads/${read}`, {
            body: JSON.stringify(payload),
            headers: {
              authorization: `Bearer ${assertion}`,
              'content-type': 'application/json',
              'x-correlation-id': `${label}-${randomUUID()}`,
            },
            method: 'POST',
          }),
        ),
    );
    const body = yield* Schema.decodeUnknownEffect(Schema.Json)(
      yield* Effect.promise(async () => await response.json()),
    );
    return { body, status: response.status };
  });

  const counterpartyRef = {
    moduleId: 'party.registry',
    resourceId: realm.counterpartyResourceId,
    resourceType: 'party.registry.counterparty',
    tenantId: realm.tenantId,
  };

  /** A create payload whose expiry is a day ahead on the deployment's own database clock. */
  const createPayload = Effect.fnUntraced(function* createPayload(
    deliveryReference: string,
    intendedPermissions: readonly string[] = ['counterparty.purchase.submit'],
    deliveryMethod: 'VERIFIED_CONTACT_POINT' | 'APPROVED_RECIPIENT_DISCOVERY' = 'VERIFIED_CONTACT_POINT',
  ) {
    const [clock] = yield* fixture.admin.execute<{ readonly expires_at: string }>(
      sql`select to_char((statement_timestamp() + interval '1 day') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expires_at`,
      'objects',
    );
    return {
      counterpartyRef,
      deliveryMethod,
      deliveryReference,
      expiresAt: clock?.expires_at ?? '',
      intendedPermissions,
      reason: 'FICTIONAL invitation acceptance',
      scope: { kind: 'counterparty' as const },
    };
  });

  return { counterpartyRef, createPayload, fixture, grantInviter, realm, runAction, runRead, sealSecret, seedContact };
});
