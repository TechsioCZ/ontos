import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, exists, inArray, ne, notExists, notInArray, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import type { MessageAttention } from '../../shared/communication-history.ts';
import {
  deliveryAttempts,
  intentHandoffStops,
  intentRecoveryEvaluations,
  messageIntents,
  providerObservationConflictResolutions,
  providerObservationConflicts,
  providerObservations,
} from '../database/schema.ts';
import type { AttemptState, ObservationKind } from '../domain/history/vocabulary.ts';

/**
 * The SQL candidates of the backlog filter of the history list (#1672). For each `attention` value, a row that the one derivation
 * (`summarizeIntent`, `attentionOf`) can give that value MUST be a candidate; a candidate may still derive another value, so the
 * headline of every candidate is compared after the projection. A candidate set that is too narrow would hide a message, so each
 * predicate states the facts the value needs and is deliberately wider than the derivation, and the integration test compares
 * every value with the unfiltered list. This is a business filter over rows the caller may all read, never an access filter.
 *
 * Every probe is correlated on the Tenant and the intent of the outer row and runs under row-level security.
 */

const one = { one: sql`1` };
const ABSENT_ANSWERS: readonly AttemptState[] = ['MESSAGE_INVALID', 'NOT_ATTEMPTED', 'REJECTED'];
const PRESENCE_OBSERVATIONS: readonly ObservationKind[] = ['ACCEPTANCE_PROVEN', 'DELIVERY_FAILED', 'DELIVERY_PROVEN'];
/** The probe row belongs to the Tenant and the intent of the outer row. */
const ofOuterIntent = (table: { readonly intentId: AnyPgColumn; readonly tenantId: AnyPgColumn }) =>
  and(eq(table.tenantId, messageIntents.tenantId), eq(table.intentId, messageIntents.intentId));

const probes = (transaction: ScopedTransactionExecutor) => {
  const attempts = (condition?: SQL) =>
    transaction
      .select(one)
      .from(deliveryAttempts)
      .where(and(ofOuterIntent(deliveryAttempts), condition));
  const attemptIn = (states: readonly AttemptState[]) => attempts(inArray(deliveryAttempts.state, states));
  const observations = (condition?: SQL) =>
    transaction
      .select(one)
      .from(providerObservations)
      .where(and(ofOuterIntent(providerObservations), condition));
  const unresolvedConflict = transaction
    .select(one)
    .from(providerObservationConflicts)
    .where(
      and(
        ofOuterIntent(providerObservationConflicts),
        notExists(
          transaction
            .select(one)
            .from(providerObservationConflictResolutions)
            .where(eq(providerObservationConflictResolutions.conflictId, providerObservationConflicts.conflictId)),
        ),
      ),
    );
  const anyConflict = transaction
    .select(one)
    .from(providerObservationConflicts)
    .where(ofOuterIntent(providerObservationConflicts));
  const stops = (condition?: SQL) =>
    transaction
      .select(one)
      .from(intentHandoffStops)
      .where(and(ofOuterIntent(intentHandoffStops), condition));
  const recoveries = (condition?: SQL) =>
    transaction
      .select(one)
      .from(intentRecoveryEvaluations)
      .where(and(ofOuterIntent(intentRecoveryEvaluations), condition));
  return { anyConflict, attemptIn, attempts, observations, recoveries, stops, unresolvedConflict };
};

/**
 * Every message except those the store itself proves finished with nothing to report: at least one attempt, every attempt
 * answered ACCEPTED, no evidence but acceptance or delivery and no conflict, so their `attention` can only be NO_FAILURE.
 */
const notCleanlyAccepted = (p: ReturnType<typeof probes>) =>
  or(
    notExists(p.attempts()),
    exists(p.attempts(ne(deliveryAttempts.state, 'ACCEPTED'))),
    exists(p.observations(notInArray(providerObservations.kind, ['ACCEPTANCE_PROVEN', 'DELIVERY_PROVEN']))),
    exists(p.anyConflict),
  );

const pending = eq(messageIntents.status, 'PENDING_HANDOFF');

/**
 * UNKNOWN (also reached as NEEDS_RECONCILIATION through a conflict, which the next predicate covers): an attempt whose answer
 * leaves the effect unknown, a proven non-acceptance beside any presence, a soft bounce, or a presence proof on an attempt that
 * provably left nothing.
 */
const unknownEffect = (p: ReturnType<typeof probes>) =>
  and(
    pending,
    notCleanlyAccepted(p),
    or(
      exists(p.attemptIn(['INDETERMINATE', 'PREPARED', 'UNAVAILABLE'])),
      exists(p.observations(eq(providerObservations.kind, 'NON_ACCEPTANCE_PROVEN'))),
      exists(
        p.observations(
          and(
            eq(providerObservations.kind, 'DELIVERY_FAILED'),
            sql`${providerObservations.evidence} ->> 'failureClass' = 'BOUNCED_TRANSIENT'`,
          ),
        ),
      ),
      and(
        exists(p.attemptIn(ABSENT_ANSWERS)),
        exists(p.observations(inArray(providerObservations.kind, PRESENCE_OBSERVATIONS))),
      ),
    ),
  );

/** HELD_UNPROVEN, or a refusal whose recovery was stopped by a fact that could not be established. */
const needsReevaluation = (p: ReturnType<typeof probes>) =>
  or(
    exists(p.stops(eq(intentHandoffStops.proven, false))),
    exists(
      p.recoveries(and(eq(intentRecoveryEvaluations.outcome, 'STOPPED'), eq(intentRecoveryEvaluations.proven, false))),
    ),
  );

/**
 * PREPARED: nothing submitted, no refusal, no unknown answer and no stop that is current, that is recorded at or after the
 * latest attempt began (or any stop while no attempt exists).
 */
const inProgress = (p: ReturnType<typeof probes>) =>
  and(
    pending,
    notExists(p.attemptIn(['ACCEPTED', 'INDETERMINATE', 'MESSAGE_INVALID', 'PREPARED', 'REJECTED'])),
    notExists(
      p.stops(
        sql`${intentHandoffStops.recordedAt} >= coalesce((select max(${deliveryAttempts.preparedAt}) from ${deliveryAttempts} where ${deliveryAttempts.tenantId} = ${messageIntents.tenantId} and ${deliveryAttempts.intentId} = ${messageIntents.intentId}), '-infinity'::timestamptz)`,
      ),
    ),
  );

/**
 * The rows that can carry one of the asked `attention` values; none (no narrowing) when NO_FAILURE is asked, because a message
 * that is accepted and delivered is most of every history.
 */
export const backlogCandidates = (
  transaction: ScopedTransactionExecutor,
  attention: ReadonlySet<MessageAttention> | undefined,
  /** The intents whose delivery is stuck in Core: in progress, they need reevaluation (#1660, #1672). */
  coreStuckIntents: ReadonlySet<string> = new Set(),
): SQL | undefined => {
  if (attention === undefined || attention.has('NO_FAILURE')) {
    return undefined;
  }
  const p = probes(transaction);
  return or(
    attention.has('FAILURE') ? notCleanlyAccepted(p) : undefined,
    attention.has('UNKNOWN') ? unknownEffect(p) : undefined,
    attention.has('NEEDS_RECONCILIATION') ? exists(p.unresolvedConflict) : undefined,
    attention.has('NEEDS_REEVALUATION') ? needsReevaluation(p) : undefined,
    attention.has('NEEDS_REEVALUATION') && coreStuckIntents.size > 0
      ? inArray(messageIntents.intentId, [...coreStuckIntents])
      : undefined,
    attention.has('IN_PROGRESS') ? inProgress(p) : undefined,
  );
};
