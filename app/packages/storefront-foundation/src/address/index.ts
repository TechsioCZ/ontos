export { AddressStoreUnavailableError } from './address-store-unavailable-error.ts';
export { StorefrontLinks } from './links.ts';
export type { AlternateCandidates, CanonicalLink, StorefrontLinksService } from './links.ts';
export { decodeVariantParameter, encodeVariantParameter, variantDeepLink } from './deep-link.ts';
export { normalizeAddressRequest, normalizeRequestHost, normalizeRequestPath, parseRequestQuery } from './normalize.ts';
export type {
  HostNormalization,
  NormalizedAddressRequest,
  ParsedQuery,
  PathMalformation,
  PathNormalization,
  RawAddressRequest,
} from './normalize.ts';
export { NORMALIZER_VERSION, NormalizerVersionSchema } from './normalizer-version.ts';
export { AddressProfileSchema, addressProfileFromDeployment } from './profile.ts';
export type { AddressLanguage, AddressProfile, AddressQueryClasses, DeploymentAddressSource } from './profile.ts';
export { canonicalUrlOf, canonicalUrlOn, publicOrigin, urlWithParameter } from './public-url.ts';
