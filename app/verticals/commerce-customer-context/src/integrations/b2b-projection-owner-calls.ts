import { B2bDiscoveryTupleSchema } from '@app/commerce-customer-context-contracts/b2b-discovery-basis';
import { GUEST_PROJECTION_BASIS_PARSE_OPTIONS } from '@app/commerce-customer-context-contracts/guest-projection-basis';
import type { B2bProjectionMarketTupleRequest } from '@app/commerce-market-catalog/api/b2b-projection-market-tuple';
import {
  B2bProjectionMarketTupleExchangeSchema,
  B2bProjectionMarketTupleRequestSchema,
} from '@app/commerce-market-catalog/api/b2b-projection-market-tuple';
import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
import type { GuestProjectionBasisFacts, GuestProjectionRequestedTuple } from '../services/guest-projection-basis.ts';
import {
  GuestProjectionInvalidTuple,
  GuestProjectionOwnerFactsUnavailable,
  marketNotAttested,
  marketNotEstablished,
  marketReadFailed,
  marketProjectionRequestInput,
  ownerCredential,
  ownerPorts,
  readMarketBetweenRegistryReads,
  registryReader,
  verifyProjectionSource,
} from './guest-projection-owner-calls.ts';
import type { ProjectionMarketAnswer, ProjectionMarketLeg } from './guest-projection-owner-calls.ts';
import {
  b2bProjectionBasisEntrypoint,
  b2bProjectionMarketCall,
  b2bProjectionRegistryCall,
} from './guest-projection-requirements.ts';

/** The Registry answers that make a storefront no B2B slice at all: the owner's own negative. */
const notEnrolledForB2b: ReadonlySet<string> = new Set(['CHANNEL_NOT_ALLOWED', 'NOT_CURRENT', 'NOT_FOUND']);

export type B2bProjectionOwnerPorts = Pick<typeof ownerPorts, 'acquire' | 'b2bMarket' | 'registry'>;

const strict = GUEST_PROJECTION_BASIS_PARSE_OPTIONS;

/** The B2B Market leg: Market Catalog's B2B projection read and its published exchange check. */
const b2bMarketLeg = (
  request: B2bProjectionMarketTupleRequest,
  port: B2bProjectionOwnerPorts['b2bMarket'],
): ProjectionMarketLeg => ({
  call: b2bProjectionMarketCall,
  read: (authorization) =>
    port(request, ...authorization).pipe(
      Effect.mapError(marketReadFailed),
      Effect.flatMap((market) => {
        if (market.outcome === 'B2B_PROJECTION_MARKET_TUPLE_UNAVAILABLE') {
          return Effect.fail(marketNotAttested());
        }
        // Market's published exchange decides whether this answer is evidence for this exact B2B request.
        if (!Schema.is(B2bProjectionMarketTupleExchangeSchema)({ request, response: market })) {
          return Effect.fail(marketNotEstablished());
        }
        return Effect.succeed<ProjectionMarketAnswer>(
          market.outcome === 'B2B_PROJECTION_MARKET_TUPLE_CURRENT'
            ? { kind: 'CURRENT', stamp: market, tuple: market.tuple }
            : { kind: 'NOT_ELIGIBLE', stamp: market },
        );
      }),
    ),
});

/**
 * The owner facts of one B2B slice for the B2B basis evaluator. The Storefront Registry decides first whether the
 * storefront is enrolled for B2B at all; its negative is a NOT_APPLICABLE slice, and Market is not asked. An enrolled
 * storefront needs Market Catalog's attestation of the exact B2B Market, seller and language tuple, read between two
 * Registry reads exactly as the Guest slice is; an owner that cannot attest it makes the slice UNAVAILABLE.
 */
export const readB2bProjectionOwnerFacts = Effect.fn('B2bProjectionOwnerFacts.read')(function* readFacts(
  scope: OperationalScope,
  request: GuestProjectionRequestedTuple,
  ports: B2bProjectionOwnerPorts = ownerPorts,
) {
  const { compositionRevision, legalEntityId, tenantId } = yield* verifyProjectionSource(
    scope,
    request,
    b2bProjectionBasisEntrypoint,
  );
  const tuple = yield* Schema.decodeUnknownEffect(B2bDiscoveryTupleSchema)(request, strict).pipe(
    Effect.mapError(
      (cause) => new GuestProjectionInvalidTuple({ cause, reason: 'Invalid B2B projection tuple', retryable: false }),
    ),
  );
  const marketRequest = yield* Schema.decodeUnknownEffect(B2bProjectionMarketTupleRequestSchema)(
    marketProjectionRequestInput(tuple, tenantId, legalEntityId),
    strict,
  ).pipe(
    Effect.mapError(
      (cause) =>
        new GuestProjectionInvalidTuple({ cause, reason: 'Invalid B2B Market projection request', retryable: false }),
    ),
  );
  const issue = ownerCredential(scope, compositionRevision, ports.acquire);
  const readRegistry = registryReader(issue, ports.registry, b2bProjectionRegistryCall, {
    channel: tuple.channel,
    storefrontAppId: tuple.storefrontAppId,
    tenantId,
  });
  const before = yield* readRegistry(yield* DateTime.now);
  if (notEnrolledForB2b.has(before.outcome)) {
    return {
      evaluatedAt: DateTime.makeUnsafe(before.effectiveAt),
      market: { kind: 'UNAVAILABLE' },
      registry: { kind: 'NOT_APPLICABLE' },
      tuple: request,
    } satisfies GuestProjectionBasisFacts;
  }
  if (before.outcome !== 'CURRENT') {
    return yield* new GuestProjectionOwnerFactsUnavailable({
      reason: 'Registry could not attest the requested B2B Storefront',
    });
  }
  return yield* readMarketBetweenRegistryReads(
    tuple,
    before,
    issue,
    readRegistry,
    b2bMarketLeg(marketRequest, ports.b2bMarket),
  );
});
