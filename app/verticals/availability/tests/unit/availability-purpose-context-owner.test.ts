import type { AvailabilityPurchaseContext } from '@app/availability-contracts/current-availability-values';
import { AvailabilityPurchaseContextSchema } from '@app/availability-contracts/current-availability-values';
import type { PurchasePurposePurchasingContextRequest } from '@app/commerce-customer-context/api/purchase-purpose-purchasing-context';
import { Effect, Match, Option, Ref, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  AvailabilityOwnerEvidenceUnavailable,
  AvailabilityOwnerEvidenceUnverifiable,
} from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilityOwnerAttestation } from '../../shared/domain/availability-owner-attestation.ts';
import type { AvailabilityPurchasingContextSchema } from '../../shared/domain/availability-subject.ts';
import { availabilityPurposeContextOwnerService } from '../../src/services/availability-purpose-context-owner.service.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';
import { cartInputOf, cartMarketId, scope as cartScope, seller } from '../support/availability-cart-preparation.ts';
import { purposeReadOf, verifiedEvidenceOf } from '../support/availability-purpose-context.ts';

/*
 * E29 #1954: a Cart preparation takes its purchasing context from Customer Context's statement of the holder it
 * verified, for the Retail Customer, the Counterparty Buyer and the Guest alike. Customer Context is scripted at its
 * published boundary; the owner under test is Availability's own.
 */
const input = cartInputOf(makeCurrentnessInput(['5'], '5'));
const { tenantId } = input.subject.selection.productRef;
const uuid = (n: number) => `10000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const holders = {
  Counterparty: {
    kind: 'PRINCIPAL',
    principalId: uuid(3),
    purchasingSubject: { counterpartyResourceId: 'counterparty-1', kind: 'COUNTERPARTY' },
  },
  Guest: {
    continuity: {
      guestEvidenceRef: 'ccc:guest-evidence:11111111-1111-4111-8111-111111111111',
      guestSessionRef: 'ccc:guest-session:22222222-2222-4222-8222-222222222222',
    },
    kind: 'GUEST',
  },
  Retail: {
    kind: 'PRINCIPAL',
    principalId: uuid(2),
    purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
  },
} as const;
type HolderName = keyof typeof holders;
const contextOf = (holder: (typeof holders)[HolderName]): AvailabilityPurchaseContext =>
  Schema.decodeUnknownSync(AvailabilityPurchaseContextSchema)({
    claim: {
      candidateDigest: 'a'.repeat(64),
      operation: 'PREPARE',
      purpose: 'PURCHASE',
      scope: {
        channelId: 'B2C',
        holder,
        marketId: cartMarketId,
        sellingLegalEntityId: seller,
        storefrontId: uuid(9),
        tenantId,
      },
    },
    contextRef: `ccc:purchase:${'x'.repeat(40)}`,
  });
const verdictOf = (attested: AvailabilityOwnerAttestation) =>
  Match.value(attested).pipe(
    Match.tag('CURRENT', () => 'CURRENT'),
    Match.tag('NOT_CURRENT', () => 'NOT_CURRENT'),
    Match.exhaustive,
  );
const operational = { ...cartScope, tenantId, trustedStorefrontId: uuid(9) };

const ownerFor = (name: HolderName, answer?: Parameters<typeof purposeReadOf>[1]) => {
  const context = contextOf(holders[name]);
  const seen: PurchasePurposePurchasingContextRequest[] = [];
  const resolved = Ref.makeUnsafe(Option.none<typeof AvailabilityPurchasingContextSchema.Type>());
  return {
    context,
    owner: availabilityPurposeContextOwnerService(
      purposeReadOf(input, answer, seen),
      context,
      verifiedEvidenceOf(context),
      operational,
      resolved,
    ),
    resolved,
    seen,
  };
};

for (const name of ['Retail', 'Counterparty', 'Guest'] as const) {
  it.effect(
    `resolves the purchasing context of a ${name} holder from Customer Context and keeps it for the binding`,
    () =>
      Effect.gen(function* resolvesHolder() {
        const { context, owner, resolved, seen } = ownerFor(name);
        const subject = yield* owner.resolve({ contextResolutionRef: 'ignored-display-reference', scope: operational });
        // Customer Context is asked about the purchase-purpose context and its claim; the display reference is never used.
        expect(seen).toStrictEqual([{ contextRef: context.contextRef, request: context.claim }]);
        const { request } = subject.contextVerification;
        expect(request.purchasingContext).toMatchObject({
          channelId: 'B2C',
          marketId: cartMarketId,
          sellingLegalEntityId: seller,
        });
        expect(request.actor.kind).toBe(name === 'Guest' ? 'GUEST' : 'AUTHENTICATED_CUSTOMER');
        expect(subject.dimensions?.storefrontRef).toBe(uuid(9));
        expect(Option.getOrUndefined(yield* Ref.get(resolved))).toStrictEqual(subject);
        // the same context is current again at the use boundary, and states what it is evidence of
        const attested = yield* owner.attest({
          scope: operational,
          subject: { ...input.subject, purchasingContext: subject },
          useBoundary: { kind: 'CART_PREPARATION', requiredAt: request.operationTime },
        });
        expect(verdictOf(attested)).toBe('CURRENT');
        expect(
          Match.value(attested).pipe(
            Match.tag('CURRENT', ({ materialEvidence }) => materialEvidence),
            Match.tag('NOT_CURRENT', () => {}),
            Match.exhaustive,
          ),
        ).toMatchObject({
          contractRef: 'commerce.customer-context.api.purchase-purpose-purchasing-context@1',
          owner: 'COMMERCE_PURCHASING_CONTEXT',
        });
        expect(seen.at(-1)).toMatchObject({ operationTime: request.operationTime });
      }),
  );
}

it.effect('is unverifiable when Customer Context refuses, states another holder or another scope', () =>
  Effect.gen(function* refuses() {
    for (const answer of ['REFUSED', 'OTHER_HOLDER'] as const) {
      const { owner, resolved } = ownerFor('Retail', answer);
      const failed = yield* owner.resolve({ contextResolutionRef: 'x', scope: operational }).pipe(Effect.flip);
      expect(failed).toBeInstanceOf(AvailabilityOwnerEvidenceUnverifiable);
      expect(Option.isNone(yield* Ref.get(resolved))).toBe(true);
    }
    // a context of another Market is not the commerce scope of the purchase
    const { context } = ownerFor('Retail');
    const moved = availabilityPurposeContextOwnerService(
      purposeReadOf(input),
      context,
      verifiedEvidenceOf({
        ...context,
        claim: {
          ...context.claim,
          scope: { ...context.claim.scope, marketId: '33333333-3333-4333-8333-333333333334' },
        },
      }),
      operational,
      Ref.makeUnsafe(Option.none()),
    );
    expect(yield* moved.resolve({ contextResolutionRef: 'x', scope: operational }).pipe(Effect.flip)).toBeInstanceOf(
      AvailabilityOwnerEvidenceUnverifiable,
    );
  }),
);

it.effect('is an outage when Customer Context cannot answer, and never an answer of its own', () =>
  Effect.gen(function* outage() {
    const { owner } = ownerFor('Counterparty', 'UNAVAILABLE');
    expect(yield* owner.resolve({ contextResolutionRef: 'x', scope: operational }).pipe(Effect.flip)).toBeInstanceOf(
      AvailabilityOwnerEvidenceUnavailable,
    );
  }),
);

it.effect('does not attest a context whose holder, facts or currentness changed since the decision', () =>
  Effect.gen(function* changed() {
    const { owner } = ownerFor('Retail');
    const subject = yield* owner.resolve({ contextResolutionRef: 'x', scope: operational });
    const asked = {
      scope: operational,
      subject: { ...input.subject, purchasingContext: subject },
      useBoundary: {
        kind: 'CART_PREPARATION' as const,
        requiredAt: subject.contextVerification.request.operationTime,
      },
    };
    // the holder's context is no longer current at its owner
    expect(verdictOf(yield* ownerFor('Retail', 'REFUSED').owner.attest(asked))).toBe('NOT_CURRENT');
    // another holder stated for the same reference is never attested
    expect(verdictOf(yield* ownerFor('Retail', 'OTHER_HOLDER').owner.attest(asked))).toBe('NOT_CURRENT');
    // a context that was decided for another holder is not this holder's
    expect(verdictOf(yield* ownerFor('Guest').owner.attest(asked))).toBe('NOT_CURRENT');
  }),
);
