import { StorefrontHostRejected, normalizeStorefrontHost } from '@app/storefront-registry-contracts/storefront-host';
import { NormalizedHostSchema } from '@app/storefront-url-contracts';
import type { NormalizedHost } from '@app/storefront-url-contracts';
import { Result, Schema } from 'effect';

/** The version a binding is claimed with and a request is resolved with: the Registry's own, never a copy of it. */
export { STOREFRONT_HOST_NORMALIZER_VERSION as HOST_NORMALIZER_VERSION } from '@app/storefront-registry-contracts/storefront-host';

const decodeNormalizedHost = Schema.decodeUnknownResult(NormalizedHostSchema);

/**
 * The one spelling of a public hostname, as the Registry stores it at a claim. It is the Registry's own function, so a
 * claim and a request resolution cannot disagree about which host they mean. A host that the shared contract would not
 * accept as normalized is refused as well, so nothing unbranded reaches an admission.
 */
export const normalizeHost = (input: string): Result.Result<NormalizedHost, StorefrontHostRejected> =>
  Result.flatMap(normalizeStorefrontHost(input), (host) =>
    Result.mapError(decodeNormalizedHost(host), () => new StorefrontHostRejected({ reason: 'INVALID_LABEL' })),
  );
