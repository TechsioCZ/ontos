import { CanonicalPublicUrlSchema, PublicUrlSchema } from '@app/storefront-url-contracts';
import type { AddressLocation, CanonicalPublicUrl, NormalizedHost, PublicUrl } from '@app/storefront-url-contracts';
import { Option, Schema } from 'effect';

import type { StorefrontDeploymentProfile } from '../host/profile.ts';

const decodeCanonical = Schema.decodeUnknownOption(CanonicalPublicUrlSchema);
const decodePublic = Schema.decodeUnknownOption(PublicUrlSchema);

const isLoopback = (host: NormalizedHost): boolean => host === 'localhost' || host.endsWith('.localhost');

/** The origin a host is reached at: `https`, and `http` only for a loopback name. It carries no port. */
export const publicOrigin = (host: NormalizedHost): string => `${isLoopback(host) ? 'http' : 'https'}://${host}`;

/** The one URL of an address: no query, no fragment. */
export const canonicalUrlOf = (location: AddressLocation): Option.Option<CanonicalPublicUrl> =>
  decodeCanonical(`${publicOrigin(location.host)}${location.path === '/' ? '/' : location.path}`);

/** The origins a deployment approved, one for each of its hosts. */
export interface ApprovedOrigins {
  readonly approvedHosts: readonly StorefrontDeploymentProfile['approvedHosts'][number][];
}

/** The URL of an address on the origin the deployment approved for its host, never on one a request named. */
export const canonicalUrlOn = (
  { approvedHosts }: ApprovedOrigins,
  { host, path }: AddressLocation,
): Option.Option<CanonicalPublicUrl> =>
  Option.flatMap(Option.fromUndefinedOr(approvedHosts.find((entry) => entry.host === host)), ({ origin }) =>
    decodeCanonical(`${origin}${path}`),
  );

/** The URL of an address with one parameter, such as a Variant deep link. It is never a canonical URL. */
export const urlWithParameter = (
  location: AddressLocation,
  parameter: { readonly name: string; readonly value: string },
): Option.Option<PublicUrl> => {
  const base = `${publicOrigin(location.host)}${location.path}`;
  if (!URL.canParse(base)) {
    return Option.none();
  }
  const url = new URL(base);
  url.searchParams.set(parameter.name, parameter.value);
  return decodePublic(url.href);
};
