import { CatalogSelectionSchema } from '@app/catalog-selection-contracts';
import { CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import { NodeCrypto } from '@effect/platform-node';
import { Clock, ConfigProvider, Effect, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import {
  CartReceiptKeyUnavailable,
  cartCandidateReceiptKey,
  openCartCandidateReceipt,
  receiptOwnerPorts,
  sealCartCandidateReceipt,
} from '../../src/services/cart-candidate-receipt.ts';
import type { CartCandidateAnswers, CartReceiptBinding } from '../../src/services/cart-candidate-receipt.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const binding: CartReceiptBinding = {
  sellingLegalEntityId: '30000000-0000-4000-8000-000000000001',
  storefrontId: '70000000-0000-4000-8000-000000000001',
  tenantId: '10000000-0000-4000-8000-000000000001',
};
const tenantRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId: binding.tenantId,
});
const selection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  productRef: tenantRef('commerce.catalog.product', '55555555-5555-4555-8555-555555555555'),
  variantRef: tenantRef('commerce.catalog.variant', '66666666-6666-4666-8666-666666666666'),
});
const scope = Schema.decodeUnknownSync(CartScopeSchema)({
  channelId: 'B2C',
  holder: { continuity: { guestEvidenceRef: 'evidence', guestSessionRef: 'session' }, kind: 'GUEST' },
  marketId: '60000000-0000-4000-8000-000000000001',
  sellingLegalEntityId: binding.sellingLegalEntityId,
  storefrontId: binding.storefrontId,
  tenantId: binding.tenantId,
});
const digest = 'a'.repeat(64);
const contextRef = 'ccc:purchase:abcdefghijklmnopqrstuvwxyz';
const key = Redacted.make(new Uint8Array(32).fill(7));
const otherKey = Redacted.make(new Uint8Array(32).fill(9));
const answers: CartCandidateAnswers = { catalog: [], disclosure: 'CONTENT' };
const flip = (text: string, index: number) =>
  `${text.slice(0, index)}${text[index] === 'A' ? 'B' : 'A'}${text.slice(index + 1)}`;
const sealed = sealCartCandidateReceipt(key, binding, { answers, contextRef, digest, operation: 'PREPARE' });
const presentation = (
  receipt: string,
  overrides: Partial<{ contextRef: string; digest: string; operation: 'PREPARE' | 'READ' }> = {},
) => ({
  contextRef,
  digest,
  operation: 'PREPARE' as const,
  receipt,
  ...overrides,
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('opens a receipt for exactly the candidate, context, operation and scope it was sealed for', () =>
    Effect.gen(function* opensOwnReceipt() {
      const { candidateReceipt } = yield* sealed;
      const opened = yield* openCartCandidateReceipt(key, binding, presentation(candidateReceipt));
      expect(Option.isSome(opened) && opened.value.disclosure).toBe('CONTENT');
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses another candidate, context, operation, Tenant, company or Storefront, and another key', () =>
    Effect.gen(function* refusesForeign() {
      const { candidateReceipt } = yield* sealed;
      const refused = [
        yield* openCartCandidateReceipt(key, binding, presentation(candidateReceipt, { digest: 'b'.repeat(64) })),
        yield* openCartCandidateReceipt(
          key,
          binding,
          presentation(candidateReceipt, { contextRef: 'ccc:purchase:zyxwvutsrqponmlkjihgfedcba' }),
        ),
        yield* openCartCandidateReceipt(key, binding, presentation(candidateReceipt, { operation: 'READ' })),
        yield* openCartCandidateReceipt(
          key,
          { ...binding, tenantId: '10000000-0000-4000-8000-000000000002' },
          presentation(candidateReceipt),
        ),
        yield* openCartCandidateReceipt(
          key,
          { ...binding, sellingLegalEntityId: '30000000-0000-4000-8000-000000000002' },
          presentation(candidateReceipt),
        ),
        yield* openCartCandidateReceipt(
          key,
          { ...binding, storefrontId: '70000000-0000-4000-8000-000000000002' },
          presentation(candidateReceipt),
        ),
        yield* openCartCandidateReceipt(otherKey, binding, presentation(candidateReceipt)),
      ];
      expect(refused.every(Option.isNone)).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses a tampered body, a tampered authenticator and text that is no receipt', () =>
    Effect.gen(function* refusesTampering() {
      const { candidateReceipt } = yield* sealed;
      const separator = candidateReceipt.lastIndexOf('.');
      const refused = [
        yield* openCartCandidateReceipt(key, binding, presentation(flip(candidateReceipt, 30))),
        yield* openCartCandidateReceipt(key, binding, presentation(flip(candidateReceipt, separator + 3))),
        yield* openCartCandidateReceipt(key, binding, presentation('cart:candidate-receipt:')),
        yield* openCartCandidateReceipt(key, binding, presentation('not a receipt')),
      ];
      expect(refused.every(Option.isNone)).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('expires after 30 seconds and never outlives the earliest evidence it states', () =>
    Effect.gen(function* expires() {
      const { candidateReceipt, expiresAt } = yield* sealed;
      const now = yield* Clock.currentTimeMillis;
      expect(expiresAt - now).toBe(30_000);
      yield* TestClock.adjust('29 seconds');
      expect(Option.isSome(yield* openCartCandidateReceipt(key, binding, presentation(candidateReceipt)))).toBe(true);
      yield* TestClock.adjust('2 seconds');
      expect(Option.isNone(yield* openCartCandidateReceipt(key, binding, presentation(candidateReceipt)))).toBe(true);
      const early = yield* sealCartCandidateReceipt(key, binding, {
        answers,
        contextRef,
        digest,
        notAfter: (yield* Clock.currentTimeMillis) + 5000,
        operation: 'PREPARE',
      });
      expect(early.expiresAt - (yield* Clock.currentTimeMillis)).toBe(5000);
    }).pipe(withStandInDatabaseClock),
  );
});

it.effect('seals no receipt and opens none without a configured key', () =>
  Effect.gen(function* needsKey() {
    const missing = yield* cartCandidateReceiptKey.pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
      Effect.flip,
    );
    expect(Schema.is(CartReceiptKeyUnavailable)(missing)).toBe(true);
    const short = yield* cartCandidateReceiptKey.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_CART_CANDIDATE_RECEIPT_KEY: 'c2hvcnQ=' }),
      ),
      Effect.flip,
    );
    expect(Schema.is(CartReceiptKeyUnavailable)(short)).toBe(true);
    const usable = yield* cartCandidateReceiptKey.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_CART_CANDIDATE_RECEIPT_KEY: Buffer.alloc(32, 1).toString('base64') }),
      ),
    );
    expect(Redacted.value(usable)).toHaveLength(32);
  }),
);

it.effect('answers from the sealed answers only: an owner the receipt holds none of is unavailable', () =>
  Effect.gen(function* replaysOnlySealed() {
    const ports = receiptOwnerPorts({ catalog: [], disclosure: 'ACKNOWLEDGEMENT_ONLY' });
    const request = { candidateMaterial: '{}', contextRef, occurrences: [], scope };
    expect(
      yield* ports.purchasingContext.verify({ candidateMaterial: '{}', contextRef, operation: 'PREPARE', scope }),
    ).toEqual({
      disclosure: 'ACKNOWLEDGEMENT_ONLY',
      status: 'VERIFIED',
    });
    expect(yield* ports.pricing.evaluate(request)).toEqual({ status: 'UNAVAILABLE' });
    expect(yield* ports.assortment.decide(request)).toEqual({ status: 'UNAVAILABLE' });
    expect(yield* ports.availability.assess(request)).toEqual({ status: 'UNAVAILABLE' });
    expect(yield* ports.quantityResolution.resolve(request)).toEqual({ status: 'UNAVAILABLE' });
    expect(yield* ports.catalog.prepare({ amount: '1', selection })).toEqual({ status: 'UNAVAILABLE' });
  }),
);

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('keeps the owner verdicts it holds unreadable to whoever carries the receipt', () =>
    Effect.gen(function* encryptedBody() {
      const held: CartCandidateAnswers = {
        ...answers,
        paymentTerms: {
          status: 'ANSWERED',
          verdict: { outcome: 'REJECTED', owner: 'PAYMENT_TERMS', reason: 'MANDATORY_CHOICE_UNRESOLVED' },
        },
      };
      const { candidateReceipt } = yield* sealCartCandidateReceipt(key, binding, {
        answers: held,
        contextRef,
        digest,
        operation: 'PREPARE',
      });
      const separator = candidateReceipt.lastIndexOf('.');
      const carried = candidateReceipt.slice('cart:candidate-receipt:'.length, separator);
      const readable = Buffer.from(carried, 'base64url').toString('latin1');
      // What the customer's own request carries states neither the verdicts nor the digest, only the owner can open it.
      expect(readable).not.toContain('MANDATORY_CHOICE_UNRESOLVED');
      expect(readable).not.toContain('PAYMENT_TERMS');
      expect(readable).not.toContain(digest);
      const opened = yield* openCartCandidateReceipt(key, binding, presentation(candidateReceipt));
      expect(Option.isSome(opened) && opened.value.paymentTerms).toEqual(held.paymentTerms);
      // The same text opens with no other key, and a flipped byte of the ciphertext opens to nothing.
      expect(Option.isNone(yield* openCartCandidateReceipt(otherKey, binding, presentation(candidateReceipt)))).toBe(
        true,
      );
      expect(
        Option.isNone(yield* openCartCandidateReceipt(key, binding, presentation(flip(candidateReceipt, 40)))),
      ).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('tolerates a clock a few seconds behind the one that sealed it, and no more', () =>
    Effect.gen(function* clockSkew() {
      yield* TestClock.setTime(1_000_000_000);
      const { candidateReceipt } = yield* sealed;
      yield* TestClock.setTime(1_000_000_000 - 3000);
      expect(Option.isSome(yield* openCartCandidateReceipt(key, binding, presentation(candidateReceipt)))).toBe(true);
      yield* TestClock.setTime(1_000_000_000 - 20_000);
      expect(Option.isNone(yield* openCartCandidateReceipt(key, binding, presentation(candidateReceipt)))).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
});
