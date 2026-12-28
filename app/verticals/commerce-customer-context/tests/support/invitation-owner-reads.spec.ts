import { randomUUID } from 'node:crypto';

import {
  ActiveApplicationCompositionService,
  DatabaseIdentityEnrollmentContext,
  loadDatabaseConnectionPair,
  makeActiveApplicationCompositionService,
  ReadRuntime,
} from '@app/core-runtime';
import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import type { RegisteredGatewayInvitationHandoff } from '@app/core-runtime/auth/system-principal-context-provenance';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { CounterpartyInvitationAssessmentResponseSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import type { CounterpartyInvitationAssessmentRequest } from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import { CounterpartyInvitationReleaseResponseSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import type { CounterpartyInvitationReleaseRequest } from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { CommerceAuthenticationNamespaceRegistryLive } from '../../api/portal-auth/authentication-namespace-registry.ts';
import { CounterpartyInvitationMessageFacts } from '../../shared/domain/invitation-release-owner-ports.ts';
import { counterpartyInvitationAssessmentRead } from '../../src/api/counterparty-invitation-assessment.read.ts';
import { counterpartyInvitationReleaseRead } from '../../src/api/counterparty-invitation-release.read.ts';
import { commerceAuthSha256Live } from '../../src/portal-auth/sha256.ts';
import { asWorkload, readRuntimeOver } from './communications-owner-read-caller.spec.ts';
import { invitationReaderDecisions } from './invitation-reader-access.ts';
import type { WorkloadCall } from './communications-owner-read-caller.spec.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from './enrollment-application-composition.ts';
import { invitationProofSealerLayer, testInvitationSealSecret } from './invitation-proof-sealer.fixture.ts';

/**
 * TEST-ONLY side of the invitation owner that ANSWERS: both published owner Reads over native PostgreSQL, composed from
 * nothing but the database and what one process of a deployment is configured with (the seal secret) plus the scripted
 * identities and doubled facts of the case. Another OS process attaches the same way, which is how a restart is proven.
 */

export const INVITATION_OWNER_FICTIONS = {
  claimLinkBase: 'https://portal.example.test/claim#',
  companyName: 'FICTIONAL Inviting Company',
  intendedPermission: 'counterparty.purchase.submit',
} as const;

const AuthBindingIdSchema = Schema.String.pipe(Schema.brand('AttachedAuthBindingId'), Schema.decodeTo(Schema.String));
const ClaimIdSchema = Schema.String.pipe(Schema.brand('AttachedClaimId'), Schema.decodeTo(Schema.String));
const DeliveryIdSchema = Schema.String.pipe(Schema.brand('AttachedDeliveryId'), Schema.decodeTo(Schema.String));
const LegalEntityIdSchema = Schema.String.pipe(Schema.brand('AttachedLegalEntityId'), Schema.decodeTo(Schema.String));
const PrincipalIdSchema = Schema.String.pipe(Schema.brand('AttachedPrincipalId'), Schema.decodeTo(Schema.String));
const TenantIdSchema = Schema.String.pipe(Schema.brand('AttachedTenantId'), Schema.decodeTo(Schema.String));
const WorkerKeySchema = Schema.String.pipe(Schema.brand('AttachedWorkerKey'), Schema.decodeTo(Schema.String));

const ReaderPrincipalSchema = Schema.Struct({
  authBindingId: AuthBindingIdSchema,
  bindings: Schema.Record(Schema.String, Schema.String),
  principalId: PrincipalIdSchema,
});

/** Everything another process needs to answer for the same invitation owner; every value is FICTIONAL test data. */
export const InvitationOwnerAttachmentSchema = Schema.Struct({
  /** LABELLED DOUBLE of the original-address owner: the address each ORIGINAL delivery reference stands for. */
  addresses: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  handoffRelay: ReaderPrincipalSchema,
  handoffSystem: ReaderPrincipalSchema,
  legalEntityId: LegalEntityIdSchema,
  prepare: Schema.Struct({ claimId: ClaimIdSchema, deliveryId: DeliveryIdSchema, workerKey: WorkerKeySchema }),
  revision: Schema.String,
  sealSecret: Schema.String,
  tenantId: TenantIdSchema,
});
export type InvitationOwnerAttachment = typeof InvitationOwnerAttachmentSchema.Type;

interface SignedHandoff {
  current: Option.Option<RegisteredGatewayInvitationHandoff>;
}

/** The release call as the Shell signs it for that handoff. */
const releaseCallUnder = ({ current }: SignedHandoff): WorkloadCall =>
  Option.match(current, {
    onNone: () => ({ read: 'invitationRelease' }),
    onSome: (invitationHandoff) => ({ overrides: { invitationHandoff }, read: 'invitationRelease' }),
  });

interface Facts {
  companyName: 'APPROVED' | 'MISSING';
  /** `false` is production today: no deployment supplies the three facts, so the Reads are unavailable. */
  composed: boolean;
  /** The seal key of the Read process: `LOST` is a replaced key, which opens nothing the Actions sealed. */
  sealKey: 'LOST' | 'ORIGINAL';
}

const transportOf = (correlationId: string) => ({ correlationId, targetModuleKey: 'commerce.customer-context' });

const connect = (url: string) =>
  Layer.build(PgClient.layer({ url: Redacted.make(url) }).pipe(Layer.provideMerge(Reactivity.layer)));

/** Where a composed deployment other than the owner world's own answers: its approved composition and its database. */
export interface InvitationOwnerDeployment {
  /** The runtime login of the deployment's database; absent, the process environment names it. */
  readonly runtimeConnectionString?: string | undefined;
  /** The composition the deployment runs; absent, the owner world's own (Customer Context with Party Registry). */
  readonly snapshot?: ActiveApplicationCompositionSnapshot | undefined;
}

export const attachInvitationOwnerReads = Effect.fn('InvitationOwnerReads.attach')(function* attach(
  attachment: InvitationOwnerAttachment,
  deployment: InvitationOwnerDeployment = {},
) {
  // the revision the deployed owner runs in: it composes Party Registry too (Create and Resend ask it)
  const snapshot =
    deployment.snapshot ??
    (yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, ['party-registry']));
  if (snapshot.composition.revision !== attachment.revision) {
    return yield* Effect.die('This process composes another application revision than the invitation owner');
  }
  // The composition approves one build of this owner, and a deployed process is built as exactly that one. These Reads
  // run from source and name no build of their own: the approved identity is theirs. The static marker is not it in a
  // composition derived on a clean checkout, whose release markers include the Git revision.
  const approvedOwner = snapshot.composition.modules.find(
    ({ deployment: release }) => release.appId === ultramodernApiMarker.appId,
  );
  if (approvedOwner === undefined) {
    return yield* Effect.die('The composition approves no release of the invitation owner');
  }
  const runtimeConnectionString =
    deployment.runtimeConnectionString ?? (yield* loadDatabaseConnectionPair()).runtime.connectionString;
  const runtimeExecutor = yield* testCoreDatabase.pipe(Effect.provide(yield* connect(runtimeConnectionString)));

  const addresses = new Map<string, string>(attachment.addresses);
  const facts: Facts = { companyName: 'APPROVED', composed: true, sealKey: 'ORIGINAL' };
  const factsDouble = Context.make(CounterpartyInvitationMessageFacts, {
    approvedCompanyName: () =>
      Effect.sync(() =>
        facts.companyName === 'APPROVED' ? Option.some(INVITATION_OWNER_FICTIONS.companyName) : Option.none<string>(),
      ),
    claimLink: ({ proof }) =>
      Effect.succeed(Redacted.make(`${INVITATION_OWNER_FICTIONS.claimLinkBase}${Redacted.value(proof)}`)),
    // the company tie is proven against the real Party Registry in invitation-contact-authority.test.mts
    claimLinkConfigured: () => Effect.succeed(true),
    contactTied: () => Effect.succeed(true),
    originalAddress: ({ deliveryReference }) =>
      Effect.sync(() => Option.some(Redacted.make(addresses.get(deliveryReference) ?? ''))),
  });

  const readRuntime = yield* Layer.build(
    Layer.mergeAll(
      readRuntimeOver(
        Layer.succeed(CoreDatabase, { executor: runtimeExecutor }),
        Layer.succeed(
          ActiveApplicationCompositionService,
          makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
        ),
        {
          decisions: invitationReaderDecisions({
            enrollment: yield* DatabaseIdentityEnrollmentContext,
            executor: runtimeExecutor,
          }),
          deployment: approvedOwner.deployment,
        },
      ),
      CommerceAuthenticationNamespaceRegistryLive,
      commerceAuthSha256Live.pipe(Layer.provideMerge(NodeCrypto.layer)),
    ),
  );
  const originalSealer = yield* Layer.build(invitationProofSealerLayer(attachment.sealSecret));
  const lostSealer = yield* Layer.build(invitationProofSealerLayer(testInvitationSealSecret()));

  const servicesNow = () => {
    const sealed = Context.merge(readRuntime, facts.sealKey === 'ORIGINAL' ? originalSealer : lostSealer);
    return facts.composed ? Context.merge(sealed, factsDouble) : sealed;
  };

  /** Every owner Read as it was asked and answered: its kind, or the closed failure that refused it. */
  const reads: { readonly answer: string; readonly read: 'assessment' | 'release' }[] = [];
  /** What happens at the owner right before the next protected release answers, once. */
  const beforeRelease = { current: Effect.void } satisfies { current: Effect.Effect<void> };
  /** The proof the asking handoff is traced to, as the Shell would sign it; empty for a Shell that signs none (#2380). */
  const signedHandoff: SignedHandoff = { current: Option.none() };

  /** How Communications reaches the safe assessment: the real Read, its answer carried through the published wire form. */
  const assessment = (question: CounterpartyInvitationAssessmentRequest) =>
    Effect.suspend(() =>
      ReadRuntime.use((runtime) =>
        runtime.runRead({
          input: question,
          principal: asWorkload(attachment, { read: 'invitationAssessment' }),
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
              principal: asWorkload(attachment, releaseCallUnder(signedHandoff)),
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

  return { addresses, beforeRelease, facts, reads, signedHandoff, transports: { assessment, release } };
});
