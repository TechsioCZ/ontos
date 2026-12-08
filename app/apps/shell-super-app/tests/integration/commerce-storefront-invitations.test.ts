import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  StorefrontCounterpartyInvitationCreateResponseSchema,
  StorefrontCounterpartyInvitationDeliveryResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-invitation.ts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  grantCounterpartyPermission,
  seedCounterpartyProfile,
  seedCounterpartyRepresentative,
} from '../support/commerce-storefront-customer.ts';
import {
  customerContext,
  diagnostics,
  edge,
  expectProblem,
  instantAhead,
  makeWorld,
  partyRegistry,
  registry,
  seedStorefront,
  signIn,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { Answer, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import {
  captureShellLog,
  keepsSecretsOutOfLogs,
  logsOf,
  makeLedger,
  recordingWorld,
  remember,
  rememberingEnvironment,
} from '../support/commerce-storefront-evidence.ts';

/*
 * Inviting a person to a Counterparty through the composed Commerce Storefront API (#326, #1405): a Counterparty Access
 * Administrator creates an invitation, sends it again and revokes it. Customer Context decides, and asks the real Party
 * Registry, as that customer, whether the named e-mail contact belongs to the Counterparty's company: the Shell relays
 * the customer from Customer Context to Party Registry only (ADR-0035, amendment of 8 December 2026). No Communications
 * worker runs, so no delivery is ever confirmed and every answer says so.
 */

const apiBase = '/commerce-storefront-api-api/storefront/v1';
const B2B_APP = 'shop-b2b';
/** Distinct enough to be looked for in every answer and log: none may carry it. */
const inviteeAddress = 'invitee-b2b-4417@example.test';
const strangerAddress = 'stranger-b2b-4417@example.test';
const permissions = ['counterparty.address_book.use'];

const expectStatus = Effect.fn(function* expectStatus(world: World, answer: Answer, status: number) {
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
});

const decoded = Effect.fn(function* decoded<Value, Encoded>(
  world: World,
  answer: Answer,
  schema: Schema.Codec<Value, Encoded>,
  status: number,
) {
  yield* expectStatus(world, answer, status);
  expect(answer.headers.get('cache-control')).toBe('no-store');
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(answer.text);
});

/** The entity tag of a revision, as `ETag` answers it and `If-Match` states it. */
const entityTag = (revision: number) => `"${revision}"`;

/** One Party Registry row, written as the owner would have. */
const partyRows = (world: World, acceptedBy: string) => {
  const { sql, tenantA } = world;
  const party = Effect.fn(function* party(type: 'ORGANIZATION' | 'PERSON') {
    const partyId = yield* uuid;
    yield* sql(
      `insert into party.parties (party_id, tenant_id, current_type) values ('${partyId}', '${tenantA}', '${type}')`,
    );
    return partyId;
  });
  const contact = Effect.fn(function* contact(partyId: string, address: string) {
    const contactPointId = yield* uuid;
    yield* sql(
      `insert into party.party_contact_points (contact_point_id, tenant_id, party_id, contact_point_type, display_value,
         normalized_value, normalization_version, privacy_classification, provenance_method, provenance_source,
         policy_version, accepted_by_action_invocation_id, accepted_by_principal_id, valid_from)
       values ('${contactPointId}', '${tenantA}', '${partyId}', 'EMAIL', '${address}', '${address}', 'v1', 'PERSONAL',
               'MANUAL_CONFIRMATION', 'USER_ASSERTION', 'party-contact-point.v1', '${yield* uuid}', '${acceptedBy}',
               now() - interval '10 days')`,
    );
    return contactPointId;
  });
  const counterparty = Effect.fn(function* counterparty(counterpartyId: string, partyId: string) {
    yield* sql(
      `insert into party.counterparties (counterparty_id, tenant_id, party_id, legal_entity_id, creation_reason,
         evidence_refs, source_record_refs, provenance_source, provenance_method, accepted_by_action_invocation_id,
         accepted_by_principal_id, policy_version)
       values ('${counterpartyId}', '${tenantA}', '${partyId}', '${world.companyA}', 'Composed proof',
               '["composed-evidence"]'::jsonb, '[]'::jsonb, 'USER_ASSERTION', 'MANUAL_CONFIRMATION', '${yield* uuid}',
               '${acceptedBy}', 'counterparty.v1')`,
    );
  });
  const contactPersonOf = Effect.fn(function* contactPersonOf(personId: string, organizationId: string) {
    yield* sql(
      `insert into party.party_relationships (tenant_id, from_party_id, to_party_id, relationship_type, valid_from,
         provenance_source, provenance_method, accepted_by_action_invocation_id, accepted_by_principal_id, policy_version)
       values ('${tenantA}', '${personId}', '${organizationId}', 'CONTACT_PERSON_OF', now() - interval '10 days',
               'USER_ASSERTION', 'MANUAL_CONFIRMATION', '${yield* uuid}', '${acceptedBy}', 'party-relationship.v1')`,
    );
  });
  return { contact, contactPersonOf, counterparty, party };
};

/**
 * The representative administers one Counterparty and only buys for another. Party Registry holds the administered
 * Counterparty's company, a contact person of it with an e-mail, and a person of no company with one.
 */
const seedInvitationWorld = Effect.fn(function* seedInvitationWorld(world: World) {
  const { accessCase, companyA, tenantA } = world;
  const scope = { legalEntityId: companyA, tenantId: tenantA };
  const representative = yield* seedCounterpartyRepresentative(accessCase, scope);
  const administered = yield* seedCounterpartyProfile(accessCase, scope, representative.principalId);
  const bought = yield* seedCounterpartyProfile(accessCase, scope, representative.principalId);
  const grant = (counterpartyId: string, permissionCode: string) =>
    grantCounterpartyPermission(accessCase, {
      actorPrincipalId: representative.principalId,
      counterpartyId,
      permissionCode,
      principalId: representative.principalId,
      ...scope,
    });
  for (const permission of [
    'counterparty.profile.read',
    'counterparty.address_book.use',
    'counterparty.access.read',
    'counterparty.access.manage',
  ]) {
    yield* grant(administered.counterpartyId, permission);
  }
  yield* grant(bought.counterpartyId, 'counterparty.address_book.use');
  const rows = partyRows(world, representative.principalId);
  const organization = yield* rows.party('ORGANIZATION');
  yield* rows.counterparty(administered.counterpartyId, organization);
  const invitee = yield* rows.party('PERSON');
  yield* rows.contactPersonOf(invitee, organization);
  const stranger = yield* rows.party('PERSON');
  return {
    administered,
    bought,
    inviteeContact: { contactPointId: yield* rows.contact(invitee, inviteeAddress), revision: 1 },
    representative,
    strangerContact: { contactPointId: yield* rows.contact(stranger, strangerAddress), revision: 1 },
  };
});

/** What an answer may carry: never the address, the proof, the delivery reference or the inviter. */
const keepsOwnerFactsBack = (answer: Answer, ...withheld: readonly string[]) => {
  for (const value of [inviteeAddress, strangerAddress, 'deliveryReference', 'invitedBy', ...withheld]) {
    expect(answer.text).not.toContain(value);
  }
};

const createsResendsAndRevokes = Effect.fn(function* createsResendsAndRevokes(
  world: World,
  call: (
    path: string,
    request: {
      readonly body?: Schema.JsonObject;
      readonly idempotencyKey?: string;
      readonly ifMatch?: string;
      readonly method?: string;
    },
  ) => Effect.Effect<Answer>,
  seeded: Effect.Success<ReturnType<typeof seedInvitationWorld>>,
) {
  const { administered, bought, inviteeContact, representative, strangerContact } = seeded;
  const invitations = `counterparties/${administered.counterpartyId}/invitations`;
  // An expiry within the owner's 7-day lifetime.
  const expiresAt = DateTime.formatIso(yield* instantAhead(world, '3 days'));
  const statement = { contactPoint: inviteeContact, expiresAt, permissions, scope: 'COUNTERPARTY' };

  // A Counterparty the representative only buys for is not theirs to invite to.
  yield* expectProblem(
    world,
    yield* call(`counterparties/${bought.counterpartyId}/invitations`, {
      body: statement,
      idempotencyKey: yield* uuid,
      method: 'POST',
    }),
    403,
    'ACTION_PERMISSION_DENIED',
  );
  // Party Registry, asked as the representative, ties the stranger's contact to no company of theirs.
  const untied = yield* call(invitations, {
    body: { ...statement, contactPoint: strangerContact },
    idempotencyKey: yield* uuid,
    method: 'POST',
  });
  yield* expectProblem(world, untied, 422, 'ACTION_INVALID_INPUT');
  keepsOwnerFactsBack(untied, strangerContact.contactPointId);
  // The owner keeps an invitation at most 7 days: a later expiry is invalid input.
  yield* expectProblem(
    world,
    yield* call(invitations, {
      body: { ...statement, expiresAt: DateTime.formatIso(yield* instantAhead(world, '7 days 1 hour')) },
      idempotencyKey: yield* uuid,
      method: 'POST',
    }),
    422,
    'ACTION_INVALID_INPUT',
  );

  const creation = yield* uuid;
  const create = (body: Schema.JsonObject) => call(invitations, { body, idempotencyKey: creation, method: 'POST' });
  const created = yield* create(statement);
  const answered = yield* decoded(world, created, StorefrontCounterpartyInvitationCreateResponseSchema, 201);
  expect(answered).toMatchObject({
    invitation: { expiresAt: statement.expiresAt, permissions, scope: 'COUNTERPARTY', state: 'PENDING' },
    notices: [{ code: 'INVITATION_DELIVERY_UNCONFIRMED' }],
    outcome: 'CREATED',
  });
  const { invitationId, revision } = answered.invitation;
  expect(created.headers.get('location')).toBe(`${apiBase}/${invitations}/${invitationId}`);
  expect(created.headers.get('etag')).toBe(entityTag(revision));
  keepsOwnerFactsBack(created, inviteeContact.contactPointId, representative.principalId);

  // The owner answers a repeat itself: the same answer again, and another statement under the same key is refused.
  const repeated = yield* create(statement);
  expect({ status: repeated.status, text: repeated.text }).toStrictEqual({ status: 201, text: created.text });
  yield* expectProblem(
    world,
    yield* create({ ...statement, permissions: ['counterparty.profile.read'] }),
    422,
    'ACTION_IDEMPOTENCY_CONFLICT',
  );
  // Under another key the same contact revision creates nothing: the pending invitation is answered `200` as it is.
  const pending = yield* call(invitations, {
    body: { ...statement, permissions: ['counterparty.profile.read'] },
    idempotencyKey: yield* uuid,
    method: 'POST',
  });
  expect(yield* decoded(world, pending, StorefrontCounterpartyInvitationCreateResponseSchema, 200)).toMatchObject({
    invitation: { invitationId, permissions, revision, state: 'PENDING' },
    outcome: 'ALREADY_PENDING',
  });
  expect(pending.headers.get('location')).toBe(`${apiBase}/${invitations}/${invitationId}`);
  expect(pending.headers.get('etag')).toBe(entityTag(revision));
  keepsOwnerFactsBack(pending, inviteeContact.contactPointId, representative.principalId);

  const invitation = `${invitations}/${invitationId}`;
  const deliveries = `${invitation}/deliveries?scope=COUNTERPARTY`;
  yield* expectProblem(
    world,
    yield* call(deliveries, { idempotencyKey: yield* uuid, method: 'POST' }),
    428,
    'ACTION_REVISION_REQUIRED',
  );
  const resent = yield* call(deliveries, { idempotencyKey: yield* uuid, ifMatch: entityTag(revision), method: 'POST' });
  const delivery = yield* decoded(world, resent, StorefrontCounterpartyInvitationDeliveryResponseSchema, 201);
  expect(delivery).toMatchObject({
    invitation: { invitationId, state: 'PENDING' },
    notices: [{ code: 'INVITATION_DELIVERY_UNCONFIRMED' }],
    outcome: 'RESENT',
  });
  expect(delivery.invitation.revision).toBeGreaterThan(revision);
  expect(resent.headers.get('etag')).toBe(entityTag(delivery.invitation.revision));
  keepsOwnerFactsBack(resent, inviteeContact.contactPointId, representative.principalId);
  // The revision the resend replaced is no longer the invitation's.
  yield* expectProblem(
    world,
    yield* call(deliveries, { idempotencyKey: yield* uuid, ifMatch: entityTag(revision), method: 'POST' }),
    412,
    'ACTION_REVISION_CONFLICT',
  );

  const revoked = yield* call(`${invitation}?scope=COUNTERPARTY`, {
    idempotencyKey: yield* uuid,
    ifMatch: entityTag(delivery.invitation.revision),
    method: 'DELETE',
  });
  yield* expectStatus(world, revoked, 204);
  expect(revoked.text).toBe('');
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'Counterparty invitations on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'creates, resends and revokes an invitation to a contact Party Registry ties to the Counterparty',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* storefrontInvitations() {
              const shellLog: string[] = [];
              yield* captureShellLog(shellLog);
              const ledger = makeLedger();
              const composed = yield* makeWorld(
                accessCase,
                {
                  makeAuthDatabase,
                  makeAuthenticationServiceDouble,
                  makeCommerceExternalIdentityDeployment,
                  makeCompositionSnapshot,
                  makeGatewayIssuerLayer,
                  makeInstalledModuleCatalogLoader,
                  makeShellAuthenticationApiRuntime,
                },
                {
                  additionalStorefronts: [
                    { sellingLegalEntityIds: accessCase.companies.slice(0, 1), storefrontAppId: B2B_APP },
                  ],
                  invitations: true,
                  routeDeadlineMillis: 60_000,
                  unitEnvironment: (unit, environment) => {
                    const { COMMERCE_INVITATION_PROOF_SEAL_KEY: seal } = environment;
                    if (seal !== undefined) {
                      remember(ledger, 'invitation seal secret', seal);
                    }
                    return rememberingEnvironment(ledger)(unit, environment);
                  },
                },
              );
              const world = recordingWorld(composed, ledger);
              yield* seedStorefront(accessCase, {
                allowedChannels: '["B2B"]',
                appId: B2B_APP,
                client: world.additionalStorefronts.at(0),
                tenantId: world.tenantA,
              });
              const client = world.additionalStorefronts.at(0);
              expect(client).toBeDefined();
              const bearer = yield* world.accessToken(client ?? world.storefront);
              const seeded = yield* seedInvitationWorld(world);
              remember(ledger, 'counterparty id', seeded.administered.counterpartyId);
              for (const value of [seeded.representative.email, inviteeAddress, strangerAddress]) {
                remember(ledger, 'personal value', value);
              }
              const cookie = yield* signIn(world, seeded.representative.email);
              yield* createsResendsAndRevokes(
                world,
                (path, request) => world.storefrontCall({ bearer, channel: 'B2B', cookie, path, ...request }),
                seeded,
              );
              const logs = yield* logsOf(world, shellLog);
              keepsSecretsOutOfLogs(ledger, logs, [edge, registry, customerContext, partyRegistry, 'shell']);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
