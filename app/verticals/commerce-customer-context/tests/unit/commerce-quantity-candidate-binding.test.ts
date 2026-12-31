import { purchasingContextAt } from '../support/storefront-purchasing-context.fixture.ts';

import { Effect, Option, Schema } from 'effect';

import { expect, it } from 'effect-rstest';

import {
  CommerceQuantityResolutionRequestSchema,
  CommerceQuantityResolutionResponseSchema,
} from '../../shared/apis/commerce-quantity-resolution.ts';
import { handleCommerceQuantityResolution } from '../../src/api/commerce-quantity-resolution.read.ts';
import { purchaseCandidatePort } from '../../src/services/purchase-candidate-binding.ts';
import {
  PurchasePurposeOwnerUnavailable,
  purchasePurposeContextAuthority,
} from '../../src/services/purchase-purpose-context.service.ts';
import type { PurchasePurposeRights } from '../../src/services/purchase-purpose-context.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const labelOf = (outcome: { readonly _tag: string }): string =>
  'reason' in outcome ? [outcome._tag, String(outcome.reason)].join(':') : outcome._tag;
const NOW = 1_800_000_000_000;
const tenantId = '10000000-0000-4000-8000-000000000001';
const sellingLegalEntityId = '20000000-0000-4000-8000-000000000001';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const principalId = '30000000-0000-4000-8000-000000000001';
const sessionId = '70000000-0000-4000-8000-000000000001';
const digest = 'e'.repeat(64);
const setup = purchasingContextAt(NOW, 5);
const selection = {
  productRef: {
    moduleId: 'commerce.catalog' as const,
    resourceId: '50000000-0000-4000-8000-000000000011',
    resourceType: 'commerce.catalog.product' as const,
    tenantId,
  },
  variantRef: {
    moduleId: 'commerce.catalog' as const,
    resourceId: '50000000-0000-4000-8000-000000000012',
    resourceType: 'commerce.catalog.variant' as const,
    tenantId,
  },
};
const continuity = {
  guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
  guestSessionRef: `ccc:guest-session:${sessionId}`,
};
type CandidateInput = NonNullable<(typeof CommerceQuantityResolutionRequestSchema)['Encoded']['candidate']>;
const decodeRequest = (extra: { readonly candidate?: CandidateInput }) =>
  Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
    at: '2026-12-21T09:00:00.000Z',
    ...extra,
    lines: [{ lineId: 'line-1', requestedQuantity: '7', selection }],
    purchasingContext: { channelId: 'B2C', commerceMarketId: marketId, sellingLegalEntityId, storefrontId, tenantId },
    subject: { kind: 'GUEST' },
  });
const requestOf = (input: { candidateDigest: string; contextRef: string; withContinuity: boolean }) =>
  decodeRequest({
    candidate: input.withContinuity
      ? { candidateDigest: input.candidateDigest, contextRef: input.contextRef, continuity }
      : { candidateDigest: input.candidateDigest, contextRef: input.contextRef },
  });
const requestWithoutCandidate = () => decodeRequest({});
const scope = {
  authMethod: 'system' as const,
  correlationId: 'quantity-candidate-test',
  legalEntityId: sellingLegalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: storefrontId,
};
const missing = {
  _tag: 'MISSING_COMMERCE_QUANTITY_POLICY' as const,
  equivalentSelectionKey: 'selection-1',
  lineIds: ['line-1'],
};

const guestRights = (current: boolean): PurchasePurposeRights => ({
  counterparty: () => Effect.succeed('PERMISSION_NOT_HELD'),
  guestSession: () =>
    Effect.succeed(Option.some({ expiresAt: NOW + 3_600_000, issuedAt: NOW - 1000, revision: 1, revoked: !current })),
  retail: () => Effect.succeed('PERMISSION_NOT_HELD'),
});
const authorityFor = (rights: PurchasePurposeRights, market: 'ELIGIBLE' | 'UNAVAILABLE' = 'ELIGIBLE') =>
  purchasePurposeContextAuthority(
    {
      market: {
        verify: () =>
          market === 'ELIGIBLE'
            ? Effect.succeed('ELIGIBLE')
            : Effect.fail(new PurchasePurposeOwnerUnavailable({ reason: 'MARKET_UNVERIFIABLE' })),
      },
      rights,
    },
    { legalEntityId: sellingLegalEntityId, principalId, relayedShopCustomer: false, storefrontId, tenantId },
  );

const issued = Effect.fn('issued')(function* issued(authority: ReturnType<typeof authorityFor>) {
  const outcome = yield* authority.issue({
    candidateDigest: digest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder: { continuity, kind: 'GUEST' },
      marketId,
      sellingLegalEntityId,
      storefrontId,
      tenantId,
    },
  });
  return 'contextRef' in outcome ? outcome.contextRef : '';
});

const handle = (authority: ReturnType<typeof authorityFor>, request: ReturnType<typeof requestOf>) => {
  let resolved = 0;
  const result = handleCommerceQuantityResolution(request, {
    readKey: 'commerce.customer-context.api.commerce-quantity-resolution',
    scope,
    services: {
      candidates: purchaseCandidatePort(authority, principalId),
      resolve: () => {
        resolved += 1;
        return Effect.succeed(missing);
      },
    },
  });
  return { resolvedCount: () => resolved, result };
};

it.effect('resolves for a candidate only after its purchase-purpose context is verified', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* verified() {
        const authority = authorityFor(guestRights(true));
        const contextRef = yield* issued(authority);
        expect(contextRef).not.toBe('');
        const { resolvedCount, result } = handle(
          authority,
          requestOf({ candidateDigest: digest, contextRef, withContinuity: true }),
        );
        expect(labelOf((yield* result).result)).toBe('MISSING_COMMERCE_QUANTITY_POLICY');
        expect(resolvedCount()).toBe(1);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('skips evidence for an unverifiable Quantity but binds an actual rules refusal', () =>
  setup.pipe(
    Effect.flatMap((environment) =>
      Effect.gen(function* candidateIssuance() {
        const authority = authorityFor(guestRights(true));
        const request = requestOf({
          candidateDigest: digest,
          contextRef: yield* issued(authority),
          withContinuity: true,
        });
        const unverifiable = {
          _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE',
          reason: 'CATALOG_EVIDENCE_STALE',
        } as const;
        const rejected = yield* Schema.decodeUnknownEffect(CommerceQuantityResolutionResponseSchema)({
          _tag: 'COMMERCE_QUANTITY_REJECTED',
          actualQuantity: '7',
          limit: '5',
          lineIds: ['line-1'],
          reason: 'NOT_MULTIPLE',
        });
        let writes = 0;
        const resolve = (outcome: typeof unverifiable | typeof rejected) =>
          handleCommerceQuantityResolution(request, {
            readKey: 'commerce.customer-context.api.commerce-quantity-resolution',
            scope,
            services: {
              candidates: purchaseCandidatePort(authority, principalId),
              issueEvidence: () => {
                writes += 1;
                return Effect.succeedNone;
              },
              resolve: () => Effect.die('Expected the Catalog basis'),
              resolveBasis: () => Effect.succeed({ catalogLines: [], outcome }),
            },
          });
        expect(labelOf((yield* resolve(unverifiable)).result)).toBe(
          'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE:CATALOG_EVIDENCE_STALE',
        );
        expect(writes).toBe(0);
        expect(labelOf((yield* resolve(rejected)).result)).toBe('COMMERCE_QUANTITY_REJECTED:NOT_MULTIPLE');
        expect(writes).toBe(1);
      }).pipe(Effect.provideContext(environment)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect(
  'refuses with a typed outcome and resolves nothing for another candidate, a missing holder or a ended Guest',
  () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* refused() {
          const live = authorityFor(guestRights(true));
          const contextRef = yield* issued(live);
          const outcomes = [
            handle(live, requestOf({ candidateDigest: 'f'.repeat(64), contextRef, withContinuity: true })),
            handle(live, requestOf({ candidateDigest: digest, contextRef, withContinuity: false })),
            handle(
              authorityFor(guestRights(false)),
              requestOf({ candidateDigest: digest, contextRef, withContinuity: true }),
            ),
          ];
          const reasons: string[] = [];
          for (const { resolvedCount, result } of outcomes) {
            const { result: answer } = yield* result;
            reasons.push(JSON.stringify(answer));
            expect(resolvedCount()).toBe(0);
          }
          expect(reasons).toStrictEqual([
            '{"_tag":"COMMERCE_QUANTITY_CONTEXT_REFUSED","reason":"CONTEXT_MISMATCH"}',
            '{"_tag":"COMMERCE_QUANTITY_CONTEXT_REFUSED","reason":"CONTEXT_MISMATCH"}',
            '{"_tag":"COMMERCE_QUANTITY_CONTEXT_REFUSED","reason":"CONTEXT_NOT_AUTHORIZED"}',
          ]);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
);

it.effect('is unavailable, never verified, while the Market of the candidate cannot be verified', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* unavailable() {
        const contextRef = yield* issued(authorityFor(guestRights(true)));
        const { resolvedCount, result } = handle(
          authorityFor(guestRights(true), 'UNAVAILABLE'),
          requestOf({ candidateDigest: digest, contextRef, withContinuity: true }),
        );
        const failure = yield* result.pipe(Effect.flip);
        expect(failure).toMatchObject({ code: 'read_handler_unavailable' });
        expect(resolvedCount()).toBe(0);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('leaves a request that names no candidate to the unchanged resolution', () =>
  Effect.gen(function* noCandidate() {
    const { resolvedCount, result } = handle(authorityFor(guestRights(false)), requestWithoutCandidate());
    expect(labelOf((yield* result).result)).toBe('MISSING_COMMERCE_QUANTITY_POLICY');
    expect(resolvedCount()).toBe(1);
  }).pipe(withStandInDatabaseClock),
);
