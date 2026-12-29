import { Config, DateTime, Effect, Layer, Option, Redacted, Ref, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';

import { withSafeCause } from '../../api/portal-auth/provider/safe-failure.ts';

import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import {
  CounterpartyInvitationProofSealer,
  unavailableCounterpartyInvitationProofSealer,
} from '../../shared/domain/invitation-proof-sealer.ts';
import type {
  CounterpartyInvitationProofSealBinding,
  CounterpartyInvitationProofSealerService,
} from '../../shared/domain/invitation-proof-sealer.ts';

/**
 * The owner's seal of one invitation proof (#326, #1661): AES-256-GCM under a key derived (HKDF) from the deployment's own
 * invitation seal secret, with the invitation, proof, issuing invocation, scope, delivery binding and expiry as associated
 * data. The secret is this seal's alone: invitations work without the Portal Auth realm, so its secret is never borrowed.
 * Without a usable secret nothing is sealed or opened, and the issuing Action rolls back.
 */
export const INVITATION_PROOF_SEAL_KEY = 'COMMERCE_INVITATION_PROOF_SEAL_KEY';
/** The shortest secret accepted, the rule the Portal Auth realm secret already has. */
const MINIMUM_SECRET_LENGTH = 32;
/** A deployment reference nothing resolved, e.g. to a secret nobody created yet: its text is public, so it is no secret. */
export const UNRESOLVED_REFERENCE = /^\$\{[^}]*\}$/u;
const isUsableSecret = (value: Redacted.Redacted) => {
  const secret = Redacted.value(value).trim();
  return secret.length >= MINIMUM_SECRET_LENGTH && !UNRESOLVED_REFERENCE.test(secret);
};
const FORMAT = 'v1';
const IV_BYTES = 12;
const KEY_SALT = 'commerce.customer-context.counterparty-invitation';
const KEY_INFO = 'commerce.customer-context/counterparty-invitation/proof-seal/v1';
/** A local cipher call that does not answer in time is an unavailable sealer, never a hang of the transaction. */
const CIPHER_TIMEOUT = '5 seconds';

const AssociatedDataSchema = Schema.String.pipe(Schema.Array, Schema.fromJsonString);
const encodeAssociatedData = Schema.encodeEffect(AssociatedDataSchema);

const utf8 = (text: string) => new TextEncoder().encode(text);

const unavailable = () =>
  new CounterpartyAccessUnavailable({
    code: 'counterparty_access_unavailable',
    reason: 'The invitation proof seal is unavailable',
  });
/** Only the failure's own kind is kept: a cipher or encoding failure must never carry the proof. */
const sealFailed = (cause: unknown) => withSafeCause(unavailable(), cause);

const cipherCall = <Value>(call: () => Promise<Value>) =>
  Effect.tryPromise({ catch: sealFailed, try: call }).pipe(
    Effect.timeoutOrElse({ duration: CIPHER_TIMEOUT, orElse: () => Effect.fail(unavailable()) }),
  );

/** Every field in a fixed position; identifiers and the expiry instant in one canonical spelling. */
const associatedDataOf = (binding: CounterpartyInvitationProofSealBinding) =>
  Option.match(DateTime.make(binding.expiresAt), {
    onNone: () => Effect.fail(unavailable()),
    onSome: (expiresAt) =>
      encodeAssociatedData([
        binding.tenantId.toLowerCase(),
        binding.legalEntityId.toLowerCase(),
        binding.counterpartyResourceId,
        // a Counterparty-wide invitation has no Storefront; a Storefront identifier is never empty
        binding.storefrontResourceId ?? '',
        binding.invitationId.toLowerCase(),
        binding.proofReference,
        binding.issueActionInvocationId.toLowerCase(),
        binding.deliveryMethod,
        binding.deliveryReference,
        String(DateTime.toEpochMillis(expiresAt)),
      ]).pipe(Effect.map(utf8), Effect.mapError(sealFailed)),
  });

const deriveKey = (secret: Redacted.Redacted) => {
  const { subtle } = globalThis.crypto;
  return cipherCall(
    subtle.importKey.bind(subtle, 'raw', secret.pipe(Redacted.value, utf8), 'HKDF', false, ['deriveKey']),
  ).pipe(
    Effect.flatMap((base) =>
      cipherCall(
        subtle.deriveKey.bind(
          subtle,
          { hash: 'SHA-256', info: utf8(KEY_INFO), name: 'HKDF', salt: utf8(KEY_SALT) },
          base,
          { length: 256, name: 'AES-GCM' },
          false,
          ['encrypt', 'decrypt'],
        ),
      ),
    ),
  );
};

const sealedParts = (sealed: string) => {
  const [format, iv, body, ...rest] = sealed.split('.');
  if (format !== FORMAT || iv === undefined || body === undefined || rest.length > 0) {
    return Effect.fail(unavailable());
  }
  const ivBytes = Base64Url.decode(iv);
  const bodyBytes = Base64Url.decode(body);
  return Result.isSuccess(ivBytes) && Result.isSuccess(bodyBytes)
    ? Effect.succeed({ body: new Uint8Array(bodyBytes.success), iv: new Uint8Array(ivBytes.success) })
    : Effect.fail(unavailable());
};

/** The sealer over one invitation seal secret. */
const makeCounterpartyInvitationProofSealer = Effect.fn('CounterpartyInvitationProofSealer.make')(function* makeSealer(
  secret: Redacted.Redacted,
) {
  const crypto = yield* SecureRandom.SecureRandom;
  // only a derived key is kept: a failed derivation is retried by the next call instead of failing until a restart
  const derivedKey = yield* Ref.make(Option.none<CryptoKey>());
  const key = Ref.get(derivedKey).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => deriveKey(secret).pipe(Effect.tap((derived) => Ref.set(derivedKey, Option.some(derived)))),
        onSome: Effect.succeed,
      }),
    ),
  );
  const { subtle } = globalThis.crypto;

  const seal = Effect.fn('CounterpartyInvitationProofSealer.seal')(function* sealProof(
    binding: CounterpartyInvitationProofSealBinding,
    rawProof: Redacted.Redacted,
  ) {
    const [derived, iv, additionalData] = yield* Effect.all(
      [key, crypto.randomBytes(IV_BYTES).pipe(Effect.mapError(sealFailed)), associatedDataOf(binding)],
      { concurrency: 1 },
    );
    const body = yield* cipherCall(
      subtle.encrypt.bind(
        subtle,
        { additionalData, iv: new Uint8Array(iv), name: 'AES-GCM' },
        derived,
        rawProof.pipe(Redacted.value, utf8),
      ),
    );
    return `${FORMAT}.${Base64Url.encode(iv)}.${Base64Url.encode(new Uint8Array(body))}`;
  });

  const open = Effect.fn('CounterpartyInvitationProofSealer.open')(function* openProof(
    binding: CounterpartyInvitationProofSealBinding,
    sealed: string,
  ) {
    const [parts, derived, additionalData] = yield* Effect.all([sealedParts(sealed), key, associatedDataOf(binding)], {
      concurrency: 1,
    });
    // a value that does not authenticate (another secret or binding, a tampered row) opens to nothing
    const plain = yield* cipherCall(
      subtle.decrypt.bind(subtle, { additionalData, iv: parts.iv, name: 'AES-GCM' }, derived, parts.body),
    );
    return Redacted.make(new TextDecoder().decode(plain));
  });

  return { open, seal } satisfies CounterpartyInvitationProofSealerService;
});

const configuredSecret = Config.option(Config.Redacted(INVITATION_PROOF_SEAL_KEY));

/**
 * The sealer of this deployment. An absent, unreadable, short or unresolved secret composes the unavailable sealer: the
 * host still serves, and nothing that needs the seal succeeds.
 */
export const counterpartyInvitationProofSealerLive = Layer.effect(
  CounterpartyInvitationProofSealer,
  Effect.gen(function* makeConfiguredSealer() {
    const secret = yield* configuredSecret.pipe(
      Effect.orElseSucceed(() => Option.none<Redacted.Redacted>()),
      Effect.map(Option.filter(isUsableSecret)),
    );
    return Option.isNone(secret)
      ? unavailableCounterpartyInvitationProofSealer()
      : yield* makeCounterpartyInvitationProofSealer(secret.value);
  }),
);
