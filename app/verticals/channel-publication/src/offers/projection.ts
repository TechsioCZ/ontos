import { DateTime, Effect, Match, Predicate } from 'effect';
import type { Schema } from 'effect';

import type { OfferSelection } from '../domain/items.ts';
import type { OwnerEvidence, ownerOutcome } from '../ports/outcomes.ts';
import type { OfferExclusion, OfferFactName } from './exclusion.ts';
import { identityOf } from './external-id.ts';
import { OfferWithheld } from './offer-withheld.ts';
import { OutputStopped } from './output-stopped.ts';

/*
 * How the reading of one offer ends (#1729 to #1731). Three results are kept apart because they mean different things:
 * a value an owner stated, a confirmed reason this one offer is not exported (`OfferWithheld`), and an unverifiable or
 * refused answer that stops the whole output (`OutputStopped`). One unverifiable mandatory fact is never guessed around
 * and never silently turns one offer into an omission, because an omission in a full file is a removal at the recipient.
 */

/** An owner's answer about one thing. */
type Answer<V> = Schema.Schema.Type<ReturnType<typeof ownerOutcome<Schema.Schema<V>>>>;

/** A fact an owner stated, with the evidence it gave. */
export interface Fact<V> {
  readonly evidence: OwnerEvidence;
  readonly value: V;
}

/** Withholds one offer for a confirmed reason; the identity is that of the exact Selection the question named. */
export const withhold = Effect.fn('Projection.withhold')(function* withholdOffer(
  selection: OfferSelection,
  evidence: readonly OwnerEvidence[],
  exclusion: OfferExclusion,
  address?: Pick<OfferWithheld, 'address' | 'addressStop'>,
) {
  const identity = yield* identityOf(selection);
  return yield* new OfferWithheld({ ...address, evidence, exclusion, identity });
});

/**
 * Turns one owner answer into what the build may use: the fact, the confirmed absence of it (this offer is withheld), or
 * a stop of the output. An `Unverifiable` answer (outage, missing capability, a contradiction) and a refusal of the
 * context stop the output; they are never an absence.
 */
export const resolveFact = <V>(fact: OfferFactName, answer: Answer<V>, selection: OfferSelection) =>
  Match.value(answer).pipe(
    Match.tag('Usable', ({ evidence, value }) => Effect.succeed<Fact<V>>({ evidence, value })),
    Match.tag('Absent', ({ evidence, reason }) =>
      withhold(selection, [evidence], { _tag: 'OwnerAbsent', fact, ownerReason: reason }),
    ),
    // The port's own text is never copied: it is not D27's to disclose.
    Match.tag('Unverifiable', ({ reason }) =>
      Effect.fail(
        new OutputStopped({
          cause: `${fact} is unverifiable (${reason})`,
          reason: 'MANDATORY_FACT_UNVERIFIABLE',
        }),
      ),
    ),
    Match.tag('OwnerRefused', ({ reason }) =>
      Effect.fail(
        new OutputStopped({
          cause: `${fact}: the owner refused the context (${reason})`,
          reason: 'OWNER_REFUSED_CONTEXT',
        }),
      ),
    ),
    Match.exhaustive,
  );

/** An offer fact answers with the request it answered; the build uses the fact, after `acceptOfferFact` checked the echo. */
export const resolveOfferFact = <A>(
  fact: OfferFactName,
  answer: Answer<{ readonly fact: A }>,
  selection: OfferSelection,
) =>
  resolveFact(fact, Predicate.isTagged(answer, 'Usable') ? { ...answer, value: answer.value.fact } : answer, selection);

export const settled = <A, R>(effect: Effect.Effect<A, OfferWithheld | OutputStopped, R>) =>
  effect.pipe(Effect.catchTag('OfferWithheld', (withheld) => Effect.succeed(withheld)));

/** The earliest `validUntil` of the evidence, absent when no owner gave a bound. No bound is invented. */
export const earliestBound = (evidence: readonly OwnerEvidence[]): DateTime.Utc | undefined => {
  const [earliest] = evidence
    .flatMap(({ validUntil }) => (validUntil === undefined ? [] : [validUntil]))
    .toSorted((left, right) => DateTime.toEpochMillis(left) - DateTime.toEpochMillis(right));
  return earliest;
};
