import { ConfigProvider, Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { randomBytes, randomUUID } from 'node:crypto';

import {
  counterpartyInvitationProofSealerLive,
  INVITATION_PROOF_SEAL_KEY,
} from '../../src/integrations/invitation-proof-sealer.ts';

const platformRandom = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make((size) => new Uint8Array(randomBytes(size))),
);

/** A TEST seal secret that exists only for this process. */
export const testInvitationSealSecret = () => `test-seal-secret-${randomUUID()}`;

/** The real owner sealer over the deployment settings a test names. */
export const invitationProofSealerLayerFor = (settings: Readonly<Record<string, string>>) =>
  counterpartyInvitationProofSealerLive.pipe(
    Layer.provide(Layer.mergeAll(platformRandom, ConfigProvider.layer(ConfigProvider.fromUnknown({ ...settings })))),
  );

/** The real owner sealer over one TEST secret. */
export const invitationProofSealerLayer = (secret: string = testInvitationSealSecret()) =>
  invitationProofSealerLayerFor({ [INVITATION_PROOF_SEAL_KEY]: secret });
