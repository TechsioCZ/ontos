import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  StorefrontCounterpartyInvitationCreateResponseSchema,
  StorefrontCounterpartyInvitationDeliveryResponseSchema,
  StorefrontCounterpartyInvitationReadResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-invitation.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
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
 *
 * The answers state the delivery the owner RECORDED for the invitation's newest message (`delivery`): none until an
 * outcome is recorded, and then no more than the provider accepted it. No provider ran and no Communications worker
 * observed anything here, so the outcomes are written the way the owner's outcome observer writes them, through the
 * owner's own SQL routine `record_invitation_communication_outcome` (this test is the writer, not the worker). A state so
 * seeded proves what the storefront shows of the owner's record; it is not delivery evidence.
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

/**
 * Records one outcome on the newest proof of an invitation as the owner's outcome observer does: the owner's routine, in
 * the invitation's own Tenant and company, which the routine's scope guard reads from the transaction.
 */
const recordOwnerOutcome = (
  world: World,
  invitationId: string,
  outcome: 'FAILED' | 'NOT_SENT' | 'SENT',
  codes: readonly string[],
) => {
  const { companyA, sql, tenantA } = world;
  return sql(
    `do $record$
     declare newest text; result text;
     begin
       perform set_config('ontos.tenant_id', '${tenantA}', true);
       perform set_config('ontos.legal_entity_id', '${companyA}', true);
       select proof.proof_reference into newest
         from commerce_customer_context.counterparty_invitation_claim_proofs as proof
        where proof.tenant_id = '${tenantA}'::uuid and proof.invitation_id = '${invitationId}'::uuid
        order by proof.created_at desc, proof.counterparty_invitation_claim_proof_id desc
        limit 1;
       if newest is null then
         raise exception 'the invitation has no proof';
       end if;
       select recorded.operation_outcome into result
         from commerce_customer_context.record_invitation_communication_outcome(
                '${tenantA}'::uuid, '${companyA}'::uuid, '${invitationId}'::uuid, newest,
                '${outcome}', ${codes.length === 0 ? 'null' : `'${codes.join(',')}'`}
              ) as recorded;
       if result is distinct from 'RECORDED' then
         raise exception 'the owner recorded nothing';
       end if;
     end
     $record$`,
  );
};

/** What an answer may carry: never the address, the proof, the delivery reference or the inviter. */
const keepsOwnerFactsBack = (answer: Answer, ...withheld: readonly string[]) => {
  for (const value of [inviteeAddress, strangerAddress, 'deliveryReference', 'invitedBy', ...withheld]) {
    expect(answer.text).not.toContain(value);
  }
};

type StorefrontCall = (
  path: string,
  request: {
    readonly body?: Schema.JsonObject;
    readonly idempotencyKey?: string;
    readonly ifMatch?: string;
    readonly method?: string;
  },
) => Effect.Effect<Answer>;

/** An ISO instant exactly as the owner's record states it. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/**
 * Reading an invitation shows the delivery the owner recorded for its newest message, and no more than the owner
 * recorded: the provider accepting it is not a delivery, a failure is a failure, and a new delivery starts unobserved
 * again, whatever the message before it came to. The outcomes are written as the owner's outcome observer writes them.
 * Returns the invitation's revision after its last new delivery.
 */
const observesRecordedDelivery = Effect.fn(function* observesRecordedDelivery(
  world: World,
  call: StorefrontCall,
  {
    bought,
    invitation,
    invitationId,
    invitations,
    revision,
    seeded,
  }: {
    readonly bought: Effect.Success<ReturnType<typeof seedInvitationWorld>>['bought'];
    readonly invitation: string;
    readonly invitationId: string;
    readonly invitations: string;
    readonly revision: number;
    readonly seeded: Effect.Success<ReturnType<typeof seedInvitationWorld>>;
  },
) {
  const { inviteeContact, representative } = seeded;
  const read = (scope = 'COUNTERPARTY') => call(`${invitation}?scope=${scope}`, { method: 'GET' });
  const observed = Effect.fn(function* observed(
    expected: 'FAILED' | 'NOT_OBSERVED' | 'NOT_SENT' | 'PROVIDER_ACCEPTED',
  ) {
    const answer = yield* read();
    const body = yield* decoded(world, answer, StorefrontCounterpartyInvitationReadResponseSchema, 200);
    expect(body.delivery.state).toBe(expected);
    expect(body.invitation).toMatchObject({ invitationId, state: 'PENDING' });
    // The invitation's own revision for the next `If-Match`, and the notice that no state here is a delivery
    expect(answer.headers.get('etag')).toBe(entityTag(body.invitation.revision));
    expect(body.notices).toMatchObject([{ code: 'INVITATION_DELIVERY_UNCONFIRMED' }]);
    expect(answer.text).not.toContain('DELIVERED');
    keepsOwnerFactsBack(
      answer,
      inviteeContact.contactPointId,
      representative.principalId,
      'NoAddress',
      'SubmittedByProvider',
    );
    return body;
  });

  // The message was committed and nothing was observed of it: no instant, no state of a message that left
  const before = yield* observed('NOT_OBSERVED');
  expect(before.delivery).not.toHaveProperty('observedAt');
  expect(before.invitation.revision).toBe(revision);

  // The provider accepted the message: that is all it states, with the instant the owner recorded it
  yield* recordOwnerOutcome(world, invitationId, 'SENT', ['SubmittedByProvider']);
  const accepted = yield* observed('PROVIDER_ACCEPTED');
  expect(accepted.delivery.observedAt).toMatch(ISO_INSTANT);

  // A later observation replaces it, and its codes stay with the owner
  yield* recordOwnerOutcome(world, invitationId, 'FAILED', ['NoAddress']);
  const failed = yield* observed('FAILED');
  expect(failed.delivery.observedAt).toMatch(ISO_INSTANT);
  expect(failed.delivery.observedAt).not.toBe(accepted.delivery.observedAt);
  expect(failed.delivery).toStrictEqual({ observedAt: failed.delivery.observedAt, state: 'FAILED' });

  // A new delivery is a new message: the answer states nothing of the earlier one's failure, and neither does the read
  const resent = yield* call(`${invitation}/deliveries?scope=COUNTERPARTY`, {
    idempotencyKey: yield* uuid,
    ifMatch: entityTag(revision),
    method: 'POST',
  });
  const again = yield* decoded(world, resent, StorefrontCounterpartyInvitationDeliveryResponseSchema, 201);
  expect(again).toMatchObject({ delivery: { state: 'NOT_OBSERVED' }, outcome: 'RESENT' });
  expect(again.invitation.revision).toBeGreaterThan(revision);
  yield* observed('NOT_OBSERVED');
  yield* recordOwnerOutcome(world, invitationId, 'NOT_SENT', ['NoAddress']);
  yield* observed('NOT_SENT');

  // An invitation outside the stated scope, one that does not exist and one of a Counterparty the representative does
  // not administer are refused, and the refusal says nothing of any delivery.
  const wrongScope = yield* read('STOREFRONT');
  yield* expectProblem(world, wrongScope, 404, 'CUSTOMER_DATA_NOT_FOUND');
  const absent = yield* call(`${invitations}/${yield* uuid}?scope=COUNTERPARTY`, { method: 'GET' });
  yield* expectProblem(world, absent, 404, 'CUSTOMER_DATA_NOT_FOUND');
  const foreign = yield* call(
    `counterparties/${bought.counterpartyId}/invitations/${invitationId}?scope=COUNTERPARTY`,
    {
      method: 'GET',
    },
  );
  yield* expectProblem(world, foreign, 403, 'PROFILE_ACCESS_DENIED');
  for (const refusal of [wrongScope, absent, foreign]) {
    expect(refusal.text).not.toMatch(/NOT_SENT|PROVIDER_ACCEPTED|FAILED|NOT_OBSERVED|observedAt|NoAddress/u);
  }
  return again.invitation.revision;
});

const createsResendsAndRevokes = Effect.fn(function* createsResendsAndRevokes(
  world: World,
  call: StorefrontCall,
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
    // Nothing is recorded for the new message yet: not observed, and never a delivery
    delivery: { state: 'NOT_OBSERVED' },
    notices: [{ code: 'INVITATION_DELIVERY_UNCONFIRMED' }],
    outcome: 'CREATED',
  });
  expect(answered.delivery).not.toHaveProperty('observedAt');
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
    delivery: { state: 'NOT_OBSERVED' },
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
    delivery: { state: 'NOT_OBSERVED' },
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

  const latestRevision = yield* observesRecordedDelivery(world, call, {
    bought,
    invitation,
    invitationId,
    invitations,
    revision: delivery.invitation.revision,
    seeded,
  });

  const revoked = yield* call(`${invitation}?scope=COUNTERPARTY`, {
    idempotencyKey: yield* uuid,
    ifMatch: entityTag(latestRevision),
    method: 'DELETE',
  });
  yield* expectStatus(world, revoked, 204);
  expect(revoked.text).toBe('');
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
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
                  makeCompositionSnapshot,
                  makeExternalIdentityProviderDeployment,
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
