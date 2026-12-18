import '../d24/server-only.ts';
import {
  applicationIdentityEquivalence,
  NormalizedHostSchema,
  StorefrontRequestContextSchema,
} from '@app/storefront-url-contracts';
import type { StorefrontApplicationIdentity, StorefrontMarketContext } from '@app/storefront-url-contracts';
import { Effect, Option, Result, Schema } from 'effect';

import { resolveIngress } from '../host/ingress.ts';
import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { withOptional } from '../optional-key.ts';
import { RequestContextRefusedError } from './request-context-refused-error.ts';

const decodeHost = Schema.decodeUnknownOption(NormalizedHostSchema);
const decodeContext = Schema.decodeUnknownEffect(StorefrontRequestContextSchema);

/**
 * The host a request names, as the ingress profile trusts it: the `Host` header, or the forwarded host only behind a
 * proxy that overwrites it. A port, a trailing dot and letter case are not part of the host; nothing else is accepted.
 */
export const hostOfRequest = (
  profile: StorefrontDeploymentProfile,
  headers: { readonly get: (name: string) => string | null },
): string | undefined => {
  const name = profile.ingress.hostSource === 'HOST' ? 'host' : 'x-forwarded-host';
  const ingress = resolveIngress(profile, { [name]: headers.get(name) ?? undefined });
  return Result.isSuccess(ingress) ? ingress.success.host : undefined;
};

/** What the validated URL resolution established: it is the only source of the application and the language. */
export interface ResolvedAddress {
  readonly application: StorefrontApplicationIdentity;
  readonly language: string;
}

export interface RequestContextInput {
  /** The Market the owner resolved for this request, if one has been. Never taken from a request. */
  readonly market?: StorefrontMarketContext;
  readonly profile: StorefrontDeploymentProfile;
  readonly rawHost: string | undefined;
  readonly resolved: ResolvedAddress;
}

/**
 * The context one admitted request is answered for. The application and the Channel are the deployment's own; the host
 * is one it approved; the language is one it configured and the resolution established. A Tenant, seller, Channel or
 * Market in a request is not an input here at all, so none of them can be spoofed.
 */
export const buildRequestContext = Effect.fn('StorefrontBff.buildRequestContext')(function* buildContext({
  market,
  profile,
  rawHost,
  resolved,
}: RequestContextInput) {
  const host = Option.filter(decodeHost(rawHost), (candidate) =>
    profile.approvedHosts.some((approved) => approved.host === candidate),
  );
  if (Option.isNone(host)) {
    return yield* new RequestContextRefusedError({ reason: 'HOST_NOT_APPROVED' });
  }
  if (!applicationIdentityEquivalence(resolved.application, profile.application)) {
    return yield* new RequestContextRefusedError({ reason: 'APPLICATION_MISMATCH' });
  }
  if (!profile.languages.some(({ language }) => language === resolved.language)) {
    return yield* new RequestContextRefusedError({ reason: 'LANGUAGE_NOT_CONFIGURED' });
  }
  return yield* decodeContext(
    withOptional(
      {
        application: profile.application,
        channel: profile.d24.channel,
        host: host.value,
        language: resolved.language,
      },
      'market',
      market,
    ),
  ).pipe(Effect.orDie);
});
