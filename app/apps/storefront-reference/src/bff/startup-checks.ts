import { CATEGORY_PATH, SEARCH_PATH } from '../search/search-wire.ts';
import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { Effect } from 'effect';

import { fullPageCalls, PAGE_CALL_HARD_LIMIT, pageFitsLimit, RETRY_HEADROOM } from './page-call-budget.ts';
import { StorefrontStartupRefusedError } from './startup-refused-error.ts';
import { FRAMEWORK_ASSET_FILES, FRAMEWORK_ASSET_PREFIXES } from './storefront-guard.ts';

/** The first path of the framework that a language of the deployment would hide, if any. */
export const collidingSegment = (segments: readonly string[]): string | undefined => {
  const taken = new Set([
    CATEGORY_PATH.slice(1),
    SEARCH_PATH.slice(1),
    ...FRAMEWORK_ASSET_PREFIXES.map((prefix) => prefix.replaceAll('/', '')),
    ...FRAMEWORK_ASSET_FILES.map((file) => file.slice(1)),
  ]);
  return segments.find((segment) => taken.has(segment));
};

/** Validate local Content configuration independently of the live Registry alternate count. */
export const checkStorefrontStartup = Effect.gen(function* check() {
  const { profile } = yield* StorefrontDeployment;
  const base = { ...profile, languages: [profile.languages[0]] as const };
  if (!pageFitsLimit(base)) {
    return yield* new StorefrontStartupRefusedError({
      message: `The fullest page of the deployment reads ${fullPageCalls(base)} times, and with ${RETRY_HEADROOM} retries that is more than the ${PAGE_CALL_HARD_LIMIT} calls a page may make: state fewer Content uses`,
    });
  }
  const colliding = collidingSegment(
    profile.languages.flatMap(({ urlSegment }) => (urlSegment === undefined ? [] : [urlSegment])),
  );
  if (colliding !== undefined) {
    return yield* new StorefrontStartupRefusedError({
      message: `The language segment "${colliding}" is a path of the framework, which the guard does not resolve as an address`,
    });
  }
  return yield* Effect.void;
});
