import { Effect, Option } from 'effect';

import { needOnDev } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { attempt, note } from './settings.mts';
import type { SettingsInput } from './settings.mts';

/*
 * Preview readiness on DEV (#1772 I9), read-only. The Search host offers Guest preview exactly when it holds its
 * preview key (COMMERCE_SEARCH_PREVIEW_KEYS): its capabilities read then states `preview.guest-test-scope` installed
 * and usable for the Demo storefront. Preview as a real signed-in Retail shopper or business buyer uses the same
 * Customer Context and Assortment owner contracts as storefront search (D4), never a synthetic customer test scope:
 * the read must offer no other preview scope. A customer preview scope appearing means this check must now test it,
 * so it FAILs. The Guest comparison itself is asked in the configuration lifecycle (`configuration.mts`).
 */

const GUEST_SCOPE = 'preview.guest-test-scope';
const PREVIEW_PREFIX = 'preview.';

export const runPreviewCheck = (input: SettingsInput) =>
  Effect.gen(function* preview() {
    const readyStep = 'preview: Guest preview offered on the Demo storefront';
    const readyExpected = `${GUEST_SCOPE} installed and usable for this tenant, storefront and language`;
    const read = yield* attempt(readyStep, readyExpected, input.owner.capabilities);
    if (Option.isNone(read)) {
      return;
    }
    const { installed, scope, usableNow } = read.value;
    const ours =
      scope.tenantId === input.tenantId &&
      scope.storefrontAppId === input.storefrontAppId &&
      scope.languageTag === STOREFRONT_LOCALE;
    const guest = installed[GUEST_SCOPE].kind;
    const usable = usableNow.capabilities[GUEST_SCOPE];
    if (ours && guest !== 'installed') {
      yield* needOnDev('the Commerce Search preview key (COMMERCE_SEARCH_PREVIEW_KEYS) on the Search host');
    }
    yield* note(readyStep, ours && guest === 'installed' && usable ? 'PASS' : 'FAIL', readyExpected, {
      installed: guest,
      scope: ours ? 'demo storefront' : 'other',
      usable,
    });
    // Every scope the host states, not only the ones this proof was built with.
    const offered = [
      ...new Set([
        ...Object.entries(installed).flatMap(([key, state]) => (state.kind === 'installed' ? [key] : [])),
        ...Object.entries(usableNow.capabilities).flatMap(([key, on]) => (on ? [key] : [])),
      ]),
    ].filter((key) => key.startsWith(PREVIEW_PREFIX) && key !== GUEST_SCOPE);
    yield* note(
      'preview: no synthetic customer preview scope is offered',
      ours && offered.length === 0 ? 'PASS' : 'FAIL',
      'no synthetic customer preview scope offered: real signed-in Retail and B2B previews use the owner contracts',
      { customerScopes: offered.join(',') || 'none', scope: ours ? 'demo storefront' : 'other' },
    );
  });
