import { defineScopedRoutine } from '@app/core-runtime';
import type { ActionCollectorMethods } from '@app/core-runtime';
import { and, count, eq, inArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer, Match, Option, Predicate, Schema } from 'effect';

import { TargetUnknown } from '../../shared/lifecycle-errors.ts';
import { WithdrawalIdSchema } from '../../shared/lifecycle-identifiers.ts';
import {
  OutboxPayloadSchema,
  outboxProducerModuleKey,
  outboxTopic,
} from '../../shared/outbox/commerce-channel-publication-withdrawal-requested-v1.ts';
import { createWithdrawTargetCommerceChannelPublicationWithdrawalRequestedV1OutboxMessage as withdrawalRequested } from '../actions/withdraw-target-commerce-channel-publication-withdrawal-requested-v1.outbox-message.ts';
import {
  artifactChunks,
  generationAttempts,
  intentEvents,
  publicationTargets,
  publishedRevisions,
  withdrawalPathEffects,
  withdrawals,
} from '../database/schema.ts';
import { ActivationEpochSchema, PublicationTargetIdSchema } from '../domain/identifiers.ts';
import { BusinessIntentKeys, withdraw } from '../domain/intent.ts';
import type { TargetIntent } from '../domain/intent.ts';
import { originMarkSql } from '../serving/origin-mark.ts';
import { PublicPathProbe } from '../serving/public-path-probe.ts';
import { withLifecyclePersistenceFailure } from './persistence-failure.ts';
import type { LifecycleTransaction } from './transaction.ts';

/*
 * Withdrawal (#1737). Withdrawal beats everything, but only in the epoch it was issued for. One transaction records the
 * intent event and the withdrawal first (the database refuses the target's move without them), moves the target,
 * removes the pointer and every stored byte of the target and ends the attempt in flight, so the public path answers
 * `WITHDRAWN` from the first statement after the commit and nothing a late worker finishes can undo it.
 *
 * Proof of effect is separate from the decision. The four paths Channel Publication controls start `UNVERIFIED`. Three
 * can be proven here: the origin (the serving decision of the target says `WITHDRAWN`) and the part addresses (no chunk
 * of the target is stored) from the database the public routines read, and the response cache from the answer the public
 * serving path actually gives at the target's address: a 404 that no cache may store. No cache layer exists in this
 * module, so nothing stronger is claimed, and where no address can be asked the path stays unverified. The storefront
 * route is the relay of another deployment, proven only by what that deployment states and answers at the site scope;
 * without that a withdrawal stays `PARTIALLY_VERIFIED` and is never reported complete.
 *
 * A withdrawal is announced to the withdrawal worker through the outbox in the same transaction that records it, by
 * `recordAndAnnounce`, so every Action that withdraws a target emits the request; no caller has to remember to.
 */

const WITHDRAWAL_PATHS = ['ORIGIN', 'PART_URLS', 'RESPONSE_CACHE', 'STOREFRONT_ROUTE'] as const;
type WithdrawalPath = (typeof WITHDRAWAL_PATHS)[number];

const RouteProbeResultSchema = Schema.Union([
  Schema.TaggedStruct('ProvenStopped', { evidenceRef: Schema.String }),
  Schema.TaggedStruct('Unverifiable', {}),
]);

/** What of a withdrawn target the storefront route is asked about. */
export interface StorefrontRouteQuestion {
  readonly output: string;
  /** The digest the target stores, so that the relay of another document is never taken for the target's. */
  readonly publicKeyDigest: Uint8Array;
  /** The site scope of a sitemap; a feed has none. */
  readonly siteHost: string | null;
  readonly sitePathPrefix: string | null;
  readonly targetId: string;
}

/** What is proven about the storefront route of a withdrawn target. */
export class StorefrontRouteProbe extends Context.Service<
  StorefrontRouteProbe,
  { readonly stopped: (question: StorefrontRouteQuestion) => Effect.Effect<typeof RouteProbeResultSchema.Type> }
>()('@app/channel-publication/lifecycle/withdrawal/StorefrontRouteProbe') {}

/** The route is never reported proven. */
export const StorefrontRouteProbeUnavailable = Layer.succeed(StorefrontRouteProbe, {
  stopped: () => Effect.succeed({ _tag: 'Unverifiable' }),
});

const ProbeRowSchema = Schema.Struct({
  /** A count: the driver answers a bigint as text, a number or a bigint. It is 0 whenever the decision does not serve, so no proof rests on it. */
  readable_chunks: Schema.Union([Schema.BigInt, Schema.Number, Schema.String]),
  reason: Schema.String,
  serve: Schema.Boolean,
});

/** What the public path would answer for a target now, asked inside the Tenant's scope. */
export const probePublicServingRoutine = defineScopedRoutine({
  name: 'probe_public_serving',
  ownerModuleKey: 'commerce.channel-publication',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ] as const,
  resultSchema: ProbeRowSchema,
  routineKey: 'lifecycle.probe-public-serving',
  schema: 'channel_publication',
});

/** The domain event every Action that withdraws a target declares: the request to establish that the paths stopped. */
export const withdrawalDomainEvents = { [outboxTopic]: OutboxPayloadSchema } as const;

const WithdrawalAnnouncementSchema = Schema.Struct({
  activationEpoch: ActivationEpochSchema,
  targetId: PublicationTargetIdSchema,
  withdrawalId: WithdrawalIdSchema,
});
type WithdrawalAnnouncement = typeof WithdrawalAnnouncementSchema.Type;

export interface WithdrawInput {
  readonly actorPrincipalId?: string | undefined;
  /** The activation epoch the request was made for. A request of another epoch never stops the current one. */
  readonly epoch: number;
  readonly targetId: string;
}

const WithdrawnSchema = Schema.TaggedStruct('Withdrawn', {
  epoch: ActivationEpochSchema,
  withdrawalId: WithdrawalIdSchema,
});
const AlreadyWithdrawnSchema = Schema.TaggedStruct('AlreadyWithdrawn', {
  epoch: ActivationEpochSchema,
  withdrawalId: WithdrawalIdSchema,
});
const NotWithdrawnSchema = Schema.TaggedStruct('NotWithdrawn', {
  reason: Schema.Literals(['EPOCH_NOT_REACHED', 'NOTHING_TO_WITHDRAW', 'STALE_EPOCH']),
});

export const intentOf = (row: { readonly activationEpoch: number; readonly intentState: string }): TargetIntent => {
  const epoch = ActivationEpochSchema.make(row.activationEpoch);
  if (row.intentState === 'ACTIVE') {
    return { _tag: 'Active', epoch };
  }
  return row.intentState === 'WITHDRAWN' ? { _tag: 'Withdrawn', epoch } : { _tag: 'NeverActivated' };
};

const PathEffectSchema = Schema.Literals(['PROVEN_STOPPED', 'UNVERIFIED']);

const ConfirmedWithdrawal = Schema.TaggedStruct('Confirmed', {
  effects: Schema.Struct({
    ORIGIN: PathEffectSchema,
    PART_URLS: PathEffectSchema,
    RESPONSE_CACHE: PathEffectSchema,
    STOREFRONT_ROUTE: PathEffectSchema,
  }),
  state: Schema.Literals(['COMPLETE', 'PARTIALLY_VERIFIED']),
  withdrawalId: WithdrawalIdSchema,
});
const NotWithdrawnConfirmation = Schema.TaggedStruct('NotWithdrawn', {});
/** The target moved to a later epoch: its public path may answer again legitimately, so this epoch's proof is final as it was. */
const SupersededConfirmation = Schema.TaggedStruct('Superseded', {
  epoch: ActivationEpochSchema,
  withdrawalId: WithdrawalIdSchema,
});

const announceWithdrawal = Effect.fn('Withdrawal.announce')(function* announceWithdrawal(
  collector: ActionCollectorMethods<typeof withdrawalDomainEvents>,
  data: WithdrawalAnnouncement,
) {
  const event = yield* collector.addDomainEvent({
    eventType: outboxTopic,
    payloadJson: { data },
    producerModuleKey: outboxProducerModuleKey,
    subjectModuleKey: outboxProducerModuleKey,
    subjectResourceId: data.targetId,
    subjectResourceType: 'commerce.channel-publication.publication-target',
  });
  yield* collector.addOutboxMessage(event, withdrawalRequested({ data }));
});

export interface ConfirmInput {
  /** The epoch of the withdrawal the request names, from the outbox message that asked for the proof. */
  readonly epoch: number;
  readonly targetId: string;
}

export const withdrawalOver = (transaction: LifecycleTransaction) => {
  const { tenantId } = transaction.scope;

  /** The mark this database gives the public address of the target, for the answer the address has to carry. */
  const originMarkOf = (targetId: string) =>
    transaction
      .select({ mark: sql<string>`${sql.raw(originMarkSql('public_key_digest'))}` })
      .from(publicationTargets)
      .where(and(eq(publicationTargets.tenantId, tenantId), eq(publicationTargets.id, targetId)))
      .pipe(
        Effect.map(([row]) => row?.mark ?? ''),
        withLifecyclePersistenceFailure,
      );

  const lockTarget = (targetId: string) =>
    transaction
      .select()
      .from(publicationTargets)
      .where(and(eq(publicationTargets.tenantId, tenantId), eq(publicationTargets.id, targetId)))
      .for('no key update')
      .pipe(withLifecyclePersistenceFailure);

  const withdrawalOfEpoch = (targetId: string, epoch: number) =>
    transaction
      .select()
      .from(withdrawals)
      .where(
        and(
          eq(withdrawals.tenantId, tenantId),
          eq(withdrawals.targetId, targetId),
          eq(withdrawals.activationEpoch, epoch),
        ),
      )
      .pipe(withLifecyclePersistenceFailure);

  const record = Effect.fn('Withdrawal.record')(function* record(input: WithdrawInput) {
    const epoch = ActivationEpochSchema.make(input.epoch);
    const [target] = yield* lockTarget(input.targetId);
    if (target === undefined) {
      return yield* new TargetUnknown({ code: 'target_not_found' });
    }
    const decision = withdraw(intentOf(target), epoch);
    if (decision.outcome === 'ALREADY_WITHDRAWN') {
      const [existing] = yield* withdrawalOfEpoch(target.id, target.activationEpoch);
      return existing === undefined
        ? NotWithdrawnSchema.make({ reason: 'NOTHING_TO_WITHDRAW' })
        : AlreadyWithdrawnSchema.make({
            epoch: ActivationEpochSchema.make(existing.activationEpoch),
            withdrawalId: WithdrawalIdSchema.make(existing.id),
          });
    }
    if (decision.outcome !== 'WITHDRAWN') {
      return NotWithdrawnSchema.make({ reason: decision.outcome });
    }
    const key = BusinessIntentKeys.withdrawal(PublicationTargetIdSchema.make(target.id), epoch);
    const withdrawalId = yield* Effect.gen(function* recordFacts() {
      yield* transaction.insert(intentEvents).values({
        activationEpoch: epoch,
        actorPrincipalId: input.actorPrincipalId ?? null,
        businessIntentKey: key,
        kind: 'WITHDRAWN',
        targetId: target.id,
        tenantId,
      });
      const [withdrawal] = yield* transaction
        .insert(withdrawals)
        .values({
          activationEpoch: epoch,
          businessIntentKey: key,
          requestedByPrincipalId: input.actorPrincipalId ?? null,
          targetId: target.id,
          tenantId,
        })
        .returning({ id: withdrawals.id });
      if (withdrawal === undefined) {
        return Option.none();
      }
      yield* transaction
        .insert(withdrawalPathEffects)
        .values(
          WITHDRAWAL_PATHS.map((path) => ({ effect: 'UNVERIFIED', path, tenantId, withdrawalId: withdrawal.id })),
        );
      yield* transaction
        .update(publicationTargets)
        .set({ intentState: 'WITHDRAWN', version: sql`${publicationTargets.version} + 1` })
        .where(and(eq(publicationTargets.tenantId, tenantId), eq(publicationTargets.id, target.id)));
      // The pointer goes first: the database never removes the bytes of a published revision.
      yield* transaction
        .delete(publishedRevisions)
        .where(and(eq(publishedRevisions.tenantId, tenantId), eq(publishedRevisions.targetId, target.id)));
      yield* transaction
        .delete(artifactChunks)
        .where(and(eq(artifactChunks.tenantId, tenantId), eq(artifactChunks.targetId, target.id)));
      yield* transaction
        .update(generationAttempts)
        .set({ failureReason: 'ATTEMPT_SUPERSEDED', finishedAt: sql`now()`, state: 'SUPERSEDED' })
        .where(
          and(
            eq(generationAttempts.tenantId, tenantId),
            eq(generationAttempts.targetId, target.id),
            inArray(generationAttempts.state, ['RUNNING', 'UNKNOWN']),
          ),
        );
      return Option.some(withdrawal.id);
    }).pipe(withLifecyclePersistenceFailure);
    return Option.match(withdrawalId, {
      onNone: () => NotWithdrawnSchema.make({ reason: 'NOTHING_TO_WITHDRAW' }),
      onSome: (id) => WithdrawnSchema.make({ epoch, withdrawalId: WithdrawalIdSchema.make(id) }),
    });
  });

  /**
   * Withdraws the target and, when the withdrawal took effect now, asks the withdrawal worker through the outbox to
   * establish that the paths stopped. A repeat, a stale epoch and a refusal emit nothing: there is no new fact to prove.
   */
  const recordAndAnnounce = Effect.fn('Withdrawal.recordAndAnnounce')(function* recordAndAnnounce(
    collector: ActionCollectorMethods<typeof withdrawalDomainEvents>,
    input: WithdrawInput,
  ) {
    const withdrawn = yield* record(input);
    if (Predicate.isTagged(withdrawn, 'Withdrawn')) {
      const data = {
        activationEpoch: withdrawn.epoch,
        targetId: PublicationTargetIdSchema.make(input.targetId),
        withdrawalId: withdrawn.withdrawalId,
      };
      yield* announceWithdrawal(collector, data);
    }
    return withdrawn;
  });

  /**
   * Proves what is provable about a recorded withdrawal and states the rest honestly. A path already proven stays
   * proven; the state moves only toward complete, and `COMPLETE` requires all four paths.
   */
  const confirm = Effect.fn('Withdrawal.confirm')(function* confirm({ epoch, targetId }: ConfirmInput) {
    const [target] = yield* lockTarget(targetId);
    if (target === undefined) {
      return yield* new TargetUnknown({ code: 'target_not_found' });
    }
    const [withdrawal] = yield* withdrawalOfEpoch(target.id, epoch);
    if (withdrawal === undefined) {
      return NotWithdrawnConfirmation.make({});
    }
    // A request for an earlier epoch stays answerable after the target was re-activated; it proves nothing about it.
    if (target.intentState !== 'WITHDRAWN' || target.activationEpoch !== epoch) {
      return SupersededConfirmation.make({
        epoch: ActivationEpochSchema.make(epoch),
        withdrawalId: WithdrawalIdSchema.make(withdrawal.id),
      });
    }
    const [probes, [{ remaining } = { remaining: 0 }]] = yield* Effect.all(
      [
        transaction.invoke(probePublicServingRoutine, [target.id]),
        transaction
          .select({ remaining: count() })
          .from(artifactChunks)
          .where(and(eq(artifactChunks.tenantId, tenantId), eq(artifactChunks.targetId, target.id))),
      ],
      { concurrency: 1 },
    ).pipe(withLifecyclePersistenceFailure);
    const [probe] = probes;
    // The origin: the serving decision the public routines take for this target says it is withdrawn.
    const origin = probe?.serve === false && probe.reason === 'WITHDRAWN';
    const partsGone = origin && remaining === 0;
    // The response cache: what the public path answers at the target's address is a 404 that no cache may store. Nothing
    // reuses a copy without asking the origin, and the origin's answer to the asking is this one.
    const answer = origin
      ? yield* (yield* PublicPathProbe).answer({
          originMark: yield* originMarkOf(target.id),
          publicKeyDigest: target.publicKeyDigest,
          targetId: target.id,
          tenantId,
        })
      : Option.none();
    const cacheStoresNothing = Option.exists(
      answer,
      (given) =>
        Predicate.isTagged(given, 'Problem') &&
        given.kind === 'NotFound' &&
        given.status === 404 &&
        given.headers['cache-control'] === 'no-store',
    );
    const routeProbe = yield* StorefrontRouteProbe;
    const route = yield* routeProbe.stopped({
      output: target.output,
      publicKeyDigest: target.publicKeyDigest,
      siteHost: target.siteHost,
      sitePathPrefix: target.sitePathPrefix,
      targetId: target.id,
    });
    const routeEvidence = Match.value(route).pipe(
      Match.tag('ProvenStopped', ({ evidenceRef }) => Option.some(evidenceRef)),
      Match.tag('Unverifiable', () => Option.none<string>()),
      Match.exhaustive,
    );
    const proven: readonly (readonly [WithdrawalPath, Option.Option<string>])[] = [
      ['ORIGIN', origin ? Option.some(`origin-answers-withdrawn:${withdrawal.id}`) : Option.none()],
      ['PART_URLS', partsGone ? Option.some(`no-chunks-stored:${withdrawal.id}`) : Option.none()],
      [
        'RESPONSE_CACHE',
        cacheStoresNothing ? Option.some(`public-path-answer-404-no-store:${withdrawal.id}`) : Option.none(),
      ],
      ['STOREFRONT_ROUTE', routeEvidence],
    ];
    yield* Effect.forEach(
      proven,
      ([path, evidence]) =>
        Option.match(evidence, {
          onNone: () => Effect.void,
          onSome: (evidenceRef) =>
            transaction
              .update(withdrawalPathEffects)
              .set({ effect: 'PROVEN_STOPPED', evidenceRef, recordedAt: sql`now()` })
              .where(
                and(
                  eq(withdrawalPathEffects.tenantId, tenantId),
                  eq(withdrawalPathEffects.withdrawalId, withdrawal.id),
                  eq(withdrawalPathEffects.path, path),
                ),
              )
              .pipe(Effect.asVoid),
        }),
      { concurrency: 1, discard: true },
    ).pipe(withLifecyclePersistenceFailure);
    const stored = yield* transaction
      .select({ effect: withdrawalPathEffects.effect, path: withdrawalPathEffects.path })
      .from(withdrawalPathEffects)
      .where(and(eq(withdrawalPathEffects.tenantId, tenantId), eq(withdrawalPathEffects.withdrawalId, withdrawal.id)))
      .pipe(withLifecyclePersistenceFailure);
    const effectOf = (path: WithdrawalPath) =>
      stored.find((row) => row.path === path)?.effect === 'PROVEN_STOPPED'
        ? ('PROVEN_STOPPED' as const)
        : ('UNVERIFIED' as const);
    const effects = {
      ORIGIN: effectOf('ORIGIN'),
      PART_URLS: effectOf('PART_URLS'),
      RESPONSE_CACHE: effectOf('RESPONSE_CACHE'),
      STOREFRONT_ROUTE: effectOf('STOREFRONT_ROUTE'),
    };
    const state = WITHDRAWAL_PATHS.every((path) => effects[path] === 'PROVEN_STOPPED')
      ? ('COMPLETE' as const)
      : ('PARTIALLY_VERIFIED' as const);
    yield* transaction
      .update(withdrawals)
      .set({ state })
      .where(and(eq(withdrawals.tenantId, tenantId), eq(withdrawals.id, withdrawal.id)))
      .pipe(withLifecyclePersistenceFailure);
    return ConfirmedWithdrawal.make({ effects, state, withdrawalId: WithdrawalIdSchema.make(withdrawal.id) });
  });

  return { confirm, record, recordAndAnnounce };
};
