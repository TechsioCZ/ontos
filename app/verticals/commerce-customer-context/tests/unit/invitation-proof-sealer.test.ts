import { whileProcessIsBusy } from '@app/core-runtime/testing/busy-process';
import { Context, Layer, Effect, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { INVITATION_PROOF_SEAL_KEY } from '../../src/integrations/invitation-proof-sealer.ts';
import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import { CounterpartyInvitationProofSealer } from '../../shared/domain/invitation-proof-sealer.ts';
import type { CounterpartyInvitationProofSealBinding } from '../../shared/domain/invitation-proof-sealer.ts';
import { InvitationClaimProofReferenceSchema } from '../../shared/domain/invitation-contract.ts';
import {
  invitationProofSealerLayer,
  invitationProofSealerLayerFor,
  testInvitationSealSecret,
} from '../support/invitation-proof-sealer.fixture.ts';

const proofReference = Schema.decodeSync(InvitationClaimProofReferenceSchema);

const binding: CounterpartyInvitationProofSealBinding = {
  counterpartyResourceId: 'counterparty-one',
  deliveryMethod: 'VERIFIED_CONTACT_POINT',
  deliveryReference: 'contact-point-one',
  expiresAt: '2026-12-10T09:00:00.000Z',
  invitationId: '60000000-0000-4000-8000-000000000001',
  issueActionInvocationId: '70000000-0000-4000-8000-000000000001',
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  proofReference: proofReference('proof-reference-one'),
  storefrontResourceId: 'storefront-one',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const otherUuid = '90000000-0000-4000-8000-000000000009';

/** Every part of the sealed identity, changed one at a time. */
const otherBindings: readonly (readonly [string, CounterpartyInvitationProofSealBinding])[] = [
  ['tenant', { ...binding, tenantId: otherUuid }],
  ['legal entity', { ...binding, legalEntityId: otherUuid }],
  ['counterparty', { ...binding, counterpartyResourceId: 'counterparty-two' }],
  ['storefront', { ...binding, storefrontResourceId: 'storefront-two' }],
  ['no storefront', { ...binding, storefrontResourceId: null }],
  ['invitation', { ...binding, invitationId: otherUuid }],
  ['proof reference', { ...binding, proofReference: proofReference('proof-reference-two') }],
  ['issuing invocation', { ...binding, issueActionInvocationId: otherUuid }],
  ['delivery method', { ...binding, deliveryMethod: 'APPROVED_RECIPIENT_DISCOVERY' }],
  ['delivery reference', { ...binding, deliveryReference: 'contact-point-two' }],
  ['expiry', { ...binding, expiresAt: '2026-12-10T09:00:00.001Z' }],
];

const rawProof = Redacted.make('ab'.repeat(32));

const expectUnavailable = (failure: CounterpartyAccessUnavailable) => {
  expect(Schema.is(CounterpartyAccessUnavailable)(failure)).toBe(true);
};

const sealerFor = (secret?: string) =>
  Effect.scoped(
    Layer.build(invitationProofSealerLayer(secret)).pipe(Effect.map(Context.get(CounterpartyInvitationProofSealer))),
  );

it.effect('seals a proof that holds no part of it and opens it again as exactly its binding', () =>
  Effect.gen(function* roundTrip() {
    const sealer = yield* sealerFor();
    const sealed = yield* sealer.seal(binding, rawProof);
    expect(sealed).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
    expect(sealed).not.toContain(Redacted.value(rawProof));

    // the stored row spells its identifiers and instant its own way
    const opened = yield* sealer.open(
      { ...binding, expiresAt: '2026-12-10T10:00:00+01:00', tenantId: binding.tenantId.toUpperCase() },
      sealed,
    );
    expect(Redacted.value(opened)).toBe(Redacted.value(rawProof));
  }),
);

it.effect('opens nothing for any other binding, secret or altered value', () =>
  Effect.gen(function* refuseOther() {
    const secret = testInvitationSealSecret();
    const sealer = yield* sealerFor(secret);
    const sealed = yield* sealer.seal(binding, rawProof);

    yield* Effect.forEach(
      otherBindings,
      ([, other]) => sealer.open(other, sealed).pipe(Effect.flip, Effect.map(expectUnavailable)),
      { concurrency: 1, discard: true },
    );
    const otherSecret = yield* sealerFor();
    expectUnavailable(yield* Effect.flip(otherSecret.open(binding, sealed)));
    expectUnavailable(yield* Effect.flip(sealer.open(binding, `${sealed.slice(0, -4)}AAAA`)));
    expectUnavailable(yield* Effect.flip(sealer.open(binding, Redacted.value(rawProof))));
  }),
);

it.effect('seals and opens nothing without a usable deployment secret', () =>
  Effect.gen(function* failClosed() {
    const sealed = yield* (yield* sealerFor()).seal(binding, rawProof);
    const unusable: readonly Readonly<Record<string, string>>[] = [
      {},
      { [INVITATION_PROOF_SEAL_KEY]: '' },
      { [INVITATION_PROOF_SEAL_KEY]: 'too-short' },
      // a deployment reference to a variable nobody created yet, were it passed on as it is written
      { [INVITATION_PROOF_SEAL_KEY]: `\${migrator_${INVITATION_PROOF_SEAL_KEY}}` },
      // the Portal Auth realm secret is never borrowed
      { COMMERCE_PORTAL_AUTH_SECRET: testInvitationSealSecret() },
    ];
    yield* Effect.forEach(
      unusable,
      (settings) =>
        Effect.gen(function* refuse() {
          const sealer = yield* Layer.build(invitationProofSealerLayerFor(settings)).pipe(
            Effect.map(Context.get(CounterpartyInvitationProofSealer)),
          );
          expectUnavailable(yield* Effect.flip(sealer.seal(binding, rawProof)));
          expectUnavailable(yield* Effect.flip(sealer.open(binding, sealed)));
        }),
      { concurrency: 1, discard: true },
    );
  }),
);

it.live(
  'seals, opens and refuses a proof as always when the process is busy for longer than five seconds meanwhile',
  () =>
    Effect.gen(function* busyProcess() {
      const sealer = yield* sealerFor();
      const sealed = yield* sealer
        .seal(binding, rawProof)
        .pipe(whileProcessIsBusy({ count: 1, kinds: ['encrypt'], millis: 5500 }));
      const [opened, refused] = yield* Effect.all(
        [sealer.open(binding, sealed), Effect.flip(sealer.open({ ...binding, tenantId: otherUuid }, sealed))],
        { concurrency: 2 },
      ).pipe(whileProcessIsBusy({ count: 2, kinds: ['decrypt'], millis: 5500 }));
      expect(Redacted.value(opened)).toBe(Redacted.value(rawProof));
      expectUnavailable(refused);
    }),
  { timeout: 30_000 },
);
