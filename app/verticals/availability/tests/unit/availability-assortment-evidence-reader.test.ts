import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { PurchaseEvidenceVerifyResponseSchema as VerifyResponse } from '@app/assortment-contracts/purchase-evidence-wire';
import type { VerifyPurchaseEvidenceResponse } from '@app/assortment-contracts/purchase-evidence-wire';
import { AvailabilityPurchaseContextSchema } from '@app/availability-contracts/current-availability-values';
import {
  AvailabilityOwnerEvidenceUnavailable,
  AvailabilityOwnerEvidenceUnverifiable,
} from '../../shared/domain/availability-owner-ports.ts';
import { assortmentEvidenceReader } from '../../src/services/availability-assortment-evidence-reader.ts';

const tenantId = '55555555-5555-4555-8555-555555555555';
const candidateDigest = 'a'.repeat(64);
const evidenceRef = `assortment:purchase:${'1'.repeat(8)}-1111-4111-8111-${'1'.repeat(12)}`;
const context = Schema.decodeUnknownSync(AvailabilityPurchaseContextSchema)({
  claim: {
    candidateDigest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder: {
        continuity: {
          guestEvidenceRef: 'ccc:guest-evidence:11111111-1111-4111-8111-111111111111',
          guestSessionRef: 'ccc:guest-session:22222222-2222-4222-8222-222222222222',
        },
        kind: 'GUEST',
      },
      marketId: '33333333-3333-4333-8333-333333333333',
      sellingLegalEntityId: '44444444-4444-4444-8444-444444444444',
      storefrontId: '66666666-6666-4666-8666-666666666666',
      tenantId,
    },
  },
  contextRef: `ccc:purchase:${'x'.repeat(40)}`,
});

const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const plain = {
  configuration: { kind: 'NONE' },
  productRef: ref('commerce.catalog.product', '77777777-7777-4777-8777-777777777777'),
  variantKind: 'ATOMIC',
  variantRef: ref('commerce.catalog.variant', '88888888-8888-4888-8888-888888888888'),
};
const currentFacts = {
  candidateDigest,
  decidedAt: '2030-02-01T00:00:00.000Z',
  evidenceRef,
  issuedTo: { guestEvidenceRef: 'ccc:guest-evidence:11111111-1111-4111-8111-111111111111', kind: 'GUEST' },
  outcome: 'ELIGIBLE',
  purpose: 'PURCHASE',
  selection: plain,
  sourceRevisionRefs: ['commerce.assortment.rule-revision:1'],
  status: 'CURRENT',
  subject: { guestEvidenceRef: 'ccc:guest-evidence:11111111-1111-4111-8111-111111111111', kind: 'GUEST' },
  validUntil: '2099-02-01T00:05:00.000Z',
};
const current = (overrides: { readonly outcome?: string; readonly selection?: object } = {}) =>
  Schema.decodeUnknownSync(VerifyResponse)({ ...currentFacts, ...overrides });
const read = (answer: Option.Option<VerifyPurchaseEvidenceResponse>) =>
  assortmentEvidenceReader(() => Effect.succeed(answer), context)(evidenceRef);

it.effect('states a Current verified decision as the answer Availability relies on', () =>
  Effect.gen(function* currentDecision() {
    const answer = yield* read(Option.some(current()));
    expect(answer).toMatchObject({
      currentness: 'CURRENT',
      outcome: 'ELIGIBLE',
      purpose: 'PURCHASE',
      subject: { kind: 'GUEST' },
    });
    const ineligible = yield* read(Option.some(current({ outcome: 'INELIGIBLE' })));
    expect(ineligible.outcome).toBe('INELIGIBLE');
  }),
);

it.effect('never states a stale, mismatched or unmapped decision as Current', () =>
  Effect.gen(function* notCurrent() {
    const refusals: readonly VerifyPurchaseEvidenceResponse[] = [
      { status: 'STALE' },
      { reason: 'CANDIDATE', status: 'MISMATCH' },
      { reason: 'SUBJECT', status: 'MISMATCH' },
      current({
        selection: {
          ...plain,
          configuration: {
            definitionRevision: {
              ownerModuleId: 'commerce.catalog',
              revision: '1',
              sourceRef: ref('commerce.catalog.configuration-definition', 'definition-1'),
            },
            kind: 'CONFIGURED',
            value: { colour: 'red' },
          },
        },
      }),
    ];
    for (const refusal of refusals) {
      const failure = yield* read(Option.some(refusal)).pipe(Effect.flip);
      expect(Schema.is(AvailabilityOwnerEvidenceUnverifiable)(failure)).toBe(true);
    }
  }),
);

it.effect('treats an owner that does not answer as an outage, never as eligibility or ineligibility', () =>
  Effect.gen(function* outage() {
    for (const answer of [
      Option.none<VerifyPurchaseEvidenceResponse>(),
      Option.some({ status: 'UNAVAILABLE' } as const),
    ]) {
      const failure = yield* read(answer).pipe(Effect.flip);
      expect(Schema.is(AvailabilityOwnerEvidenceUnavailable)(failure)).toBe(true);
    }
  }),
);
