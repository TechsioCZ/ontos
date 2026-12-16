import type { NormalizedHost } from '@app/storefront-url-contracts';
import { Predicate, Result, Schema } from 'effect';

import { normalizeHost } from './normalize-host.ts';
import type { StorefrontDeploymentProfile } from './profile.ts';

export const IngressRejectionReasonSchema = Schema.Literals([
  'HOST_AMBIGUOUS',
  'HOST_INVALID',
  'HOST_MISSING',
  'HOST_NOT_APPROVED',
  'PORT_MISMATCH',
]);
export type IngressRejectionReason = typeof IngressRejectionReasonSchema.Type;

/** A request whose host the deployment cannot take from its declared boundary. It names the rule, never the value. */
export class IngressRejected extends Schema.TaggedError<IngressRejected>()('IngressRejected', {
  reason: IngressRejectionReasonSchema,
}) {}

/** The host a request is admitted on, and the origin the deployment approved for it. Neither is read from a header. */
export interface AdmittedIngress {
  readonly host: NormalizedHost;
  readonly origin: string;
  readonly scheme: 'http' | 'https';
}

export type IngressHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;
export type IngressDeclaration = Pick<StorefrontDeploymentProfile, 'approvedHosts' | 'ingress'>;

/** The one header the declared boundary yields the host in. Nothing else a request carries names a host. */
const hostHeader = { HOST: 'host', TRUSTED_FORWARDED_HOST: 'x-forwarded-host' } as const;

const refuse = (reason: IngressRejectionReason): Result.Result<never, IngressRejected> =>
  Result.fail(new IngressRejected({ reason }));

/** The single value of one header, in any case. A repeated header, or a chain of values, is not a single value. */
const singleValue = (headers: IngressHeaders, name: string): Result.Result<string, IngressRejected> => {
  const found = Object.entries(headers).filter(([key, value]) => key.toLowerCase() === name && value !== undefined);
  const [first] = found;
  if (first === undefined) {
    return refuse('HOST_MISSING');
  }
  const [, value] = first;
  return found.length > 1 || !Predicate.isString(value) || value.includes(',')
    ? refuse('HOST_AMBIGUOUS')
    : Result.succeed(value);
};

/** A `Host` of a browser is ASCII: an IDN is sent as its A-labels, so any other character is no host a browser sent. */
const isAscii = (value: string): boolean => /^\p{ASCII}*$/u.test(value);

const admitSpelling = (stated: string): Result.Result<NormalizedHost, IngressRejected> =>
  isAscii(stated)
    ? Result.mapError(normalizeHost(stated), () => new IngressRejected({ reason: 'HOST_INVALID' }))
    : refuse('HOST_INVALID');

const portOf = (value: string): string | undefined => {
  const separator = value.lastIndexOf(':');
  return separator === -1 || value.includes(']') ? undefined : value.slice(separator + 1);
};

/** The port an origin is on: stated, or the default of its scheme. */
const originPort = (origin: URL): string => {
  if (origin.port !== '') {
    return origin.port;
  }
  return origin.protocol === 'https:' ? '443' : '80';
};

/**
 * The host a request is admitted on. Exactly one header names it, and which one is the deployment's declaration: `Host`
 * of a direct deployment, or the one forwarded host a proxy that overwrites it sets. `Forwarded`, every other
 * `X-Forwarded-*`, `X-Original-*` and the rest are never read, so a browser that sends them changes nothing. The host
 * must be one the deployment approves, and its scheme and port are the approved origin's, not the request's.
 *
 * Two limits are stated, not hidden. Only headers are read: the target of an absolute-form request line
 * (`GET https://other.example/ HTTP/1.1`) is not, so the server in front must either refuse that form or overwrite
 * `Host` with the target's host, as every supported proxy does. And the forwarded-host source is one boolean of the
 * deployment's profile: it says the proxy overwrites `X-Forwarded-Host`, and nothing in a request can prove that it did.
 * A `Host` that is not ASCII is refused outright; an IDN reaches the server as its A-labels.
 */
export const resolveIngress = (
  declaration: IngressDeclaration,
  headers: IngressHeaders,
): Result.Result<AdmittedIngress, IngressRejected> =>
  Result.flatMap(singleValue(headers, hostHeader[declaration.ingress.hostSource]), (stated) =>
    Result.flatMap(admitSpelling(stated), (host): Result.Result<AdmittedIngress, IngressRejected> => {
      const approved = declaration.approvedHosts.find((entry) => entry.host === host);
      if (approved === undefined) {
        return refuse('HOST_NOT_APPROVED');
      }
      const origin = new URL(approved.origin);
      const port = portOf(stated);
      return port !== undefined && port !== originPort(origin)
        ? refuse('PORT_MISMATCH')
        : Result.succeed({ host, origin: approved.origin, scheme: origin.protocol === 'https:' ? 'https' : 'http' });
    }),
  );
