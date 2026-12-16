import '../d24/server-only.ts';
import type { StorefrontRequestContext, StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { Effect, Option } from 'effect';
import type { Redacted } from 'effect';

import { StorefrontLinks } from '../address/links.ts';
import type { CanonicalLink } from '../address/links.ts';
import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { withOptional } from '../optional-key.ts';
import { resolveRouteTarget } from '../routing/resolve-route-target.ts';
import { PageRevisionChangedError } from './page-revision-changed-error.ts';
import { AlternateUnverifiedError } from './alternate-unverified-error.ts';
import { routeRequestOf } from './route-request.ts';
import type { RenderAlternate } from './view/page-view.ts';

export interface AlternatesAsk {
  /** The page's own canonical address: it is always one of the alternates, once there is another. */
  readonly canonical: CanonicalLink['url'];
  readonly context: StorefrontRequestContext;
  readonly customerSession?: Redacted.Redacted | undefined;
  readonly profile: StorefrontDeploymentProfile;
  readonly revision: CanonicalLink['revision'];
  readonly target: StorefrontRouteTarget;
}

export interface VerifiedAlternates {
  readonly alternates: readonly RenderAlternate[];
  /** The designated language-neutral address, when it is one of the verified alternates. */
  readonly xDefault?: string | undefined;
}

interface CandidateAsk extends AlternatesAsk {
  readonly candidate: { readonly candidateUrl: string; readonly language: string };
}

/** One candidate language of a page: it is an alternate only if the owners answer a page for it, now. */
const verifyCandidate = Effect.fn('StorefrontRender.verifyCandidate')(function* verifyOne({
  candidate,
  canonical,
  context,
  customerSession,
  profile,
  target,
}: CandidateAsk) {
  if (candidate.language === context.language) {
    return Option.some<RenderAlternate>({ href: canonical, hreflang: candidate.language });
  }
  const entry = profile.languages.find(({ language }) => language === candidate.language);
  if (entry === undefined) {
    return Option.none<RenderAlternate>();
  }
  const other = { ...context, host: entry.preferredHost, language: candidate.language };
  const resolution = yield* resolveRouteTarget(routeRequestOf({ context: other, customerSession }, target));
  if (resolution.outcome === 'SAFE') {
    return Option.some<RenderAlternate>({ href: candidate.candidateUrl, hreflang: candidate.language });
  }
  if (
    resolution.outcome === 'CAPABILITY_BLOCKED' ||
    resolution.outcome === 'RATE_LIMITED' ||
    resolution.outcome === 'UNAVAILABLE'
  ) {
    // The owners did not answer: this is not "no page in that language". Leaving it out would make a set that the
    // other language's page does not return, so the page stops instead of claiming less than it was asked.
    yield* Effect.logWarning('An alternate language of a page could not be verified', {
      language: candidate.language,
      outcome: resolution.outcome,
    });
    return yield* new AlternateUnverifiedError(
      withOptional(
        { language: candidate.language, outcome: resolution.outcome },
        'retryAfterSeconds',
        resolution.outcome === 'RATE_LIMITED' ? resolution.retryAfterSeconds : undefined,
      ),
    );
  }
  return Option.none<RenderAlternate>();
});

/**
 * The language versions of a page that really are public pages now. The address store only says which addresses exist;
 * a language is an alternate only after the owners were asked for the same target in that language, with the same
 * disclosure gate and the same facts a request for it would meet, and answered with a page (C2-F09). A language with no
 * translation, no published text or a hidden target is left out, and so is its address: no `hreflang` is made from a
 * candidate that was not proven. A language whose owners could not answer is not "no page": the whole page stops with
 * `AlternateUnverifiedError`, so no page is ever released with a set of languages another page does not return.
 */
export const verifyAlternates = Effect.fn('StorefrontRender.verifyAlternates')(function* verify({
  canonical,
  context,
  customerSession,
  profile,
  revision,
  target,
}: AlternatesAsk) {
  const links = yield* StorefrontLinks;
  const unavailable = () => new AlternateUnverifiedError({ language: context.language, outcome: 'UNAVAILABLE' });
  const candidates = yield* links
    .alternates(target, { language: context.language, revision, url: canonical })
    .pipe(Effect.catchTag('AddressStoreUnavailableError', () => Effect.fail(unavailable())));
  const current = candidates.candidates.find((entry) => entry.language === context.language);
  if (current === undefined) {
    return yield* new PageRevisionChangedError({ reason: 'NO_ADDRESS' });
  }
  if (current.revision !== revision) {
    return yield* new PageRevisionChangedError({ reason: 'REVISION_CHANGED' });
  }
  if (current.candidateUrl !== canonical) {
    return yield* new PageRevisionChangedError({ reason: 'CANONICAL_CHANGED' });
  }
  if (candidates.candidates.some((candidate) => candidate.revision !== revision)) {
    return yield* unavailable();
  }
  // SEO links always require public disclosure, independent of the visitor's session.
  const verified =
    links.checksAnonymousDisclosure === true
      ? candidates.candidates.map(({ candidateUrl, language }) =>
          Option.some({ href: candidateUrl, hreflang: language }),
        )
      : yield* Effect.forEach(
          candidates.candidates,
          (candidate) => verifyCandidate({ candidate, canonical, context, customerSession, profile, revision, target }),
          { concurrency: 2 },
        );
  const alternates = verified.flatMap(Option.toArray);
  return {
    alternates: alternates.toSorted((left, right) => left.hreflang.localeCompare(right.hreflang, 'en')),
    xDefault: alternates.some(({ href }) => href === candidates.xDefaultCandidate)
      ? candidates.xDefaultCandidate
      : undefined,
  } satisfies VerifiedAlternates;
});
