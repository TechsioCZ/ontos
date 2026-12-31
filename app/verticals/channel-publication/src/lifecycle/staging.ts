import { trustedNow } from '@app/core-runtime';
import { and, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { Array as Arr, DateTime, Effect, Option, Predicate, Schema } from 'effect';
import type { Data, Effect as EffectType } from 'effect';

import { AttemptFenced, LifecycleUnavailable } from '../../shared/lifecycle-errors.ts';
import {
  changeSignals,
  artifactChunks,
  attemptItems,
  generationAttempts,
  invalidations,
  publicationRevisions,
  publicationTargets,
  publishedRevisions,
  revisionArtifacts,
  revisionEvidence,
  sourceEvidence,
} from '../database/schema.ts';
import { BuildReportSchema, notBuiltDetail, NotBuiltReasonSchema } from '../ports/output-builder.ts';
import type { BuildReport, ItemRecords, OutputBuilders } from '../ports/output-builder.ts';
import { ArtifactSetProblemSchema, artifactSetProblem, chunksOf, isPrimaryKind } from './artifacts.ts';
import { boundedText, fitDiagnostics, operatorSafeText, storableText } from './diagnostics.ts';
import type { FailureDiagnostics } from './diagnostics.ts';
import { RETENTION_GATE_CODE } from './evidence.ts';
import { droppedFrom, JUDGED_WHOLE_SET, recordAttemptItems, recordsOfReport } from './item-records.ts';
import { holdOfferKeys } from './offer-keys.ts';
import { withLifecyclePersistenceFailure } from './persistence-failure.ts';
import { gateFindingsOf, publicLeaksOf } from './public-gate.ts';
import type { LifecycleTransaction } from './transaction.ts';

/*
 * Staging a candidate (#1734): the step between a builder's answer and the switch. In one transaction it checks that the
 * caller still holds the running attempt, that the artifacts are one consistent set whose declared digests match their
 * bytes, and that the owner stated the set complete; then it stores the owner evidence, the revision, its artifacts and
 * its chunks, and completes the attempt with the bounded report of its build and the per-item record, which is how an
 * item the candidate leaves out can be explained afterwards (#1742). A candidate that cannot be staged ends its attempt as failed with a safe
 * reason and stores nothing else. Staging never publishes: only the switch makes a revision the published one.
 *
 * A file that would drop an item of the published one that nothing confirms gone is not issued either: a recipient reads
 * an item left out as ended. The published revision stays within its bounds, the attempt says which items are in doubt,
 * and an item that was never published is only reported.
 *
 * What a build that produced nothing does to the published revision (#1724, #1728): only `NO_ELIGIBLE_ITEMS`, the
 * owners' proof that the eligible set is complete and empty, ends it, and it does so by recording a known invalidation of
 * the target, which also makes every candidate staged before it unissuable. The target stays active in its epoch, so its
 * address answers "temporarily not issued" and not "gone" (withdrawal is a different fact and needs its own intent), the
 * stored bytes are not served from that moment, and the next attempt that builds a valid set is issued as usual. Every
 * other reason, an owner outage included, keeps the published revision exactly as it was.
 */

type BuildOutcome = EffectType.Success<ReturnType<(typeof OutputBuilders)['Service']['build']>>;
export type BuiltCandidate = Extract<BuildOutcome, { readonly _tag: 'Built' }>;
type NotBuilt = Extract<BuildOutcome, { readonly _tag: 'NotBuilt' }>;

/** Why an attempt ended without a candidate. The text is stored and shown to the authorized operator, so it is fixed. */
const NotStagedReasonSchema = Schema.Union([
  ArtifactSetProblemSchema,
  NotBuiltReasonSchema,
  Schema.Literals([
    'ARTIFACT_NAME_REUSED',
    'ATTEMPT_SUPERSEDED',
    'COMPLETENESS_NOT_ESTABLISHED',
    'PUBLIC_DOCUMENT_NOT_ALLOWED',
  ]),
]);
export type NotStagedReason = typeof NotStagedReasonSchema.Type;
const isNotStagedReason = Schema.is(NotStagedReasonSchema);

/** The parts of a stored failure detail that a repeated staging answers again. */
const decodeStoredDetail = Schema.decodeUnknownOption(
  Schema.Struct({
    detail: Schema.optionalKey(Schema.String),
    report: Schema.optionalKey(BuildReportSchema),
    reportTruncated: Schema.optionalKey(Schema.Number),
  }),
);

/** The most characters of a builder's code, as its port bounds it. */
const CODE_MAX_LENGTH = 100;

/** What became of the target's published revision when an attempt ended without a candidate. */
export const PublishedAfterAttemptSchema = Schema.Literals(['ENDED', 'KEPT', 'NOTHING_PUBLISHED']);
export type PublishedAfterAttempt = typeof PublishedAfterAttemptSchema.Type;

export interface StageInput {
  readonly attemptId: string;
  /** Whether the owners confirmed the whole context when the attempt started and it still held at the end. */
  readonly contextVerified: boolean;
  /** The token the worker received with its lease. A different stored token means the lease was taken. */
  readonly fencingToken: number;
  readonly outcome: BuildOutcome;
}

export type StageResult = Data.TaggedEnum<{
  NotStaged: {
    /** The builder's finer code, for a build that produced nothing; stored with the reason on the attempt. */
    readonly code?: string | undefined;
    /** The builder's text for the operator, as the builder stated it; stored with the attempt as `failure_detail`. */
    readonly detail?: string | undefined;
    readonly publishedRevision?: PublishedAfterAttempt | undefined;
    readonly reason: NotStagedReason;
    /** The builder's report cut to the bounded copy that is stored for the operator, and how many entries were left out. */
    readonly report?: BuildReport | undefined;
    readonly reportTruncated?: number | undefined;
    /** The build leaves out an item of the published file that its owner or the Tenant withdrew: it cannot be kept. */
    readonly withdrawsPublished?: boolean | undefined;
  };
  Staged: {
    readonly artifacts: readonly { readonly id: string; readonly name: string }[];
    readonly revisionId: string;
  };
}>;

const CHUNKS_PER_INSERT = 8;
/** The code of an attempt held because of a published item in doubt, and how many of them its detail names. */
const PUBLISHED_ITEM_NOT_VERIFIED = 'PUBLISHED_ITEM_NOT_VERIFIED';
const NAMED_ITEMS_IN_DOUBT = 3;
const EVIDENCE_PER_INSERT = 1000;

const earliest = (instants: readonly (DateTime.Utc | undefined)[]): Option.Option<DateTime.Utc> =>
  Option.fromUndefinedOr(
    Arr.sort(Arr.getSomes(instants.map((instant) => Option.fromUndefinedOr(instant))), DateTime.Order)[0],
  );

/** The most owner evidence entries kept on an attempt that ended on an empty set; a builder states a handful. */
const MAX_PROOF_EVIDENCE = 20;

type OwnerEvidenceOf = BuiltCandidate['evidence'][number];

/** One owner statement as a stored row of the attempt. */
const evidenceRowOf = (
  tenantId: string,
  attemptId: string,
  evidence: OwnerEvidenceOf,
  role: 'COMPLETENESS' | 'INPUT',
) => ({
  attemptId,
  completeness: role === 'COMPLETENESS' ? ('COMPLETE' as const) : null,
  contractVersion: storableText(operatorSafeText(evidence.contractVersion)),
  observedAt: DateTime.toDate(evidence.observedAt),
  owner: evidence.owner,
  reference: storableText(operatorSafeText(evidence.reference)),
  role,
  tenantId,
  validUntil: evidence.validUntil === undefined ? null : DateTime.toDate(evidence.validUntil),
});

/** The text stored as the attempt's failure: the reason, and the builder's finer code when it adds to it. */
const failureTextOf = (reason: NotStagedReason, code: string | undefined): string =>
  code === undefined || code === reason ? reason : `${reason}:${code}`;

/**
 * The reason an attempt is stored with. An empty set the owners did not prove (no evidence, or a context that was not
 * confirmed) is not a fact about the items and is stored as what it is: an unestablished set, or an unverified context.
 */
const unprovenEmptySetReason = (
  reason: NotBuilt['reason'],
  proven: boolean,
  contextVerified: boolean,
): NotStagedReason => {
  if (reason !== 'NO_ELIGIBLE_ITEMS' || proven) {
    return reason;
  }
  return contextVerified ? 'ELIGIBLE_SET_NOT_ESTABLISHED' : 'CONTEXT_NOT_VERIFIED';
};

/** A stored row the database was just asked to return is missing: the write cannot be trusted, so nothing is kept. */
const storeIncomplete = Effect.fail(new LifecycleUnavailable({ code: 'lifecycle_persistence_unavailable' }));

/**
 * A repeat of the staging of an attempt that already failed, by the worker that lost the answer: the stored reason,
 * code, detail and report. What the failure did to the published revision is not stored and so is not stated. A
 * reason this module does not write (another component ended the attempt) is not answered.
 */
const storedFailure = (attempt: {
  readonly failureDetail: Schema.JsonObject | null;
  readonly failureReason: string | null;
}): Option.Option<StageResult> => {
  const text = attempt.failureReason ?? '';
  const separator = text.indexOf(':');
  const reason = separator === -1 ? text : text.slice(0, separator);
  if (!isNotStagedReason(reason)) {
    return Option.none();
  }
  const detail = Option.getOrElse(decodeStoredDetail(attempt.failureDetail ?? {}), () => ({}));
  return Option.some({
    _tag: 'NotStaged',
    code: separator === -1 ? undefined : text.slice(separator + 1),
    ...detail,
    reason,
  });
};

export const stagingOver = (transaction: LifecycleTransaction) => {
  const { tenantId } = transaction.scope;

  /**
   * The attempt and its target, locked target first. Withdrawal, activation, the switch and the chunk guard all take the
   * target row before anything that hangs on it, so this order never meets theirs crosswise: the attempt is found
   * without a lock, the target it belongs to is locked, and only then the attempt row itself.
   */
  const lockAttempt = Effect.fn('Staging.lockAttempt')(function* lockAttempt(attemptId: string) {
    const [located] = yield* transaction
      .select({ targetId: generationAttempts.targetId })
      .from(generationAttempts)
      .where(and(eq(generationAttempts.tenantId, tenantId), eq(generationAttempts.id, attemptId)));
    if (located === undefined) {
      return Option.none();
    }
    const [target] = yield* transaction
      .select()
      .from(publicationTargets)
      .where(and(eq(publicationTargets.tenantId, tenantId), eq(publicationTargets.id, located.targetId)))
      .for('no key update');
    if (target === undefined) {
      return Option.none();
    }
    // The attempt is locked second, and only as the attempt of the target just locked.
    const [attempt] = yield* transaction
      .select()
      .from(generationAttempts)
      .where(
        and(
          eq(generationAttempts.tenantId, tenantId),
          eq(generationAttempts.id, attemptId),
          eq(generationAttempts.targetId, target.id),
        ),
      )
      .for('no key update');
    return attempt === undefined ? Option.none() : Option.some({ attempt, target });
  }, withLifecyclePersistenceFailure);

  const endAttempt = (
    attemptId: string,
    state: 'FAILED' | 'SUPERSEDED',
    failureReason: string,
    failureDetail?: Schema.JsonObject,
  ) =>
    transaction
      .update(generationAttempts)
      .set({ failureDetail: failureDetail ?? null, failureReason, finishedAt: sql`now()`, state })
      .where(and(eq(generationAttempts.tenantId, tenantId), eq(generationAttempts.id, attemptId)));

  /** Bytes of a candidate that was never issued are removed before another is staged: only one candidate keeps bytes. */
  const removeAbandonedBytes = Effect.fn('Staging.removeAbandonedBytes')(function* removeAbandonedBytes(
    targetId: string,
  ) {
    const [pointer] = yield* transaction
      .select({ revisionId: publishedRevisions.revisionId })
      .from(publishedRevisions)
      .where(and(eq(publishedRevisions.tenantId, tenantId), eq(publishedRevisions.targetId, targetId)));
    yield* transaction
      .delete(artifactChunks)
      .where(
        and(
          eq(artifactChunks.tenantId, tenantId),
          eq(artifactChunks.targetId, targetId),
          pointer === undefined ? sql`true` : ne(artifactChunks.revisionId, pointer.revisionId),
        ),
      );
  }, withLifecyclePersistenceFailure);

  /** Whether a part name of the candidate already belongs to an earlier revision of the target: a part name is for good. */
  const partNameReused = Effect.fn('Staging.partNameReused')(function* partNameReused(
    targetId: string,
    names: readonly string[],
  ) {
    if (names.length === 0) {
      return false;
    }
    const taken = yield* transaction
      .select({ name: revisionArtifacts.name })
      .from(revisionArtifacts)
      .where(
        and(
          eq(revisionArtifacts.tenantId, tenantId),
          eq(revisionArtifacts.targetId, targetId),
          eq(revisionArtifacts.isPrimary, false),
          inArray(revisionArtifacts.name, [...names]),
        ),
      )
      .limit(1);
    return taken.length > 0;
  }, withLifecyclePersistenceFailure);

  /** What a completed attempt stored, for a caller that lost the response: the revision it made and its artifacts. */
  const storedStaging = Effect.fn('Staging.storedStaging')(function* storedStaging(attemptId: string) {
    const [revision] = yield* transaction
      .select({ id: publicationRevisions.id })
      .from(publicationRevisions)
      .where(and(eq(publicationRevisions.tenantId, tenantId), eq(publicationRevisions.attemptId, attemptId)));
    if (revision === undefined) {
      return Option.none();
    }
    const artifacts = yield* transaction
      .select({ id: revisionArtifacts.id, name: revisionArtifacts.name })
      .from(revisionArtifacts)
      .where(and(eq(revisionArtifacts.tenantId, tenantId), eq(revisionArtifacts.revisionId, revision.id)));
    return Option.some({ _tag: 'Staged', artifacts, revisionId: revision.id } satisfies StageResult);
  }, withLifecyclePersistenceFailure);

  /** The stored artifact of a built one, by name; the insert just returned it, so a missing one is a broken write. */
  const artifactIdOf = Effect.fn('Staging.artifactIdOf')(function* artifactIdOf(
    artifacts: readonly { readonly id: string; readonly name: string }[],
    name: string,
  ) {
    const stored = artifacts.find((artifact) => artifact.name === name);
    if (stored === undefined) {
      return yield* storeIncomplete;
    }
    return stored.id;
  });

  const storeChunks = Effect.fn('Staging.storeChunks')(function* storeChunks(input: {
    readonly artifactId: string;
    readonly bytes: Uint8Array;
    readonly revisionId: string;
    readonly targetId: string;
  }) {
    const chunks = chunksOf(input.bytes).map((bytes, chunkNumber) => ({
      artifactId: input.artifactId,
      bytes: Buffer.from(bytes),
      chunkNumber,
      revisionId: input.revisionId,
      targetId: input.targetId,
      tenantId,
    }));
    yield* Effect.forEach(
      Arr.chunksOf(chunks, CHUNKS_PER_INSERT),
      (batch) => transaction.insert(artifactChunks).values(batch),
      { concurrency: 1, discard: true },
    );
  });

  const storeCandidate = Effect.fn('Staging.storeCandidate')(function* storeCandidate(
    { attempt }: Option.Option.Value<Effect.Success<ReturnType<typeof lockAttempt>>>,
    built: BuiltCandidate,
    completenessEvidence: BuiltCandidate['evidence'][number],
  ) {
    const evidenceRows = [
      ...built.evidence.map((evidence) => ({ evidence, role: 'INPUT' as const })),
      { evidence: completenessEvidence, role: 'COMPLETENESS' as const },
    ];
    // Owners state evidence per answer, so a large output has more of it than one statement can carry.
    const stored = (yield* Effect.forEach(
      Arr.chunksOf(evidenceRows, EVIDENCE_PER_INSERT),
      (batch) =>
        transaction
          .insert(sourceEvidence)
          .values(batch.map(({ evidence, role }) => evidenceRowOf(tenantId, attempt.id, evidence, role)))
          .returning({ id: sourceEvidence.id, role: sourceEvidence.role }),
      { concurrency: 1 },
    )).flat();
    const completenessId = stored.find((row) => row.role === 'COMPLETENESS')?.id;
    if (completenessId === undefined) {
      return yield* storeIncomplete;
    }
    // `itemsListed` is stored whether or not there is a report: a later pass compares only with a stated record.
    const kept =
      built.report === undefined && built.items === undefined
        ? undefined
        : fitDiagnostics({ itemsListed: built.items !== undefined, report: built.report });
    yield* transaction
      .update(generationAttempts)
      .set({ buildReport: kept?.stored ?? null, finishedAt: sql`now()`, state: 'COMPLETED' })
      .where(and(eq(generationAttempts.tenantId, tenantId), eq(generationAttempts.id, attempt.id)));
    const validUntil = Option.match(
      earliest([built.validUntil, ...evidenceRows.map(({ evidence }) => evidence.validUntil)]),
      { onNone: () => null, onSome: DateTime.toDate },
    );
    const [revision] = yield* transaction
      .insert(publicationRevisions)
      .values({
        activationEpoch: attempt.activationEpoch,
        attemptId: attempt.id,
        completenessEvidenceId: completenessId,
        configurationVersion: attempt.configurationVersion,
        generationSequence: attempt.generationSequence,
        invalidationSequenceSeen: attempt.invalidationSequenceSeen,
        itemCount: built.itemCount,
        targetId: attempt.targetId,
        tenantId,
        validUntil,
      })
      .returning({ id: publicationRevisions.id });
    if (revision === undefined) {
      return yield* storeIncomplete;
    }
    yield* Effect.forEach(
      Arr.chunksOf(stored, EVIDENCE_PER_INSERT),
      (batch) =>
        transaction
          .insert(revisionEvidence)
          .values(batch.map(({ id }) => ({ evidenceId: id, revisionId: revision.id, tenantId }))),
      { concurrency: 1, discard: true },
    );
    const artifacts = yield* transaction
      .insert(revisionArtifacts)
      .values(
        built.artifacts.map((artifact) => {
          const chunks = chunksOf(artifact.bytes);
          return {
            byteLength: artifact.bytes.byteLength,
            chunkCount: chunks.length,
            contentType: artifact.contentType,
            isPrimary: isPrimaryKind(artifact.kind),
            kind: artifact.kind,
            name: artifact.name,
            revisionId: revision.id,
            sha256: Buffer.from(artifact.sha256, 'hex'),
            targetId: attempt.targetId,
            tenantId,
          };
        }),
      )
      .returning({ id: revisionArtifacts.id, name: revisionArtifacts.name });
    yield* removeAbandonedBytes(attempt.targetId);
    yield* recordAttemptItems(transaction, {
      attemptId: attempt.id,
      comparable: built.items !== undefined,
      records: built.items ?? recordsOfReport(kept?.report),
      targetId: attempt.targetId,
    });
    yield* Effect.forEach(
      built.artifacts,
      (artifact) =>
        artifactIdOf(artifacts, artifact.name).pipe(
          Effect.flatMap((artifactId) =>
            storeChunks({ artifactId, bytes: artifact.bytes, revisionId: revision.id, targetId: attempt.targetId }),
          ),
        ),
      { concurrency: 1, discard: true },
    );
    return { artifacts, revisionId: revision.id };
  }, withLifecyclePersistenceFailure);

  /** The revision the target currently answers with, if any. */
  const publishedPointer = Effect.fn('Staging.publishedPointer')(function* publishedPointer(targetId: string) {
    const [pointer] = yield* transaction
      .select({ revisionId: publishedRevisions.revisionId })
      .from(publishedRevisions)
      .where(and(eq(publishedRevisions.tenantId, tenantId), eq(publishedRevisions.targetId, targetId)));
    return Option.fromUndefinedOr(pointer);
  }, withLifecyclePersistenceFailure);

  const keptOrNothing = Effect.fn('Staging.keptOrNothing')(function* keptOrNothing(targetId: string) {
    const pointer = yield* publishedPointer(targetId);
    return Option.isSome(pointer) ? ('KEPT' as const) : ('NOTHING_PUBLISHED' as const);
  });

  /**
   * Keeps the owners' proof of an empty set on the attempt and ends what the target could still issue: a known
   * invalidation of the target, recorded in the transaction that holds the target row. It is needed whenever a revision
   * of the current epoch is as new as the last invalidation, whether it is published or a candidate that was staged and
   * never issued: the switch then refuses that candidate (`INVALIDATED_AFTER_EVIDENCE`), and the public path answers a
   * published one "temporarily not issued" for the index and every part, never 304. A later attempt is built after the
   * invalidation, so it can be issued as usual. The target stays active; it is not withdrawn. A target that stays empty
   * does not grow a row per attempt. The first proof entry is the owner's completeness statement and is stored as it.
   */
  const endIssuance = Effect.fn('Staging.endIssuance')(function* endIssuance(
    { attempt, target }: Option.Option.Value<Effect.Success<ReturnType<typeof lockAttempt>>>,
    proof: readonly [OwnerEvidenceOf, ...OwnerEvidenceOf[]],
    code: string,
  ) {
    yield* transaction
      .insert(sourceEvidence)
      .values(
        proof
          .slice(0, MAX_PROOF_EVIDENCE)
          .map((evidence, index) =>
            evidenceRowOf(tenantId, attempt.id, evidence, index === 0 ? 'COMPLETENESS' : 'INPUT'),
          ),
      )
      .pipe(withLifecyclePersistenceFailure);
    // A later generation sees at least the invalidations an earlier one saw, so the newest revision answers for all.
    const [newest] = yield* transaction
      .select({ invalidationSequenceSeen: publicationRevisions.invalidationSequenceSeen })
      .from(publicationRevisions)
      .where(
        and(
          eq(publicationRevisions.tenantId, tenantId),
          eq(publicationRevisions.targetId, target.id),
          eq(publicationRevisions.activationEpoch, target.activationEpoch),
        ),
      )
      .orderBy(desc(publicationRevisions.generationSequence))
      .limit(1)
      .pipe(withLifecyclePersistenceFailure);
    if (newest !== undefined && newest.invalidationSequenceSeen >= target.invalidationSequence) {
      const [first] = proof;
      yield* transaction
        .insert(invalidations)
        .values({
          businessIntentKey: `no-eligible-items:${attempt.id}`,
          observedAt: DateTime.toDate(first.observedAt),
          owner: first.owner,
          reason: 'OWNER_SIGNAL',
          sequence: target.invalidationSequence + 1,
          subjectKey: code,
          targetId: target.id,
          tenantId,
        })
        .pipe(withLifecyclePersistenceFailure);
    }
    const pointer = yield* publishedPointer(target.id);
    return Option.isSome(pointer)
      ? ('ENDED' as const satisfies PublishedAfterAttempt)
      : ('NOTHING_PUBLISHED' as const satisfies PublishedAfterAttempt);
  });

  /**
   * A build that produced no candidate. The attempt ends as failed with the reason and the builder's code, whatever
   * the reason. Only a proven empty set, stated with the owners' evidence that is still inside its bound by a context
   * whose owners were confirmed, also ends the issuance; the evidence is kept on the attempt as the proof. An empty set
   * without evidence, or with a statement that has expired, is not a proof and is reported as an unestablished set.
   * Builder text is made storable first, so no text can fail the write and take the stop back with it.
   */
  const stopWithoutCandidate = Effect.fn('Staging.stopWithoutCandidate')(function* stopWithoutCandidate(
    held: Option.Option.Value<Effect.Success<ReturnType<typeof lockAttempt>>>,
    outcome: NotBuilt,
    contextVerified: boolean,
  ) {
    const { attempt } = held;
    const [firstProof, ...otherProof] = outcome.evidence;
    const proof = firstProof === undefined ? undefined : ([firstProof, ...otherProof] as const);
    const now = yield* trustedNow.pipe(Effect.orDie);
    const current = outcome.evidence.every(
      ({ validUntil }) => validUntil === undefined || DateTime.isGreaterThan(validUntil, now),
    );
    const proven = outcome.reason === 'NO_ELIGIBLE_ITEMS' && proof !== undefined && current && contextVerified;
    const reason = unprovenEmptySetReason(outcome.reason, proven, contextVerified);
    const code = boundedText(outcome.code, CODE_MAX_LENGTH);
    const publishedRevision = proven ? yield* endIssuance(held, proof, code) : yield* keptOrNothing(attempt.targetId);
    const fitted = fitDiagnostics({
      code,
      detail: outcome.detail,
      itemsListed: outcome.items !== undefined,
      report: outcome.report,
    });
    yield* endAttempt(attempt.id, 'FAILED', failureTextOf(reason, code), fitted.stored).pipe(
      withLifecyclePersistenceFailure,
    );
    yield* recordAttemptItems(transaction, {
      attemptId: attempt.id,
      comparable: outcome.items !== undefined && JUDGED_WHOLE_SET.some((whole) => whole === reason),
      records: outcome.items ?? recordsOfReport(fitted.report),
      targetId: attempt.targetId,
    });
    yield* Effect.logInfo('A publication attempt ended without a candidate').pipe(
      Effect.annotateLogs({
        attemptId: attempt.id,
        code,
        publishedRevision,
        reason,
        reportTruncated: fitted.truncated,
      }),
    );
    return {
      _tag: 'NotStaged',
      code,
      detail: outcome.detail,
      publishedRevision,
      reason,
      report: fitted.report,
      reportTruncated: outcome.report === undefined ? undefined : fitted.truncated,
    } satisfies StageResult;
  });

  /** The items of the published file of the target's current activation. */
  const publishedItemKeys = Effect.fn('Staging.publishedItemKeys')(function* publishedItemKeys(
    targetId: string,
    activationEpoch: number,
  ) {
    const rows = yield* transaction
      .select({ itemKey: attemptItems.itemKey })
      .from(publishedRevisions)
      .innerJoin(
        publicationRevisions,
        and(
          eq(publicationRevisions.tenantId, publishedRevisions.tenantId),
          eq(publicationRevisions.id, publishedRevisions.revisionId),
        ),
      )
      .innerJoin(
        attemptItems,
        and(
          eq(attemptItems.tenantId, publicationRevisions.tenantId),
          eq(attemptItems.attemptId, publicationRevisions.attemptId),
          eq(attemptItems.list, 'listed'),
        ),
      )
      .where(
        and(
          eq(publishedRevisions.tenantId, tenantId),
          eq(publishedRevisions.targetId, targetId),
          eq(publicationRevisions.activationEpoch, activationEpoch),
        ),
      );
    return rows.map(({ itemKey }) => itemKey);
  }, withLifecyclePersistenceFailure);

  /** What a build that states its items does to the published ones it does not list. */
  const droppedBy = Effect.fn('Staging.droppedBy')(function* droppedBy(
    target: { readonly activationEpoch: number; readonly id: string },
    items: ItemRecords | undefined,
  ) {
    if (items === undefined) {
      return Option.none();
    }
    return Option.some({ ...droppedFrom(yield* publishedItemKeys(target.id, target.activationEpoch), items), items });
  });

  /** Ends the attempt without a candidate, so a file that drops an item in doubt is never issued. */
  const holdPublished = Effect.fn('Staging.holdPublished')(function* holdPublished(
    held: Option.Option.Value<Effect.Success<ReturnType<typeof lockAttempt>>>,
    { items, unverified, withdrawn }: Option.Option.Value<Effect.Success<ReturnType<typeof droppedBy>>>,
    report: BuildReport | undefined,
  ) {
    const stopped: NotBuilt = {
      _tag: 'NotBuilt',
      code: PUBLISHED_ITEM_NOT_VERIFIED,
      detail: notBuiltDetail(
        `${String(unverified.length)} item(s) of the published file cannot be confirmed now, so no new file is issued: ${unverified.slice(0, NAMED_ITEMS_IN_DOUBT).join('; ')}`,
      ),
      evidence: [],
      items,
      reason: 'MANDATORY_FACT_UNVERIFIABLE',
    };
    const result = yield* stopWithoutCandidate(held, report === undefined ? stopped : { ...stopped, report }, true);
    return { ...result, withdrawsPublished: withdrawn } satisfies StageResult;
  });

  /**
   * A build that produced nothing. An empty set that drops a published item in doubt proves nothing, and offers that are
   * all withheld still withdraw a published one a confirmed reason took off.
   */
  const stopOrHold = Effect.fn('Staging.stopOrHold')(function* stopOrHold(
    held: Option.Option.Value<Effect.Success<ReturnType<typeof lockAttempt>>>,
    outcome: NotBuilt,
    contextVerified: boolean,
  ) {
    // A build stopped for a missing retention rule judged the whole set too: what it confirms gone is withdrawn anyway.
    const judged = outcome.code === RETENTION_GATE_CODE || JUDGED_WHOLE_SET.some((whole) => whole === outcome.reason);
    const dropped = contextVerified && judged ? yield* droppedBy(held.target, outcome.items) : Option.none();
    if (Option.isNone(dropped)) {
      return yield* stopWithoutCandidate(held, outcome, contextVerified);
    }
    if (outcome.reason === 'NO_ELIGIBLE_ITEMS' && dropped.value.unverified.length > 0) {
      return yield* holdPublished(held, dropped.value, outcome.report);
    }
    const result = yield* stopWithoutCandidate(held, outcome, contextVerified);
    return { ...result, withdrawsPublished: dropped.value.withdrawn } satisfies StageResult;
  });

  /**
   * Whether an owner's change of this application was taken in after the attempt started. A change of one item only
   * brings the targets forward and records no invalidation, yet the build may have read what it replaced.
   */
  const changedSince = Effect.fn('Staging.changedSince')(function* changedSince(
    storefrontApplicationId: string,
    startedAt: Date,
  ) {
    const [signal] = yield* transaction
      .select({ id: changeSignals.id })
      .from(changeSignals)
      .where(
        and(
          eq(changeSignals.tenantId, tenantId),
          eq(changeSignals.storefrontApplicationId, storefrontApplicationId),
          gt(changeSignals.recordedAt, startedAt),
        ),
      )
      .limit(1)
      .pipe(withLifecyclePersistenceFailure);
    return signal !== undefined;
  });

  /** Whether another target holds one of these recipient keys; the free ones are reserved for this one. */
  const keysHeldElsewhere = Effect.fn('Staging.keysHeldElsewhere')(function* keysHeldElsewhere(
    { attempt, target }: Option.Option.Value<Effect.Success<ReturnType<typeof lockAttempt>>>,
    offerKeys: Parameters<typeof holdOfferKeys>[2] | undefined,
  ) {
    // A candidate of a superseded configuration is never issued, so it reserves nothing at the recipient.
    if (attempt.configurationVersion !== target.currentConfigurationVersion || offerKeys === undefined) {
      return false;
    }
    return yield* holdOfferKeys(transaction, attempt.targetId, offerKeys);
  });

  const stage = Effect.fn('Staging.stage')(function* stage(input: StageInput) {
    const lock = yield* lockAttempt(input.attemptId);
    const fenced = new AttemptFenced({ code: 'attempt_fenced_conflict' });
    if (Option.isNone(lock) || lock.value.attempt.fencingToken !== input.fencingToken) {
      return yield* fenced;
    }
    if (lock.value.attempt.state === 'COMPLETED') {
      // The worker that staged this attempt asks again because it lost the answer: it gets the stored result.
      const stored = yield* storedStaging(input.attemptId);
      return Option.isSome(stored) ? stored.value : yield* fenced;
    }
    if (lock.value.attempt.state === 'FAILED') {
      const stored = storedFailure(lock.value.attempt);
      return Option.isSome(stored) ? stored.value : yield* fenced;
    }
    if (lock.value.attempt.state !== 'RUNNING') {
      return yield* fenced;
    }
    const held = lock.value;
    const { attempt, target } = held;
    const fail = (reason: NotStagedReason, code?: string, diagnostics?: FailureDiagnostics) =>
      endAttempt(
        attempt.id,
        'FAILED',
        failureTextOf(reason, code),
        diagnostics === undefined ? undefined : fitDiagnostics(diagnostics).stored,
      ).pipe(withLifecyclePersistenceFailure, Effect.as<StageResult>({ _tag: 'NotStaged', code, reason }));
    const superseded = endAttempt(attempt.id, 'SUPERSEDED', 'ATTEMPT_SUPERSEDED').pipe(
      withLifecyclePersistenceFailure,
      Effect.as<StageResult>({ _tag: 'NotStaged', reason: 'ATTEMPT_SUPERSEDED' }),
    );
    // A withdrawn or re-activated target never gets a revision from an attempt of an earlier epoch.
    if (target.intentState !== 'ACTIVE' || target.activationEpoch !== attempt.activationEpoch) {
      return yield* superseded;
    }
    const { outcome } = input;
    if (Predicate.isTagged(outcome, 'NotBuilt')) {
      return yield* stopOrHold(held, outcome, input.contextVerified);
    }
    if (!input.contextVerified) {
      return yield* fail('CONTEXT_NOT_VERIFIED');
    }
    const { completeness } = outcome;
    if (!Predicate.isTagged(completeness, 'SetComplete')) {
      return yield* fail('COMPLETENESS_NOT_ESTABLISHED');
    }
    // A candidate built from what has since changed is not issued; the change already asked for the next build (#1746).
    if (yield* changedSince(target.storefrontApplicationId, attempt.startedAt)) {
      return yield* superseded;
    }
    const doubt = (yield* droppedBy(target, outcome.items)).pipe(
      Option.filter(({ unverified }) => unverified.length > 0),
    );
    if (Option.isSome(doubt)) {
      return yield* holdPublished(held, doubt.value, outcome.report);
    }
    const problem = yield* artifactSetProblem(outcome.artifacts);
    if (Option.isSome(problem)) {
      return yield* fail(problem.value);
    }
    const leaks = publicLeaksOf({ output: target.output, siteHost: target.siteHost }, outcome.artifacts, outcome);
    if (leaks.length > 0) {
      // The record names the kinds, and where each finding sits (document, item number, item key) without its value.
      const counts = Map.groupBy(leaks, ({ kind }) => kind);
      return yield* fail('PUBLIC_DOCUMENT_NOT_ALLOWED', [...counts.keys()].join(','), {
        findings: gateFindingsOf(leaks),
        leaks: [...counts].map(([kind, found]) => ({ count: found.length, kind })),
      });
    }
    const reused = yield* partNameReused(
      attempt.targetId,
      outcome.artifacts.flatMap(({ kind, name }) => (isPrimaryKind(kind) ? [] : [name])),
    );
    if (reused) {
      return yield* fail('ARTIFACT_NAME_REUSED');
    }
    if (yield* keysHeldElsewhere(held, outcome.offerKeys)) {
      return yield* fail('RECIPIENT_KEY_COLLISION');
    }
    const staged = yield* storeCandidate(held, outcome, completeness.evidence);
    return { _tag: 'Staged', artifacts: staged.artifacts, revisionId: staged.revisionId } satisfies StageResult;
  });

  /** The names of the revisions' artifacts whose bytes are present; used by tests and by the trace. */
  const bytesPresent = Effect.fn('Staging.bytesPresent')(function* bytesPresent(revisionIds: readonly string[]) {
    if (revisionIds.length === 0) {
      return new Set<string>();
    }
    const rows = yield* transaction
      .select({ revisionId: artifactChunks.revisionId })
      .from(artifactChunks)
      .where(and(eq(artifactChunks.tenantId, tenantId), inArray(artifactChunks.revisionId, [...revisionIds])))
      .groupBy(artifactChunks.revisionId);
    return new Set(rows.map(({ revisionId }) => revisionId));
  }, withLifecyclePersistenceFailure);

  return { bytesPresent, stage };
};
