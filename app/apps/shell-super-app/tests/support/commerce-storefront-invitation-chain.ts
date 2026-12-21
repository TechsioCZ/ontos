import { randomUUID } from 'node:crypto';

import { DatabaseIdentityEnrollmentContext } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { expect } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';

import {
  StorefrontCounterpartyInvitationCreateResponseSchema,
  StorefrontCounterpartyInvitationDeliveryResponseSchema,
  StorefrontCounterpartyInvitationReadResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/counterparty-invitation.ts';
import { StorefrontMeReadResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/me.ts';
import { CounterpartyInvitationReleaseRequestSchema } from '../../../../packages/counterparty-invitation-contracts/src/apis/counterparty-invitation-release.ts';
import type { CounterpartyInvitationReleaseResponse } from '../../../../packages/counterparty-invitation-contracts/src/apis/counterparty-invitation-release.ts';
import { OutboxPayloadSchema as DeliveryReferenceSchema } from '../../../../verticals/commerce-customer-context/shared/outbox/commerce-customer-context-counterparty-invitation-delivery-requested-v1.ts';
import {
  claimDelivery,
  INVITATION_ASSESS_KEY,
  INVITATION_RELEASE_KEY,
  ORIGIN_KEY,
  PREPARE_WORKER,
  readerPrincipal,
  seedReaderPrincipals,
} from '../../../../verticals/commerce-customer-context/tests/support/communications-owner-read-caller.spec.ts';
import {
  attachInvitationOwnerReads,
  INVITATION_OWNER_FICTIONS,
} from '../../../../verticals/commerce-customer-context/tests/support/invitation-owner-reads.spec.ts';
import type { InvitationOwnerAttachment } from '../../../../verticals/commerce-customer-context/tests/support/invitation-owner-reads.spec.ts';
import { registerInvitationReader } from '../../../../verticals/commerce-customer-context/tests/support/invitation-reader-access.ts';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import {
  grantCounterpartyPermission,
  PORTAL_PASSWORD,
  seedCounterpartyProfile,
  seedCounterpartyRepresentative,
} from './commerce-storefront-customer.ts';
import {
  captureShellLog,
  makeLedger,
  recordingWorld,
  remember,
  rememberingEnvironment,
} from './commerce-storefront-evidence.ts';
import { diagnostics, instantAhead, seedStorefront, uuid } from './commerce-storefront-world.ts';
import type { Answer, makeWorld, World, WorldComposition } from './commerce-storefront-world.ts';

/*
 * What a composed proof needs to run the invitation owner's own release of one proof, in process, over the case database
 * of the composed Commerce Storefront world, and to look at the rows the owner keeps (#326, #1427 row ACT-06).
 *
 * REAL: Customer Context's published `counterparty-invitation-release` Read, with its handler, the owner overlay, Core's
 * Read runtime and gate over PostgreSQL, the real proof sealer (opened with the world's own seal secret), and the
 * recipient digest that the release records.
 *
 * LABELLED DOUBLES, because no deployment composes or signs them in this world: the Communications workload's signed
 * context (sealed here instead of by the Shell, and its claimed delivery scripted), the grant engine of the Read gate
 * (every check answers "has"), the approved company name, the claim link template and the original-address fact. The
 * address the double answers is read from the very Party Registry contact row the invitation was created for.
 */

const TEMPLATE_DIGEST = 'composed-template-digest';

/** One Party Registry row, written as its owner would have. */
export const partyRowsOf = (world: World, acceptedBy: string) => {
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

const connect = (url: string) =>
  Layer.build(PgClient.layer({ url: Redacted.make(url) }).pipe(Layer.provideMerge(Reactivity.layer)));

const decodeDeliveryReferences = Schema.decodeUnknownEffect(Schema.Array(DeliveryReferenceSchema));
const decodeReleaseRequest = Schema.decodeUnknownEffect(CounterpartyInvitationReleaseRequestSchema);

/** One committed, secret-free delivery reference of an invitation proof, exactly as the Action's outbox holds it. */
export type CommittedDelivery = (typeof DeliveryReferenceSchema)['Type'];

/** Nobody: the rows below answer an absent principal as the empty string and an absent instant as `false`. */
const InvitationRowSchema = Schema.Struct({
  claimed_by: Schema.String,
  lifecycle: Schema.String,
  revision: Schema.Finite,
});
const ProofRowSchema = Schema.Struct({
  claimant: Schema.String,
  consumed: Schema.Boolean,
  delivery_reference: Schema.String,
  expires_at: Schema.String,
  lifecycle: Schema.String,
  proof_reference: Schema.String,
  recipient_recorded: Schema.Boolean,
  redeemed: Schema.Boolean,
});
const GrantRowSchema = Schema.Struct({ permission_code: Schema.String });
const ContactRowSchema = Schema.Struct({ display_value: Schema.String });
const CountSchema = Schema.Struct({ total: Schema.Finite });

/**
 * The invitation owner of the composed world. `sealSecret` is the seal key of the Customer Context process of the world,
 * which the suite captures from the environment it hands that process.
 */
export const makeInvitationOwnerReads = Effect.fn('InvitationChain.ownerReads')(function* ownerReads(
  world: World,
  input: { readonly sealSecret: string },
) {
  const { accessCase, companyA: legalEntityId, tenantA: tenantId } = world;
  const admin = yield* connect(accessCase.databases.admin.connectionString);
  const handoffSystem = readerPrincipal([INVITATION_ASSESS_KEY, INVITATION_RELEASE_KEY]);
  const handoffRelay = readerPrincipal([ORIGIN_KEY], randomUUID(), randomUUID());
  const prepare = yield* Effect.gen(function* seedCaller() {
    yield* seedReaderPrincipals(tenantId, [
      { ...handoffSystem, kind: 'system', subjectType: '' },
      { ...handoffRelay, kind: 'integration', subjectType: 'api_key' },
    ]);
    yield* registerInvitationReader(tenantId, legalEntityId, handoffSystem);
    return yield* claimDelivery(tenantId, PREPARE_WORKER);
  }).pipe(Effect.provide(admin));
  const attachment: InvitationOwnerAttachment = {
    addresses: [],
    handoffRelay,
    handoffSystem,
    legalEntityId,
    prepare,
    revision: world.compositionRevision,
    sealSecret: input.sealSecret,
    tenantId,
  };
  // The owner reads decide over the case database the Shell's enrollment bootstrapped.
  const attached = yield* attachInvitationOwnerReads(attachment, {
    runtimeConnectionString: accessCase.databases.runtime.connectionString,
    snapshot: world.snapshot,
  }).pipe(Effect.provideService(DatabaseIdentityEnrollmentContext, SHELL_DATABASE_IDENTITY_ENROLLMENT));

  const rows = <Row>(schema: Schema.Codec<Row, unknown>, statement: string) =>
    accessCase.admin.unsafe(statement).pipe(
      Effect.flatMap((found) => Schema.decodeUnknownEffect(Schema.Array(schema))(found)),
      Effect.orDie,
    );

  /** Every committed delivery reference of the Tenant, oldest first: the messages the source worker would pick up. */
  const deliveries = rows(
    Schema.Struct({ payload: DeliveryReferenceSchema }),
    `select payload_json as payload from core.outbox_messages
     where tenant_id = '${tenantId}'
       and topic = 'commerce.customer-context.counterparty-invitation-delivery-requested.v1'
     order by created_at, 1`,
  ).pipe(Effect.map((found) => found.map(({ payload }) => payload)));
  const deliveriesOf = (invitationId: string) =>
    deliveries.pipe(
      Effect.flatMap((all) => decodeDeliveryReferences(all)),
      Effect.orDie,
      Effect.map((all) => all.filter(({ invitationRef }) => invitationRef.resourceId === invitationId)),
    );

  const proofsOf = (invitationId: string) =>
    rows(
      ProofRowSchema,
      `select coalesce(claimant_principal_id::text, '') as claimant, (consumed_at is not null) as consumed,
              delivery_reference, expires_at::text, lifecycle, proof_reference,
              (recipient_digest is not null) as recipient_recorded, (redeemed_at is not null) as redeemed
       from commerce_customer_context.counterparty_invitation_claim_proofs
       where tenant_id = '${tenantId}' and invitation_id = '${invitationId}' order by created_at`,
    );
  const invitationOf = (invitationId: string) =>
    rows(
      InvitationRowSchema,
      `select coalesce(claimed_by_principal_id::text, '') as claimed_by, lifecycle, revision
       from commerce_customer_context.counterparty_access_invitations
       where tenant_id = '${tenantId}' and counterparty_access_invitation_id = '${invitationId}'`,
    ).pipe(Effect.map(([row]) => row));
  const grantsOf = (principalId: string) =>
    rows(
      GrantRowSchema,
      `select permission_code from commerce_customer_context.counterparty_commerce_access_grants
       where tenant_id = '${tenantId}' and principal_id = '${principalId}' and lifecycle = 'ACTIVE'
       order by permission_code`,
    ).pipe(Effect.map((found) => found.map(({ permission_code: code }) => code)));
  /** Every grant row of the principal, whatever its state: a rolled back claim leaves none. */
  const grantRowsOf = (principalId: string) =>
    rows(
      CountSchema,
      `select count(*)::int as total from commerce_customer_context.counterparty_commerce_access_grants
       where tenant_id = '${tenantId}' and principal_id = '${principalId}'`,
    ).pipe(Effect.map(([row]) => row?.total ?? 0));

  /** How many rows of the Action outbox mention the value: a committed delivery reference carries no secret. */
  const outboxMentions = (value: string) =>
    rows(
      CountSchema,
      `select count(*)::int as total from core.outbox_messages
       where tenant_id = '${tenantId}' and strpos(payload_json::text, '${value}') > 0`,
    ).pipe(Effect.map(([row]) => row?.total ?? 0));

  /** The Party Registry contact the delivery binding of a proof points at: the original address of the invitation. */
  const addressOfDelivery = Effect.fn('InvitationChain.addressOfDelivery')(function* addressOf(
    deliveryReference: string,
  ) {
    const [contactPointId = ''] = deliveryReference.split(':');
    const [row] = yield* rows(
      ContactRowSchema,
      `select display_value from party.party_contact_points
       where tenant_id = '${tenantId}' and contact_point_id = '${contactPointId}'`,
    );
    return row?.display_value ?? '';
  });

  /**
   * The owner's protected release of one committed delivery reference, asked the way Communications asks it. The
   * original-address fact is answered from the Party Registry contact of the proof's own delivery binding.
   */
  const release = Effect.fn('InvitationChain.release')(function* releaseProof(delivery: CommittedDelivery) {
    for (const proof of yield* proofsOf(delivery.invitationRef.resourceId)) {
      attached.addresses.set(proof.delivery_reference, yield* addressOfDelivery(proof.delivery_reference));
    }
    const asked = {
      binding: { attemptId: randomUUID(), intentId: randomUUID(), templateContentDigest: TEMPLATE_DIGEST },
      contactProofReference: delivery.proofReference,
      counterpartyId: delivery.counterpartyRef.resourceId,
      invitationId: delivery.invitationRef.resourceId,
      issueActionInvocationId: delivery.issueActionInvocationId,
      proofReference: delivery.proofReference,
    };
    const request = yield* decodeReleaseRequest(
      delivery.storefrontId === undefined ? asked : { ...asked, storefrontId: delivery.storefrontId },
    ).pipe(Effect.orDie);
    return yield* attached.transports.release(request);
  });

  /**
   * What the owner's outcome observer records for the invitation's NEWEST proof once Communications published an outcome
   * for its message, through the owner's own routine in the invitation's Tenant and company. No Communications request
   * exists in this world (see the evidence's "Not proven: transport"): the test is the writer, not the observer worker.
   */
  const recordOutcomeOfNewestProof = (invitationId: string, outcome: 'FAILED' | 'PENDING' | 'SENT') =>
    accessCase.admin
      .unsafe(
        `do $record$
         declare newest text; result text;
         begin
           perform set_config('ontos.tenant_id', '${tenantId}', true);
           perform set_config('ontos.legal_entity_id', '${legalEntityId}', true);
           select proof.proof_reference into newest
             from commerce_customer_context.counterparty_invitation_claim_proofs as proof
            where proof.tenant_id = '${tenantId}'::uuid and proof.invitation_id = '${invitationId}'::uuid
            order by proof.created_at desc, proof.counterparty_invitation_claim_proof_id desc
            limit 1;
           select recorded.operation_outcome into result
             from commerce_customer_context.record_invitation_communication_outcome(
                    '${tenantId}'::uuid, '${legalEntityId}'::uuid, '${invitationId}'::uuid, newest, '${outcome}', null
                  ) as recorded;
           if result is distinct from 'RECORDED' then
             raise exception 'the owner recorded nothing';
           end if;
         end
         $record$`,
      )
      .pipe(Effect.asVoid, Effect.orDie);

  return {
    attached,
    deliveries,
    deliveriesOf,
    grantRowsOf,
    grantsOf,
    invitationOf,
    outboxMentions,
    proofsOf,
    recordOutcomeOfNewestProof,
    release,
  };
});

/** What the claim link of a released proof carries: the proof, which a recipient presents to accept. */
export const claimOf = (released: CounterpartyInvitationReleaseResponse) => {
  const { claimLinkBase } = INVITATION_OWNER_FICTIONS;
  const link = released.kind === 'RELEASED' ? Redacted.value(released.claimLink) : '';
  return released.kind === 'RELEASED' && link.startsWith(claimLinkBase)
    ? { claimProof: link.slice(claimLinkBase.length), proofReference: released.proofReference }
    : undefined;
};

const B2B_APP = 'shop-b2b';

/**
 * One ACTIVE grant of a further administrator, written by the owner's own routine: `grantCounterpartyPermission` is the
 * bootstrap of the FIRST administrator, which the owner answers `CONFLICT` for the second one, unwritten.
 */
const grantFurtherAdministrator = Effect.fn('InvitationChain.grantFurtherAdministrator')(function* grantFurther(
  accessCase: AccessAdminCase,
  input: {
    readonly actorPrincipalId: string;
    readonly counterpartyId: string;
    readonly legalEntityId: string;
    readonly permissionCode: string;
    readonly principalId: string;
    readonly tenantId: string;
  },
) {
  const outcomes = yield* accessCase.admin
    .withTransaction(
      accessCase.admin
        .unsafe(
          `select set_config('ontos.tenant_id', '${input.tenantId}', true),
                  set_config('ontos.legal_entity_id', '${input.legalEntityId}', true)`,
        )
        .pipe(
          Effect.andThen(
            accessCase.admin.unsafe<{ readonly operation_outcome: string }>(
              `select operation_outcome from commerce_customer_context.grant_access(
                 '${input.tenantId}', '${input.legalEntityId}', '${input.counterpartyId}', '${input.principalId}',
                 '${input.permissionCode}', null, '${input.actorPrincipalId}', '${randomUUID()}', 'Composed proof', false)`,
            ),
          ),
        ),
    )
    .pipe(Effect.orDie);
  expect(outcomes.map(({ operation_outcome: outcome }) => outcome)).toStrictEqual(['APPLIED']);
});
/** The permissions an invitation of these proofs invites to: both are customer-delegable and Counterparty-wide. */
export const INVITED_PERMISSIONS = ['counterparty.profile.read', 'counterparty.address_book.use'] as const;
const ADMINISTRATOR_PERMISSIONS = [
  'counterparty.profile.read',
  'counterparty.address_book.use',
  'counterparty.access.read',
  'counterparty.access.manage',
] as const;

/** One storefront-backend call about a signed-in person on the B2B storefront. */
export interface ChainRequest {
  readonly body?: Schema.JsonObject;
  readonly idempotencyKey?: string;
  readonly ifMatch?: string;
  readonly method?: string;
}

export interface ChainSession {
  readonly call: (path: string, request?: ChainRequest) => Effect.Effect<Answer>;
  readonly cookie: string;
}

const entityTag = (revision: number) => `"${revision}"`;

export const expectStatus = Effect.fn(function* expectStatus(world: World, answer: Answer, status: number) {
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect(
    { status: answer.status, text: answer.text },
    `${answer.status} ${answer.text.slice(0, 400)}\n${log}`,
  ).toMatchObject({
    status,
  });
});

/** Names the case a failure belongs to, so that a run of many cases says which one broke. */
export const named = <Value, Failure, Requirements>(
  name: string,
  effect: Effect.Effect<Value, Failure, Requirements>,
) =>
  effect.pipe(
    Effect.tapCause(() =>
      Effect.sync(() => {
        process.stderr.write(`\nFAILED CASE: ${name}\n`);
      }),
    ),
  );

export const decodedAs = Effect.fn(function* decodedAs<Value, Encoded>(
  world: World,
  answer: Answer,
  schema: Schema.Codec<Value, Encoded>,
  status = 200,
) {
  yield* expectStatus(world, answer, status);
  expect(answer.headers.get('cache-control')).toBe('no-store');
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(answer.text);
});

/**
 * The composed Commerce Storefront world with the invitation owner's own pieces: Party Registry as a real process, a B2B
 * storefront, one Counterparty with its company in Party Registry, two administrators of it, and the owner's in-process
 * release over the same database. Everything an invitation of the chain needs is created through the storefront API.
 */
export const startInvitationChain = Effect.fn('InvitationChain.start')(function* start(
  accessCase: AccessAdminCase,
  composition: WorldComposition,
  build: typeof makeWorld,
) {
  const shellLog: string[] = [];
  yield* captureShellLog(shellLog);
  const ledger = makeLedger();
  const seal = { secret: '' };
  const composed = yield* build(accessCase, composition, {
    additionalStorefronts: [{ sellingLegalEntityIds: accessCase.companies.slice(0, 1), storefrontAppId: B2B_APP }],
    invitations: true,
    routeDeadlineMillis: 60_000,
    unitEnvironment: (unit, environment) => {
      const { COMMERCE_INVITATION_PROOF_SEAL_KEY: key } = environment;
      if (key !== undefined) {
        seal.secret = key;
        remember(ledger, 'invitation seal secret', key);
      }
      return rememberingEnvironment(ledger)(unit, environment);
    },
  });
  const world = recordingWorld(composed, ledger);
  const client = world.additionalStorefronts.at(0);
  expect(client).toBeDefined();
  yield* seedStorefront(accessCase, {
    allowedChannels: '["B2B"]',
    appId: B2B_APP,
    client,
    tenantId: world.tenantA,
  });
  const bearer = yield* world.accessToken(client ?? world.storefront);
  const scope = { legalEntityId: world.companyA, tenantId: world.tenantA };
  expect(seal.secret).not.toBe('');
  const owner = yield* makeInvitationOwnerReads(world, { sealSecret: seal.secret });

  const administrators = [
    yield* seedCounterpartyRepresentative(accessCase, scope),
    yield* seedCounterpartyRepresentative(accessCase, scope),
  ] as const;
  const company = yield* seedCounterpartyProfile(accessCase, scope, administrators[0].principalId);
  for (const permissionCode of ADMINISTRATOR_PERMISSIONS) {
    yield* grantCounterpartyPermission(accessCase, {
      actorPrincipalId: administrators[0].principalId,
      counterpartyId: company.counterpartyId,
      permissionCode,
      principalId: administrators[0].principalId,
      ...scope,
    });
  }
  for (const permissionCode of ADMINISTRATOR_PERMISSIONS) {
    yield* grantFurtherAdministrator(accessCase, {
      actorPrincipalId: administrators[0].principalId,
      counterpartyId: company.counterpartyId,
      permissionCode,
      principalId: administrators[1].principalId,
      ...scope,
    });
  }
  const rows = partyRowsOf(world, administrators[0].principalId);
  const organization = yield* rows.party('ORGANIZATION');
  yield* rows.counterparty(company.counterpartyId, organization);

  const sessionOf = (cookie: string): ChainSession => ({
    call: (path, request = {}) => world.storefrontCall({ bearer, channel: 'B2B', cookie, path, ...request }),
    cookie,
  });
  /**
   * Sign-in at the realm's own route. The realm allows five sign-ins a minute, and a chain signs in more people than
   * that, so a rate-limited answer is waited out.
   */
  const signedIn = Effect.fn('InvitationChain.signIn')(function* signedIn(email: string) {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const answer = yield* world.portal('sign-in/email', { body: { email, password: PORTAL_PASSWORD } });
      if (answer.status === 429) {
        yield* Effect.sleep('10 seconds');
        continue;
      }
      expect(answer.status, answer.text).toBe(200);
      return sessionOf(
        answer.headers
          .getSetCookie()
          .map((header) => header.split(';')[0] ?? '')
          .filter((pair) => pair.includes('session_token'))
          .join('; '),
      );
    }
    return yield* Effect.die('The portal realm kept rate limiting the sign-in');
  });
  const inviters = [yield* signedIn(administrators[0].email), yield* signedIn(administrators[1].email)] as const;
  const invitations = `counterparties/${company.counterpartyId}/invitations`;

  /** A person the company's contact book knows by this address, as its contact person. */
  const contactOf = Effect.fn('InvitationChain.contactOf')(function* contactOf(address: string) {
    const person = yield* rows.party('PERSON');
    yield* rows.contactPersonOf(person, organization);
    return { contactPointId: yield* rows.contact(person, address), revision: 1 };
  });

  /** One invitation created over the storefront API by an administrator, to the contact of `address`. */
  const create = Effect.fn('InvitationChain.create')(function* create(input: {
    readonly address: string;
    readonly inviter: ChainSession;
    readonly lifetime?: string;
    readonly permissions?: readonly string[];
  }) {
    const contactPoint = yield* contactOf(input.address);
    const expiresAt = DateTime.formatIso(yield* instantAhead(world, input.lifetime ?? '3 days'));
    const answer = yield* input.inviter.call(invitations, {
      body: {
        contactPoint,
        expiresAt,
        permissions: [...(input.permissions ?? INVITED_PERMISSIONS)],
        scope: 'COUNTERPARTY',
      },
      idempotencyKey: yield* uuid,
      method: 'POST',
    });
    const created = yield* decodedAs(world, answer, StorefrontCounterpartyInvitationCreateResponseSchema, 201);
    expect(created).toMatchObject({
      invitation: { state: 'PENDING' },
      notices: [{ code: 'INVITATION_DELIVERY_UNCONFIRMED' }],
      outcome: 'CREATED',
    });
    return { contactPoint, created, expiresAt, invitationId: created.invitation.invitationId };
  });

  const resend = Effect.fn('InvitationChain.resend')(function* resend(
    inviter: ChainSession,
    invitation: { readonly invitationId: string },
    revision: number,
  ) {
    const answer = yield* inviter.call(`${invitations}/${invitation.invitationId}/deliveries?scope=COUNTERPARTY`, {
      idempotencyKey: yield* uuid,
      ifMatch: entityTag(revision),
      method: 'POST',
    });
    const delivery = yield* decodedAs(world, answer, StorefrontCounterpartyInvitationDeliveryResponseSchema, 201);
    expect(delivery.outcome).toBe('RESENT');
    return { delivery: delivery.delivery, revision: delivery.invitation.revision };
  });

  /** The invitation and the delivery its owner recorded, read over the storefront API as the signed-in customer. */
  const read = Effect.fn('InvitationChain.read')(function* read(
    reader: ChainSession,
    invitation: { readonly invitationId: string },
  ) {
    const answer = yield* reader.call(`${invitations}/${invitation.invitationId}?scope=COUNTERPARTY`);
    return yield* decodedAs(world, answer, StorefrontCounterpartyInvitationReadResponseSchema, 200);
  });

  const revoke = Effect.fn('InvitationChain.revoke')(function* revoke(
    inviter: ChainSession,
    invitation: { readonly invitationId: string },
    revision: number,
  ) {
    const answer = yield* inviter.call(`${invitations}/${invitation.invitationId}?scope=COUNTERPARTY`, {
      idempotencyKey: yield* uuid,
      ifMatch: entityTag(revision),
      method: 'DELETE',
    });
    yield* expectStatus(world, answer, 204);
  });

  /** The latest committed delivery reference of the invitation, released by the owner; its proof is remembered. */
  const releaseLatest = Effect.fn('InvitationChain.releaseLatest')(function* releaseLatest(invitationId: string) {
    const delivery = (yield* owner.deliveriesOf(invitationId)).at(-1);
    expect(delivery).toBeDefined();
    if (delivery === undefined) {
      return yield* Effect.die('The invitation has no committed delivery reference');
    }
    const released = yield* owner.release(delivery).pipe(Effect.orDie);
    const claim = claimOf(released);
    if (claim !== undefined) {
      remember(ledger, 'invitation secret', claim.claimProof);
    }
    return { claim, delivery, released };
  });

  /** The same release, for a proof that must still be releasable: the claim and the released answer are never absent. */
  const releasedClaim = Effect.fn('InvitationChain.releasedClaim')(function* releasedClaim(invitationId: string) {
    const { claim, delivery, released } = yield* releaseLatest(invitationId);
    if (claim === undefined || released.kind !== 'RELEASED') {
      return yield* Effect.die('The owner released nothing');
    }
    return { claim, delivery, released };
  });

  /** Waits until the owner's own database clock has passed `instant`. */
  const untilPassed = (instant: string): Effect.Effect<void> =>
    accessCase.admin
      .unsafe<{ readonly passed: boolean }>(`select statement_timestamp() > '${instant}'::timestamptz as passed`)
      .pipe(
        Effect.orDie,
        Effect.flatMap(([row]) =>
          row?.passed === true ? Effect.void : Effect.sleep('1 second').pipe(Effect.andThen(untilPassed(instant))),
        ),
      );

  const accept = Effect.fn('InvitationChain.accept')(function* accept(
    person: ChainSession,
    invitationId: string,
    claim: { readonly claimProof: string; readonly proofReference: string },
    idempotencyKey?: string,
  ) {
    return yield* person.call(`invitations/${invitationId}/acceptance`, {
      body: { claimProof: claim.claimProof, proofReference: claim.proofReference },
      idempotencyKey: idempotencyKey ?? (yield* uuid),
      method: 'PUT',
    });
  });

  /** What the owner's `/me` shows the person: the Counterparties they hold, with their permissions. */
  const counterpartiesOf = Effect.fn('InvitationChain.counterpartiesOf')(function* counterpartiesOf(
    person: ChainSession,
  ) {
    const answer = yield* person.call('me');
    if (answer.status === 403 || answer.status === 401) {
      return [];
    }
    const subjects = yield* decodedAs(world, answer, StorefrontMeReadResponseSchema);
    return 'counterparties' in subjects ? subjects.counterparties : [];
  });

  return {
    accept,
    administrators,
    company,
    counterpartiesOf,
    create,
    invitations,
    inviters,
    ledger,
    organization,
    owner,
    read,
    release: releaseLatest,
    releasedClaim,
    resend,
    revoke,
    scope,
    sessionOf,
    shellLog,
    signedIn,
    untilPassed,
    world,
  };
});

export type InvitationChain = Effect.Success<ReturnType<typeof startInvitationChain>>;
