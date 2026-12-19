import { Match, Schema } from 'effect';

import { ActivationEpochSchema, canonicalKey } from './identifiers.ts';
import type { ActivationEpoch, PublicationRevisionId, PublicationTargetId } from './identifiers.ts';
import { activationModeOf } from './outputs.ts';
import type { PublicationOutput } from './outputs.ts';

/*
 * The intent to publish a target (#1721). Configuration alone never proves the intent, and source data cannot restore
 * it, so it is its own persisted fact. Every operation names the activation epoch it acts on: a withdrawal that
 * arrives late cannot stop a later activation, and a publication that arrives late cannot revive a withdrawn target.
 */

const NeverActivatedIntentSchema = Schema.TaggedStruct('NeverActivated', {});
const ActiveIntentSchema = Schema.TaggedStruct('Active', { epoch: ActivationEpochSchema });
const WithdrawnIntentSchema = Schema.TaggedStruct('Withdrawn', { epoch: ActivationEpochSchema });

export const TargetIntentSchema = Schema.Union([NeverActivatedIntentSchema, ActiveIntentSchema, WithdrawnIntentSchema]);
export type TargetIntent = typeof TargetIntentSchema.Type;

const isActiveIntent = Schema.is(ActiveIntentSchema);

const asEpoch = (value: number): ActivationEpoch => ActivationEpochSchema.make(value);

/** The epoch an intent stands at; a target that was never activated stands at 0. */
export const activationEpochOf = (intent: TargetIntent): ActivationEpoch =>
  Match.value(intent).pipe(
    Match.discriminatorsExhaustive('_tag')({
      Active: ({ epoch }) => epoch,
      NeverActivated: () => asEpoch(0),
      Withdrawn: ({ epoch }) => epoch,
    }),
  );

/** The epoch of an active intent, and nothing for a target that is not active. */
export const activeEpochOf = (intent: TargetIntent): ActivationEpoch | undefined =>
  isActiveIntent(intent) ? intent.epoch : undefined;

/**
 * A feed starts without intent: support of the format is not activation. A sitemap is a standard capability, so
 * creating its target is the authorized intent and it starts in its first epoch.
 */
export const initialIntent = (output: PublicationOutput): TargetIntent =>
  activationModeOf(output) === 'STANDARD' ? { _tag: 'Active', epoch: asEpoch(1) } : { _tag: 'NeverActivated' };

const ActivationOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('Activated', { epoch: ActivationEpochSchema }),
  Schema.TaggedStruct('AlreadyActive', { epoch: ActivationEpochSchema }),
]);
type ActivationOutcome = typeof ActivationOutcomeSchema.Type;

/** Activation always opens the next epoch of a target that is not active; a repeat of an active target changes nothing. */
export const activate = (
  intent: TargetIntent,
): { readonly intent: TargetIntent; readonly outcome: ActivationOutcome } =>
  Match.value(intent).pipe(
    Match.discriminatorsExhaustive('_tag')({
      Active: ({ epoch }) => ({ intent, outcome: { _tag: 'AlreadyActive' as const, epoch } }),
      NeverActivated: () => {
        const epoch = asEpoch(1);
        return { intent: { _tag: 'Active' as const, epoch }, outcome: { _tag: 'Activated' as const, epoch } };
      },
      Withdrawn: ({ epoch }) => {
        const next = asEpoch(epoch + 1);
        return {
          intent: { _tag: 'Active' as const, epoch: next },
          outcome: { _tag: 'Activated' as const, epoch: next },
        };
      },
    }),
  );

const WithdrawalOutcomeSchema = Schema.Literals([
  'WITHDRAWN',
  'ALREADY_WITHDRAWN',
  'STALE_EPOCH',
  'EPOCH_NOT_REACHED',
  'NOTHING_TO_WITHDRAW',
]);
type WithdrawalOutcome = typeof WithdrawalOutcomeSchema.Type;

/**
 * Withdrawal beats everything, but only in the epoch it was issued for. A repeat of an executed withdrawal is
 * recognized, a late one from an older epoch does nothing, and one from an epoch not reached is refused.
 */
export const withdraw = (
  intent: TargetIntent,
  operationEpoch: ActivationEpoch,
): { readonly intent: TargetIntent; readonly outcome: WithdrawalOutcome } => {
  const keep = (outcome: WithdrawalOutcome) => ({ intent, outcome });
  const current = activationEpochOf(intent);
  if (operationEpoch < current) {
    return keep('STALE_EPOCH');
  }
  if (operationEpoch > current) {
    return keep('EPOCH_NOT_REACHED');
  }
  return Match.value(intent).pipe(
    Match.tag('NeverActivated', () => keep('NOTHING_TO_WITHDRAW')),
    Match.tag('Withdrawn', () => keep('ALREADY_WITHDRAWN')),
    Match.tag('Active', ({ epoch }) => ({
      intent: { _tag: 'Withdrawn' as const, epoch },
      outcome: 'WITHDRAWN' as const,
    })),
    Match.exhaustive,
  );
};

/** Whether new work for an epoch may still take effect. Work of any other epoch, or of a withdrawn target, may not. */
export const mayActIn = (intent: TargetIntent, operationEpoch: ActivationEpoch): boolean =>
  activeEpochOf(intent) === operationEpoch;

/*
 * Idempotency keys name a business intent, never the target, the configuration or the bytes. Two activations of one
 * target with identical settings are different intents because their epochs differ; a content digest is not an input.
 */
export const BusinessIntentKeys = {
  activation: (target: PublicationTargetId, epoch: ActivationEpoch): string =>
    canonicalKey('activation', target, String(epoch)),
  issuance: (target: PublicationTargetId, revision: PublicationRevisionId, epoch: ActivationEpoch): string =>
    canonicalKey('issuance', target, revision, String(epoch)),
  manualRefresh: (target: PublicationTargetId, epoch: ActivationEpoch, requestId: string): string =>
    canonicalKey('manual-refresh', target, String(epoch), requestId),
  scheduledRefresh: (target: PublicationTargetId, epoch: ActivationEpoch, slot: string): string =>
    canonicalKey('scheduled-refresh', target, String(epoch), slot),
  withdrawal: (target: PublicationTargetId, epoch: ActivationEpoch): string =>
    canonicalKey('withdrawal', target, String(epoch)),
} as const;

const RefreshIntentStateSchema = Schema.Literals(['REQUESTED', 'SATISFIED', 'REJECTED', 'UNRESOLVED']);
type RefreshIntentState = typeof RefreshIntentStateSchema.Type;

const refreshTargets = (from: RefreshIntentState): readonly RefreshIntentState[] =>
  Match.value(from).pipe(
    Match.withReturnType<readonly RefreshIntentState[]>(),
    Match.when('REQUESTED', () => ['SATISFIED', 'REJECTED', 'UNRESOLVED']),
    Match.when('UNRESOLVED', () => ['SATISFIED', 'REJECTED']),
    Match.orElse(() => []),
  );

/** A refresh request is traceable: it ends satisfied or rejected, or stays honestly unresolved until it is verified. */
export const canTransitionRefresh = (from: RefreshIntentState, to: RefreshIntentState): boolean =>
  refreshTargets(from).includes(to);
