import { createHash, randomUUID } from 'node:crypto';

import {
  ActiveApplicationCompositionService,
  loadDatabaseConnectionPair,
  makeActiveApplicationCompositionService,
  ReadRuntime,
} from '@app/core-runtime';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { CounterpartyInvitationAssessmentResponseSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import type { CounterpartyInvitationAssessmentRequest } from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import { CounterpartyInvitationReleaseResponseSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import type { CounterpartyInvitationReleaseRequest } from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import type { CommunicationRequestEncoded } from '@app/communications-contracts/communication-request';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { CommerceAuthenticationNamespaceRegistryLive } from '../../api/portal-auth/authentication-namespace-registry.ts';
import { OutboxPayloadSchema as DeliveryReferenceSchema } from '../../shared/outbox/commerce-customer-context-counterparty-invitation-delivery-requested-v1.ts';
import { AccessInstantSchema } from '../../shared/domain/access-contract.ts';
import { CounterpartyInvitationMessageFacts } from '../../shared/domain/invitation-release-owner-ports.ts';
import { invitationDeliveryRequestedPayload } from '../../src/actions/invitation-action-support.ts';
import { counterpartyInvitationAssessmentRead } from '../../src/api/counterparty-invitation-assessment.read.ts';
import { counterpartyInvitationReleaseRead } from '../../src/api/counterparty-invitation-release.read.ts';
import type { PortalAuthSubmission } from '../../src/portal-auth/communications/communication-request-submitter.ts';
import { PortalAuthCommunicationSourceGateway } from '../../src/workers/portal-auth-communication-source-gateway.ts';
import { SubmitPortalAuthCommunicationRequestRejected } from '../../src/workers/submit-portal-auth-communication-request-rejected.ts';
import { handleSubmitCounterpartyInvitationCommunicationRequest } from '../../src/workers/submit-counterparty-invitation-communication-request.worker.ts';
import {
  asWorkload,
  claimDelivery,
  INVITATION_ASSESS_KEY,
  INVITATION_RELEASE_KEY,
  ORIGIN_KEY,
  PREPARE_WORKER,
  readerPrincipal,
  readRuntimeOver,
  seedReaderPrincipals,
} from './communications-owner-read-caller.spec.ts';
import type { ReaderTenant } from './communications-owner-read-caller.spec.ts';
import {
  counterpartyAccessOwnerRun,
  counterpartyInvitationOwnerRequest,
  prepareCounterpartyInvitationClaimPayload,
  withCounterpartyAccessPort,
} from './counterparty-invitation-acceptance.ts';
import {
  CreatedInvitationBodySchema,
  deployedCounterpartyInvitationOwner,
  deliveryMessages,
  openedProof,
  proofRows,
  refuseDeliveryAfterStaging,
  tablesHolding,
} from './counterparty-invitation-deployed-owner.spec.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from './counterparty-invitation-proof-capture.ts';
import { invitationProofSealerLayer, testInvitationSealSecret } from './invitation-proof-sealer.fixture.ts';

/**
 * PUBLISHED TEST-ONLY seam (`@app/commerce-customer-context/testing/invitation-communications`): the REAL Counterparty
 * invitation owner (#326) as a Communications suite reaches it, over native PostgreSQL.
 *
 * What is REAL: the governed create, resend and revoke Actions of the DEPLOYED default API with Core's Action runtime and the
 * owner routines; the sealed proof and its committed reference-only delivery message; the source worker's handler, which
 * builds the Communication Request from that message; and BOTH published owner Reads (assessment and protected release)
 * through Core's Read runtime, its admission of the registered Communications workload, the owner overlay and the real sealer.
 *
 * LABELLED DOUBLES and scripts: the three owner facts no deployment composes (approved company name, original address, claim
 * link); the grant engine of the Read gate (every check answers "has") and the sealed workload context the Shell would sign;
 * the claimed handoff delivery that context names; the seal secret and the gateway issuer. NOT RUN: the relay hop between
 * the committed message and the source worker, the Shell, and any HTTP leg of the two Reads.
 */

export const INVITATION_OWNER_FICTIONS = {
  claimLinkBase: 'https://portal.example.test/claim#',
  companyName: 'FICTIONAL Inviting Company',
  intendedPermission: 'counterparty.purchase.submit',
} as const;

const SUBMIT_WORKER = 'commerce.customer-context.submit-counterparty-invitation-communication-request';
const REQUESTED_TOPIC = 'commerce.customer-context.counterparty-invitation-communication-requested.v1';
const OWNER = 'commerce.customer-context';

export type InvitationDeliveryReference = typeof DeliveryReferenceSchema.Type;
const decodeDeliveryReference = Schema.decodeUnknownEffect(DeliveryReferenceSchema);
const decodeDeliveryReferences = Schema.decodeUnknownEffect(Schema.Array(DeliveryReferenceSchema));
const decodeCreated = Schema.decodeUnknownEffect(CreatedInvitationBodySchema);
const MutatedBodySchema = Schema.Struct({
  invitation: Schema.Struct({ revision: Schema.Finite }),
  outcome: Schema.String,
});
const decodeMutated = Schema.decodeUnknownEffect(MutatedBodySchema);

/** One committed invitation as its administrator holds it, and the delivery message its latest operation committed. */
export interface CommittedInvitation {
  readonly address: string;
  readonly delivery: InvitationDeliveryReference;
  readonly invitationId: string;
  readonly revision: number;
}

interface Facts {
  companyName: 'APPROVED' | 'MISSING';
  /** `false` is production today: no deployment supplies the three facts, so the Reads are unavailable. */
  composed: boolean;
  /** The seal key of the Read process: `LOST` is a replaced key, which opens nothing the Actions sealed. */
  sealKey: 'LOST' | 'ORIGINAL';
}

const transportOf = (correlationId: string) => ({ correlationId, targetModuleKey: OWNER });
const nextAddress = () => `invitee-${randomUUID().slice(0, 8)}@example.test`;
const invitationRefOf = ({ delivery }: CommittedInvitation) => delivery.invitationRef;

const connect = (url: string) =>
  Layer.build(PgClient.layer({ url: Redacted.make(url) }).pipe(Layer.provideMerge(Reactivity.layer)));

export const makeInvitationOwnerWorld = Effect.fn('InvitationCommunicationsWorld.owner')(function* makeOwnerWorld() {
  const owner = yield* deployedCounterpartyInvitationOwner();
  const { fixture, realm } = owner;
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* connect(connections.admin.connectionString);
  const runtimeExecutor = yield* testCoreDatabase.pipe(
    Effect.provide(yield* connect(connections.runtime.connectionString)),
  );

  // the Communications principals the Shell would name: the handoff job and the integration principal that started it
  const handoffSystem = readerPrincipal([INVITATION_ASSESS_KEY, INVITATION_RELEASE_KEY]);
  const handoffRelay = readerPrincipal(
    [ORIGIN_KEY, INVITATION_ASSESS_KEY, INVITATION_RELEASE_KEY],
    randomUUID(),
    randomUUID(),
  );
  const prepare = yield* Effect.gen(function* seedCaller() {
    yield* seedReaderPrincipals(realm.tenantId, [
      { ...handoffSystem, kind: 'system', subjectType: '' },
      { ...handoffRelay, kind: 'integration', subjectType: 'api_key' },
    ]);
    return yield* claimDelivery(realm.tenantId, PREPARE_WORKER);
  }).pipe(Effect.provide(admin));
  // the claimed delivery is scripted: it must not stay behind as work of the shared database
  yield* Effect.addFinalizer(() =>
    fixture.admin
      .execute(
        sql`delete from core.outbox_deliveries where outbox_delivery_id = ${prepare.deliveryId}::uuid`,
        'objects',
      )
      .pipe(Effect.ignore),
  );
  const tenant: ReaderTenant = {
    handoffRelay,
    handoffSystem,
    legalEntityId: realm.legalEntityId,
    prepare,
    revision: fixture.compositionRevision,
    tenantId: realm.tenantId,
  };

  /** LABELLED DOUBLE of the original-address owner: the address the ORIGINAL delivery reference stands for. */
  const addresses = new Map<string, string>();
  const facts: Facts = { companyName: 'APPROVED', composed: true, sealKey: 'ORIGINAL' };
  const factsDouble = Context.make(CounterpartyInvitationMessageFacts, {
    approvedCompanyName: () =>
      Effect.sync(() =>
        facts.companyName === 'APPROVED' ? Option.some(INVITATION_OWNER_FICTIONS.companyName) : Option.none<string>(),
      ),
    claimLink: ({ proof }) =>
      Effect.succeed(Redacted.make(`${INVITATION_OWNER_FICTIONS.claimLinkBase}${Redacted.value(proof)}`)),
    originalAddress: ({ deliveryReference }) =>
      Effect.sync(() => Redacted.make(addresses.get(deliveryReference) ?? '')),
  });

  const readRuntime = yield* Layer.build(
    Layer.mergeAll(
      readRuntimeOver(
        Layer.succeed(CoreDatabase, { executor: runtimeExecutor }),
        Layer.succeed(
          ActiveApplicationCompositionService,
          makeActiveApplicationCompositionService(Effect.succeed(owner.snapshot)),
        ),
      ),
      CommerceAuthenticationNamespaceRegistryLive,
      NodeCrypto.layer,
    ),
  );
  const originalSealer = yield* Layer.build(invitationProofSealerLayer(owner.sealSecret));
  const lostSealer = yield* Layer.build(invitationProofSealerLayer(testInvitationSealSecret()));

  const servicesNow = () => {
    const sealed = Context.merge(readRuntime, facts.sealKey === 'ORIGINAL' ? originalSealer : lostSealer);
    return facts.composed ? Context.merge(sealed, factsDouble) : sealed;
  };

  /** Every owner Read as it was asked and answered: its kind, or the closed failure that refused it. */
  const reads: { readonly answer: string; readonly read: 'assessment' | 'release' }[] = [];
  /** What happens at the owner right before the next protected release answers, once. */
  const beforeRelease = { current: Effect.void } satisfies { current: Effect.Effect<void> };

  /** How Communications reaches the safe assessment: the real Read, its answer carried through the published wire form. */
  const assessment = (question: CounterpartyInvitationAssessmentRequest) =>
    Effect.suspend(() =>
      ReadRuntime.use((runtime) =>
        runtime.runRead({
          input: question,
          principal: asWorkload(tenant, { read: 'invitationAssessment' }),
          registration: counterpartyInvitationAssessmentRead,
          transport: transportOf(randomUUID()),
        }),
      ).pipe(Effect.provide(servicesNow())),
    ).pipe(
      Effect.flatMap(Schema.encodeUnknownEffect(CounterpartyInvitationAssessmentResponseSchema)),
      Effect.flatMap(Schema.decodeUnknownEffect(CounterpartyInvitationAssessmentResponseSchema)),
      Effect.tap(({ kind }) => Effect.sync(() => reads.push({ answer: kind, read: 'assessment' }))),
      Effect.tapError(({ _tag }) => Effect.sync(() => reads.push({ answer: _tag, read: 'assessment' }))),
      Effect.mapError(() => ({ status: 503 })),
    );

  /** How Communications reaches the protected release of one attempt, the same way. */
  const release = (question: CounterpartyInvitationReleaseRequest) =>
    Effect.suspend(() => {
      const before = beforeRelease.current;
      beforeRelease.current = Effect.void;
      return before;
    }).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          ReadRuntime.use((runtime) =>
            runtime.runRead({
              input: question,
              principal: asWorkload(tenant, { read: 'invitationRelease' }),
              registration: counterpartyInvitationReleaseRead,
              transport: transportOf(randomUUID()),
            }),
          ).pipe(Effect.provide(servicesNow())),
        ),
      ),
      Effect.flatMap(Schema.encodeUnknownEffect(CounterpartyInvitationReleaseResponseSchema)),
      Effect.flatMap(Schema.decodeUnknownEffect(CounterpartyInvitationReleaseResponseSchema)),
      Effect.tap(({ kind }) => Effect.sync(() => reads.push({ answer: kind, read: 'release' }))),
      Effect.tapError(({ _tag }) => Effect.sync(() => reads.push({ answer: _tag, read: 'release' }))),
      Effect.mapError(() => ({ status: 503 })),
    );

  const messages = deliveryMessages(owner).pipe(
    Effect.flatMap((rows) => decodeDeliveryReferences(rows.map(({ payload }) => payload))),
    Effect.orDie,
  );

  /** The one delivery message committed since `known`. */
  const newMessageSince = Effect.fn('InvitationCommunicationsWorld.newMessage')(function* newMessage(
    known: readonly InvitationDeliveryReference[],
  ) {
    const seen = new Set(known.map(({ proofReference }) => proofReference));
    const [message, ...others] = (yield* messages).filter(({ proofReference }) => !seen.has(proofReference));
    if (message === undefined || others.length > 0) {
      return yield* Effect.die('The Action did not commit exactly one delivery message');
    }
    return message;
  });

  /** One invitation created by the governed Action, with the delivery message that committed with it. */
  const create = Effect.fn('InvitationCommunicationsWorld.create')(function* createInvitation() {
    const deliveryReference = `contact-point-${randomUUID()}`;
    const address = nextAddress();
    addresses.set(deliveryReference, address);
    const known = yield* messages;
    const response = yield* owner.runAction(
      'create-counterparty-access-invitation',
      yield* owner.createPayload(deliveryReference),
      randomUUID(),
    );
    const { invitation, outcome } = yield* decodeCreated(response.body).pipe(Effect.orDie);
    if (response.status !== 200 || outcome !== 'CREATED') {
      return yield* Effect.die('The governed create Action created no invitation');
    }
    const committed: CommittedInvitation = {
      address,
      delivery: yield* newMessageSince(known),
      invitationId: invitation.invitationRef.resourceId,
      revision: invitation.revision,
    };
    return committed;
  });

  /** The governed resend: another proof, another delivery message; the earlier one is revoked by the owner. */
  const resend = Effect.fn('InvitationCommunicationsWorld.resend')(function* resendInvitation(
    invitation: CommittedInvitation,
  ) {
    const known = yield* messages;
    const response = yield* owner.runAction(
      'resend-counterparty-access-invitation',
      {
        counterpartyRef: owner.counterpartyRef,
        expectedRevision: invitation.revision,
        invitationRef: invitationRefOf(invitation),
        scope: { kind: 'counterparty' },
      },
      randomUUID(),
    );
    const body = yield* decodeMutated(response.body).pipe(Effect.orDie);
    if (response.status !== 200 || body.outcome !== 'RESENT') {
      return yield* Effect.die('The governed resend Action resent nothing');
    }
    return { ...invitation, delivery: yield* newMessageSince(known), revision: body.invitation.revision };
  });

  const revoke = Effect.fn('InvitationCommunicationsWorld.revoke')(function* revokeInvitation(
    invitation: CommittedInvitation,
  ) {
    const response = yield* owner.runAction(
      'revoke-counterparty-access-invitation',
      {
        counterpartyRef: owner.counterpartyRef,
        expectedRevision: invitation.revision,
        invitationRef: invitationRefOf(invitation),
        reason: 'FICTIONAL revocation',
        scope: { kind: 'counterparty' },
      },
      randomUUID(),
    );
    const body = yield* decodeMutated(response.body).pipe(Effect.orDie);
    if (response.status !== 200 || body.outcome !== 'REVOKED') {
      yield* Effect.die('The governed revoke Action revoked nothing');
    }
  });

  const asDatabaseOwner = (statement: ReturnType<typeof sql>) =>
    fixture.admin
      .transaction((transaction) =>
        transaction
          .execute(sql`set local session_replication_role = 'replica'`, 'objects')
          .pipe(Effect.andThen(() => transaction.execute(statement, 'objects'))),
      )
      .pipe(Effect.asVoid, Effect.orDie);

  /** The proof the owner sealed for one delivery message, opened with the test secret (no product path can). */
  const proofOf = Effect.fn('InvitationCommunicationsWorld.proofOf')(function* sealedProof(
    delivery: InvitationDeliveryReference,
  ) {
    const rows = yield* proofRows(owner).pipe(Effect.orDie);
    const row = rows.find(({ proof_reference }) => proof_reference === delivery.proofReference);
    if (row === undefined) {
      return yield* Effect.die('The owner holds no such proof');
    }
    return yield* openedProof(owner, row).pipe(Effect.orDie);
  });

  /** Whether `proof` is the one whose digest the owner registered for this delivery message. */
  const isProofOf = (delivery: InvitationDeliveryReference, proof: string) =>
    proofRows(owner).pipe(
      Effect.map((rows) =>
        rows.some(
          (row) =>
            row.proof_reference === delivery.proofReference &&
            row.secret_digest === createHash('sha256').update(proof).digest('hex'),
        ),
      ),
      Effect.orDie,
    );

  /** Owner-role rewrites that stand for facts time or another operation would have committed. */
  const expire = (invitation: CommittedInvitation) =>
    asDatabaseOwner(
      sql`with passed as (
            update commerce_customer_context.counterparty_access_invitations
            set expires_at = date_trunc('milliseconds', statement_timestamp()) - interval '1 second'
            where tenant_id = ${realm.tenantId}::uuid
              and counterparty_access_invitation_id = ${invitation.invitationId}::uuid returning expires_at
          )
          update commerce_customer_context.counterparty_invitation_claim_proofs as proof
          set expires_at = passed.expires_at, created_at = passed.expires_at - interval '1 second'
          from passed where proof.tenant_id = ${realm.tenantId}::uuid
            and proof.invitation_id = ${invitation.invitationId}::uuid`,
    );
  const inviterPermission = (permission: 'counterparty.access.manage' | 'counterparty.access.read') =>
    asDatabaseOwner(
      sql`update commerce_customer_context.counterparty_commerce_access_grants set permission_code = ${permission}
          where tenant_id = ${realm.tenantId}::uuid and principal_id = ${realm.inviterPrincipalId}::uuid`,
    );

  /** The invitee redeems the proof through the owner's own redemption, as enrollment does before the claim. */
  const claim = Effect.fn('InvitationCommunicationsWorld.claim')(function* redeem(invitation: CommittedInvitation) {
    yield* prepareCounterpartyInvitationClaimPayload(fixture, realm, {
      claimProofReference: invitation.delivery.proofReference,
      invitationId: invitation.invitationId,
      secret: yield* proofOf(invitation.delivery),
    });
  });

  /**
   * One invitation of the owner port whose owner transaction is still OPEN, and the reference its delivery message would
   * carry: the premature visibility a race would give, injected here (the product commits both together). `settle` commits
   * or rolls the owner transaction back.
   */
  const openCreation = Effect.fn('InvitationCommunicationsWorld.openCreation')(function* held() {
    const deliveryReference = `contact-point-${randomUUID()}`;
    const address = nextAddress();
    addresses.set(deliveryReference, address);
    const capture = makeCapturingCounterpartyInvitationProofSealer(owner.sealSecret);
    const inviting = yield* counterpartyAccessOwnerRun(realm);
    const expiresAt = Schema.decodeUnknownSync(AccessInstantSchema)(yield* inviting.expiryInOneDay);
    const actionInvocationId = randomUUID();
    const staged = yield* Deferred.make<InvitationDeliveryReference>();
    const verdict = yield* Deferred.make<'COMMIT' | 'ROLLBACK'>();
    const fiber = yield* inviting
      .run((transaction) =>
        withCounterpartyAccessPort(realm, transaction, capture.live, (port) =>
          port.createInvitation({
            ...counterpartyInvitationOwnerRequest(realm),
            actionInvocationId,
            deliveryMethod: 'VERIFIED_CONTACT_POINT',
            deliveryReference,
            expiresAt,
            intendedPermissions: [INVITATION_OWNER_FICTIONS.intendedPermission],
            reason: 'FICTIONAL open creation',
          }),
        ).pipe(
          Effect.orDie,
          Effect.flatMap((created) =>
            created.outcome === 'CREATED' && created.deliveryRequest !== undefined
              ? decodeDeliveryReference(
                  invitationDeliveryRequestedPayload({
                    deliveryRequest: created.deliveryRequest,
                    invitation: created.invitation,
                    issueActionInvocationId: actionInvocationId,
                    legalEntityId: realm.legalEntityId,
                  }),
                ).pipe(Effect.orDie)
              : Effect.die('The owner port created no invitation'),
          ),
          Effect.tap((reference) => Deferred.succeed(staged, reference)),
          Effect.andThen(() => Deferred.await(verdict)),
          Effect.flatMap((decision) =>
            decision === 'COMMIT' ? Effect.void : Effect.die('FICTIONAL failure before commit'),
          ),
        ),
      )
      .pipe(Effect.forkChild);
    yield* Effect.addFinalizer(() => Deferred.succeed(verdict, 'ROLLBACK').pipe(Effect.asVoid));
    const delivery = yield* Deferred.await(staged);
    return {
      address,
      delivery,
      settle: (decision: 'COMMIT' | 'ROLLBACK') =>
        Deferred.succeed(verdict, decision).pipe(
          Effect.andThen(Fiber.await(fiber)),
          Effect.flatMap((exit) =>
            Exit.isSuccess(exit) === (decision === 'COMMIT')
              ? Effect.void
              : Effect.die('The owner transaction did not end as asked'),
          ),
        ),
    };
  });

  /**
   * The real source worker of one committed delivery reference: it builds the Communication Request from the reference
   * alone and hands it to `submit`, the only part the caller stands in for. A submission that fails is the retryable
   * "Communications unavailable" of the real gateway.
   */
  const publish = <Failure>(
    delivery: InvitationDeliveryReference,
    submit: (request: CommunicationRequestEncoded) => Effect.Effect<PortalAuthSubmission, Failure>,
  ) => {
    const context: OutboxWorkerHandlerContext = {
      attemptNumber: 1,
      claimId: `claim:${delivery.proofReference}`,
      compositionRevision: fixture.compositionRevision,
      consumerModuleKey: OWNER,
      deliveryId: randomUUID(),
      domainEventId: randomUUID(),
      messageId: randomUUID(),
      producerModuleKey: OWNER,
      tenantId: realm.tenantId,
      tenantSequenceNo: 1n,
      topic: REQUESTED_TOPIC,
      workerKey: SUBMIT_WORKER,
    };
    return handleSubmitCounterpartyInvitationCommunicationRequest({ delivery }, context).pipe(
      Effect.provideService(PortalAuthCommunicationSourceGateway, {
        submit: (request) =>
          submit(request).pipe(
            Effect.mapError(
              () =>
                new SubmitPortalAuthCommunicationRequestRejected({
                  code: 'COMMUNICATIONS_UNAVAILABLE',
                  reason: 'The Communications intake of this case answered nothing',
                  retryable: true,
                }),
            ),
          ),
      }),
    );
  };

  /** What the owner holds that a transport must never change: claims, grants and proofs of the Tenant. */
  const ownerCounts = fixture.admin
    .execute<{ readonly claims: number; readonly grants: number; readonly proofs: number }>(
      sql`select
            (select count(*)::int from commerce_customer_context.counterparty_invitation_claim_attempts
             where tenant_id = ${realm.tenantId}::uuid) as claims,
            (select count(*)::int from commerce_customer_context.counterparty_commerce_access_grants
             where tenant_id = ${realm.tenantId}::uuid) as grants,
            (select count(*)::int from commerce_customer_context.counterparty_invitation_claim_proofs
             where tenant_id = ${realm.tenantId}::uuid) as proofs`,
      'objects',
    )
    .pipe(
      Effect.flatMap(([row]) => (row === undefined ? Effect.die('No owner counts') : Effect.succeed(row))),
      Effect.orDie,
    );

  return {
    beforeRelease,
    claim,
    create,
    expire,
    facts,
    isProofOf,
    legalEntityId: realm.legalEntityId,
    loseInviterAuthority: inviterPermission('counterparty.access.read'),
    messages,
    openCreation,
    ownerCounts,
    publish,
    reads,
    /** Fails the governed create at its delivery message, after the proof was sealed; the result removes the failure. */
    refuseDelivery: refuseDeliveryAfterStaging(owner),
    resend,
    restoreInviterAuthority: inviterPermission('counterparty.access.manage'),
    revoke,
    /** The governed create exactly as asked, whatever it answers: its HTTP status. */
    tryCreate: owner.createPayload(`contact-point-${randomUUID()}`).pipe(
      Effect.flatMap((payload) => owner.runAction('create-counterparty-access-invitation', payload, randomUUID())),
      Effect.map(({ status }) => status),
      Effect.orDie,
    ),
    /** Every table of Core and of this owner that holds the value anywhere in a row. */
    tablesHolding: (value: string) => tablesHolding(owner, value),
    tenantId: realm.tenantId,
    transports: { assessment, release },
  };
});
export type InvitationOwnerWorld = Effect.Success<ReturnType<typeof makeInvitationOwnerWorld>>;
export type InvitationSubmission = PortalAuthSubmission;
