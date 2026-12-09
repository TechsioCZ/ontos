import { Effect, Layer, Redacted } from 'effect';

import { CounterpartyInvitationProofSealer } from '../../shared/domain/invitation-proof-sealer.ts';
import type {
  CounterpartyInvitationProofSealBinding,
  CounterpartyInvitationProofSealerService,
} from '../../shared/domain/invitation-proof-sealer.ts';
import { invitationProofSealerLayer, testInvitationSealSecret } from './invitation-proof-sealer.fixture.ts';

/**
 * TEST DOUBLE: the one seam a test may observe an invitation's raw secret through.
 *
 * Every durable surface — the sealed column, the routine result, the invitation row, the outbox message and the Action
 * result — holds only ciphertext or the proof reference. An acceptance that has to present the recipient's secret
 * captures it where the owner seals it, over the real sealer and a test secret, rather than reaching into storage.
 */

interface CapturedCounterpartyInvitationProof {
  /** What the owner sealed the proof as. */
  readonly binding: CounterpartyInvitationProofSealBinding;
  readonly claimProofReference: string;
  readonly deliveryReference: string;
  readonly invitationId: string;
  /** The one-time secret an owner release would hand to the recipient. */
  readonly secret: string;
}

export interface CapturingCounterpartyInvitationProofSealer {
  /** Every capturing sealer layer of one instance seals under the same test secret. */
  readonly live: Layer.Layer<CounterpartyInvitationProofSealer>;
  /** Every sealed proof, in the order the owner sealed it. */
  readonly staged: readonly CapturedCounterpartyInvitationProof[];
}

/** The real sealer, noting each proof it seals. */
const noting = (
  sealer: CounterpartyInvitationProofSealerService,
  staged: CapturedCounterpartyInvitationProof[],
): CounterpartyInvitationProofSealerService => ({
  open: sealer.open,
  seal: (binding, rawProof) =>
    Effect.tap(sealer.seal(binding, rawProof), () =>
      Effect.sync(() =>
        staged.push({
          binding,
          claimProofReference: binding.proofReference,
          deliveryReference: binding.deliveryReference,
          invitationId: binding.invitationId,
          secret: Redacted.value(rawProof),
        }),
      ),
    ),
});

export const makeCapturingCounterpartyInvitationProofSealer = (
  /** The seal secret, when another process of the same case must open what this one sealed. */
  secret: string = testInvitationSealSecret(),
): CapturingCounterpartyInvitationProofSealer => {
  const staged: CapturedCounterpartyInvitationProof[] = [];
  const live = Layer.effect(
    CounterpartyInvitationProofSealer,
    CounterpartyInvitationProofSealer.pipe(Effect.map((sealer) => noting(sealer, staged))),
  ).pipe(Layer.provide(invitationProofSealerLayer(secret)));
  return { live, staged };
};
