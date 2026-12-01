import { PrivacyIntendedUseRefSchema } from '@app/privacy-contracts/domain/privacy-intended-use-ref';
import { DateTime, Option, Schema } from 'effect';

import { communicationsContentRef } from '../../shared/privacy-owner/coverage.ts';
import type {
  ExternalDisclosure,
  ExternalDisclosureCertainty,
  ProviderObservationFact,
} from '../../shared/privacy-owner/outcome.ts';
import {
  attemptMayHaveLeft,
  effectAfterObservations,
  evidencesPresence,
  submissionFactOfAttempt,
} from '../domain/history/delivery-result.ts';
import { ProviderKeySchema } from '../domain/history/vocabulary.ts';
import type { AttemptState, ObservationKind } from '../domain/history/vocabulary.ts';
import { REF_KIND } from './privacy-owner-ref-kinds.ts';
import type { Gathered } from './privacy-owner-records.ts';

/**
 * Pure derivation of the external copies (#1670, #1671) from the stored attempts, their pre-call bindings and the later
 * observations. Nothing is stored for it and nothing is read from the current provider configuration, so a switch of
 * provider, account or credential changes none of these facts.
 */

type Attempt = Gathered['attempts'][number];
/** A published fact while it is put together. */
type DisclosureDraft = { -readonly [Key in keyof ExternalDisclosure]: ExternalDisclosure[Key] };
type FactDraft = { -readonly [Key in keyof ProviderObservationFact]: ProviderObservationFact[Key] };

interface AttemptEvidenceFacts {
  readonly kinds: readonly ObservationKind[];
  readonly reason: string | undefined;
  readonly state: AttemptState;
  /** Provider evidence that disagrees with itself and no reconciliation settled. */
  readonly unsettledConflict: boolean;
}

/** What one attempt proves about an external copy; none when it provably made no request. */
export const externalCertaintyOf = ({
  kinds,
  reason,
  state,
  unsettledConflict,
}: AttemptEvidenceFacts): Option.Option<ExternalDisclosureCertainty> => {
  // our own invalid message never reached the provider either: the adapter states that proof before it is stored
  const requested = state !== 'MESSAGE_INVALID' && attemptMayHaveLeft({ reason, state });
  if (!requested && !kinds.some(evidencesPresence)) {
    return Option.none();
  }
  const effect = effectAfterObservations(submissionFactOfAttempt(state, reason).effect, kinds);
  if (effect === 'PRESENT') {
    return Option.some('ACCEPTED');
  }
  return Option.some(effect === 'ABSENT' && !unsettledConflict ? 'TRANSMITTED_NOT_ACCEPTED' : 'POSSIBLE');
};

const AttemptEvidenceSchema = Schema.Struct({
  providerKey: Schema.optional(ProviderKeySchema),
  providerRef: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});
const readEvidence = Schema.decodeUnknownOption(AttemptEvidenceSchema);
const IntentScopeSchema = Schema.Struct({ intendedUse: PrivacyIntendedUseRefSchema });
const readIntentScope = Schema.decodeUnknownOption(IntentScopeSchema);

const evidenceOf = ({ evidence }: Pick<Attempt, 'evidence'>) =>
  Option.getOrElse(readEvidence(evidence), (): typeof AttemptEvidenceSchema.Type => ({}));

/** Whether the stored answer of an attempt leaves open that a request reached a provider. */
export const attemptRowMayHaveLeft = (attempt: Pick<Attempt, 'evidence' | 'state'>): boolean =>
  Option.isSome(
    externalCertaintyOf({
      kinds: [],
      reason: evidenceOf(attempt).reason,
      state: attempt.state,
      unsettledConflict: false,
    }),
  );

/** The attempts that may have reached a provider, each with its certainty and the observations made of it. */
export const attemptsThatMayHaveLeft = (data: Gathered | undefined) => {
  const settled = new Set(data?.conflictResolutions.map(({ conflictId }) => conflictId));
  const observations = Map.groupBy(data?.observations ?? [], ({ attemptId }) => attemptId);
  const unsettled = new Set(
    data?.observationConflicts.flatMap(({ attemptId, conflictId }) => (settled.has(conflictId) ? [] : [attemptId])),
  );
  return (data?.attempts ?? []).flatMap((attempt) => {
    const seen = observations.get(attempt.attemptId) ?? [];
    const certainty = externalCertaintyOf({
      kinds: seen.map(({ kind }) => kind),
      reason: evidenceOf(attempt).reason,
      state: attempt.state,
      unsettledConflict: unsettled.has(attempt.attemptId),
    });
    return Option.match(certainty, {
      onNone: () => [],
      onSome: (known) => [{ attempt, certainty: known, observations: seen }],
    });
  });
};

type LeftAttempt = ReturnType<typeof attemptsThatMayHaveLeft>[number];

const bindingOf = (data: Gathered, { attemptId }: Attempt) =>
  data.bindings.find((candidate) => candidate.attemptId === attemptId);

const disclosureOf = (data: Gathered, { attempt, certainty, observations }: LeftAttempt): ExternalDisclosure => {
  const { attemptId, intentId, preparedAt } = attempt;
  const pins = data.documentPins.filter((pin) => pin.intentId === intentId).toSorted((a, b) => a.position - b.position);
  const sent = ['RECIPIENT_ENDPOINT', 'MESSAGE_CONTENT', 'PROVIDER_CORRELATION'] as const;
  const disclosure: DisclosureDraft = {
    attemptRef: communicationsContentRef(REF_KIND.attempt, attemptId),
    certainty,
    dataKinds: pins.length === 0 ? sent : [...sent, 'DOCUMENT_LINK'],
    intentRef: communicationsContentRef(REF_KIND.intent, intentId),
    preparedAt: DateTime.makeUnsafe(preparedAt),
  };
  const binding = bindingOf(data, attempt);
  if (binding !== undefined) {
    disclosure.configurationRef = binding.configurationRef;
  }
  if (pins.length > 0) {
    disclosure.documentPinRefs = pins.map(({ position }) =>
      communicationsContentRef(REF_KIND.documentPin, `${intentId}:${position}`),
    );
  }
  const scope = readIntentScope(data.intents.find((candidate) => candidate.intentId === intentId)?.processingScope);
  if (Option.isSome(scope)) {
    disclosure.intendedUse = scope.value.intendedUse;
  }
  const providerRef =
    evidenceOf(attempt).providerRef ?? observations.find((seen) => seen.providerRef !== null)?.providerRef;
  if (providerRef !== undefined && providerRef !== null) {
    disclosure.providerRef = providerRef;
  }
  return disclosure;
};

/** Every provider the stored facts name for an attempt: its pre-call binding, its own answer and its observations. */
const providersNamedFor = (data: Gathered, { attempt, observations }: LeftAttempt) => {
  const named = new Set<string>();
  for (const providerKey of [
    bindingOf(data, attempt)?.providerKey,
    evidenceOf(attempt).providerKey,
    ...observations.map((seen) => seen.providerKey),
  ]) {
    if (providerKey !== undefined) {
      named.add(providerKey);
    }
  }
  return named;
};

const factOf = (
  data: Gathered,
  { attempt }: LeftAttempt,
  providerKey: string | undefined,
  disclosure: ExternalDisclosure | undefined,
  at: Date,
): ProviderObservationFact => {
  const fact: FactDraft = { observedAtMillis: DateTime.toEpochMillis(DateTime.makeUnsafe(at)) };
  if (providerKey !== undefined) {
    fact.providerKey = providerKey;
  }
  const binding = bindingOf(data, attempt);
  if (binding !== undefined && binding.providerKey === providerKey) {
    fact.accountRef = binding.accountRef;
    fact.environment = binding.environment;
  }
  if (disclosure !== undefined) {
    fact.disclosure = disclosure;
  }
  return fact;
};

/**
 * One fact per attempt, provider that may hold it and time it was seen; a possible effect with no known provider stays
 * listed. The safe references of a disclosure are given only for the requester's own intents.
 */
export const externalCopyFactsOf = (
  data: Gathered | undefined,
  foreignIntentIds: ReadonlySet<string>,
): readonly ProviderObservationFact[] => {
  if (data === undefined) {
    return [];
  }
  return attemptsThatMayHaveLeft(data).flatMap((left) => {
    const { attempt, observations } = left;
    const named = providersNamedFor(data, left);
    const disclosure = foreignIntentIds.has(attempt.intentId) ? undefined : disclosureOf(data, left);
    const times = [attempt.finishedAt ?? attempt.preparedAt, ...observations.map(({ recordedAt }) => recordedAt)];
    return (named.size === 0 ? [undefined] : [...named]).flatMap((providerKey) =>
      times.map((at) => factOf(data, left, providerKey, disclosure, at)),
    );
  });
};
