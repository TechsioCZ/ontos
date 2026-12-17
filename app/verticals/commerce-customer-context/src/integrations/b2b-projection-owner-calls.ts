import { B2bDiscoveryTupleSchema } from '@app/commerce-customer-context-contracts/b2b-discovery-basis';
import { GUEST_PROJECTION_BASIS_PARSE_OPTIONS } from '@app/commerce-customer-context-contracts/guest-projection-basis';
import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
import type { GuestProjectionBasisFacts, GuestProjectionRequestedTuple } from '../services/guest-projection-basis.ts';
import {
  GuestProjectionInvalidTuple,
  GuestProjectionOwnerFactsUnavailable,
  ownerCredential,
  ownerPorts,
  registryReader,
  verifyProjectionSource,
} from './guest-projection-owner-calls.ts';
import { b2bProjectionBasisEntrypoint, b2bProjectionRegistryCall } from './guest-projection-requirements.ts';

/** The Registry answers that make a storefront no B2B slice at all: the owner's own negative. */
const notEnrolledForB2b: ReadonlySet<string> = new Set(['CHANNEL_NOT_ALLOWED', 'NOT_CURRENT', 'NOT_FOUND']);

export type B2bProjectionOwnerPorts = Pick<typeof ownerPorts, 'acquire' | 'registry'>;

/**
 * The owner facts of one B2B slice for the B2B basis evaluator. The Storefront Registry decides first whether the
 * storefront is enrolled for B2B at all; its negative is a NOT_APPLICABLE slice. An enrolled storefront still needs
 * Market Catalog's attestation of the exact B2B Market, seller and language tuple, and Market Catalog does not yet
 * publish one to a build workload (its projection tuple read certifies the Guest B2C predicate only). Until it does,
 * an enrolled B2B storefront is unverifiable: UNAVAILABLE, never a basis built from the Registry alone.
 */
export const readB2bProjectionOwnerFacts = Effect.fn('B2bProjectionOwnerFacts.read')(function* readFacts(
  scope: OperationalScope,
  request: GuestProjectionRequestedTuple,
  ports: B2bProjectionOwnerPorts = ownerPorts,
) {
  const { compositionRevision, tenantId } = yield* verifyProjectionSource(scope, request, b2bProjectionBasisEntrypoint);
  const tuple = yield* Schema.decodeUnknownEffect(B2bDiscoveryTupleSchema)(
    request,
    GUEST_PROJECTION_BASIS_PARSE_OPTIONS,
  ).pipe(
    Effect.mapError(
      (cause) => new GuestProjectionInvalidTuple({ cause, reason: 'Invalid B2B projection tuple', retryable: false }),
    ),
  );
  const readRegistry = registryReader(
    ownerCredential(scope, compositionRevision, ports.acquire),
    ports.registry,
    b2bProjectionRegistryCall,
    { channel: tuple.channel, storefrontAppId: tuple.storefrontAppId, tenantId },
  );
  const registry = yield* readRegistry(yield* DateTime.now);
  if (notEnrolledForB2b.has(registry.outcome)) {
    return {
      evaluatedAt: DateTime.makeUnsafe(registry.effectiveAt),
      market: { kind: 'UNAVAILABLE' },
      registry: { kind: 'NOT_APPLICABLE' },
      tuple: request,
    } satisfies GuestProjectionBasisFacts;
  }
  if (registry.outcome !== 'CURRENT') {
    return yield* new GuestProjectionOwnerFactsUnavailable({
      reason: 'Registry could not attest the requested B2B Storefront',
    });
  }
  return yield* new GuestProjectionOwnerFactsUnavailable({
    reason: 'Market Catalog attests no B2B projection tuple to the discovery build',
  });
});
